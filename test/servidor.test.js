// Testes do fluxo completo do servidor com a XPag e a Stripe simuladas (sem rede nem cobrança).
// Transferência: /pagamento/iniciar → XPag devolve o CVU (na hora ou depois) → webhook/consulta confirma.
// Cartão: /pagamento/iniciar → PaymentIntent na Stripe → o browser confirma → webhook/consulta confirma.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const XSECRET = 'xpag_secret_teste';
const SWH = 'whsec_teste';

// ── XPag e Stripe falsas ──
const xp = { cobrancas: new Map(), pedidos: [], modo: 'ok' };
const sp = { pis: new Map(), pedidos: [] };
const realFetch = globalThis.fetch;
const json = (s, o) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (url, opt = {}) => {
  url = String(url);
  if (url.startsWith('https://api.xpag.global')) {
    assert.equal(opt.headers['X-Client-Id'], 'xpag_id_teste'); assert.equal(opt.headers['X-Client-Secret'], XSECRET);
    if (url.endsWith('/cashin')) {
      const b = JSON.parse(opt.body); xp.pedidos.push(b);
      if (xp.modo === 'timeout-uma-vez') { xp.modo = 'ok'; throw Object.assign(new Error('timeout'), { name: 'TimeoutError' }); }
      if (xp.modo === 'moeda') return json(403, { ok: false, error: 'Moeda não habilitada', error_code: 'currency_not_enabled' });
      // mesmo external_id → mesma cobrança (idempotente)
      const ja = [...xp.cobrancas.values()].find(c => c.external_id === b.external_id);
      if (ja) return json(200, ja.resposta);
      const rn = 'ars_' + crypto.randomBytes(4).toString('hex');
      const assinc = xp.modo === 'assincrono';
      const resposta = { ok: true, currency: 'ARS', amount: b.amount, fee: 30, method: 'BANK_TRANSFER', request_number: rn, transaction_id: rn, status: 'pending',
        awaiting_instruction: assinc, transfer_type: assinc ? '' : 'BANK_TRANSFER',
        payee_data: assinc ? null : { name: 'XPAG SERVICIOS SA', accountNumber: '0000031000000000012345', bankName: 'BANCO TESTE' } };
      xp.cobrancas.set(rn, { external_id: b.external_id, amount: b.amount, status: 'pending', resposta });
      return json(200, resposta);
    }
    if (url.includes('/consult-transaction')) {
      const q = new URL(url).searchParams;
      const c = xp.cobrancas.get(q.get('request_number')) || [...xp.cobrancas.values()].find(x => x.external_id === q.get('external_id'));
      if (!c) return json(404, { ok: false, error: 'não encontrado', error_code: 'deposit_not_found' });
      return json(200, { ok: true, type: 'cashin', status: c.status, amount: c.amount, currency: 'ARS', external_id: c.external_id, request_number: c.resposta.request_number,
        awaiting_instruction: false, payee_data: { name: 'XPAG SERVICIOS SA', accountNumber: '0000031000000000099999', bankName: 'BANCO TESTE' } });
    }
    return json(404, { ok: false, error_code: 'not_found' });
  }
  if (url.startsWith('https://api.stripe.com')) {
    assert.equal(opt.headers.Authorization, 'Bearer sk_test_teste');
    if (url.endsWith('/payment_intents') && opt.method === 'POST') {
      const b = Object.fromEntries(new URLSearchParams(opt.body)); sp.pedidos.push({ body: b, idem: opt.headers['Idempotency-Key'] });
      const ja = [...sp.pis.values()].find(p => p._idem === opt.headers['Idempotency-Key']);
      if (ja) return json(200, ja);
      const id = 'pi_' + crypto.randomBytes(6).toString('hex');
      const pi = { id, object: 'payment_intent', amount: Number(b.amount), currency: b.currency, status: 'requires_payment_method', client_secret: id + '_secret_x', metadata: { reference: b['metadata[reference]'] }, _idem: opt.headers['Idempotency-Key'] };
      sp.pis.set(id, pi); return json(200, pi);
    }
    const m = /\/payment_intents\/(pi_[a-z0-9]+)$/.exec(url);
    if (m) return sp.pis.get(m[1]) ? json(200, sp.pis.get(m[1])) : json(404, { error: { message: 'no such', code: 'resource_missing' } });
    if (url.includes('/payment_intents?limit=1')) return json(200, { object: 'list', data: [] });
    return json(404, { error: { message: 'x' } });
  }
  return realFetch(url, opt);
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-teste-'));
Object.keys(process.env).filter(k => /KV_REST_API|UPSTASH/.test(k)).forEach(k => delete process.env[k]);
Object.assign(process.env, {
  SEM_LISTEN: '1', DATA_FILE: path.join(dir, 'pedidos.json'), XPAG_ENV: 'production', XPAG_CLIENT_ID: 'xpag_id_teste', XPAG_CLIENT_SECRET: XSECRET,
  STRIPE_SECRET_KEY: 'sk_test_teste', STRIPE_PUBLISHABLE_KEY: 'pk_test_teste', STRIPE_WEBHOOK_SECRET: SWH, ADMIN_SENHA: 'segredo', META_TOKEN: '', SITE_URL: 'https://tuhistoria.example', PAIS: 'AR',
});
const { default: app } = await import('../server.js');
const srv = app.listen(0); await new Promise(r => srv.once('listening', r));
const B = 'http://127.0.0.1:' + srv.address().port;
test.after(() => { srv.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const post = (rota, corpo) => realFetch(B + rota, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(corpo) });
const iniciar = (extra = {}) => post('/pagamento/iniciar', { intentId: 'intent_' + crypto.randomUUID(), metodo: 'transferencia', email: 'maria.gonzalez@gmail.com', nome: 'María González', quizData: { child_name_full: 'Lucía', has_discount: 'Sim' }, obCartinha: true, ...extra });
const statusDe = async ref => (await realFetch(B + '/status/' + ref)).json();
const db = () => JSON.parse(fs.readFileSync(process.env.DATA_FILE, 'utf8'));
const cobrancaDe = ref => [...xp.cobrancas.values()].find(c => c.external_id === ref);
const whXPag = (corpo, { secret = XSECRET } = {}) => {
  const raw = JSON.stringify(corpo);
  return realFetch(B + '/webhooks/xpag', { method: 'POST', headers: { 'content-type': 'application/json', 'X-Webhook-Signature': crypto.createHmac('sha256', secret).update(raw).digest('hex') }, body: raw });
};
const whStripe = (tipo, obj, { secret = SWH, ts = Math.floor(Date.now() / 1000) } = {}) => {
  const raw = JSON.stringify({ id: 'evt_' + crypto.randomUUID(), type: tipo, data: { object: obj } });
  const sig = crypto.createHmac('sha256', secret).update(ts + '.' + raw).digest('hex');
  return realFetch(B + '/webhooks/stripe', { method: 'POST', headers: { 'content-type': 'application/json', 'Stripe-Signature': `t=${ts},v1=${sig}` }, body: raw });
};

test('/config mostra os dois métodos, preços em ARS e só a chave pública da Stripe', async () => {
  const c = await (await realFetch(B + '/config')).json();
  assert.equal(c.moeda, 'ARS'); assert.equal(c.pais, 'AR');
  assert.deepEqual(c.metodos, ['transferencia', 'cartao']);
  assert.equal(c.stripe.pk, 'pk_test_teste');
  assert.ok(!JSON.stringify(c).includes('sk_test') && !JSON.stringify(c).includes(XSECRET));
  assert.equal(c.precos.base, 29900);
});

test('transferência: cobrança ARS com o total do servidor, CVU na resposta e webhook_url do site', async () => {
  const r = await iniciar({ total: 1, documento: '20-12345678-6' });
  const d = await r.json();
  assert.equal(r.status, 200);
  assert.equal(d.total, 18800); // 29.900 − 15.000 + 3.900
  assert.equal(d.instrucao.cvu, '0000031000000000012345');
  assert.equal(d.instrucao.titular, 'XPAG SERVICIOS SA');
  const b = xp.pedidos.at(-1);
  assert.equal(b.currency, 'ARS'); assert.equal(b.method, 'BANK_TRANSFER'); assert.equal(b.amount, 18800);
  assert.equal(b.name, 'María González'); assert.equal(b.document, '20123456786'); assert.equal(b.document_type, 'CUIT');
  assert.equal(b.external_id, d.reference); assert.equal(b.webhook_url, 'https://tuhistoria.example/webhooks/xpag');
  assert.equal(b.generateCheckout, false);
  assert.equal(db().pedidos[d.reference].metodo, 'transferencia');
});

test('CUIT com dígito verificador errado é recusado sem chamar a XPag', async () => {
  const n = xp.pedidos.length;
  const r = await iniciar({ documento: '20123456780' });
  assert.equal(r.status, 400); assert.equal((await r.json()).code, 'CUIT_INVALIDO');
  assert.equal(xp.pedidos.length, n);
});

test('nome de uma palavra não chega aos provedores', async () => {
  const n = xp.pedidos.length;
  const r = await iniciar({ nome: 'María' });
  assert.equal(r.status, 400); assert.equal((await r.json()).code, 'NOME_INVALIDO');
  assert.equal(xp.pedidos.length, n);
});

test('CVU assíncrono: a resposta vem sem CVU e o /status entrega quando a XPag tiver', async () => {
  xp.modo = 'assincrono';
  try {
    const d = await (await iniciar()).json();
    assert.equal(d.aguardando, true); assert.equal(d.instrucao, null);
    const s = await statusDe(d.reference);
    assert.equal(s.status, 'pending'); assert.equal(s.instrucao.cvu, '0000031000000000099999');
  } finally { xp.modo = 'ok'; }
});

test('repetir a mesma tentativa não cria outra cobrança; mudar os dados → 409', async () => {
  const intentId = 'intent_' + crypto.randomUUID();
  const a = await (await iniciar({ intentId })).json();
  const n = xp.cobrancas.size;
  const b = await (await iniciar({ intentId })).json();
  assert.equal(a.reference, b.reference); assert.equal(xp.cobrancas.size, n);
  const c = await iniciar({ intentId, obExtras: true });
  assert.equal(c.status, 409);
});

test('timeout na XPag: repete uma vez com o mesmo external_id', async () => {
  xp.modo = 'timeout-uma-vez';
  const r = await iniciar();
  assert.equal(r.status, 200);
  const [x, y] = xp.pedidos.slice(-2);
  assert.equal(x.external_id, y.external_id);
});

test('ARS não liberado na conta XPag: erro claro e falha registada', async () => {
  xp.modo = 'moeda';
  try {
    const r = await iniciar();
    assert.equal(r.status, 502);
    assert.ok(db().falhas.some(f => f.codigo === 'currency_not_enabled'));
  } finally { xp.modo = 'ok'; }
});

test('webhook XPag assinado e confirmado marca pago; repetido não processa de novo', async () => {
  const d = await (await iniciar()).json();
  const c = cobrancaDe(d.reference);
  const ev = { type: 'cashin', status: 'confirmed', amount: c.amount, fee: 30, net_amount: c.amount - 30, currency: 'ARS', external_id: d.reference, e2e: 'E' + d.reference, method: 'BANK_TRANSFER' };
  assert.equal((await whXPag(ev)).status, 200);
  assert.equal(db().pedidos[d.reference].status, 'pago');
  assert.equal((await statusDe(d.reference)).status, 'approved');
  const nLogs = db().logs.length;
  assert.equal((await whXPag(ev)).status, 200);
  assert.equal(db().logs.length, nLogs);
});

test('webhook XPag com valor diferente do pedido é ignorado', async () => {
  const d = await (await iniciar()).json();
  await whXPag({ type: 'cashin', status: 'confirmed', amount: 1, currency: 'ARS', external_id: d.reference, e2e: 'E-x' + d.reference });
  assert.equal(db().pedidos[d.reference].status, 'pendente');
});

test('webhook XPag com assinatura falsa dizendo "confirmed" NÃO marca pago (a XPag, consultada, diz pending)', async () => {
  const d = await (await iniciar()).json();
  const r = await whXPag({ type: 'cashin', status: 'confirmed', amount: 18800, currency: 'ARS', external_id: d.reference, e2e: 'E-f' + d.reference }, { secret: 'errado' });
  assert.equal(r.status, 200);
  assert.equal(db().pedidos[d.reference].status, 'pendente');
  // ...mas se a XPag confirmar de verdade, a mesma chamada sem assinatura libera (por consulta)
  cobrancaDe(d.reference).status = 'confirmed';
  await new Promise(r => setTimeout(r, 3100));
  await whXPag({ external_id: d.reference }, { secret: 'errado' });
  assert.equal(db().pedidos[d.reference].status, 'pago');
});

test('cartão: PaymentIntent em ARS (centavos), só cartão, Idempotency-Key por pedido; browser recebe o client_secret', async () => {
  const r = await iniciar({ metodo: 'cartao' });
  const d = await r.json();
  assert.equal(r.status, 200);
  assert.ok(d.clientSecret.startsWith('pi_'));
  const { body, idem } = sp.pedidos.at(-1);
  assert.equal(body.amount, '1880000'); assert.equal(body.currency, 'ars'); assert.equal(body['payment_method_types[0]'], 'card');
  assert.equal(body['metadata[reference]'], d.reference); assert.equal(idem, 'pi-' + d.reference);
  assert.equal(body.receipt_email, 'maria.gonzalez@gmail.com');
});

test('cartão: consulta succeeded → pago; webhook payment_intent.succeeded assinado também', async () => {
  const a = await (await iniciar({ metodo: 'cartao' })).json();
  const piA = db().pedidos[a.reference].stripePi;
  sp.pis.get(piA).status = 'succeeded';
  assert.equal((await statusDe(a.reference)).status, 'approved');
  assert.equal(db().pedidos[a.reference].status, 'pago');

  const b = await (await iniciar({ metodo: 'cartao' })).json();
  const pi = sp.pis.get(db().pedidos[b.reference].stripePi);
  const r = await whStripe('payment_intent.succeeded', { ...pi, status: 'succeeded' });
  assert.equal(r.status, 200);
  assert.equal(db().pedidos[b.reference].status, 'pago');
});

test('cartão recusado: continua pendente (pode tentar de novo) e o motivo fica no pedido', async () => {
  const d = await (await iniciar({ metodo: 'cartao' })).json();
  const pi = sp.pis.get(db().pedidos[d.reference].stripePi);
  await whStripe('payment_intent.payment_failed', { ...pi, status: 'requires_payment_method', last_payment_error: { code: 'card_declined', decline_code: 'insufficient_funds', message: 'Fondos insuficientes' } });
  const p = db().pedidos[d.reference];
  assert.equal(p.status, 'pendente'); assert.equal(p.motivoFalha.codigo, 'insufficient_funds');
});

test('webhook Stripe: assinatura errada ou antiga → 400; valor diferente → ignorado', async () => {
  const d = await (await iniciar({ metodo: 'cartao' })).json();
  const pi = sp.pis.get(db().pedidos[d.reference].stripePi);
  assert.equal((await whStripe('payment_intent.succeeded', { ...pi, status: 'succeeded' }, { secret: 'whsec_errado' })).status, 400);
  assert.equal((await whStripe('payment_intent.succeeded', { ...pi, status: 'succeeded' }, { ts: Math.floor(Date.now() / 1000) - 3600 })).status, 400);
  await whStripe('payment_intent.succeeded', { ...pi, status: 'succeeded', amount: 100 });
  assert.equal(db().pedidos[d.reference].status, 'pendente');
});

test('/registrar-falha ignora tipos fora da lista', async () => {
  const n = db().falhas.length;
  await realFetch(B + '/registrar-falha', { method: 'POST', body: JSON.stringify({ tipo: 'qualquer', email: 'x' }) });
  await realFetch(B + '/registrar-falha', { method: 'POST', body: JSON.stringify({ tipo: 'pagamento_falhou', erroCodigo: 'card_declined' }) });
  await new Promise(r => setTimeout(r, 100));
  assert.equal(db().falhas.length, n + 1);
});

test('rotas antigas da Zenith já não existem', async () => {
  assert.equal((await post('/criar-sessao-pagamento', {})).status, 404);
  assert.equal((await post('/webhooks/zenith', {})).status, 404);
});
