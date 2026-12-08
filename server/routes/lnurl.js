const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const { getDb } = require('../models/database');
const { sendWakeUpPush, sendAdminAlertPush } = require('../services/push');
const wallet = require('../services/wallet');

const DOMAIN = process.env.BRIX_DOMAIN || 'localhost:3100';
const PROTOCOL = process.env.NODE_ENV === 'production' ? 'https' : 'http';

const MIN_SENDABLE_MSATS = 1000;        // 1 sat
const MAX_SENDABLE_MSATS = 1000000000;  // 1M sats

// ── Teto de float (contingência FIN-01) ──
//
// A wallet do servidor custodia temporariamente todo pagamento recebido para
// usuário offline. Sem teto, um vazamento da SPARK_MNEMONIC drena o float
// INTEIRO de uma vez. Com teto, o pior cenário vira "perda limitada a N sats".
//
// O QUE MEDIMOS: o SALDO DA WALLET. Só isso.
//   O saldo JÁ contém o dinheiro dos pagamentos pendentes (o pagador pagou a
//   invoice do servidor, os sats entraram na wallet). Somar `amount_sats` das
//   linhas pendentes contaria os mesmos sats DUAS VEZES e o teto dispararia na
//   metade do valor configurado. As linhas pendentes são PASSIVO (o que
//   devemos), não ativo — não entram na conta.
//
// FALHA FECHADA: se não conseguimos ler o saldo, RECUSAMOS. Um teto que falha
// aberto não é um teto.
//
// BRIX_MAX_FLOAT_SATS=0 desliga o teto (comportamento anterior).
// BRIX_FLOAT_ALERT_SATS define o gatilho do aviso (default: 80% do teto).
function parseSatsEnv(raw, fallback, name) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const n = Number(String(raw).trim());
  if (!Number.isFinite(n) || n < 0) {
    // Fail-loud: um typo no env não pode desligar o teto em silêncio.
    console.error(`[FLOAT] ${name} inválido ("${raw}") — usando ${fallback}`);
    return fallback;
  }
  return Math.floor(n);
}

const MAX_FLOAT_SATS = parseSatsEnv(process.env.BRIX_MAX_FLOAT_SATS, 0, 'BRIX_MAX_FLOAT_SATS');
const FLOAT_ALERT_SATS = parseSatsEnv(
  process.env.BRIX_FLOAT_ALERT_SATS,
  Math.floor(MAX_FLOAT_SATS * 0.8),
  'BRIX_FLOAT_ALERT_SATS'
);
const FLOAT_ALERT_THROTTLE_MS = 6 * 3600 * 1000; // no máximo 1 alerta a cada 6h
const BALANCE_CACHE_MS = 10 * 1000; // curto: o callback LNURL tem orçamento de ~30s

// Cache curto: getWalletBalance() faz chamada de rede ao Spark. Sem cache, cada
// recebimento offline pagaria essa latência dentro do orçamento do LNURL.
let _balanceCache = { at: 0, sats: null };

// Reserva em voo: entre aprovar um recebimento e o pagador efetivamente pagar,
// o saldo NÃO muda. Sem esta reserva, N requisições concorrentes leem o mesmo
// saldo, todas passam na checagem e o teto é estourado N vezes.
//
// Duas janelas distintas, duas defesas:
//   1. DENTRO da requisição (entre checar e gravar a linha) → reserva em memória
//   2. ENTRE o callback retornar e o pagador pagar → contagem no banco
//
// A janela 2 é a que o revisor apontou: a reserva em memória era liberada no
// finally, mas o saldo só muda quando o pagador paga (segundos/minutos depois).
// Resolvido contando as linhas 'pending_payment' — invoice emitida e ainda não
// paga. Elas NÃO estão no saldo (o pagador não pagou) e expiram sozinhas em 1h
// (payment-forward §5), então a contagem se limpa sem intervenção.
const INFLIGHT_TTL_MS = 2 * 60 * 1000; // só a janela da requisição
const _inflight = new Map(); // id -> { sats, at }

function _pruneInflight(now) {
  for (const [id, entry] of _inflight) {
    if (now - entry.at > INFLIGHT_TTL_MS) _inflight.delete(id);
  }
}

function inflightSats(now = Date.now()) {
  _pruneInflight(now);
  let total = 0;
  for (const entry of _inflight.values()) total += entry.sats;
  return total;
}

function reserveInflight(id, sats, now = Date.now()) {
  _pruneInflight(now);
  _inflight.set(id, { sats, at: now });
}

function releaseInflight(id) {
  _inflight.delete(id);
}

/**
 * Sats comprometidos que ainda NÃO estão no saldo: invoices emitidas pelo
 * servidor e ainda não pagas (status 'pending_payment').
 *
 * NÃO inclui 'received'/'claiming'/'claim_failed'/'needs_funding' — esses já
 * estão no saldo (o pagador pagou) e somá-los contaria duas vezes.
 * NÃO inclui 'forwarded' (saiu da wallet) nem 'expired' (nunca foi pago).
 */
function pendingInvoiceSats(db) {
  try {
    const row = db.prepare(`
      SELECT COALESCE(SUM(amount_sats), 0) AS sats
      FROM brix_pending_payments
      WHERE status = 'pending_payment'
    `).get();
    return Number(row?.sats || 0);
  } catch (e) {
    // Fail-closed: sem saber o comprometido, o chamador trata como desconhecido.
    console.error(`[FLOAT] não consegui contar pending_payment: ${e.message}`);
    return null;
  }
}

/**
 * Saldo da wallet do servidor em sats, ou null se não for possível saber.
 * null = DESCONHECIDO (não confundir com 0 = vazio).
 */
async function readBalanceSats() {
  const now = Date.now();
  if (_balanceCache.sats !== null && now - _balanceCache.at < BALANCE_CACHE_MS) {
    return _balanceCache.sats;
  }
  try {
    const bal = await wallet.getWalletBalance();
    // getWalletBalance devolve { balance_sats: 0, error } quando o SDK falha —
    // tratar como desconhecido, nunca como "vazio".
    if (!bal || bal.error) return null;
    let sats = null;
    if (typeof bal.balance_sats === 'number') {
      sats = bal.balance_sats;
    } else if (typeof bal.balance_msats === 'number') {
      sats = Math.floor(bal.balance_msats / 1000); // provider lnbits
    }
    if (sats === null || !Number.isFinite(sats) || sats < 0) return null;
    _balanceCache = { at: now, sats };
    return sats;
  } catch (e) {
    console.error(`[FLOAT] não consegui ler o saldo: ${e.message}`);
    return null;
  }
}

/**
 * Avisa o admin (push + log) quando o float cruza o gatilho.
 * Throttle de 6h para não virar spam a cada recebimento.
 * `reason` distingue aviso preventivo de recusa efetiva.
 */
async function maybeAlertFloat(db, floatNow, reason = 'aproximando do teto') {
  if (FLOAT_ALERT_SATS <= 0 || floatNow < FLOAT_ALERT_SATS) return;
  try {
    const last = db.prepare(
      "SELECT value FROM brix_meta WHERE key = 'float_alert_last'"
    ).get()?.value;
    const lastMs = last ? parseInt(last, 10) : 0;
    if (Date.now() - lastMs < FLOAT_ALERT_THROTTLE_MS) return;

    const pct = MAX_FLOAT_SATS > 0
      ? Math.round((floatNow / MAX_FLOAT_SATS) * 100)
      : 0;
    const title = 'BRIX: float alto';
    const body = MAX_FLOAT_SATS > 0
      ? `${floatNow} sats na wallet (${pct}% do teto de ${MAX_FLOAT_SATS}) — ${reason}.`
      : `${floatNow} sats na wallet (gatilho ${FLOAT_ALERT_SATS}) — ${reason}.`;

    console.warn(`[FLOAT] ⚠️ ALERTA: ${body}`);
    const r = await sendAdminAlertPush(title, body);

    // Só grava o throttle se o push realmente saiu. Se falhou, tenta de novo
    // no próximo recebimento em vez de ficar 6h em silêncio.
    if (r && r.sent) {
      db.prepare(
        "REPLACE INTO brix_meta (key, value) VALUES ('float_alert_last', ?)"
      ).run(String(Date.now()));
    } else {
      console.warn('[FLOAT] push não confirmado — alerta ficou só no log, vou tentar de novo');
    }
  } catch (e) {
    console.error(`[FLOAT] falha ao enviar alerta: ${e.message}`);
  }
}

// Concurrent poll limiter: max 5 active polls per user to prevent resource exhaustion
const activePolls = new Map();

/**
 * LUD-16: Lightning Address resolution
 * GET /.well-known/lnurlp/:identifier
 */
router.get('/:identifier', (req, res) => {
  const { identifier } = req.params;
  const db = getDb();

  const user = db.prepare(
    'SELECT * FROM brix_users WHERE username = ? AND verified = 1'
  ).get(identifier);

  if (!user) {
    return res.status(404).json({
      status: 'ERROR',
      reason: 'User not found or not verified',
    });
  }

  const lnAddress = `${identifier}@${DOMAIN}`;

  const metadataText = `Payment to ${lnAddress}`;

  const metadata = JSON.stringify([
    ['text/plain', metadataText],
    ['text/identifier', lnAddress],
  ]);

  res.json({
    callback: `${PROTOCOL}://${DOMAIN}/lnurlp/${identifier}/callback`,
    maxSendable: MAX_SENDABLE_MSATS,
    minSendable: MIN_SENDABLE_MSATS,
    metadata,
    tag: 'payRequest',
    commentAllowed: 140,
  });
});

// Rate limit LNURL callback per IP+identifier to prevent DDoS
const lnurlCallbackLimiter = rateLimit({
  windowMs: 60 * 1000,  // 1 minute
  max: 5,               // Max 5 callbacks per IP per identifier per minute
  keyGenerator: (req) => `${req.ip}:${req.params.identifier}`,
  message: { status: 'ERROR', reason: 'Rate limit exceeded. Try again later.' },
});

/**
 * LNURL-pay callback
 *
 * Flow:
 * 1. Try to get a Spark invoice from the recipient's app (polling + FCM push)
 * 2. If app responds: sender pays Spark invoice → direct to recipient
 * 3. If app is offline: server wallet creates invoice → stores pending payment
 *    → recipient claims when they open the app
 */
router.get('/:identifier/callback', lnurlCallbackLimiter, async (req, res) => {
  const { identifier } = req.params;
  const { amount, comment, source, sender } = req.query;
  const db = getDb();

  const amountMsats = parseInt(amount, 10);
  if (!amountMsats || amountMsats < MIN_SENDABLE_MSATS || amountMsats > MAX_SENDABLE_MSATS) {
    return res.status(400).json({
      status: 'ERROR',
      reason: `Amount must be between ${MIN_SENDABLE_MSATS} and ${MAX_SENDABLE_MSATS} msats`,
    });
  }

  const user = db.prepare(
    'SELECT * FROM brix_users WHERE username = ? AND verified = 1'
  ).get(identifier);

  if (!user) {
    return res.status(404).json({ status: 'ERROR', reason: 'User not found' });
  }

  // Reserva em voo (teto de float): fora do try, senão o finally não a enxerga
  // (ReferenceError em todo callback, depois da resposta → processo cai).
  let inflightReserved = false;
  let inflightRequestId = null;

  try {
    const amountSats = Math.floor(amountMsats / 1000);
    const lnAddress = `${identifier}@${DOMAIN}`;
    const sanitizedComment = comment ? String(comment).slice(0, 140) : null;

    // Limit concurrent polls per user to prevent resource exhaustion
    const pollKey = `user:${user.id}`;
    const currentPolls = activePolls.get(pollKey) || 0;
    if (currentPolls >= 5) {
      return res.status(429).json({
        status: 'ERROR',
        reason: 'Too many pending payments for this user. Try again shortly.',
      });
    }
    activePolls.set(pollKey, currentPolls + 1);

    // ── Create invoice request for app to fulfill ──
    // If sender pubkey is provided (internal BRIX→BRIX send), store it so
    // the sender's own relay doesn't intercept this request
    const senderPubkey = (sender && /^[0-9a-f]{64}$/.test(sender)) ? sender : null;
    const requestId = crypto.randomUUID();
    db.prepare(`
      INSERT INTO brix_invoice_requests (id, user_id, amount_sats, status, sender_pubkey, comment)
      VALUES (?, ?, ?, 'pending', ?, ?)
    `).run(requestId, user.id, amountSats, senderPubkey, sanitizedComment);

    // Check if user's app is reachable (has FCM token or was recently seen polling)
    // Also check sibling users with same pubkey (multiple usernames, same device)
    let recentlySeen = user.last_seen && (Date.now() - new Date(user.last_seen + 'Z').getTime()) < 120000;
    let hasFcm = !!user.fcm_token;
    let fcmUserId = user.id;

    // If this user has no FCM/recentlySeen, check siblings with same pubkey
    if ((!hasFcm || !recentlySeen) && user.nostr_pubkey && !user.nostr_pubkey.startsWith('web_')) {
      const sibling = db.prepare(
        'SELECT id, fcm_token, last_seen FROM brix_users WHERE nostr_pubkey = ? AND id != ? AND verified = 1 ORDER BY last_seen DESC LIMIT 1'
      ).get(user.nostr_pubkey, user.id);
      if (sibling) {
        if (!hasFcm && sibling.fcm_token) {
          hasFcm = true;
          fcmUserId = sibling.id;
          console.log(`[LNURL] Using sibling FCM token for ${identifier}`);
        }
        if (!recentlySeen && sibling.last_seen && (Date.now() - new Date(sibling.last_seen + 'Z').getTime()) < 120000) {
          recentlySeen = true;
        }
      }
    }

    console.log(`[LNURL] Request ${requestId} for ${lnAddress}: ${amountSats} sats (source=${source || 'external'}) — racing app vs server fallback... (fcm=${hasFcm}, recentlySeen=${recentlySeen})`);

    // Always send FCM push immediately (in parallel with polling)
    // so the app wakes up ASAP even if it missed a poll cycle
    if (hasFcm) {
      sendWakeUpPush(fcmUserId, requestId, amountSats).then(sent => {
        if (sent) console.log(`[LNURL] Push sent to ${lnAddress}`);
      }).catch(() => {});
    }

    // ── Parallel race: app Spark invoice vs server wallet fallback ──
    //
    // External LN wallets (Wallet of Satoshi, Coinos, etc.) typically time out
    // LNURL callbacks at ~30s. We must respond within that window.
    //
    // Strategy:
    //   1. Start server-wallet invoice creation immediately (in parallel)
    //   2. Poll for app's Spark invoice with an ADAPTIVE budget
    //   3. If app wins → use Spark (preferred, direct routing)
    //   4. Else → use server invoice (already in-flight, ~5s)
    //
    // Adaptive budget (fix: offline recipients caused external wallets to time
    // out because we always burned the full 18s before falling back):
    //   - recentlySeen  → app is actively polling, answers in <2s. Keep the 18s
    //                      ceiling so a live app always wins the direct route.
    //   - hasFcm only   → app may be backgrounded; the wake-up push needs a few
    //                      seconds to spin it up. Give a moderate window.
    //   - neither       → app is UNREACHABLE (no push channel, not polling).
    //                      There is no mechanism for it to answer, so skip the
    //                      wait and use the server fallback immediately.
    const POLL_BUDGET_MS = recentlySeen ? 8000 : (hasFcm ? 2500 : 1500);
    const memo = sanitizedComment
      ? `BRIX: ${sanitizedComment}`
      : `Payment to ${lnAddress}`;

    // Kick off server invoice creation in parallel (only if wallet enabled).
    //
    // Teto de float (FIN-01): a checagem acontece ANTES de criar a invoice do
    // servidor. Se o teto já está estourado, não criamos invoice nenhuma — o
    // app ainda pode ganhar a corrida (caminho online não usa custódia), mas o
    // fallback fica bloqueado. Sem isso, criaríamos uma invoice que nunca será
    // paga e o pagador receberia erro depois de um invoice válido em mãos.
    let serverInvoicePromise = null;
    let floatBlocked = false;
    if (wallet.isEnabled()) {
      if (MAX_FLOAT_SATS > 0) {
        const balance = await readBalanceSats();
        const pending = pendingInvoiceSats(db);
        if (balance === null || pending === null) {
          // Fail-closed: sem saber o saldo ou o comprometido, não aceitamos
          // custódia nova.
          floatBlocked = true;
          console.error(
            `[FLOAT] fallback bloqueado: ${balance === null ? 'saldo' : 'pending_payment'} desconhecido (fail-closed)`
          );
        } else {
          // Soma três parcelas:
          //   balance  → sats que já entraram na wallet
          //   pending  → invoices emitidas e ainda não pagas (janela do pagador)
          //   inflight → requisições concorrentes dentro desta mesma janela
          const committed = balance + pending + inflightSats();
          if (committed + amountSats > MAX_FLOAT_SATS) {
            floatBlocked = true;
            console.warn(
              `[FLOAT] fallback bloqueado: saldo ${balance} + pendentes ${pending} ` +
              `+ em voo ${inflightSats()} + ${amountSats} > teto ${MAX_FLOAT_SATS} sats`
            );
            // Avisa mesmo na recusa: é o momento em que a Carol mais precisa saber.
            await maybeAlertFloat(db, committed, 'teto atingido, recebimentos recusados');
          } else {
            reserveInflight(requestId, amountSats);
            inflightReserved = true;
            inflightRequestId = requestId;
            await maybeAlertFloat(db, committed + amountSats);
          }
        }
      }

      if (!floatBlocked) {
        serverInvoicePromise = wallet.createInvoice(amountSats, memo)
          .catch(err => {
            console.error(`[LNURL] Server wallet invoice creation failed: ${err.message}`);
            return null;
          });
      }
    }

    const sparkInvoice = await pollForInvoice(db, requestId, POLL_BUDGET_MS);

    // ── App responded with a Spark invoice ──
    if (sparkInvoice) {
      // O app ganhou: o pagamento vai direto, sem custódia do servidor.
      // Libera a reserva em voo — esses sats nunca entraram na wallet.
      if (inflightReserved) releaseInflight(requestId);
      db.prepare(`UPDATE brix_invoice_requests SET status = 'completed' WHERE id = ?`).run(requestId);
      console.log(`[LNURL] ✓ Spark invoice ready for ${lnAddress}: ${amountSats} sats (app online)`);

      // Server invoice (if any) was created but won't be paid — Spark SDK
      // will let it expire naturally, no DB row created.
      return res.json({
        pr: sparkInvoice,
        routes: [],
        successAction: {
          tag: 'message',
          message: `Pagamento de ${amountSats} sats enviado para ${lnAddress}!`,
        },
      });
    }

    // ── App didn't respond — use server wallet as offline fallback ──
    db.prepare(`UPDATE brix_invoice_requests SET status = 'expired' WHERE id = ?`).run(requestId);

    if (serverInvoicePromise) {
      console.log(`[LNURL] App offline for ${lnAddress} — using server wallet fallback for ${amountSats} sats`);

      const serverInvoice = await serverInvoicePromise;
      if (serverInvoice && serverInvoice.bolt11) {
        const { bolt11, paymentHash } = serverInvoice;

        // Recebimento BRIX é gratuito: o destinatário recebe o valor integral.
        // A taxa da plataforma, quando houver, pertence somente ao envio.
        const feeSats = 0;
        const netSats = amountSats;

        // Store as pending payment — will be forwarded when recipient comes online
        const pendingId = crypto.randomUUID();
        db.prepare(`
          INSERT INTO brix_pending_payments
            (id, user_id, amount_sats, payment_hash, status, sender_note, server_payment_hash, server_invoice, fee_sats, net_amount_sats)
          VALUES (?, ?, ?, ?, 'pending_payment', ?, ?, ?, ?, ?)
        `).run(pendingId, user.id, amountSats, paymentHash, sanitizedComment, paymentHash, bolt11, feeSats, netSats);

        console.log(`[LNURL] ✓ Offline invoice created for ${lnAddress}: ${amountSats} sats (pending_id=${pendingId.substring(0, 8)})`);

        return res.json({
          pr: bolt11,
          routes: [],
          successAction: {
            tag: 'message',
            message: `Pagamento de ${amountSats} sats será entregue a ${lnAddress} quando abrir o app.`,
          },
        });
      }

      console.error(`[LNURL] Server wallet fallback returned no invoice for ${lnAddress}`);
      if (inflightReserved) releaseInflight(requestId);
      return res.json({
        status: 'ERROR',
        reason: 'Destinatário offline e fallback indisponível. Tente novamente.',
      });
    } else if (floatBlocked) {
      // App offline E fallback bloqueado pelo teto: mensagem específica, para
      // não confundir com "wallet desligada" nem com "destinatário offline".
      console.warn(`[LNURL] ✗ App offline e fallback bloqueado pelo teto de float (${lnAddress})`);
      return res.json({
        status: 'ERROR',
        reason: 'BRIX temporariamente indisponível para novos recebimentos. Tente novamente mais tarde.',
      });
    } else {
      console.log(`[LNURL] ✗ App offline for ${lnAddress} — no Spark invoice generated. Server wallet disabled.`);
      return res.json({
        status: 'ERROR',
        reason: 'Destinatário offline. Tente novamente em alguns minutos.',
      });
    }
  } catch (err) {
    console.error('Error in LNURL callback:', err);
    res.status(500).json({
      status: 'ERROR',
      reason: 'Failed to generate invoice',
    });
  } finally {
    // Libera a reserva em voo se ela não foi consumida por um caminho de
    // sucesso. Sem isso, uma exceção deixaria o valor reservado até o TTL,
    // bloqueando recebimentos legítimos por até 2 minutos.
    if (inflightReserved && inflightRequestId) {
      releaseInflight(inflightRequestId);
    }

    // Decrement concurrent poll counter
    const pollKey = `user:${user.id}`;
    const count = activePolls.get(pollKey) || 1;
    if (count <= 1) {
      activePolls.delete(pollKey);
    } else {
      activePolls.set(pollKey, count - 1);
    }
  }
});

// ── Helper ──

function pollForInvoice(db, requestId, timeoutMs = 25000) {
  const POLL_INTERVAL = 200;
  const startTime = Date.now();

  return new Promise((resolve) => {
    const check = () => {
      const request = db.prepare(
        `SELECT invoice FROM brix_invoice_requests WHERE id = ? AND status = 'ready'`
      ).get(requestId);

      if (request && request.invoice) {
        resolve(request.invoice);
        return;
      }

      if (Date.now() - startTime > timeoutMs) {
        resolve(null);
        return;
      }

      setTimeout(check, POLL_INTERVAL);
    };
    check();
  });
}

module.exports = router;
