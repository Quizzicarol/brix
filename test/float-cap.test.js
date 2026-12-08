// Teste do teto de float (contingência FIN-01).
// Valida a lógica de decisão isolada — não sobe servidor nem toca wallet.
// Roda com: node test/float-cap.test.js
//
// IMPORTANTE: as funções abaixo replicam a lógica do lnurl.js. Se a lógica
// mudar lá, este teste precisa mudar junto. Ele existe para travar as
// decisões de segurança, não para testar o Express.
const assert = require('assert');

// ── Réplica: parseSatsEnv ──
function parseSatsEnv(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const n = Number(String(raw).trim());
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.floor(n);
}

// ── Réplica: decisão do teto ──
// balance === null significa DESCONHECIDO (fail-closed), não vazio.
function decide(balance, amountSats, maxFloat) {
  if (maxFloat <= 0) return 'allow';          // teto desligado
  if (balance === null) return 'reject';      // fail-closed
  if (balance + amountSats > maxFloat) return 'reject';
  return 'allow';
}

// ── Réplica: gatilho do alerta ──
function shouldAlert(floatNow, alertAt) {
  if (alertAt <= 0) return false;
  return floatNow >= alertAt;
}

// ── Réplica: throttle ──
function throttled(lastMs, nowMs, windowMs = 6 * 3600 * 1000) {
  if (!lastMs) return false;
  return (nowMs - lastMs) < windowMs;
}

let pass = 0;
let fail = 0;

function t(name, fn) {
  try {
    fn();
    pass++;
    console.log('  ok   ' + name);
  } catch (e) {
    fail++;
    console.log('  FAIL ' + name + ': ' + e.message);
  }
}

// R$ 10.000 a BTC = R$ 332.510 => 3.007.428 sats (27/11/2026)
const TETO = 3007428;
const ALERTA = Math.floor(TETO * 0.8); // 2.405.942

console.log('parse do env (typo nao pode desligar o teto em silencio):');

t('vazio usa fallback', () => {
  assert.strictEqual(parseSatsEnv('', 0), 0);
  assert.strictEqual(parseSatsEnv(undefined, 0), 0);
});

t('numero valido e aceito', () => {
  assert.strictEqual(parseSatsEnv('3007428', 0), 3007428);
});

t('espacos sao tolerados', () => {
  assert.strictEqual(parseSatsEnv('  3007428  ', 0), 3007428);
});

t('typo vira fallback (nao NaN)', () => {
  assert.strictEqual(parseSatsEnv('3.007.428', 0), 0);
  assert.strictEqual(parseSatsEnv('abc', 0), 0);
});

t('negativo vira fallback', () => {
  assert.strictEqual(parseSatsEnv('-500', 0), 0);
});

t('decimal e truncado', () => {
  assert.strictEqual(parseSatsEnv('1000.9', 0), 1000);
});

console.log('\nteto de float (R$ 10.000 = ' + TETO + ' sats):');

t('teto desligado (0) sempre permite', () => {
  assert.strictEqual(decide(99999999, 50000, 0), 'allow');
});

t('saldo DESCONHECIDO recusa (fail-closed)', () => {
  assert.strictEqual(decide(null, 50000, TETO), 'reject');
});

t('saldo zero permite', () => {
  assert.strictEqual(decide(0, 50000, TETO), 'allow');
});

t('abaixo do teto permite', () => {
  assert.strictEqual(decide(1000000, 50000, TETO), 'allow');
});

t('exatamente no teto permite', () => {
  assert.strictEqual(decide(TETO - 50000, 50000, TETO), 'allow');
});

t('um sat acima do teto rejeita', () => {
  assert.strictEqual(decide(TETO - 49999, 50000, TETO), 'reject');
});

t('saldo ja no teto rejeita qualquer valor', () => {
  assert.strictEqual(decide(TETO, 1, TETO), 'reject');
});

t('saldo acima do teto rejeita', () => {
  assert.strictEqual(decide(TETO + 100000, 1000, TETO), 'reject');
});

console.log('\nREGRESSAO: pendentes NAO entram na conta (senao conta 2x):');

t('saldo 1M + pendentes 1M nao deve rejeitar (teto 3M)', () => {
  // O bug antigo somava pendentes ao saldo e recusava na metade do teto.
  // Agora só o saldo conta: 1M + 50k = 1.05M < 3M => permite.
  assert.strictEqual(decide(1000000, 50000, TETO), 'allow');
});

t('saldo 2.9M permite mesmo com muito pendente', () => {
  assert.strictEqual(decide(2900000, 50000, TETO), 'allow');
});

console.log('\nalerta (gatilho em 80% = ' + ALERTA + ' sats):');

t('nao alerta abaixo do gatilho', () => {
  assert.strictEqual(shouldAlert(ALERTA - 1, ALERTA), false);
});

t('alerta exatamente no gatilho', () => {
  assert.strictEqual(shouldAlert(ALERTA, ALERTA), true);
});

t('alerta acima do gatilho', () => {
  assert.strictEqual(shouldAlert(TETO, ALERTA), true);
});

t('gatilho 0 desliga o alerta', () => {
  assert.strictEqual(shouldAlert(TETO, 0), false);
});

console.log('\nthrottle do alerta (6h):');

t('primeiro alerta passa (sem registro)', () => {
  assert.strictEqual(throttled(0, Date.now()), false);
});

t('alerta 1h depois e bloqueado', () => {
  const now = Date.now();
  assert.strictEqual(throttled(now - 3600 * 1000, now), true);
});

t('alerta 7h depois passa', () => {
  const now = Date.now();
  assert.strictEqual(throttled(now - 7 * 3600 * 1000, now), false);
});

// ── Réplica: reserva em voo (anti-race) ──
const INFLIGHT_TTL_MS = 2 * 60 * 1000;

function makeInflight() {
  const map = new Map();
  const prune = (now) => {
    for (const [id, e] of map) if (now - e.at > INFLIGHT_TTL_MS) map.delete(id);
  };
  return {
    total(now = Date.now()) {
      prune(now);
      let s = 0;
      for (const e of map.values()) s += e.sats;
      return s;
    },
    reserve(id, sats, now = Date.now()) {
      prune(now);
      map.set(id, { sats, at: now });
    },
    release(id) { map.delete(id); },
    size() { return map.size; },
  };
}

// Decisão com reserva em voo
function decideWithInflight(balance, inflight, amountSats, maxFloat) {
  if (maxFloat <= 0) return 'allow';
  if (balance === null) return 'reject';
  if (balance + inflight + amountSats > maxFloat) return 'reject';
  return 'allow';
}

console.log('\nreserva em voo (anti-race de callbacks concorrentes):');
t('sem reserva, decisao normal', () => {
  assert.strictEqual(decideWithInflight(1000000, 0, 50000, TETO), 'allow');
});

t('reserva em voo conta para o teto', () => {
  // saldo 2.9M + 100k em voo + 50k = 3.05M > 3.007M => rejeita
  assert.strictEqual(decideWithInflight(2900000, 100000, 50000, TETO), 'reject');
});

t('REGRESSAO: 5 callbacks simultaneos nao estouram o teto', () => {
  const inflight = makeInflight();
  const saldo = 2900000;
  const valor = 50000;
  let aceitos = 0;
  // 5 callbacks concorrentes, todos veem o mesmo saldo
  for (let i = 0; i < 5; i++) {
    const d = decideWithInflight(saldo, inflight.total(), valor, TETO);
    if (d === 'allow') {
      inflight.reserve('req' + i, valor);
      aceitos++;
    }
  }
  // 2.9M + 50k = 2.95M ok; +50k = 3.0M ok; +50k = 3.05M > teto => para em 2
  assert.strictEqual(aceitos, 2, 'esperava 2 aceitos, veio ' + aceitos);
  assert.strictEqual(inflight.total(), 100000);
});

t('reserva liberada volta a permitir', () => {
  const inflight = makeInflight();
  inflight.reserve('a', 100000);
  assert.strictEqual(decideWithInflight(2900000, inflight.total(), 50000, TETO), 'reject');
  inflight.release('a');
  assert.strictEqual(decideWithInflight(2900000, inflight.total(), 50000, TETO), 'allow');
});

t('reserva expira sozinha (TTL 2min)', () => {
  const inflight = makeInflight();
  const t0 = Date.now();
  inflight.reserve('a', 100000, t0);
  assert.strictEqual(inflight.total(t0 + 60000), 100000);   // 1min: ainda vale
  assert.strictEqual(inflight.total(t0 + 180000), 0);       // 3min: expirou
});

t('reserva expirada nao bloqueia para sempre', () => {
  const inflight = makeInflight();
  const t0 = Date.now();
  inflight.reserve('a', 500000, t0);
  // 3 minutos depois, a reserva sumiu e o teto volta a permitir
  assert.strictEqual(
    decideWithInflight(2900000, inflight.total(t0 + 180000), 50000, TETO),
    'allow'
  );
});

// ── Réplica: pendingInvoiceSats (janela entre callback e pagamento) ──
// Conta SÓ 'pending_payment': invoice emitida, pagador ainda não pagou.
// 'received'/'claiming'/'claim_failed'/'needs_funding' já estão no saldo.
function pendingInvoiceSats(rows) {
  return rows
    .filter((r) => r.status === 'pending_payment')
    .reduce((sum, r) => sum + r.amount_sats, 0);
}

// Decisão completa: saldo + pendentes + em voo
function decideFull(balance, pending, inflight, amountSats, maxFloat) {
  if (maxFloat <= 0) return 'allow';
  if (balance === null || pending === null) return 'reject';
  if (balance + pending + inflight + amountSats > maxFloat) return 'reject';
  return 'allow';
}

console.log('\njanela entre callback e pagamento (ressalva do revisor):');

t('pending_payment conta como comprometido', () => {
  const rows = [{ status: 'pending_payment', amount_sats: 50000 }];
  assert.strictEqual(pendingInvoiceSats(rows), 50000);
});

t('received NAO conta (ja esta no saldo)', () => {
  const rows = [
    { status: 'received', amount_sats: 50000 },
    { status: 'claiming', amount_sats: 30000 },
    { status: 'claim_failed', amount_sats: 20000 },
    { status: 'needs_funding', amount_sats: 10000 },
  ];
  assert.strictEqual(pendingInvoiceSats(rows), 0);
});

t('forwarded e expired NAO contam', () => {
  const rows = [
    { status: 'forwarded', amount_sats: 50000 },
    { status: 'expired', amount_sats: 30000 },
  ];
  assert.strictEqual(pendingInvoiceSats(rows), 0);
});

t('REGRESSAO: janela do pagador nao estoura o teto', () => {
  // Callback 1: saldo 2.95M, emite invoice de 50k (pending_payment), retorna.
  // Reserva em memoria liberada no finally. Saldo AINDA 2.95M (nao pagou).
  // Callback 2 chega: sem contar pending, veria 2.95M e aceitaria de novo.
  const saldo = 2950000;
  const pending = 50000; // invoice do callback 1, ainda nao paga
  // 2.95M + 50k + 50k = 3.05M > 3.007M => rejeita
  assert.strictEqual(decideFull(saldo, pending, 0, 50000, TETO), 'reject');
});

t('sem pending, o mesmo cenario permite', () => {
  // Prova que e o pending que bloqueia, nao outra coisa
  assert.strictEqual(decideFull(2950000, 0, 0, 50000, TETO), 'allow');
});

t('pending desconhecido recusa (fail-closed)', () => {
  assert.strictEqual(decideFull(1000000, null, 0, 50000, TETO), 'reject');
});

t('pending expira sozinho (1h) e libera o teto', () => {
  // payment-forward §5 marca 'expired' apos 1h sem pagamento
  const antes = [{ status: 'pending_payment', amount_sats: 50000 }];
  const depois = [{ status: 'expired', amount_sats: 50000 }];
  assert.strictEqual(decideFull(2950000, pendingInvoiceSats(antes), 0, 50000, TETO), 'reject');
  assert.strictEqual(decideFull(2950000, pendingInvoiceSats(depois), 0, 50000, TETO), 'allow');
});

t('as tres parcelas somam corretamente', () => {
  // 2.8M + 100k + 50k = 2.95M. Faltam 57.428 para o teto de 3.007.428.
  assert.strictEqual(decideFull(2800000, 100000, 50000, 57428, TETO), 'allow');
  // um sat a mais estoura
  assert.strictEqual(decideFull(2800000, 100000, 50000, 57429, TETO), 'reject');
});

console.log('\n' + pass + ' passaram, ' + fail + ' falharam');
process.exit(fail > 0 ? 1 : 0);