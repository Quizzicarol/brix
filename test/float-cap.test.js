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

function shouldWarn(floatNow, amountSats, maxFloat) {
  if (maxFloat <= 0 || floatNow === null) return false;
  return (floatNow + amountSats) >= maxFloat * 0.8;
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

console.log('teto de float:');

t('teto desligado (0) sempre permite', () => {
  assert.strictEqual(decide(999999, 50000, 0), 'allow');
});

t('float null (wallet off) permite', () => {
  assert.strictEqual(decide(null, 50000, 500000), 'allow');
});

t('abaixo do teto permite', () => {
  assert.strictEqual(decide(100000, 50000, 500000), 'allow');
});

t('exatamente no teto permite', () => {
  assert.strictEqual(decide(450000, 50000, 500000), 'allow');
});

t('um sat acima do teto rejeita', () => {
  assert.strictEqual(decide(450001, 50000, 500000), 'reject');
});

t('float ja no teto rejeita qualquer valor', () => {
  assert.strictEqual(decide(500000, 1, 500000), 'reject');
});

t('float acima do teto rejeita', () => {
  assert.strictEqual(decide(600000, 1000, 500000), 'reject');
});

t('aviso dispara em 80%', () => {
  assert.strictEqual(shouldWarn(350000, 50000, 500000), true);
});

t('aviso nao dispara abaixo de 80%', () => {
  assert.strictEqual(shouldWarn(300000, 50000, 500000), false);
});

console.log('\n' + pass + ' passaram, ' + fail + ' falharam');
process.exit(fail > 0 ? 1 : 0);
