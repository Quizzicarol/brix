const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const bolt11 = require('bolt11'); // auditoria 07/nov: decode real (CRIT-03 fase 2)
const rateLimit = require('express-rate-limit');
const { getDb } = require('../models/database');
const { sendVerificationCode } = require('../services/email');
const { sendSmsVerification, checkSmsVerification, normalizeBrazilianPhone } = require('../services/sms');
const { encrypt, decrypt, hmacHash } = require('../services/encryption');
const wallet = require('../services/wallet');

// Rate limiters (must be defined before routes that use them)
// v570: validate:false avoids ERR_ERL_KEY_GEN_IPV6 crash on Fly.io when
// keyGenerator returns an IPv6 address (matches bro-api pattern in v508).
const submitInvoiceLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  keyGenerator: (req) => req.verifiedPubkey || req.ip,
  validate: false,
  message: { error: 'Too many invoice submissions. Try again later.' },
});

const invoiceRequestsLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  keyGenerator: (req) => req.verifiedPubkey || req.ip,
  validate: false,
  message: { error: 'Too many requests. Try again later.' },
});

const notifyProvidersLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 5,
  keyGenerator: (req) => req.verifiedPubkey || req.ip,
  validate: false,
  message: { error: 'Too many notifications. Try again later.' },
});

// v572: Limiters for endpoints that send paid SMS/email. Without these,
// an attacker could spam SMS verifications to arbitrary phone numbers,
// racking up Twilio costs and abusing strangers' inboxes.
const registerLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5, // 5 register attempts per IP per 15 min
  keyGenerator: (req) => req.ip,
  validate: false,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Muitas tentativas de cadastro. Tente novamente em 15 minutos.' },
});

const resendLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 3, // 3 resend per IP per 5 min
  keyGenerator: (req) => req.ip,
  validate: false,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Muitas solicitações de reenvio. Aguarde alguns minutos.' },
});

const updateContactLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 3, // 3 contact-change per pubkey per 10 min
  keyGenerator: (req) => req.verifiedPubkey || req.ip,
  validate: false,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Muitas atualizações de contato. Tente novamente mais tarde.' },
});

// v574: limiter for web-account claim email-code requests (sends paid email).
const claimWebLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5, // 5 claim-code requests per pubkey/IP per 15 min
  keyGenerator: (req) => req.verifiedPubkey || req.ip,
  validate: false,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Muitas solicitações de verificação. Tente novamente em 15 minutos.' },
});

// debug-user endpoint REMOVED for security (information disclosure)

/**
 * Fase 4: resolve a VERIFIED user by their primary pubkey OR a linked
 * (recovery) pubkey. Primary match always wins. Linked pubkeys are only ever
 * inserted for accounts the authenticated owner controls, so this is a safe
 * recovery/bug safety net — not a new attack surface. Returns { id } or null.
 */
function findVerifiedUserByPubkey(db, pubkey) {
  const primary = db.prepare(
    'SELECT id FROM brix_users WHERE nostr_pubkey = ? AND verified = 1'
  ).get(pubkey);
  if (primary) return primary;

  const link = db.prepare(
    'SELECT user_id FROM brix_linked_pubkeys WHERE nostr_pubkey = ?'
  ).get(pubkey);
  if (link) {
    const u = db.prepare(
      'SELECT id FROM brix_users WHERE id = ? AND verified = 1'
    ).get(link.user_id);
    if (u) return u;
  }
  return null;
}

/**
 * Fase 4: link an extra pubkey to a user as a recovery safety net.
 * Refuses to link a pubkey that is ALREADY another account's primary
 * (prevents cross-account hijacking of pending payments).
 * Idempotent thanks to INSERT OR IGNORE + UNIQUE(nostr_pubkey).
 */
function safeLinkPubkey(db, userId, pubkey) {
  if (!pubkey || !/^[0-9a-f]{64}$/.test(pubkey)) return;
  const otherPrimary = db.prepare(
    'SELECT id FROM brix_users WHERE nostr_pubkey = ? AND id != ?'
  ).get(pubkey, userId);
  if (otherPrimary) return; // belongs to someone else — never link
  db.prepare(
    'INSERT OR IGNORE INTO brix_linked_pubkeys (id, user_id, nostr_pubkey) VALUES (?, ?, ?)'
  ).run(crypto.randomUUID(), userId, pubkey);
}

/**
 * GET /brix/check-username/:username
 * Check if a username is available
 */
router.get('/check-username/:username', (req, res) => {
  const username = req.params.username.toLowerCase().trim();

  if (!/^[a-z0-9_]{3,20}$/.test(username)) {
    return res.json({ available: false, error: 'Use 3-20 caracteres: letras, números e _' });
  }

  const db = getDb();
  const existing = db.prepare('SELECT id, verified FROM brix_users WHERE username = ?').get(username);

  // Block if username is already taken (verified blocks always, unverified blocks only if recent)
  if (existing) {
    if (existing.verified) {
      return res.json({ available: false, username });
    }
    // Unverified entries older than 1 hour are considered stale and can be reclaimed
    const stale = db.prepare("SELECT id FROM brix_users WHERE id = ? AND created_at < datetime('now', '-1 hour')").get(existing.id);
    if (!stale) {
      return res.json({ available: false, username });
    }
  }

  res.json({ available: true, username });
});

/**
 * POST /brix/register
 * Body: { username, phone?, email?, nostr_pubkey? }
 * At least one of phone/email required for verification
 */
router.post('/register', registerLimiter, async (req, res) => {
  const { username, phone, email, nostr_pubkey: bodyPubkey } = req.body;

  if (!username || typeof username !== 'string' || username.length > 30) {
    return res.status(400).json({ error: 'Username obrigatório' });
  }
  if (!phone && !email) {
    return res.status(400).json({ error: 'Informe pelo menos um: celular ou email' });
  }
  // v572: bound phone/email to prevent oversized inputs being stored/encrypted.
  if (phone !== undefined && (typeof phone !== 'string' || phone.length > 32)) {
    return res.status(400).json({ error: 'Celular inválido' });
  }
  if (email !== undefined && (typeof email !== 'string' || email.length > 254)) {
    return res.status(400).json({ error: 'Email inválido' });
  }
  if (bodyPubkey !== undefined && (typeof bodyPubkey !== 'string' || !/^[0-9a-f]{64}$/.test(bodyPubkey))) {
    return res.status(400).json({ error: 'nostr_pubkey inválido' });
  }

  const cleanUsername = username.toLowerCase().trim();
  if (!/^[a-z0-9_]{3,20}$/.test(cleanUsername)) {
    return res.status(400).json({ error: 'Username: 3-20 caracteres, apenas letras, números e _' });
  }

  const nostr_pubkey = bodyPubkey || req.headers['x-nostr-pubkey'] || `web_${crypto.randomBytes(16).toString('hex')}`;

  // Auditoria 07/nov (ALTO-02): pubkey nostr é PÚBLICA — sem prova de posse,
  // qualquer um registrava username apontando pra chave de terceiro
  // (squatting/phishing). Agora: pubkey real exige NIP-98 assinado pela
  // MESMA chave. Rollout: REGISTER_PROOF_REQUIRED=1 depois do app novo
  // dominar o campo (o app passou a assinar o register na v749).
  if (!String(nostr_pubkey).startsWith('web_')) {
    const proved = req.verifiedPubkey === nostr_pubkey;
    if (!proved) {
      if (process.env.REGISTER_PROOF_REQUIRED === '1') {
        console.warn(`[BRIX] register rejeitado: pubkey sem prova de posse (${String(nostr_pubkey).substring(0, 8)})`);
        return res.status(403).json({ error: 'Prova de posse da chave obrigatória. Atualize o app.' });
      }
      console.warn(`[BRIX] register transitional: pubkey sem NIP-98 (cliente velho) — aceito enquanto REGISTER_PROOF_REQUIRED != 1`);
    }
  }

  const db = getDb();
  // Normalize phone: strip non-digits and auto-fix Brazilian mobile numbers
  const rawPhone = phone ? phone.replace(/\D/g, '') : null;
  const cleanPhone = rawPhone ? normalizeBrazilianPhone(rawPhone).replace(/\D/g, '') : null;
  const cleanEmail = email ? email.trim().toLowerCase() : null;

  // Check if username is already taken
  const existingUsername = db.prepare('SELECT id, verified, nostr_pubkey, email, phone FROM brix_users WHERE username = ?').get(cleanUsername);
  if (existingUsername && existingUsername.verified) {
    // Web-created accounts can only be claimed via POST /claim-web-accounts (requires NIP-98 auth + email verification)
    // NEVER allow claiming here — no email ownership proof at registration time
    return res.status(409).json({ error: 'Este username já está em uso' });
  }

  // Check if email is already used by ANY user (verified or not) with a DIFFERENT username
  if (cleanEmail) {
    const existingEmail = db.prepare('SELECT id, username, verified FROM brix_users WHERE email_hash = ? AND username != ?').get(hmacHash(cleanEmail), cleanUsername);
    if (existingEmail) {
      if (existingEmail.verified) {
        return res.status(409).json({ error: 'Este email já está vinculado a outro username' });
      }
      // Clean up stale unverified entry with different username but same email
      db.prepare('DELETE FROM brix_verifications WHERE user_id = ?').run(existingEmail.id);
      db.prepare('DELETE FROM brix_users WHERE id = ?').run(existingEmail.id);
    }
  }

  // Check if phone is already used by ANY user (verified or not) with a DIFFERENT username
  if (cleanPhone) {
    const existingPhone = db.prepare('SELECT id, username, verified FROM brix_users WHERE phone_hash = ? AND username != ?').get(hmacHash(cleanPhone), cleanUsername);
    if (existingPhone) {
      if (existingPhone.verified) {
        return res.status(409).json({ error: 'Este celular já está vinculado a outro username' });
      }
      // Clean up stale unverified entry with different username but same phone
      db.prepare('DELETE FROM brix_verifications WHERE user_id = ?').run(existingPhone.id);
      db.prepare('DELETE FROM brix_users WHERE id = ?').run(existingPhone.id);
    }
  }

  const hasSmtp = !!process.env.SMTP_USER;
  const hasSms = !!process.env.TWILIO_ACCOUNT_SID;
  const domain = process.env.BRIX_DOMAIN || 'brix.app';

  // If unverified entry exists with same username, update it instead of delete+recreate
  if (existingUsername && !existingUsername.verified) {
    const userId = existingUsername.id;
    db.prepare(`
      UPDATE brix_users SET phone = ?, phone_hash = ?, email = ?, email_hash = ?, nostr_pubkey = ?, updated_at = datetime('now')
      WHERE id = ?
    `).run(encrypt(cleanPhone), hmacHash(cleanPhone), encrypt(cleanEmail), hmacHash(cleanEmail), nostr_pubkey, userId);

    // Invalidate old verification codes
    db.prepare("UPDATE brix_verifications SET used = 1 WHERE user_id = ? AND used = 0").run(userId);

    const verifyVia = cleanPhone ? 'sms' : 'email';
    const destination = cleanPhone || cleanEmail;

    // For SMS: Twilio Verify generates & sends the code
    // For email: we generate code and send via SMTP
    if (verifyVia === 'sms' && hasSms) {
      let sent = false;
      try { sent = await sendSmsVerification(cleanPhone); } catch (err) {
        console.error(`[BRIX] Erro ao enviar SMS: ${err.message}`);
      }
      return res.json({
        success: true, verified: false,
        message: sent ? 'Código enviado por SMS' : 'Erro ao enviar SMS',
        user_id: userId, username: cleanUsername, verify_via: 'sms',
      });
    }

    const code = String(crypto.randomInt(100000, 999999));
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    const verificationId = crypto.randomUUID();
    // v565: store HMAC-hashed code; column 'code' kept empty for new rows
    db.prepare(`
      INSERT INTO brix_verifications (id, user_id, code, code_hash, type, destination, expires_at)
      VALUES (?, ?, '', ?, ?, ?, ?)
    `).run(verificationId, userId, hmacHash(code), verifyVia, encrypt(destination), expiresAt);
    console.log(`[BRIX] Código de verificação (re-registro) enviado para ${cleanUsername} via ${verifyVia}`);

    let sent = false;
    if (verifyVia === 'email' && cleanEmail && hasSmtp) {
      try { sent = await sendVerificationCode(cleanEmail, code); } catch (err) {
        console.error(`[BRIX] Erro ao enviar email: ${err.message}`);
      }
    }

    const canSend = hasSmtp;
    return res.json({
      success: true, verified: false,
      message: sent ? 'Código enviado para seu email' : (canSend ? 'Erro ao enviar email' : 'Use o código de verificação'),
      user_id: userId, username: cleanUsername, verify_via: verifyVia,
    });
  }

  // New registration
  const userId = crypto.randomUUID();
  db.prepare(`
    INSERT INTO brix_users (id, username, phone, phone_hash, email, email_hash, nostr_pubkey)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(userId, cleanUsername, encrypt(cleanPhone), hmacHash(cleanPhone), encrypt(cleanEmail), hmacHash(cleanEmail), nostr_pubkey);

  const verifyVia = cleanPhone ? 'sms' : 'email';
  const destination = cleanPhone || cleanEmail;

  // For SMS: Twilio Verify generates & sends the code
  if (verifyVia === 'sms' && hasSms) {
    let sent = false;
    try {
      sent = await sendSmsVerification(cleanPhone);
    } catch (err) {
      console.error(`[BRIX] Erro ao enviar SMS: ${err.message}`);
    }
    return res.json({
      success: true, verified: false,
      message: sent ? 'Código enviado por SMS' : 'Erro ao enviar SMS',
      user_id: userId, username: cleanUsername, verify_via: 'sms',
    });
  }

  // For email: we generate code and send via SMTP
  const code = String(crypto.randomInt(100000, 999999));
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  const verificationId = crypto.randomUUID();

  // v565: store HMAC-hashed code; plaintext only used to send via email/SMTP
  db.prepare(`
    INSERT INTO brix_verifications (id, user_id, code, code_hash, type, destination, expires_at)
    VALUES (?, ?, '', ?, ?, ?, ?)
  `).run(verificationId, userId, hmacHash(code), verifyVia, encrypt(destination), expiresAt);

  console.log(`[BRIX] Código de verificação enviado para ${cleanUsername} via ${verifyVia}`);

  let sent = false;
  if (cleanEmail && hasSmtp) {
    try {
      sent = await sendVerificationCode(cleanEmail, code);
    } catch (err) {
      console.error(`[BRIX] Erro ao enviar email: ${err.message}`);
    }
  }

  const canSend = hasSmtp;
  if (!canSend) {
    console.log(`[BRIX] Sem SMTP — código gerado para ${cleanUsername}@${domain} (verifique logs locais)`);
  }

  res.json({
    success: true, verified: false,
    message: sent ? 'Código enviado para seu email' : (canSend ? 'Erro ao enviar email' : 'Use o código de verificação'),
    user_id: userId, username: cleanUsername, verify_via: verifyVia,
  });
});

/**
 * POST /brix/verify
 * Body: { user_id, code }
 */
router.post('/verify', async (req, res) => {
  const { user_id, code } = req.body;

  if (!user_id || !code) {
    return res.status(400).json({ error: 'Campos obrigatórios: user_id, code' });
  }

  const db = getDb();
  const user = db.prepare('SELECT * FROM brix_users WHERE id = ?').get(user_id);
  if (!user) {
    // v566: generic error to avoid user_id enumeration
    return res.status(400).json({ error: 'Código inválido ou expirado' });
  }

  // If user registered with phone, verify via Twilio Verify API
  const userPhone = decrypt(user.phone);
  if (userPhone && !!process.env.TWILIO_ACCOUNT_SID) {
    const valid = await checkSmsVerification(userPhone, code);
    if (!valid) {
      return res.status(400).json({ error: 'Código inválido ou expirado' });
    }
    db.prepare("UPDATE brix_users SET verified = 1, updated_at = datetime('now') WHERE id = ?").run(user_id);
  } else {
    // Email verification: lookup latest UNUSED unexpired row, then verify hash
    const verification = db.prepare(`
      SELECT * FROM brix_verifications
      WHERE user_id = ? AND used = 0 AND expires_at > datetime('now')
      ORDER BY created_at DESC LIMIT 1
    `).get(user_id);

    if (!verification) {
      return res.status(400).json({ error: 'Código inválido ou expirado' });
    }

    // Lock after 5 failed attempts (defense vs brute force in 10-min window)
    if ((verification.failed_attempts || 0) >= 5) {
      db.prepare('UPDATE brix_verifications SET used = 1 WHERE id = ?').run(verification.id);
      return res.status(400).json({ error: 'Código inválido ou expirado' });
    }

    // Constant-time compare. Prefer code_hash; fall back to legacy plaintext column
    // for rows created before v565 migration that we couldn't backfill.
    let ok = false;
    try {
      const inputHash = hmacHash(String(code));
      if (verification.code_hash) {
        const a = Buffer.from(verification.code_hash, 'hex');
        const b = Buffer.from(inputHash, 'hex');
        ok = a.length === b.length && crypto.timingSafeEqual(a, b);
      } else if (verification.code) {
        // Legacy row: compare plaintext in constant time
        const a = Buffer.from(verification.code);
        const b = Buffer.from(String(code));
        ok = a.length === b.length && crypto.timingSafeEqual(a, b);
      }
    } catch (_) { ok = false; }

    if (!ok) {
      db.prepare('UPDATE brix_verifications SET failed_attempts = COALESCE(failed_attempts,0) + 1 WHERE id = ?').run(verification.id);
      return res.status(400).json({ error: 'Código inválido ou expirado' });
    }

    const tx = db.transaction(() => {
      db.prepare('UPDATE brix_verifications SET used = 1 WHERE id = ?').run(verification.id);
      db.prepare("UPDATE brix_users SET verified = 1, updated_at = datetime('now') WHERE id = ?").run(user_id);
    });
    tx();
  }

  const domain = process.env.BRIX_DOMAIN || 'brix.app';
  console.log(`[BRIX] Endereço ativado: ${user.username}@${domain}`);

  res.json({
    success: true,
    brix_address: `${user.username}@${domain}`,
    username: user.username,
    message: 'BRIX ativado com sucesso!',
  });
});

/**
 * POST /brix/resend
 * Body: { user_id }
 */
router.post('/resend', resendLimiter, async (req, res) => {
  const { user_id } = req.body;

  if (!user_id) {
    return res.status(400).json({ error: 'user_id obrigatório' });
  }

  const db = getDb();
  const user = db.prepare('SELECT * FROM brix_users WHERE id = ? AND verified = 0').get(user_id);
  if (!user) {
    // v566: generic success to avoid enumeration of user_id / verification state
    return res.json({ success: true, verified: false, message: 'Se necessário, um novo código será enviado.' });
  }

  const resendPhone = decrypt(user.phone);
  const resendEmail = decrypt(user.email);
  const verifyVia = resendPhone ? 'sms' : 'email';
  const destination = resendPhone || resendEmail;
  const hasSmtp = !!process.env.SMTP_USER;
  const hasSms = !!process.env.TWILIO_ACCOUNT_SID;

  // vSEC: cap de códigos por usuário/dia. Sem isso, um atacante com rotação
  // de IP (furando o rate limit por IP) podia pedir milhares de resends —
  // cada código novo = 5 tentativas frescas contra um espaço de 1M (6 dígitos).
  // Com cap de 10 códigos/dia: máx. 50 tentativas/dia ≈ 0,005% de chance.
  // Retorna sucesso genérico (anti-enumeration) mas NÃO gera código novo.
  const codesLast24h = db.prepare(`
    SELECT COUNT(*) AS c FROM brix_verifications
    WHERE user_id = ? AND created_at > datetime('now', '-1 day')
  `).get(user_id);
  if ((codesLast24h?.c || 0) >= 10) {
    console.warn(`[BRIX] resend cap atingido p/ user ${user_id.slice(0, 8)} (10 códigos/24h)`);
    return res.json({ success: true, verified: false, message: 'Se necessário, um novo código será enviado.' });
  }

  // For SMS: Twilio Verify sends a new code
  if (verifyVia === 'sms' && hasSms) {
    let sent = false;
    try {
      sent = await sendSmsVerification(resendPhone);
    } catch (err) {
      console.error(`[BRIX] Erro ao reenviar SMS: ${err.message}`);
    }
    return res.json({
      success: true, verified: false,
      message: sent ? 'Novo código enviado por SMS' : 'Erro ao reenviar SMS',
    });
  }

  // For email: generate code and send via SMTP
  db.prepare("UPDATE brix_verifications SET used = 1 WHERE user_id = ? AND used = 0").run(user_id);
  const code = String(crypto.randomInt(100000, 999999));
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  const verificationId = crypto.randomUUID();

  // v565: store HMAC-hashed code
  db.prepare(`
    INSERT INTO brix_verifications (id, user_id, code, code_hash, type, destination, expires_at)
    VALUES (?, ?, '', ?, ?, ?, ?)
  `).run(verificationId, user_id, hmacHash(code), verifyVia, encrypt(destination), expiresAt);
  console.log(`[BRIX] Novo código enviado para user ${user_id.slice(0,8)} via ${verifyVia}`);

  let sent = false;
  if (resendEmail && hasSmtp) {
    try {
      sent = await sendVerificationCode(resendEmail, code);
    } catch (err) {
      console.error(`[BRIX] Erro ao reenviar email: ${err.message}`);
    }
  }

  const canSend = hasSmtp;
  res.json({
    success: true, verified: false,
    message: sent ? 'Novo código enviado para seu email' : (canSend ? 'Erro ao reenviar' : 'Use o código de verificação'),
  });
});

/**
 * GET /brix/pending-payments
 * Requires NIP-98 authentication
 */
router.get('/pending-payments', (req, res) => {
  console.log(`[BRIX] GET /pending-payments verifiedPubkey=${req.verifiedPubkey ? req.verifiedPubkey.substring(0,8)+'...' : 'NULL'} x-nostr-pubkey=${(req.headers['x-nostr-pubkey'] || 'none').substring(0,8)}`);
  if (!req.verifiedPubkey) {
    return res.status(401).json({ error: 'NIP-98 authentication required' });
  }
  const nostr_pubkey = req.verifiedPubkey;

  const db = getDb();
  const user = findVerifiedUserByPubkey(db, nostr_pubkey);
  if (!user) {
    return res.status(404).json({ error: 'Usuário não encontrado' });
  }

  const payments = db.prepare(`
    SELECT id, amount_sats, fee_sats, net_amount_sats, sender_note, created_at
    FROM brix_pending_payments
    WHERE user_id = ? AND status = 'received'
    ORDER BY created_at DESC
  `).all(user.id);

  // Return net_amount_sats as the claim amount (what recipient gets)
  const result = payments.map(p => ({
    id: p.id,
    amount_sats: p.net_amount_sats || p.amount_sats,
    gross_amount_sats: p.amount_sats,
    fee_sats: p.fee_sats || 0,
    sender_note: p.sender_note,
    created_at: p.created_at,
  }));

  res.json({ payments: result });
});

/**
 * Extract amount in sats from a BOLT11 invoice string.
 * Returns null if amount cannot be determined.
 */
function decodeBolt11AmountSats(bolt11) {
  if (!bolt11 || typeof bolt11 !== 'string') return null;
  const lower = bolt11.toLowerCase();
  // BOLT11 format: ln<network><amount><multiplier>1<data>
  // networks: bc (mainnet), tb (testnet), bcrt (regtest)
  const match = lower.match(/^ln(?:bc|tb|bcrt)(\d+)([munp]?)1/);
  if (!match) return null; // no amount encoded (0-amount invoice)
  const num = parseInt(match[1], 10);
  const multiplier = match[2];
  // Amounts are in BTC by default
  const btcAmount = {
    '':  num,           // BTC
    'm': num * 1e-3,    // milli-BTC
    'u': num * 1e-6,    // micro-BTC
    'n': num * 1e-9,    // nano-BTC
    'p': num * 1e-12,   // pico-BTC
  }[multiplier];
  if (btcAmount == null) return null;
  return Math.round(btcAmount * 1e8); // convert to sats
}

/**
 * GET /brix/claim-nonce/:paymentId  (auditoria 07/nov — CRIT-03 fase 2)
 * Gera o nonce que vincula a invoice do claim a ESTE pagamento e ESTE dono.
 * O app chama antes de criar a invoice e embute `#<nonce>` na descrição.
 */
router.get('/claim-nonce/:paymentId', (req, res) => {
  if (!req.verifiedPubkey) {
    return res.status(401).json({ error: 'NIP-98 authentication required' });
  }
  const db = getDb();
  const user = findVerifiedUserByPubkey(db, req.verifiedPubkey);
  if (!user) return res.status(404).json({ error: 'Usuário não encontrado' });

  const row = db.prepare(
    "SELECT id FROM brix_pending_payments WHERE id = ? AND user_id = ? AND status = 'received'"
  ).get(req.params.paymentId, user.id);
  if (!row) return res.status(404).json({ error: 'Pagamento não encontrado' });

  const nonce = crypto.randomBytes(4).toString('hex'); // 8 chars
  db.prepare('UPDATE brix_pending_payments SET claim_nonce = ? WHERE id = ?').run(nonce, row.id);
  res.json({ ok: true, nonce });
});

/**
 * POST /brix/claim
 * Body: { payment_id, invoice }
 * Requires NIP-98 authentication
 */
router.post('/claim', async (req, res) => {
  const { payment_id, invoice } = req.body;

  if (!req.verifiedPubkey) {
    return res.status(401).json({ error: 'NIP-98 authentication required' });
  }
  const nostr_pubkey = req.verifiedPubkey;

  if (!payment_id || !invoice) {
    return res.status(400).json({ error: 'Campos obrigatórios: payment_id, invoice' });
  }

  // Auditoria 07/nov (MED-01): cap de tamanho — bolt11 real fica em 300-600
  // chars; 5000 cobre invoices com rotas enormes e mata abuso de campo gigante.
  if (typeof invoice !== 'string' || invoice.length > 5000) {
    return res.status(400).json({ error: 'Invoice inválida (tamanho)' });
  }

  // Validate bolt11 format
  if (!/^ln(bc|tb|bcrt)/i.test(invoice)) {
    return res.status(400).json({ error: 'Invoice inválida' });
  }

  // Auditoria 07/nov (MED-04): em produção SÓ mainnet (lnbc). A Spark SDK
  // rejeitaria testnet mais abaixo, mas falhar cedo é mais claro e evita
  // divergência de validação de valor entre o regex e o SDK.
  if (process.env.NODE_ENV === 'production' && !invoice.toLowerCase().startsWith('lnbc')) {
    return res.status(400).json({ error: 'Invoice inválida (rede incorreta)' });
  }

  // Auditoria 07/nov (CRIT-03 fase 1): LOG DE AUDITORIA de cada claim —
  // quem, qual pagamento, hash da invoice. A fase 2 (invoice vinculada por
  // nonce/description hash) vem numa release coordenada com o app.
  const invHash = crypto.createHash('sha256').update(String(invoice)).digest('hex').slice(0, 16);
  console.log(`[CLAIM-AUDIT] user=${nostr_pubkey.substring(0, 8)} payment=${String(payment_id).substring(0, 8)} invoiceHash=${invHash} ip=${req.ip}`);

  const db = getDb();
  const user = findVerifiedUserByPubkey(db, nostr_pubkey);
  if (!user) {
    return res.status(404).json({ error: 'Usuário não encontrado' });
  }

  // Atomic status transition: only claim if still 'received'
  // vSEC: também salvar o invoice do destinatário — se o claim falhar, o retry
  // automático (payment-forward) pode re-tentar sem pedir ao usuário de novo.
  const updated = db.prepare(
    "UPDATE brix_pending_payments SET status = 'claiming', recipient_invoice = ? WHERE id = ? AND user_id = ? AND status = 'received'"
  ).run(invoice, payment_id, user.id);

  if (updated.changes === 0) {
    return res.status(409).json({ error: 'Pagamento não encontrado ou já sendo resgatado' });
  }

  // Load payment details after securing the lock
  const payment = db.prepare('SELECT * FROM brix_pending_payments WHERE id = ?').get(payment_id);
  const amountToPay = payment.net_amount_sats || payment.amount_sats;

  // Auditoria 07/nov (CRIT-03 fase 2): invoice VINCULADA por nonce. O app
  // pede um nonce (GET /brix/claim-nonce/:paymentId) e gera a invoice com a
  // descrição contendo `#<nonce>` — prova de que a invoice foi criada pelo
  // dono AGORA, pra ESTE pagamento (chave roubada sozinha não drena mais:
  // sem o nonce fresco do endpoint autenticado, a invoice não cola).
  // Rollout: CLAIM_NONCE_REQUIRED=1 só depois do app novo dominar o campo.
  try {
    const decoded = bolt11.decode(String(invoice));
    const descTag = (decoded.tags || []).find(t => t.tagName === 'description');
    const desc = descTag ? String(descTag.data || '') : '';
    const nonce = payment.claim_nonce;
    if (nonce) {
      const ok = desc.includes('#' + nonce);
      if (process.env.CLAIM_NONCE_REQUIRED === '1' && !ok) {
        db.prepare("UPDATE brix_pending_payments SET status = 'received' WHERE id = ?").run(payment_id);
        console.warn(`[BRIX] ✗ Claim rejeitado: invoice sem nonce (#${nonce}) — possível invoice de terceiro`);
        return res.status(400).json({ error: 'Invoice não vinculada a este pagamento. Atualize o app.' });
      }
      if (!ok) console.warn(`[BRIX] claim transitional: invoice sem nonce (app velho) — aceito enquanto CLAIM_NONCE_REQUIRED != 1`);
    }
  } catch (e) {
    // decode falhou: em modo estrito não dá pra validar o vínculo → rejeita
    if (process.env.CLAIM_NONCE_REQUIRED === '1' && payment.claim_nonce) {
      db.prepare("UPDATE brix_pending_payments SET status = 'received' WHERE id = ?").run(payment_id);
      return res.status(400).json({ error: 'Invoice ilegível' });
    }
  }

  // Validate invoice amount matches expected amount
  const invoiceAmountSats = decodeBolt11AmountSats(invoice);
  if (invoiceAmountSats == null) {
    db.prepare("UPDATE brix_pending_payments SET status = 'received' WHERE id = ?").run(payment_id);
    console.warn(`[BRIX] ✗ Claim rejected: 0-amount or unreadable invoice`);
    return res.status(400).json({ error: 'Invoice deve ter valor definido' });
  }
  if (invoiceAmountSats !== amountToPay) {
    db.prepare("UPDATE brix_pending_payments SET status = 'received' WHERE id = ?").run(payment_id);
    console.warn(`[BRIX] ✗ Claim rejected: invoice amount ${invoiceAmountSats} != expected ${amountToPay} sats`);
    return res.status(400).json({ error: 'Valor da invoice não corresponde ao pagamento' });
  }

  // vNF (21/11): sem tesouraria p/ valor + reserva, NÃO tentar pagar — o erro
  // Spark estacionava o dinheiro e queimava o retry transitório (caso
  // 3c7c6467: 50.142 sats parados ~10h). Estaciona em needs_funding + alerta;
  // o forwarder (payment-forward 7b) paga sozinho quando o saldo cobrir — o
  // recipient_invoice já está gravado no flip atômico acima.
  try {
    const { FORWARD_MIN_RESERVE_SATS } = require('../services/payment-forward');
    const { sendAdminAlertPush } = require('../services/push');
    const bal = await wallet.getWalletBalance();
    const balance = bal?.balance_sats ?? 0;
    if (balance < amountToPay + FORWARD_MIN_RESERVE_SATS) {
      const parkedNow = db.prepare("UPDATE brix_pending_payments SET status = 'needs_funding' WHERE id = ? AND status = 'claiming'").run(payment_id);
      if (parkedNow.changes === 1) {
        sendAdminAlertPush(
          'Bro: servidor precisa de tesouraria',
          `Repasse de ${amountToPay} sats estacionado (needs_funding, saldo ${balance}). Reforce a carteira do servidor que ele sai sozinho.`
        ).catch(() => {});
        console.error(`[BRIX] 💤 needs_funding no claim ${payment_id.substring(0, 8)}: saldo ${balance} < ${amountToPay}+${FORWARD_MIN_RESERVE_SATS}`);
      }
      return res.status(503).json({ error: 'Resgate em fila — concluído automaticamente em instantes. Nenhuma ação necessária.' });
    }
  } catch (_) { /* leitura de saldo falhou → segue o fluxo normal (tenta pagar) */ }

  try {
    // Actually pay the recipient's invoice from server Spark wallet
    console.log(`[BRIX] Claiming ${amountToPay} sats for user ${user.id.substring(0, 8)} — paying invoice...`);
    const result = await wallet.payInvoice(invoice);
    const forwardHash = result.paymentHash;

    db.prepare(`
      UPDATE brix_pending_payments
      SET status = 'forwarded', forwarded_at = datetime('now'), forward_hash = ?
      WHERE id = ?
    `).run(forwardHash, payment_id);

    console.log(`[BRIX] ✓ Claim complete: ${amountToPay} sats forwarded (hash=${forwardHash.substring(0, 16)})`);

    res.json({
      success: true,
      amount_sats: amountToPay,
      forward_hash: forwardHash,
    });
  } catch (err) {
    // Don't revert to 'received' — payment may have been sent.
    // vNF: insufficient funds NÃO é falha transitória — needs_funding (o
    // forwarder completa quando houver tesouraria; retry não é queimado).
    const insufficient = /insufficient funds/i.test(err.message || '');
    db.prepare("UPDATE brix_pending_payments SET status = ?, forward_hash = ? WHERE id = ?")
      .run(insufficient ? 'needs_funding' : 'claim_failed', err.message?.substring(0, 200) || 'unknown', payment_id);
    if (insufficient) {
      const { sendAdminAlertPush } = require('../services/push');
      sendAdminAlertPush(
        'Bro: servidor precisa de tesouraria',
        `Repasse de ${amountToPay} sats falhou por saldo (needs_funding). Reforce a carteira do servidor que ele sai sozinho.`
      ).catch(() => {});
    }
    console.error(`[BRIX] ✗ Claim failed for ${payment_id.substring(0, 8)}: ${err.message}`);
    res.status(500).json({ error: insufficient ? 'Resgate em fila — concluído automaticamente em instantes. Nenhuma ação necessária.' : 'Falha ao resgatar pagamento' });
  }
});

/**
 * POST /brix/link-pubkey
 * Body: { username, nostr_pubkey }
 * Links a verified BRIX to a real nostr pubkey (replaces web_ placeholder)
 */
router.post('/link-pubkey', (req, res) => {
  const { username, nostr_pubkey } = req.body;
  if (!req.verifiedPubkey) {
    return res.status(401).json({ error: 'NIP-98 authentication required' });
  }
  const currentPubkey = req.verifiedPubkey;

  if (!username || !nostr_pubkey) {
    return res.status(400).json({ error: 'username e nostr_pubkey obrigatórios' });
  }

  if (!nostr_pubkey.match(/^[0-9a-f]{64}$/) && !nostr_pubkey.startsWith('npub1')) {
    return res.status(400).json({ error: 'nostr_pubkey inválido' });
  }

  const db = getDb();
  const cleanUsername = username.toLowerCase().trim();
  const user = db.prepare('SELECT id, nostr_pubkey FROM brix_users WHERE username = ? AND verified = 1').get(cleanUsername);

  if (!user) {
    return res.status(404).json({ error: 'BRIX não encontrado ou não verificado' });
  }

  // Only allow linking if the authenticated pubkey matches the current one.
  // Web-created accounts MUST be claimed via /claim-web-accounts (requires email verification).
  if (user.nostr_pubkey.startsWith('web_')) {
    return res.status(403).json({ error: 'Contas web devem ser vinculadas via claim-web-accounts com verificação de email' });
  } else if (currentPubkey && currentPubkey === user.nostr_pubkey) {
    // Authenticated owner — allow re-link
  } else {
    return res.status(403).json({ error: 'Não autorizado a vincular esta chave' });
  }

  // Allow same pubkey for multiple usernames when caller is the owner
  const existingPubkey = db.prepare('SELECT username FROM brix_users WHERE nostr_pubkey = ? AND verified = 1 AND username != ?').get(nostr_pubkey, cleanUsername);
  if (existingPubkey && currentPubkey !== nostr_pubkey) {
    return res.status(409).json({ error: `Esta chave já está vinculada ao username "${existingPubkey.username}"` });
  }

  db.prepare("UPDATE brix_users SET nostr_pubkey = ?, updated_at = datetime('now') WHERE id = ?").run(nostr_pubkey, user.id);

  // Fase 4: record BOTH the old and the new pubkey as linked recovery keys so a
  // device migration is lossless — the owner can still access this account from
  // either key even though only one is the primary. Owner is already NIP-98
  // authenticated here, so this is safe.
  try {
    safeLinkPubkey(db, user.id, user.nostr_pubkey); // previous primary
    safeLinkPubkey(db, user.id, nostr_pubkey);       // new primary
  } catch (e) {
    console.warn(`[BRIX] linked-pubkey record skipped: ${e.message}`);
  }

  const domain = process.env.BRIX_DOMAIN || 'brix.app';
  console.log(`[BRIX] Pubkey vinculada: ${cleanUsername}@${domain} -> ${nostr_pubkey.substring(0, 16)}...`);

  res.json({
    success: true,
    username: cleanUsername,
    brix_address: `${cleanUsername}@${domain}`,
    message: 'Chave nostr vinculada ao BRIX com sucesso',
  });
});

/**
 * POST /brix/claim-web-request
 * Body: { username }
 * Requires NIP-98 auth.
 * Sends an email verification code to the email on file for a web-created
 * BRIX account so the authenticated nostr user can prove ownership and
 * claim the account in the app (keeping the original username).
 *
 * v574: closes the deadlock where web-created accounts were unclaimable
 * (register rejected the duplicate email, link-pubkey blocked web_ accounts,
 * and claim-web-accounts needed a pre-existing verified email account).
 */
router.post('/claim-web-request', claimWebLimiter, async (req, res) => {
  if (!req.verifiedPubkey) {
    return res.status(401).json({ error: 'NIP-98 authentication required' });
  }
  const { username } = req.body;
  if (!username) {
    return res.status(400).json({ error: 'username obrigatório' });
  }

  const db = getDb();
  const cleanUsername = String(username).toLowerCase().trim();
  const user = db.prepare('SELECT id, nostr_pubkey, email FROM brix_users WHERE username = ? AND verified = 1').get(cleanUsername);

  // Generic response to avoid username/account enumeration.
  const generic = { success: true, verified: false, message: 'Se a conta existir, um código foi enviado para o email cadastrado.' };

  // Only web-created accounts (web_ placeholder) can be claimed this way.
  if (!user || !user.nostr_pubkey.startsWith('web_')) {
    return res.json(generic);
  }

  const email = decrypt(user.email);
  if (!email) {
    return res.json(generic);
  }

  const hasSmtp = !!process.env.SMTP_USER;

  // Invalidate previous unused codes for this account
  db.prepare("UPDATE brix_verifications SET used = 1 WHERE user_id = ? AND used = 0").run(user.id);

  const code = String(crypto.randomInt(100000, 999999));
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  const verificationId = crypto.randomUUID();
  db.prepare(`
    INSERT INTO brix_verifications (id, user_id, code, code_hash, type, destination, expires_at)
    VALUES (?, ?, '', ?, 'email', ?, ?)
  `).run(verificationId, user.id, hmacHash(code), encrypt(email), expiresAt);

  if (hasSmtp) {
    try {
      await sendVerificationCode(email, code);
    } catch (err) {
      console.error(`[BRIX] Erro ao enviar email de claim: ${err.message}`);
    }
  }
  console.log(`[BRIX] Claim web solicitado para ${cleanUsername} (código enviado ao email cadastrado)`);

  return res.json(generic);
});

/**
 * POST /brix/claim-web-verify
 * Body: { username, code }
 * Requires NIP-98 auth.
 * Verifies the email code sent by /claim-web-request and links the web
 * account to the authenticated nostr pubkey, keeping the username.
 */
router.post('/claim-web-verify', async (req, res) => {
  if (!req.verifiedPubkey) {
    return res.status(401).json({ error: 'NIP-98 authentication required' });
  }
  const callerPubkey = req.verifiedPubkey;
  const { username, code } = req.body;
  if (!username || !code) {
    return res.status(400).json({ error: 'username e code obrigatórios' });
  }

  const db = getDb();
  const cleanUsername = String(username).toLowerCase().trim();
  const user = db.prepare('SELECT id, nostr_pubkey FROM brix_users WHERE username = ? AND verified = 1').get(cleanUsername);
  if (!user || !user.nostr_pubkey.startsWith('web_')) {
    return res.status(400).json({ error: 'Código inválido ou expirado' });
  }

  // Email verification: lookup latest UNUSED unexpired row, then verify hash
  const verification = db.prepare(`
    SELECT * FROM brix_verifications
    WHERE user_id = ? AND used = 0 AND expires_at > datetime('now')
    ORDER BY created_at DESC LIMIT 1
  `).get(user.id);

  if (!verification) {
    return res.status(400).json({ error: 'Código inválido ou expirado' });
  }

  // Lock after 5 failed attempts (defense vs brute force in 10-min window)
  if ((verification.failed_attempts || 0) >= 5) {
    db.prepare('UPDATE brix_verifications SET used = 1 WHERE id = ?').run(verification.id);
    return res.status(400).json({ error: 'Código inválido ou expirado' });
  }

  // Constant-time compare. Prefer code_hash; fall back to legacy plaintext column.
  let ok = false;
  try {
    const inputHash = hmacHash(String(code));
    if (verification.code_hash) {
      const a = Buffer.from(verification.code_hash, 'hex');
      const b = Buffer.from(inputHash, 'hex');
      ok = a.length === b.length && crypto.timingSafeEqual(a, b);
    } else if (verification.code) {
      const a = Buffer.from(verification.code);
      const b = Buffer.from(String(code));
      ok = a.length === b.length && crypto.timingSafeEqual(a, b);
    }
  } catch (_) { ok = false; }

  if (!ok) {
    db.prepare('UPDATE brix_verifications SET failed_attempts = COALESCE(failed_attempts,0) + 1 WHERE id = ?').run(verification.id);
    return res.status(400).json({ error: 'Código inválido ou expirado' });
  }

  const tx = db.transaction(() => {
    db.prepare('UPDATE brix_verifications SET used = 1 WHERE id = ?').run(verification.id);
    db.prepare("UPDATE brix_users SET nostr_pubkey = ?, updated_at = datetime('now') WHERE id = ?").run(callerPubkey, user.id);
  });
  tx();

  const domain = process.env.BRIX_DOMAIN || 'brix.app';
  console.log(`[BRIX] Conta web reivindicada: ${cleanUsername}@${domain} -> ${callerPubkey.substring(0, 16)}...`);

  res.json({
    success: true,
    username: cleanUsername,
    brix_address: `${cleanUsername}@${domain}`,
    message: 'Conta web vinculada ao seu app com sucesso',
  });
});

/**
 * GET /brix/linked-pubkeys
 * Lists the extra recovery pubkeys linked to the authenticated account.
 * Only the PRIMARY owner (authenticated via NIP-98) can see them.
 */
router.get('/linked-pubkeys', (req, res) => {
  if (!req.verifiedPubkey) {
    return res.status(401).json({ error: 'NIP-98 authentication required' });
  }
  const db = getDb();
  const owner = db.prepare(
    'SELECT id, nostr_pubkey FROM brix_users WHERE nostr_pubkey = ? AND verified = 1'
  ).get(req.verifiedPubkey);
  if (!owner) {
    return res.status(404).json({ error: 'Usuário não encontrado' });
  }
  const linked = db.prepare(
    'SELECT nostr_pubkey, created_at FROM brix_linked_pubkeys WHERE user_id = ? ORDER BY created_at ASC'
  ).all(owner.id);
  res.json({ primary: owner.nostr_pubkey, linked });
});

/**
 * POST /brix/unlink-pubkey
 * Body: { nostr_pubkey }
 * Removes a linked recovery pubkey. Only the PRIMARY owner can unlink, and the
 * primary key itself can never be removed. This is the "desvincular" action.
 */
router.post('/unlink-pubkey', (req, res) => {
  if (!req.verifiedPubkey) {
    return res.status(401).json({ error: 'NIP-98 authentication required' });
  }
  const { nostr_pubkey } = req.body;
  if (!nostr_pubkey || !/^[0-9a-f]{64}$/.test(nostr_pubkey)) {
    return res.status(400).json({ error: 'nostr_pubkey inválido' });
  }
  const db = getDb();
  const owner = db.prepare(
    'SELECT id, nostr_pubkey FROM brix_users WHERE nostr_pubkey = ? AND verified = 1'
  ).get(req.verifiedPubkey);
  if (!owner) {
    return res.status(403).json({ error: 'Apenas o dono principal pode desvincular chaves' });
  }
  if (nostr_pubkey === owner.nostr_pubkey) {
    return res.status(400).json({ error: 'Não é possível desvincular a chave principal' });
  }
  const del = db.prepare(
    'DELETE FROM brix_linked_pubkeys WHERE user_id = ? AND nostr_pubkey = ?'
  ).run(owner.id, nostr_pubkey);
  res.json({ success: true, removed: del.changes });
});

/**
 * GET /brix/admin/address-of/:pubkey  (07/nov — admin only)
 * Resolve QUALQUER pubkey pro endereço BRIX. Uso: a mediadora paga um
 * provedor SEM ele precisar abrir o app — o recebimento offline do BRIX
 * segura os sats no servidor e ele resgata sozinho via /brix/pending-payments.
 * Admins: env ADMIN_PUBKEYS (lista separada por vírgula) ou ADMIN_PUBKEY.
 */
const ADMIN_PUBKEYS = (process.env.ADMIN_PUBKEYS || process.env.ADMIN_PUBKEY || '')
  .split(',').map(s => s.trim()).filter(Boolean);
// vSEC (auditoria 08/11, N-ALTO-01): rate limit próprio (10/min por admin) —
// a rota resolve pubkey→endereço; sem limite, uma chave admin vazada vira
// ferramenta de enumeração em massa. O fallback brix_linked_pubkeys é MANTIDO:
// é a feature de troca de dispositivo (chave nova resolve pro endereço
// antigo), não um vazamento — removê-lo quebraria migração legítima.
const adminAddrLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.verifiedPubkey || req.ip,
  message: { error: 'Too many requests' },
});
router.get('/admin/address-of/:pubkey', adminAddrLimiter, (req, res) => {
  if (!req.verifiedPubkey || !ADMIN_PUBKEYS.includes(req.verifiedPubkey)) {
    return res.status(403).json({ error: 'admin auth required' });
  }
  const { pubkey } = req.params;
  if (!/^[0-9a-f]{64}$/.test(pubkey)) {
    return res.status(400).json({ error: 'pubkey inválida' });
  }
  const db = getDb();
  const domain = process.env.BRIX_DOMAIN || 'brix.app';
  const user = db.prepare('SELECT username FROM brix_users WHERE nostr_pubkey = ? AND verified = 1 ORDER BY created_at ASC').get(pubkey)
    || db.prepare('SELECT u.username FROM brix_linked_pubkeys lp JOIN brix_users u ON u.id = lp.user_id WHERE lp.nostr_pubkey = ? AND u.verified = 1').get(pubkey);
  // vSEC (follow-up do revisor): log de auditoria — rastro forense de quem
  // consultou qual pubkey, se uma chave admin vazar.
  console.log(`[ADMIN-AUDIT] address-of: admin=${req.verifiedPubkey.substring(0, 8)} alvo=${pubkey.substring(0, 8)} found=${!!user}`);
  if (!user) return res.json({ found: false });
  res.json({ found: true, username: user.username, brix_address: `${user.username}@${domain}` });
});

/**
 * GET /brix/address/:pubkey
 */
router.get('/address/:pubkey', (req, res) => {
  const { pubkey } = req.params;
  if (!req.verifiedPubkey || req.verifiedPubkey !== pubkey) {
    return res.status(403).json({ error: 'Não autorizado' });
  }
  const db = getDb();
  const users = db.prepare('SELECT username, phone, email FROM brix_users WHERE nostr_pubkey = ? AND verified = 1 ORDER BY created_at ASC').all(pubkey);

  if (!users.length) {
    return res.status(404).json({ error: 'Nenhum BRIX registrado' });
  }

  const domain = process.env.BRIX_DOMAIN || 'brix.app';
  const primary = users[0];
  // Return primary + list of all usernames for this pubkey
  const allUsernames = users.map(u => u.username);
  res.json({
    brix_address: `${primary.username}@${domain}`,
    username: primary.username,
    all_usernames: allUsernames,
    // Só o dono chega aqui (NIP-98): a tela BRIX mostra as formas de receber.
    phone: contatoLegivel(primary.phone),
    email: contatoLegivel(primary.email),
  });
});

// decrypt() devolve o próprio texto cifrado quando falha — isso não vai para a tela.
function contatoLegivel(valor) {
  const claro = decrypt(valor);
  return claro && !/^[0-9a-f]+:[0-9a-f]+:[0-9a-f]+$/i.test(claro) ? claro : null;
}

/**
 * GET /brix/find-by-email/:email
 * Find a BRIX by email (used by app to find web-created BRIX)
 */
router.get('/find-by-email/:email', (req, res) => {
  const authedPubkey = req.verifiedPubkey;
  if (!authedPubkey) {
    return res.status(401).json({ error: 'Autenticação NIP-98 obrigatória' });
  }

  const email = req.params.email.trim().toLowerCase();
  const db = getDb();
  const user = db.prepare('SELECT username, nostr_pubkey FROM brix_users WHERE email_hash = ? AND verified = 1').get(hmacHash(email));

  if (!user) {
    return res.status(404).json({ error: 'Nenhum BRIX encontrado' });
  }

  // Only allow finding your own accounts or unclaimed web accounts
  if (user.nostr_pubkey !== authedPubkey && !user.nostr_pubkey.startsWith('web_')) {
    return res.status(404).json({ error: 'Nenhum BRIX encontrado' });
  }

  const domain = process.env.BRIX_DOMAIN || 'brix.app';
  res.json({
    brix_address: `${user.username}@${domain}`,
    username: user.username,
    has_web_pubkey: user.nostr_pubkey.startsWith('web_'),
  });
});

/**
 * GET /brix/history/:pubkey
 */
router.get('/history/:pubkey', (req, res) => {
  const { pubkey } = req.params;
  if (!req.verifiedPubkey || req.verifiedPubkey !== pubkey) {
    return res.status(403).json({ error: 'Não autorizado' });
  }
  const authedPubkey = req.verifiedPubkey;
  const db = getDb();
  const user = db.prepare('SELECT id FROM brix_users WHERE nostr_pubkey = ? AND verified = 1').get(pubkey);
  if (!user) {
    return res.status(404).json({ error: 'Usuário não encontrado' });
  }

  const payments = db.prepare(`
    SELECT id, amount_sats, status, sender_note, created_at, forwarded_at
    FROM brix_pending_payments
    WHERE user_id = ?
    ORDER BY created_at DESC
    LIMIT 50
  `).all(user.id);

  res.json({ payments });
});

/**
 * GET /brix/resolve/:query
 * Resolve phone, email, or username to a BRIX address
 * Query can be: phone number, email, or username
 */
router.get('/resolve/:query', (req, res) => {
  const query = req.params.query.trim().toLowerCase();
  const db = getDb();
  const domain = process.env.BRIX_DOMAIN || 'brix.app';
  const callerPubkey = req.verifiedPubkey || 'anon';

  // Try username first
  let user = db.prepare('SELECT username FROM brix_users WHERE username = ? AND verified = 1').get(query);
  if (user) {
    console.log(`[RESOLVE] ${query} → ${user.username}@${domain} (by=username, caller=${callerPubkey.substring(0, 8)})`);
    return res.json({ found: true, brix_address: `${user.username}@${domain}`, username: user.username, matched_by: 'username' });
  }

  // Try as brix address (user@brix.app)
  if (query.includes('@')) {
    const parts = query.split('@');
    if (parts[1] === domain) {
      user = db.prepare('SELECT username FROM brix_users WHERE username = ? AND verified = 1').get(parts[0]);
      if (user) {
        return res.json({ found: true, brix_address: `${user.username}@${domain}`, username: user.username, matched_by: 'brix_address' });
      }
    }
  }

  // Phone/email lookup requires NIP-98 authentication
  const authedPubkey = req.verifiedPubkey;
  if (!authedPubkey) {
    return res.json({ found: false });
  }

  // Try email
  if (query.includes('@')) {
    user = db.prepare('SELECT username FROM brix_users WHERE email_hash = ? AND verified = 1').get(hmacHash(query));
    if (user) {
      return res.json({ found: true, brix_address: `${user.username}@${domain}`, username: user.username, matched_by: 'email' });
    }
  }

  // Try phone — normalize the same way registration does
  const rawPhone = query.replace(/\D/g, '');
  if (rawPhone.length >= 8) {
    // Build candidate list: raw, with +55 prefix (Brazilian local), and normalized
    const candidates = new Set([rawPhone]);
    // If user entered local BR number (10-11 digits without country code), try adding 55
    if (rawPhone.length <= 11 && !rawPhone.startsWith('55')) {
      candidates.add('55' + rawPhone);
      // Also normalize the 55-prefixed version (adds mobile 9 digit if needed)
      candidates.add(normalizeBrazilianPhone('55' + rawPhone).replace(/\D/g, ''));
    }
    candidates.add(normalizeBrazilianPhone(rawPhone).replace(/\D/g, ''));

    for (const candidate of candidates) {
      user = db.prepare('SELECT username FROM brix_users WHERE phone_hash = ? AND verified = 1').get(hmacHash(candidate));
      if (user) {
        return res.json({ found: true, brix_address: `${user.username}@${domain}`, username: user.username, matched_by: 'phone' });
      }
    }
  }

  console.log(`[RESOLVE] ${query} → NOT FOUND (caller=${callerPubkey.substring(0, 8)})`);
  res.json({ found: false });
});

/**
 * POST /brix/submit-invoice
 * App submits a generated invoice for a pending invoice request
 * Body: { request_id, invoice }
 * Header: x-nostr-pubkey
 */
router.post('/submit-invoice', submitInvoiceLimiter, (req, res) => {
  const { request_id, invoice } = req.body;
  if (!req.verifiedPubkey) {
    return res.status(401).json({ error: 'NIP-98 authentication required' });
  }
  const nostr_pubkey = req.verifiedPubkey;

  if (!request_id || !invoice || !nostr_pubkey) {
    return res.status(400).json({ error: 'Campos obrigatórios: request_id, invoice' });
  }

  const db = getDb();
  const request = db.prepare(`
    SELECT ir.*, u.nostr_pubkey FROM brix_invoice_requests ir
    JOIN brix_users u ON ir.user_id = u.id
    WHERE ir.id = ? AND ir.status = 'pending' AND u.nostr_pubkey = ?
  `).get(request_id, nostr_pubkey);

  if (!request) {
    // Diagnostic: check why not found
    const irOnly = db.prepare('SELECT status, user_id FROM brix_invoice_requests WHERE id = ?').get(request_id);
    if (irOnly) {
      const irUser = db.prepare('SELECT nostr_pubkey, username FROM brix_users WHERE id = ?').get(irOnly.user_id);
      console.log(`[SUBMIT-DIAG] request ${request_id.substring(0,8)} NOT matched: status=${irOnly.status}, db_pubkey=${irUser?.nostr_pubkey?.substring(0,8)}..., submitted_pubkey=${nostr_pubkey.substring(0,8)}..., username=${irUser?.username}`);
    } else {
      console.log(`[SUBMIT-DIAG] request ${request_id.substring(0,8)} NOT FOUND in DB`);
    }
    return res.status(404).json({ error: 'Solicitação não encontrada' });
  }

  // Validate that the submitted invoice amount matches the requested amount
  const invoiceAmountSats = decodeBolt11AmountSats(invoice);
  if (invoiceAmountSats === null || invoiceAmountSats <= 0) {
    return res.status(400).json({ error: 'Invoice inválida ou sem valor' });
  }
  if (invoiceAmountSats !== request.amount_sats) {
    console.log(`[SUBMIT] Amount mismatch: invoice=${invoiceAmountSats}, requested=${request.amount_sats}`);
    return res.status(400).json({ error: 'Valor da invoice não corresponde ao solicitado' });
  }

  db.prepare(`UPDATE brix_invoice_requests SET status = 'ready', invoice = ?, updated_at = datetime('now') WHERE id = ?`)
    .run(invoice, request_id);

  console.log(`[BRIX] Invoice submitted for request ${request_id}`);
  res.json({ success: true });
});

/**
 * GET /brix/invoice-requests/:pubkey
 * Get pending invoice requests for a user
 */
router.get('/invoice-requests/:pubkey', invoiceRequestsLimiter, (req, res) => {
  const { pubkey } = req.params;
  const username = req.query.username; // Optional: filter to specific BRIX account
  if (!req.verifiedPubkey || req.verifiedPubkey !== pubkey) {
    return res.status(403).json({ error: 'Não autorizado' });
  }
  const authedPubkey = req.verifiedPubkey;
  const db = getDb();

  let users;
  if (username) {
    // If username provided, only get that specific user (prevents cross-account leaks)
    users = db.prepare('SELECT id FROM brix_users WHERE nostr_pubkey = ? AND username = ? AND verified = 1').all(pubkey, username);
    if (!users.length) {
      // Diagnostic: check if user exists with different pubkey
      const altUser = db.prepare('SELECT nostr_pubkey, verified FROM brix_users WHERE username = ?').get(username);
      if (altUser) {
        console.log(`[POLL-DIAG] ${username} found BUT nostr_pubkey mismatch! DB=${altUser.nostr_pubkey?.substring(0,8)}... poll=${pubkey.substring(0,8)}... verified=${altUser.verified}`);
      } else {
        console.log(`[POLL-DIAG] ${username} NOT FOUND in brix_users at all`);
      }
    }
  } else {
    // Fallback: get ALL users with same pubkey (legacy clients without username)
    users = db.prepare('SELECT id FROM brix_users WHERE nostr_pubkey = ? AND verified = 1').all(pubkey);
  }
  if (!users.length) {
    return res.json({ requests: [] });
  }

  // Update last_seen for ALL users with this pubkey (so sibling FCM check works in LNURL callback)
  db.prepare("UPDATE brix_users SET last_seen = datetime('now') WHERE nostr_pubkey = ? AND verified = 1").run(pubkey);

  const userIds = users.map(u => u.id);
  const placeholders = userIds.map(() => '?').join(',');

  let requests;
  if (username) {
    // Per-username filtering already prevents self-invoicing (user_id scoped to this username)
    // No sender_pubkey filter needed — allows same-pubkey users to receive from each other
    requests = db.prepare(`
      SELECT id, amount_sats, comment, created_at FROM brix_invoice_requests
      WHERE user_id IN (${placeholders}) AND status = 'pending' AND created_at > datetime('now', '-2 minutes')
      ORDER BY created_at DESC
    `).all(...userIds);
  } else {
    // Legacy clients without username: use sender_pubkey filter to prevent self-invoicing
    requests = db.prepare(`
      SELECT id, amount_sats, comment, created_at FROM brix_invoice_requests
      WHERE user_id IN (${placeholders}) AND status = 'pending' AND created_at > datetime('now', '-2 minutes')
      AND (sender_pubkey IS NULL OR sender_pubkey != ?)
      ORDER BY created_at DESC
    `).all(...userIds, pubkey);
  }

  if (requests.length > 0) {
    console.log(`[POLL] ${username || pubkey.substring(0,8)} has ${requests.length} pending request(s): ${requests.map(r => r.id.substring(0,8) + '=' + r.amount_sats + 'sats').join(', ')}`);
  }
  res.json({ requests });
});

/**
 * POST /brix/update-contact
 * Step 1: Request contact change (sends verification code to NEW contact)
 * Body: { phone?, email? }
 * Requires NIP-98 cryptographic authentication
 */
router.post('/update-contact', updateContactLimiter, async (req, res) => {
  const { phone, email } = req.body;
  const nostr_pubkey = req.verifiedPubkey;

  if (!nostr_pubkey) {
    return res.status(401).json({ error: 'Autenticação NIP-98 obrigatória' });
  }
  if (!phone && !email) {
    return res.status(400).json({ error: 'Informe o novo celular ou email' });
  }
  // v572: bound phone/email size
  if (phone !== undefined && (typeof phone !== 'string' || phone.length > 32)) {
    return res.status(400).json({ error: 'Celular inválido' });
  }
  if (email !== undefined && (typeof email !== 'string' || email.length > 254)) {
    return res.status(400).json({ error: 'Email inválido' });
  }

  const db = getDb();
  const user = db.prepare('SELECT * FROM brix_users WHERE nostr_pubkey = ? AND verified = 1').get(nostr_pubkey);
  if (!user) {
    return res.status(404).json({ error: 'Usuário não encontrado' });
  }

  const rawPhone2 = phone ? phone.replace(/\D/g, '') : null;
  const cleanPhone = rawPhone2 ? normalizeBrazilianPhone(rawPhone2).replace(/\D/g, '') : null;
  const cleanEmail = email ? email.trim().toLowerCase() : null;
  const verifyVia = cleanPhone ? 'sms' : 'email';
  const destination = cleanPhone || cleanEmail;

  // Invalidate old verification codes
  db.prepare("UPDATE brix_verifications SET used = 1 WHERE user_id = ? AND used = 0").run(user.id);

  const hasSmtp = !!process.env.SMTP_USER;
  const hasSms = !!process.env.TWILIO_ACCOUNT_SID;

  // For SMS: Twilio Verify sends the code
  if (verifyVia === 'sms' && hasSms) {
    let sent = false;
    try {
      sent = await sendSmsVerification(cleanPhone);
    } catch (err) {
      console.error(`[BRIX] Erro ao enviar SMS: ${err.message}`);
    }
    return res.json({
      success: true,
      message: sent ? 'Código enviado por SMS' : 'Erro ao enviar SMS',
      verify_via: 'sms',
    });
  }

  // For email: generate code and send via SMTP
  const code = String(crypto.randomInt(100000, 999999));
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  const verificationId = crypto.randomUUID();

  // v565: store HMAC-hashed code
  db.prepare(`
    INSERT INTO brix_verifications (id, user_id, code, code_hash, type, destination, expires_at)
    VALUES (?, ?, '', ?, ?, ?, ?)
  `).run(verificationId, user.id, hmacHash(code), verifyVia, encrypt(destination), expiresAt);
  console.log(`[BRIX] Update-contact code enviado para user ${user.id.slice(0,8)} via ${verifyVia}`);

  let sent = false;
  if (cleanEmail && hasSmtp) {
    try {
      sent = await sendVerificationCode(cleanEmail, code);
    } catch (err) {
      console.error(`[BRIX] Erro ao enviar email: ${err.message}`);
    }
  }

  const canSend = hasSmtp;
  res.json({
    success: true,
    message: sent ? 'Código enviado para o novo email' : (canSend ? 'Erro ao enviar email' : 'Código gerado'),
    verify_via: verifyVia,
  });
});

/**
 * POST /brix/confirm-update
 * Step 2: Confirm contact change with verification code
 * Body: { code, phone?, email? }
 * Requires NIP-98 cryptographic authentication
 */
router.post('/confirm-update', async (req, res) => {
  const { code, phone, email } = req.body;
  const nostr_pubkey = req.verifiedPubkey;

  if (!nostr_pubkey || !code) {
    return res.status(400).json({ error: 'Autenticação NIP-98 e código obrigatórios' });
  }

  const db = getDb();
  const user = db.prepare('SELECT * FROM brix_users WHERE nostr_pubkey = ? AND verified = 1').get(nostr_pubkey);
  if (!user) {
    return res.status(404).json({ error: 'Usuário não encontrado' });
  }

  const cleanPhone = phone ? phone.replace(/\D/g, '') : null;
  const cleanEmail = email ? email.trim().toLowerCase() : null;

  // For SMS-based contact update: verify via Twilio Verify
  if (cleanPhone && !!process.env.TWILIO_ACCOUNT_SID) {
    const valid = await checkSmsVerification(cleanPhone, code);
    if (!valid) {
      return res.status(400).json({ error: 'Código inválido ou expirado' });
    }
    db.prepare("UPDATE brix_users SET phone = ?, phone_hash = ?, updated_at = datetime('now') WHERE id = ?").run(encrypt(cleanPhone), hmacHash(cleanPhone), user.id);
  } else {
    // Email-based: lookup latest UNUSED unexpired then verify hash (v565)
    const verification = db.prepare(`
      SELECT * FROM brix_verifications
      WHERE user_id = ? AND used = 0 AND expires_at > datetime('now')
      ORDER BY created_at DESC LIMIT 1
    `).get(user.id);

    if (!verification) {
      return res.status(400).json({ error: 'Código inválido ou expirado' });
    }

    if ((verification.failed_attempts || 0) >= 5) {
      db.prepare('UPDATE brix_verifications SET used = 1 WHERE id = ?').run(verification.id);
      return res.status(400).json({ error: 'Código inválido ou expirado' });
    }

    let ok = false;
    try {
      const inputHash = hmacHash(String(code));
      if (verification.code_hash) {
        const a = Buffer.from(verification.code_hash, 'hex');
        const b = Buffer.from(inputHash, 'hex');
        ok = a.length === b.length && crypto.timingSafeEqual(a, b);
      } else if (verification.code) {
        const a = Buffer.from(verification.code);
        const b = Buffer.from(String(code));
        ok = a.length === b.length && crypto.timingSafeEqual(a, b);
      }
    } catch (_) { ok = false; }

    if (!ok) {
      db.prepare('UPDATE brix_verifications SET failed_attempts = COALESCE(failed_attempts,0) + 1 WHERE id = ?').run(verification.id);
      return res.status(400).json({ error: 'Código inválido ou expirado' });
    }

    db.prepare('UPDATE brix_verifications SET used = 1 WHERE id = ?').run(verification.id);
    if (cleanEmail) {
      db.prepare("UPDATE brix_users SET email = ?, email_hash = ?, updated_at = datetime('now') WHERE id = ?").run(encrypt(cleanEmail), hmacHash(cleanEmail), user.id);
    }
  }

  const domain = process.env.BRIX_DOMAIN || 'brix.app';
  res.json({
    success: true,
    message: 'Contato atualizado com sucesso!',
    brix_address: `${user.username}@${domain}`,
  });
});

/**
 * POST /brix/register-push
 * Body: { fcm_token }
 * Header: x-nostr-pubkey
 * Registers/updates the FCM push token for a user.
 */
router.post('/register-push', (req, res) => {
  const pubkey = req.verifiedPubkey;
  const { fcm_token } = req.body;

  if (!pubkey) {
    return res.status(401).json({ error: 'NIP-98 authentication required' });
  }
  // v570: tighter token validation. Real FCM tokens are ~142-200 chars,
  // APNS direct ~64-200. Reject lengths outside that range and any
  // non-base64url-safe characters (prevents stored-XSS / injection vectors
  // when token is later embedded in HTTP requests to FCM).
    if (!fcm_token || typeof fcm_token !== 'string' || fcm_token.length < 64 || fcm_token.length > 512) {
    return res.status(400).json({ error: 'Invalid FCM token' });
  }
  if (!/^[A-Za-z0-9_:.-]{64,512}$/.test(fcm_token)) {
    return res.status(400).json({ error: 'Invalid FCM token format' });
  }

  // v782 (smlbnr case): armazenar o app_build no register. O claim-push
  // checa se o patch que adiciona o handler pro claim esta instalado;
  // build antiga = nao emitir push (loga em brix_claim_push_log). Clientes
  // que nao mandam ficam NULL e sofrem o gate 'unknown_build'.
  // iOS usa 2.000.000.000 + segundos desde 28/09/2026 (codemagic v826); Android ~1000.
  const appBuildRaw = req.body.app_build;
  const appBuild = (typeof appBuildRaw === 'number' && Number.isInteger(appBuildRaw) && appBuildRaw > 0 && appBuildRaw < 10000000000)
    ? appBuildRaw
    : null;

  const db = getDb();
  // Update FCM token for ALL users with same pubkey (handles multiple usernames).
  // Registro sem app_build (tela BRIX do app) nao apaga o build ja conhecido.
  const result = db.prepare("UPDATE brix_users SET fcm_token = ?, app_build = COALESCE(?, app_build), updated_at = datetime('now') WHERE nostr_pubkey = ? AND verified = 1").run(fcm_token, appBuild, pubkey);
  if (result.changes === 0) {
    return res.status(404).json({ error: 'User not found' });
  }

  console.log(`[PUSH] FCM token registered for ${result.changes} user(s) with pubkey ${pubkey.slice(0, 8)}...`);
  res.json({ success: true });
});

/**
 * POST /brix/claim-web-accounts
 * Finds all web-created BRIX accounts with the same email as the caller
 * and links them to the caller's nostr pubkey.
 */
router.post('/claim-web-accounts', (req, res) => {
  const pubkey = req.verifiedPubkey;
  if (!pubkey) {
    return res.status(401).json({ error: 'NIP-98 authentication required' });
  }

  const db = getDb();

  // Find caller's user record to get their email_hash
  const caller = db.prepare(
    'SELECT id, email_hash FROM brix_users WHERE nostr_pubkey = ? AND verified = 1 LIMIT 1'
  ).get(pubkey);
  if (!caller || !caller.email_hash) {
    return res.json({ linked: [], count: 0 });
  }

  // Find all web-created accounts with same email that haven't been linked yet
  const webAccounts = db.prepare(
    "SELECT id, username FROM brix_users WHERE email_hash = ? AND nostr_pubkey LIKE 'web_%' AND verified = 1 AND id != ?"
  ).all(caller.email_hash, caller.id);

  if (webAccounts.length === 0) {
    return res.json({ linked: [], count: 0 });
  }

  const updateStmt = db.prepare(
    "UPDATE brix_users SET nostr_pubkey = ?, updated_at = datetime('now') WHERE id = ?"
  );

  const linked = [];
  for (const account of webAccounts) {
    updateStmt.run(pubkey, account.id);
    linked.push(account.username);
    console.log(`[BRIX] Auto-linked web account: ${account.username} -> pubkey ${pubkey.substring(0, 16)}...`);
  }

  res.json({ linked, count: linked.length });
});

/**
 * POST /brix/set-provider-status
 * Body: { is_provider: true/false }
 * Requires NIP-98 auth.
 * Marks user as active provider to receive new order push notifications.
 */
router.post('/set-provider-status', (req, res) => {
  if (!req.verifiedPubkey) {
    return res.status(401).json({ error: 'NIP-98 authentication required' });
  }
  const pubkey = req.verifiedPubkey;

  const { is_provider } = req.body;
  if (typeof is_provider !== 'boolean') {
    return res.status(400).json({ error: 'is_provider (boolean) required' });
  }

  const db = getDb();
  const result = db.prepare(
    "UPDATE brix_users SET is_provider = ?, updated_at = datetime('now') WHERE nostr_pubkey = ? AND verified = 1"
  ).run(is_provider ? 1 : 0, pubkey);

  if (result.changes === 0) {
    return res.status(404).json({ error: 'User not found' });
  }

  console.log(`[PROVIDER] ${pubkey.substring(0, 8)}... set is_provider=${is_provider}`);
  res.json({ success: true, is_provider });
});

/**
 * POST /brix/notify-providers
 * Body: { bill_type }
 * Requires NIP-98 auth.
 * Sends FCM data-only push to all active providers (except sender).
 * Minimal data: only type + bill_type. No order details leak.
 */
router.post('/notify-providers', notifyProvidersLimiter, async (req, res) => {
  if (!req.verifiedPubkey) {
    return res.status(401).json({ error: 'NIP-98 authentication required' });
  }
  const senderPubkey = req.verifiedPubkey;

  const { bill_type } = req.body;
  const allowedBillTypes = ['water', 'electricity', 'internet', 'gas', 'phone', 'tv', 'credit_card', 'boleto', 'other'];
  if (!bill_type || typeof bill_type !== 'string' || !allowedBillTypes.includes(bill_type)) {
    return res.status(400).json({ error: 'bill_type inválido' });
  }

  const db = getDb();
  // Get all active providers with FCM tokens, EXCLUDING the sender
  const providers = db.prepare(
    "SELECT DISTINCT fcm_token FROM brix_users WHERE is_provider = 1 AND fcm_token IS NOT NULL AND nostr_pubkey != ? AND verified = 1"
  ).all(senderPubkey);

  if (providers.length === 0) {
    return res.json({ success: true, notified: 0 });
  }

  const { sendPush } = require('../services/push');
  let sent = 0;
  let stale = 0;

  // Send in parallel (fire-and-forget style, but track results)
  const results = await Promise.allSettled(
    providers.map(p => sendPush(p.fcm_token, {
      type: 'new_order',
      bill_type: bill_type.substring(0, 50),
    }))
  );

  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    if (r.status === 'fulfilled') {
      if (r.value.sent) sent++;
      if (r.value.unregistered) {
        stale++;
        // Clear stale token
        db.prepare("UPDATE brix_users SET fcm_token = NULL WHERE fcm_token = ?").run(providers[i].fcm_token);
      }
    }
  }

  console.log(`[PROVIDER] New order push: ${sent}/${providers.length} sent, ${stale} stale tokens cleared (bill_type=${bill_type})`);
  res.json({ success: true, notified: sent, total_providers: providers.length });
});

/**
 * GET /brix/admin/pending-support-report
 * v782 (smlbnr case): diagnostica por que um pagamento nunca foi claimed.
 * Admin only. Retorna pra cada pagamento 'received' pendente: last_seen
 * (abriu o app depois dos sats?), app_build (gate de claim?), ultimo
 * claim-push (aceito/bloqueado). Responde em query o que o caso smlbnr
 * nao conseguia provar. // Rate limit + admin key, mesmo padrao da/rota
 * address-of.
 */
const adminSupportLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  keyGenerator: (req) => req.verifiedPubkey || req.ip,
  validate: false,
  message: { error: 'Too many support report requests.' },
});

router.get('/admin/pending-support-report', adminSupportLimiter, (req, res) => {
  if (!req.verifiedPubkey || !ADMIN_PUBKEYS.includes(req.verifiedPubkey)) {
    return res.status(401).json({ error: 'Admin only' });
  }
  try {
    const db = getDb();
    const mineId = req.verifiedPubkey; // exclui o proprio admin do relatorio
    const report = db.prepare(`
      SELECT pp.id AS payment_id, pp.amount_sats, pp.created_at AS fund_received_at,
             u.username, u.nostr_pubkey, u.app_build, u.last_seen,
             (SELECT sent_at FROM brix_claim_push_log WHERE payment_id = pp.id ORDER BY sent_at DESC LIMIT 1) AS last_push_sent_at,
             (SELECT result FROM brix_claim_push_log WHERE payment_id = pp.id ORDER BY sent_at DESC LIMIT 1) AS last_push_result,
             (SELECT error FROM brix_claim_push_log WHERE payment_id = pp.id ORDER BY sent_at DESC LIMIT 1) AS last_push_error
      FROM brix_pending_payments pp
      JOIN brix_users u ON u.id = pp.user_id
      WHERE pp.user_id NOT IN (SELECT id FROM brix_users WHERE nostr_pubkey = ?)
        AND pp.status IN ('received')
        AND pp.created_at <= datetime('now', '-1 hour')
      ORDER BY pp.created_at DESC
      LIMIT 100
    `).all(mineId);
    // Limpa dados pessoais: expose pubkey curto, nao inteiro
    const redacted = report.map(r => ({
      ...r,
      nostr_pubkey: r.nostr_pubkey ? `${r.nostr_pubkey.substring(0, 8)}...` : null,
    }));
    console.log(`[BRIX-SUPPORT] pending-support-report requested by ${req.verifiedPubkey.substring(0, 8)}... (rows=${redacted.length})`);
    res.json({ count: redacted.length, payments: redacted });
  } catch (e) {
    console.error('[BRIX-SUPPORT] pending-support-report error:', e.message);
    res.status(500).json({ error: 'Failed to generate support report' });
  }
});

module.exports = router;
// Fase 4: exported for unit testing the recovery-pubkey resolution logic.
module.exports.findVerifiedUserByPubkey = findVerifiedUserByPubkey;
module.exports.safeLinkPubkey = safeLinkPubkey;
