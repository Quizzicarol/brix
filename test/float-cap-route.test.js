// Teto de float na rota LNURL REAL (express + carteira simulada).
// O float-cap.test.js replica a lógica e não pegou o ReferenceError do finally.
// Roda com: node test/float-cap-route.test.js   (precisa de server/node_modules)
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const assert = require('assert');
const { spawnSync } = require('child_process');

const serverDir = path.join(__dirname, '..', 'server');
const semTeto = process.argv[2] === 'sem-teto';
const tmpDb = path.join(os.tmpdir(), `brix_float_${process.pid}_${Date.now()}.db`);
process.env.DB_PATH = tmpDb;
process.env.BRIX_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
process.env.WALLET_PROVIDER = 'mock';
process.env.BRIX_MAX_FLOAT_SATS = semTeto ? '0' : '10000';
process.env.BRIX_FLOAT_ALERT_SATS = '8000';

const express = require(path.join(serverDir, 'node_modules', 'express'));
const { getDb, initialize } = require(path.join(serverDir, 'models', 'database'));
initialize();
const db = getDb();

const wallet = require(path.join(serverDir, 'services', 'wallet'));
const push = require(path.join(serverDir, 'services', 'push'));
let saldo = 0;
let saldoErro = false;
let invoices = 0;
let alertas = 0;
wallet.isEnabled = () => true;
wallet.getWalletBalance = async () => (saldoErro ? { balance_sats: 0, error: 'sdk fora' } : { balance_sats: saldo });
wallet.createInvoice = async (amt) => {
  invoices++;
  return { bolt11: `lnbcteste${amt}x${invoices}`, paymentHash: crypto.randomBytes(32).toString('hex') };
};
// lnurl.js desestrutura o push no require: trocar ANTES de carregar a rota.
push.sendAdminAlertPush = async () => { alertas++; return { sent: true }; };
push.sendWakeUpPush = async () => ({ sent: false });
const lnurlRoutes = require(path.join(serverDir, 'routes', 'lnurl'));

const cols = db.prepare('PRAGMA table_info(brix_users)').all();
const valores = {};
for (const c of cols) {
  if (c.pk) { valores[c.name] = 'u1'; continue; }
  if (c.notnull && c.dflt_value == null) valores[c.name] = c.type.toUpperCase().includes('INT') ? 0 : `${c.name}_x`;
}
Object.assign(valores, { username: 'teste', nostr_pubkey: 'e'.repeat(64), verified: 1 });
const nomes = Object.keys(valores);
db.prepare(`INSERT INTO brix_users (${nomes.join(',')}) VALUES (${nomes.map(() => '?').join(',')})`)
  .run(...nomes.map((k) => valores[k]));

process.on('unhandledRejection', (e) => {
  console.error('FALHOU float-cap-route: rejeicao nao tratada:', e && e.message);
  process.exit(1);
});

const app = express();
app.use('/lnurlp', lnurlRoutes);

const server = app.listen(0, async () => {
  const { port } = server.address();
  const pedir = async (sats) => {
    const r = await fetch(`http://127.0.0.1:${port}/lnurlp/teste/callback?amount=${sats * 1000}`);
    return r.json();
  };
  let falhou = false;
  try {
    if (semTeto) {
      saldoErro = true;
      const r0 = await pedir(50000);
      assert.ok(r0.pr && r0.pr.startsWith('lnbcteste50000'), 'teto desligado: recebe sem ler saldo');
      console.log('OK float-cap-route (teto desligado = comportamento anterior)');
      return;
    }
    saldoErro = true;
    let r = await pedir(1000);
    assert.strictEqual(r.status, 'ERROR', 'saldo desconhecido: recusa (fail-closed)');
    assert.strictEqual(invoices, 0, 'sem fatura do servidor quando recusa');

    saldoErro = false;
    saldo = 5000;
    r = await pedir(3000);
    assert.ok(r.pr && r.pr.startsWith('lnbcteste3000'), 'dentro do teto: fatura do servidor');
    assert.strictEqual(alertas, 1, 'cruzou o gatilho: alerta ao admin');

    r = await pedir(3000);
    assert.strictEqual(r.status, 'ERROR', 'saldo 5000 + pendente 3000 + 3000 > 10000: recusa');
    assert.ok(/temporariamente/.test(r.reason), 'mensagem do teto');
    assert.strictEqual(invoices, 1, 'nenhuma fatura nova na recusa');

    db.prepare("UPDATE brix_pending_payments SET status = 'expired' WHERE status = 'pending_payment'").run();
    r = await pedir(4000);
    assert.ok(r.pr && r.pr.startsWith('lnbcteste4000'), 'pendente expirado libera o teto');

    // Dá tempo para o finally rodar depois da resposta (era ali o ReferenceError).
    await new Promise((ok) => setTimeout(ok, 200));
    console.log('OK float-cap-route (4 cenarios com teto)');
  } catch (e) {
    falhou = true;
    console.error('FALHOU float-cap-route:', e.message);
  } finally {
    server.close();
    try { db.close(); fs.unlinkSync(tmpDb); } catch (_) {}
    if (!semTeto && !falhou) {
      const filho = spawnSync(process.execPath, [__filename, 'sem-teto'], { stdio: 'inherit' });
      if (filho.status !== 0) falhou = true;
    }
    process.exit(falhou ? 1 : 0);
  }
});
