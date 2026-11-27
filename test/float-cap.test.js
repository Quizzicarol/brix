// Teste do teto de float (contingência FIN-01).
// Valida a lógica de decisão isolada — não sobe servidor nem toca wallet.
// Roda com: node test/float-cap.test.js
const assert = require('assert');

// Replica a decisão do lnurl.js (mesma fórmula, isolada para teste).
// Se a fórmula mudar no lnurl.js, este teste precisa mudar junto.
function decide(floatNow, amountSats, maxFloat) {
  if (maxFloat <= 0) return 'allow';
  if (floatNow === null) return 'allow';
  if (floatNow + amountSats > maxFloat) return 'reject';
  return 'allow';
}

// Replica maybeAlertFloat: dispara quando float >= gatilho.
function shouldAlert(floatNow, alertAt) {
  if (alertAt <= 0) return false;
  return floatNow >= alertAt;
}

// Replica o throttle de 6h.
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

console.log('teto de float (R$ 10.000 = ' + TETO + ' sats):');

t('teto desligado (0) sempre permite', () => {
  assert.strictEqual(decide(99999999, 50000, 0), 'allow');
});

t('float null (wallet off) permite', () => {
  assert.strictEqual(decide(null, 50000, TETO), 'allow');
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

t('float ja no teto rejeita qualquer valor', () => {
  assert.strictEqual(decide(TETO, 1, TETO), 'reject');
});

t('float acima do teto rejeita', () => {
  assert.strictEqual(decide(TETO + 100000, 1000, TETO), 'reject');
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

console.log('\n' + pass + ' passaram, ' + fail + ' falharam');
process.exit(fail > 0 ? 1 : 0);
