// Colômbia (PAIS=CO): Nequi (notificação no app; cai para QR se o número não tiver Nequi), Bre-B e cartão em COP.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const XSECRET = 'xpag_secret_co';
const xp = { pedidos: [], cobrancas: new Map(), semNequi: false };
const sp = { pedidos: [] };
const ut = [];
const lp = { pedidos: [], tx: new Map(), semInstrucao: false };
const realFetch = globalThis.fetch;
const json = (s, o) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (url, opt = {}) => {
  url = String(url);
  if (url.startsWith('https://api.xpag.global/cashin')) {
    const b = JSON.parse(opt.body); xp.pedidos.push(b);
    if (b.amount < 10000) return json(422, { ok: false, error: 'mínimo 10.000 COP', error_code: 'amount_below_min' });
    const rn = 'cop_' + crypto.randomBytes(4).toString('hex');
    let r = { ok: true, currency: 'COP', amount: b.amount, fee: 500, request_number: rn, transaction_id: rn, status: 'pending', transfer_type: 'QR', awaiting_instruction: false, method_requested: b.method };
    if (b.method === 'NEQUI_QR') r = { ...r, method: 'NEQUI_QR', code: '00020101021226NEQUI', copy_paste: '00020101021226NEQUI', qr_url: 'https://quickchart.io/qr?x', expire_minutes: 45 };
    else r = { ...r, method: 'BREB', code: '00020101021226BREB', copy_paste: '00020101021226BREB', qr_url: 'https://quickchart.io/qr?y', breb_key: '@XPAG0000ABCDEF12', expire_minutes: 15,
      payee_data: { transferType: 'QR', qr: '00020101021226BREB', key: '@XPAG0000ABCDEF12' } };
    xp.cobrancas.set(b.external_id, { ...b, status: 'pending' });
    return json(200, r);
  }
  if (url.startsWith('https://api.xpag.global/') && opt.headers?.['X-Client-Id'] === 'chave_ruim_123') return json(401, { ok: false, error: 'invalid credentials', error_code: 'unauthorized' });
  if (url.startsWith('https://api.xpag.global/consult-transaction')) {
    const c = xp.cobrancas.get(new URL(url).searchParams.get('external_id')) || [...xp.cobrancas.values()][0];
    return json(200, { ok: true, type: 'cashin', status: c.status, amount: c.amount, currency: 'COP', external_id: c.external_id });
  }
  if (url.startsWith('https://sandbox.api.leonapay.com.br/')) {
    assert.equal(opt.headers['x-api-key'], 'leonapay_test_chave_de_teste_123');
    const u = new URL(url);
    if (u.pathname === '/api/v2/payments' && opt.method === 'POST') {
      const b = JSON.parse(opt.body); lp.pedidos.push({ ...b, idem: opt.headers['idempotency-key'] });
      if (!b.payer?.phone) return json(400, { success: false, error: { category: 'VALIDATION', leonapayCode: 'LP400_LATAM_INPUT', message: 'payer.phone is required', field: 'payer.phone', retryable: false } });
      if (!b.payer?.taxId) return json(400, { success: false, error: { category: 'VALIDATION', leonapayCode: 'LP400_LATAM_INPUT', message: 'payer.taxId is required', retryable: false } });
      const id = 'lp_' + crypto.randomBytes(4).toString('hex');
      lp.tx.set(id, { id, reference: b.reference, status: 'PENDING', method: b.method, currency: b.currency, amount: b.amount, consultas: 0 });
      return json(201, { success: true, leonapayCode: 'LP201', data: { id, reference: b.reference, status: 'PENDING', method: b.method, currency: b.currency, amount: b.amount, fee: 3792.5 } });
    }
    const m = u.pathname.match(/^\/api\/v2\/transactions\/(.+)$/);
    if (m) {
      const t = lp.tx.get(m[1]); if (!t) return json(404, { success: false, error: { leonapayCode: 'LP404' } });
      t.consultas++;
      const na = !lp.semInstrucao && t.consultas >= 1 ? { nextAction: { type: 'PAYMENT_KEY', keyType: 'ALPHA', keyValue: '@LPKEY' + t.id.slice(-4).toUpperCase(), expiresAt: new Date(Date.now() + 15 * 60e3).toISOString() } } : {};
      return json(200, { success: true, data: { id: t.id, reference: t.reference, status: t.status, method: t.method, currency: t.currency, amount: t.pago ?? t.amount, ...na } });
    }
    if (u.pathname === '/api/v2/payment-methods') return json(200, { success: true, data: [{ method: 'BREB', currency: 'COP', available: true }, { method: 'NEQUI', currency: 'COP', available: true }] });
    return json(404, { success: false });
  }
  if (url.startsWith('https://api.utmify.com.br/')) {
    assert.equal(opt.headers['x-api-token'], 'utmify_teste');
    ut.push(JSON.parse(opt.body));
    return json(200, { OK: true, data: {}, result: 'SUCCESS' });
  }
  if (url.startsWith('https://api.stripe.com/v1/payment_intents/pi_co1')) {
    return json(200, { id: 'pi_co1', amount: 1190000, currency: 'cop', status: sp.status || 'requires_payment_method', metadata: { reference: sp.ref } });
  }
  if (url.startsWith('https://api.stripe.com/v1/payment_intents')) {
    const b = Object.fromEntries(new URLSearchParams(opt.body)); sp.pedidos.push(b);
    return json(200, { id: 'pi_co1', amount: Number(b.amount), currency: b.currency, status: 'requires_payment_method', client_secret: 'pi_co1_secret', metadata: { reference: b['metadata[reference]'] } });
  }
  return realFetch(url, opt);
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-co-'));
Object.keys(process.env).filter(k => /KV_REST_API|UPSTASH/.test(k)).forEach(k => delete process.env[k]);
Object.assign(process.env, {
  SEM_LISTEN: '1', PAIS: 'CO', DATA_FILE: path.join(dir, 'pedidos.json'), XPAG_ENV: 'production', XPAG_CLIENT_ID: 'xpag_id_co', XPAG_CLIENT_SECRET: XSECRET,
  STRIPE_SECRET_KEY: 'sk_test_co', STRIPE_PUBLISHABLE_KEY: 'pk_test_co', STRIPE_WEBHOOK_SECRET: 'whsec_co', ADMIN_SENHA: 'x', META_TOKEN: '', UTMIFY_TOKEN: 'utmify_teste', SITE_URL: 'https://co.example', LEONAPAY_API_KEY: 'leonapay_test_chave_de_teste_123', LEONAPAY_WEBHOOK_SECRET: 'whsec_teste_leona',
});
const { default: app } = await import('../server.js');
const srv = app.listen(0); await new Promise(r => srv.once('listening', r));
const B = 'http://127.0.0.1:' + srv.address().port;
test.after(() => { srv.close(); fs.rmSync(dir, { recursive: true, force: true }); });
const iniciar = extra => realFetch(B + '/pagamento/iniciar', { method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ intentId: 'intent_' + crypto.randomUUID(), metodo: 'nequi', celular: '300 123 4567', email: 'maria.rodriguez@gmail.com', nome: 'María Rodríguez', quizData: { has_discount: 'Sim' }, ...extra }) });
const db = () => JSON.parse(fs.readFileSync(process.env.DATA_FILE, 'utf8'));

test('/config: COP, métodos Nequi, Bre-B e cartão; preços em pesos colombianos', async () => {
  const c = await (await realFetch(B + '/config')).json();
  assert.equal(c.pais, 'CO'); assert.equal(c.moeda, 'COP');
  assert.deepEqual(c.metodos, ['nequi', 'breb', 'cartao']);
  assert.equal(c.precos.base, 23900);
});

test('Nequi: cobrança por QR (NEQUI_QR, como manda a doc da XPag), valor inteiro em COP, sem celular obrigatório', async () => {
  const d = await (await iniciar({ celular: '' })).json();
  assert.equal(d.total, 11900); // 23.900 − 12.000 ≈ R$ 20
  const b = xp.pedidos.at(-1);
  assert.equal(b.currency, 'COP'); assert.equal(b.method, 'NEQUI_QR'); assert.equal(b.amount, 11900); assert.equal(b.phone, undefined);
  assert.equal(b.name, undefined); assert.equal(b.document, undefined);
  assert.equal(d.instrucao.metodo, 'NEQUI_QR'); assert.equal(d.instrucao.qr, '00020101021226NEQUI');
  assert.ok(d.reference.startsWith('sh-co-'));
  assert.equal(b.webhook_url, 'https://co.example/webhooks/xpag');
});

test('cliente pede o MESMO pagamento de novo → recebe o que já está aberto (sem nova cobrança nem nova venda)', async () => {
  const dados = { metodo: 'breb', celular: '', email: 'repete.pagamento@gmail.com', nome: 'Ana Gómez' };
  const n = xp.pedidos.length, utAntes = ut.length;
  const a = await (await iniciar(dados)).json();
  await new Promise(r => setTimeout(r, 50)); // venda gerada vai depois da resposta
  const b = await (await iniciar(dados)).json(); // outro intentId (cliente voltou e clicou de novo)
  assert.equal(b.reference, a.reference);
  assert.deepEqual(b.instrucao, a.instrucao);
  assert.ok(b.criadoEm);
  assert.equal(xp.pedidos.length, n + 1);
  await new Promise(r => setTimeout(r, 50));
  assert.equal(ut.filter(v => v.orderId === a.reference).length, 1);
  assert.equal(ut.length, utAntes + 1);
  // mudou o valor (pôs um extra) → é outro pedido de verdade
  const c = await (await iniciar({ ...dados, obCartinha: true })).json();
  assert.notEqual(c.reference, a.reference);
  // mudou o método → outro pedido
  const d = await (await iniciar({ ...dados, metodo: 'nequi', celular: '3001112233' })).json();
  assert.notEqual(d.reference, a.reference);
  assert.equal(xp.pedidos.length, n + 3);
});

test('pagamento igual que já foi pago → o próximo é um pedido novo', async () => {
  const dados = { metodo: 'breb', celular: '', email: 'ja.pagou@gmail.com', nome: 'Luis Pérez' };
  const a = await (await iniciar(dados)).json();
  const raw = JSON.stringify({ type: 'cashin', status: 'confirmed', amount: a.total, currency: 'COP', external_id: a.reference, e2e: 'E-co-reuso', method: 'BREB' });
  await realFetch(B + '/webhooks/xpag', { method: 'POST', headers: { 'content-type': 'application/json', 'X-Webhook-Signature': crypto.createHmac('sha256', XSECRET).update(raw).digest('hex') }, body: raw });
  assert.equal(db().pedidos[a.reference].status, 'pago');
  const b = await (await iniciar(dados)).json();
  assert.notEqual(b.reference, a.reference);
});

test('Colômbia: basta o primeiro nome (como no quiz); número ou letra solta continua recusado', async () => {
  const ok = await iniciar({ metodo: 'breb', celular: '', nome: 'Diana', email: 'so.nome@gmail.com' });
  assert.equal(ok.status, 200);
  for (const nome of ['', 'D', 'Diana 2']) {
    const r = await iniciar({ metodo: 'breb', celular: '', nome, email: 'nome.ruim@gmail.com' });
    assert.equal(r.status, 400);
  }
});

test('pedido na URL: /pagamento/:ref devolve a tela de pagamento sem dados pessoais', async () => {
  const a = await (await iniciar({ metodo: 'breb', celular: '', email: 'url.pedido@gmail.com', nome: 'Rosa' })).json();
  const d = await (await realFetch(B + '/pagamento/' + a.reference)).json();
  assert.equal(d.status, 'pending'); assert.equal(d.metodo, 'breb'); assert.equal(d.instrucao.chave, a.instrucao.chave);
  assert.equal(d.emailMasc, 'ur•••@gmail.com'); assert.equal(d.nome, undefined); assert.equal(d.quizData, undefined);
  assert.equal((await realFetch(B + '/pagamento/sh-co-naoexiste')).status, 404);
});

test('renovar pagamento vencido: nova cobrança com os dados guardados, MESMA venda (sem outra compra nem outro pedido na UTMify)', async () => {
  const a = await (await iniciar({ metodo: 'breb', celular: '', email: 'renova@gmail.com', nome: 'Lucía', obCartinha: true })).json();
  await new Promise(r => setTimeout(r, 60));
  const nX = xp.pedidos.length, nUt = ut.length;
  const r = await realFetch(B + '/pagamento/' + a.reference + '/renovar', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ metodo: 'nequi', intentId: 'intent_' + crypto.randomUUID() }) });
  const d = await r.json();
  assert.equal(r.status, 200); assert.notEqual(d.reference, a.reference); assert.equal(d.renovado, true);
  assert.equal(d.total, a.total);                    // mesmos bumps
  assert.equal(xp.pedidos.length, nX + 1); assert.equal(xp.pedidos.at(-1).method, 'NEQUI_QR');
  await new Promise(r => setTimeout(r, 60));
  assert.equal(ut.length, nUt);                      // não mandou outro pendente
  const novo = db().pedidos[d.reference];
  assert.equal(novo.renovadoDe, a.reference); assert.equal(novo.utmifyId, a.reference);
  assert.equal(novo.quizData.has_discount, 'Sim'); assert.equal(novo.nome, 'Lucía');
  // pagou o renovado → a UTMify aprova o pedido ORIGINAL
  const raw = JSON.stringify({ type: 'cashin', status: 'confirmed', amount: d.total, currency: 'COP', external_id: d.reference, e2e: 'E-renova', method: 'NEQUI' });
  await realFetch(B + '/webhooks/xpag', { method: 'POST', headers: { 'content-type': 'application/json', 'X-Webhook-Signature': crypto.createHmac('sha256', XSECRET).update(raw).digest('hex') }, body: raw });
  await new Promise(r => setTimeout(r, 60));
  const ult = ut.at(-1);
  assert.equal(ult.orderId, a.reference); assert.equal(ult.status, 'paid');
  const p = await (await realFetch(B + '/pagamento/' + d.reference)).json();
  assert.equal(p.status, 'approved');
});

test('Bre-B: llave, QR e validade de 15 min', async () => {
  const d = await (await iniciar({ metodo: 'breb', celular: '' })).json();
  assert.equal(xp.pedidos.at(-1).method, 'BREB');
  assert.equal(d.instrucao.chave, '@XPAG0000ABCDEF12'); assert.equal(d.instrucao.qr, '00020101021226BREB');
  assert.equal(d.instrucao.expiraMin, 15);
  assert.ok(db().pedidos[d.reference].expiraEm);
});

test('métodos de outro país são recusados (transferência AR na Colômbia)', async () => {
  const r = await iniciar({ metodo: 'transferencia' });
  assert.equal(r.status, 400);
});

test('webhook confirmado (assinado) marca pago', async () => {
  const d = await (await iniciar({ metodo: 'breb' })).json();
  const raw = JSON.stringify({ type: 'cashin', status: 'confirmed', amount: 11900, currency: 'COP', external_id: d.reference, e2e: 'E-co-1', method: 'BREB' });
  const r = await realFetch(B + '/webhooks/xpag', { method: 'POST', headers: { 'content-type': 'application/json', 'X-Webhook-Signature': crypto.createHmac('sha256', XSECRET).update(raw).digest('hex') }, body: raw });
  assert.equal(r.status, 200);
  assert.equal(db().pedidos[d.reference].status, 'pago');
});

test('cartão: PaymentIntent em COP (centavos)', async () => {
  await iniciar({ metodo: 'cartao' });
  const b = sp.pedidos.at(-1);
  assert.equal(b.currency, 'cop'); assert.equal(b.amount, '1190000'); assert.equal(b['metadata[site]'], 'tu-historia-co');
});

const espera = ms => new Promise(r => setTimeout(r, ms));

test('UTMify com status real: Bre-B gerado = pendente; confirmado = aprovado (uma vez cada)', async () => {
  const n = ut.length;
  const d = await (await iniciar({ metodo: 'breb', obCartinha: true, utms: { utm_source: 'FB', utm_campaign: 'camp|1', src: 'x' } })).json();
  await espera(150);
  const v = ut.slice(n).find(x => x.orderId === d.reference);
  assert.ok(v, 'venda enviada à UTMify');
  assert.equal(v.status, 'waiting_payment'); assert.equal(v.approvedDate, null);
  assert.equal(v.paymentMethod, 'pix'); assert.equal(v.platform, 'TuHistoria');
  assert.equal(v.commission.currency, 'COP'); assert.equal(v.commission.totalPriceInCents, 1480000); // 11.900 + 2.900
  assert.deepEqual(v.products.map(x => [x.id, x.priceInCents]), [['libro-personalizado', 1190000], ['carta-nino-dios', 290000]]);
  assert.equal(v.trackingParameters.utm_campaign, 'camp|1'); assert.equal(v.trackingParameters.src, 'x');
  assert.match(v.createdAt, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  assert.equal(v.customer.country, 'CO');
  // Facebook já contou na geração
  assert.equal(db().pedidos[d.reference].metaEnviado, true);
  assert.ok(db().logs.some(l => l.tipo === 'venda_gerada' && l.pedido === d.reference));
  // pagamento confirmado → aprovado na UTMify (mesmo createdAt), e só uma vez
  const raw = JSON.stringify({ type: 'cashin', status: 'confirmed', amount: 14800, currency: 'COP', external_id: d.reference, e2e: 'E-co-utm', method: 'BREB' });
  const wh = () => realFetch(B + '/webhooks/xpag', { method: 'POST', headers: { 'content-type': 'application/json', 'X-Webhook-Signature': crypto.createHmac('sha256', XSECRET).update(raw).digest('hex') }, body: raw });
  await wh(); await wh();
  await espera(150);
  const envios = ut.filter(x => x.orderId === d.reference);
  assert.deepEqual(envios.map(x => x.status), ['waiting_payment', 'paid']);
  assert.equal(envios[1].createdAt, envios[0].createdAt); assert.ok(envios[1].approvedDate);
  assert.equal(db().pedidos[d.reference].status, 'pago');
});

test('UTMify: Bre-B que vence sem pagar continua pendente (só pendente e aprovado)', async () => {
  const d = await (await iniciar({ metodo: 'breb' })).json();
  await espera(120);
  const raw = JSON.stringify({ type: 'cashin', status: 'expired', amount: 11900, currency: 'COP', external_id: d.reference, e2e: 'E-co-exp', method: 'BREB' });
  await realFetch(B + '/webhooks/xpag', { method: 'POST', headers: { 'content-type': 'application/json', 'X-Webhook-Signature': crypto.createHmac('sha256', XSECRET).update(raw).digest('hex') }, body: raw });
  await espera(120);
  assert.deepEqual(ut.filter(x => x.orderId === d.reference).map(x => x.status), ['waiting_payment']);
});

test('cartão: só conta como venda quando a Stripe aprova (não ao abrir o pagamento)', async () => {
  const n = ut.length;
  const d = await (await iniciar({ metodo: 'cartao' })).json();
  await espera(100);
  assert.equal(ut.slice(n).filter(x => x.orderId === d.reference).length, 0);
  sp.status = 'succeeded'; sp.ref = d.reference;
  const s = await (await realFetch(B + '/status/' + d.reference)).json();
  assert.equal(s.status, 'approved');
  await espera(100);
  const v = ut.slice(n).find(x => x.orderId === d.reference);
  assert.equal(v.status, 'paid'); assert.equal(v.paymentMethod, 'credit_card');
  sp.status = undefined;
});

test('admin desliga Nequi/Bre-B: some do checkout, nova cobrança é recusada, vencido vai para o cartão; pendente continua valendo', async () => {
  const login = await realFetch(B + '/api/admin/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ senha: 'x' }) });
  const ck = login.headers.get('set-cookie').split(';')[0];
  const adm = (id, ligado) => realFetch(B + '/api/admin/metodos', { method: 'POST', headers: { 'content-type': 'application/json', cookie: ck }, body: JSON.stringify({ id, ligado }) });
  assert.equal((await realFetch(B + '/api/admin/metodos')).status, 401); // sem sessão não mexe
  // um pagamento Nequi gerado ANTES de desligar
  const antes = await (await iniciar({ email: 'antes.desligar@gmail.com' })).json();
  assert.ok(antes.reference);
  assert.equal((await adm('nequi', false)).status, 200);
  const r = await adm('breb', false); assert.equal(r.status, 200);
  assert.deepEqual((await r.json()).metodos.map(m => [m.id, m.ligado]), [['nequi', false], ['breb', false], ['cartao', true]]);
  assert.deepEqual((await (await realFetch(B + '/config')).json()).metodos, ['cartao']);
  // desligar o último não deixa (ninguém pagaria)
  assert.equal((await adm('cartao', false)).status, 400);
  // nova cobrança Nequi é recusada
  assert.equal((await iniciar({ email: 'depois.desligar@gmail.com' })).status, 400);
  // o pendente continua consultável (o cliente ainda pode pagar)
  assert.equal((await (await realFetch(B + '/pagamento/' + antes.reference)).json()).status, 'pending');
  // renovar um vencido com método desligado → a página leva ao cartão
  const rn = await realFetch(B + '/pagamento/' + antes.reference + '/renovar', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(rn.status, 409); assert.equal((await rn.json()).code, 'METODO_DESLIGADO');
  // religa tudo
  await adm('nequi', true); await adm('breb', true);
  assert.deepEqual((await (await realFetch(B + '/config')).json()).metodos, ['nequi', 'breb', 'cartao']);
});

test('admin → Pagamentos: chave errada é recusada no teste; chave boa vale na hora; ordem e gateway; segredo nunca volta', async () => {
  const login = await realFetch(B + '/api/admin/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ senha: 'x' }) });
  const ck = login.headers.get('set-cookie').split(';')[0];
  const post = (u, b) => realFetch(B + u, { method: 'POST', headers: { 'content-type': 'application/json', cookie: ck }, body: JSON.stringify(b) });
  const est = async () => (await realFetch(B + '/api/admin/pagamentos', { headers: { cookie: ck } })).json();
  assert.equal((await realFetch(B + '/api/admin/pagamentos')).status, 401);
  let d = await est();
  assert.deepEqual(d.gateways.map(g => g.id), ['xpag', 'leonapay', 'stripe']);
  const seg = d.gateways.find(g => g.id === 'xpag').campos.find(f => f.k === 'clientSecret');
  assert.equal(seg.valor, '••••' + XSECRET.slice(-4)); assert.equal(seg.origem, 'servidor');
  assert.ok(!JSON.stringify(d).includes(XSECRET) && !JSON.stringify(d).includes('sk_test_co') && !JSON.stringify(d).includes('whsec_co'));
  // formato errado
  let r = await post('/api/admin/gateways/stripe', { cred: { secretKey: 'abc' } });
  assert.equal(r.status, 400); assert.match((await r.json()).erro, /formato/);
  // XPag recusa a chave → não salva
  r = await post('/api/admin/gateways/xpag', { cred: { clientId: 'chave_ruim_123', clientSecret: 'qualquer_coisa_1' } });
  assert.equal(r.status, 400); const e = await r.json(); assert.ok(e.testeFalhou); assert.match(e.erro, /recusou/);
  assert.equal((await est()).gateways.find(g => g.id === 'xpag').campos.find(f => f.k === 'clientId').valor, 'xpag_id_co');
  // chave boa: testa, salva e a próxima cobrança já usa
  r = await post('/api/admin/gateways/xpag', { cred: { clientId: 'xpag_id_novo', clientSecret: 'segredo_novo_123' } });
  assert.equal(r.status, 200);
  d = await r.json(); const cid = d.gateways.find(g => g.id === 'xpag').campos.find(f => f.k === 'clientId');
  assert.equal(cid.valor, 'xpag_id_novo'); assert.equal(cid.origem, 'painel');
  const n = xp.pedidos.length;
  assert.ok((await (await iniciar({ email: 'chave.nova@gmail.com' })).json()).reference);
  assert.equal(xp.pedidos.length, n + 1);
  // volta às chaves do servidor
  r = await post('/api/admin/gateways/xpag', { limpar: true }); assert.equal(r.status, 200);
  assert.equal((await r.json()).gateways.find(g => g.id === 'xpag').campos.find(f => f.k === 'clientId').valor, 'xpag_id_co');
  // ordem no checkout
  r = await post('/api/admin/metodos/ordem', { ordem: ['cartao', 'nequi', 'breb'] }); assert.equal(r.status, 200);
  assert.deepEqual((await (await realFetch(B + '/config')).json()).metodos, ['cartao', 'nequi', 'breb']);
  assert.equal((await post('/api/admin/metodos/ordem', { ordem: ['cartao'] })).status, 400);
  // gateway que não processa o método
  assert.equal((await post('/api/admin/metodos', { id: 'cartao', gateway: 'xpag' })).status, 400);
  // desligar o gateway Stripe tira o cartão; desligar também a XPag é bloqueado
  r = await post('/api/admin/gateways/stripe', { ligado: false }); assert.equal(r.status, 200);
  assert.deepEqual((await (await realFetch(B + '/config')).json()).metodos, ['nequi', 'breb']);
  assert.equal((await post('/api/admin/gateways/xpag', { ligado: false })).status, 400);
  await post('/api/admin/gateways/stripe', { ligado: true });
  await post('/api/admin/metodos/ordem', { ordem: ['nequi', 'breb', 'cartao'] });
  const h = (await est()).historico.map(x => x.mensagem).join(' | ');
  assert.match(h, /XPag: chaves trocadas/); assert.ok(!h.includes('segredo_novo_123'));
});

test('LeonaPay: Nequi pelo gateway LeonaPay pede documento e celular, gera llave Bre-B (COP inteiro), webhook assinado confirma; assinatura falsa não confirma sozinha', async () => {
  const login = await realFetch(B + '/api/admin/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ senha: 'x' }) });
  const ck = login.headers.get('set-cookie').split(';')[0];
  const post = (u, b) => realFetch(B + u, { method: 'POST', headers: { 'content-type': 'application/json', cookie: ck }, body: JSON.stringify(b) });
  // painel: LeonaPay aparece, conectada, e Nequi pode ir por ela
  let d = await (await realFetch(B + '/api/admin/pagamentos', { headers: { cookie: ck } })).json();
  const g = d.gateways.find(x => x.id === 'leonapay'); assert.ok(g && g.configurado); assert.equal(g.modo, 'sandbox');
  assert.ok(!JSON.stringify(d).includes('leonapay_test_chave_de_teste_123'));
  assert.deepEqual(d.metodos.find(m => m.id === 'nequi').gateways.map(x => x.id), ['xpag', 'leonapay']);
  assert.equal((await (await realFetch(B + '/api/admin/gateways/leonapay/testar', { method: 'POST', headers: { cookie: ck, 'content-type': 'application/json' }, body: '{}' })).json()).ok, true);
  assert.equal((await post('/api/admin/metodos', { id: 'nequi', gateway: 'leonapay' })).status, 200);
  const cfg = await (await realFetch(B + '/config')).json();
  assert.deepEqual(cfg.dadosPagador, ['nequi']);
  // sem documento / celular → recusa antes de cobrar
  const n0 = lp.pedidos.length;
  let r = await iniciar({ email: 'leona.cliente@gmail.com', celular: '' });
  assert.equal(r.status, 400); assert.equal((await r.json()).code, 'DOCUMENTO_INVALIDO');
  r = await iniciar({ email: 'leona.cliente@gmail.com', documento: '1.020.304.050', celular: '12345' });
  assert.equal(r.status, 400); assert.equal((await r.json()).code, 'CELULAR_INVALIDO');
  assert.equal(lp.pedidos.length, n0);
  // completo → cobra na LeonaPay e devolve a llave já na resposta
  r = await iniciar({ email: 'leona.cliente@gmail.com', documento: '1.020.304.050', tipoDoc: 'cc', celular: '300 123 4567', quizData: { has_discount: 'Sim' } });
  assert.equal(r.status, 200); const p = await r.json();
  const env = lp.pedidos.at(-1);
  assert.equal(env.method, 'BREB'); assert.equal(env.instructionType, 'KEY'); assert.equal(env.currency, 'COP');
  assert.equal(env.amount, 11900); assert.ok(Number.isInteger(env.amount));
  assert.deepEqual(env.payer, { name: 'María Rodríguez', email: 'leona.cliente@gmail.com', phone: '+573001234567', taxId: '1020304050', documentType: 'CC' });
  assert.match(env.idem, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.match(p.instrucao.chave, /^@LPKEY/); assert.ok(p.instrucao.expiraMin >= 14 && p.instrucao.expiraMin <= 15);
  const ped = db().pedidos[p.reference]; assert.equal(ped.gateway, 'leonapay'); assert.ok(ped.leonaId);
  // webhook com assinatura FALSA de "pago": não libera (consulta diz PENDING)
  const corpo = JSON.stringify({ id: 'evt_1', event: 'payment.paid', data: { id: ped.leonaId, reference: p.reference, status: 'PAID', amount: 11900, currency: 'COP' } });
  const ts = String(Math.floor(Date.now() / 1000));
  let w = await realFetch(B + '/webhooks/leonapay', { method: 'POST', headers: { 'content-type': 'application/json', 'x-leonapay-timestamp': ts, 'x-leonapay-event-id': 'evt_1', 'x-leonapay-signature': 'sha256=' + 'a'.repeat(64) }, body: corpo });
  assert.equal(w.status, 200); assert.equal(db().pedidos[p.reference].status, 'pendente');
  // pagou de verdade (consulta PAID) + webhook assinado → pago
  lp.tx.get(ped.leonaId).status = 'PAID';
  await new Promise(r => setTimeout(r, 2100));
  const sig = 'sha256=' + crypto.createHmac('sha256', 'whsec_teste_leona').update(`${ts}.evt_2.${corpo}`, 'utf8').digest('hex');
  w = await realFetch(B + '/webhooks/leonapay', { method: 'POST', headers: { 'content-type': 'application/json', 'x-leonapay-timestamp': ts, 'x-leonapay-event-id': 'evt_2', 'x-leonapay-signature': sig }, body: corpo });
  assert.equal(w.status, 200); assert.equal(db().pedidos[p.reference].status, 'pago');
  // volta o Nequi para a XPag (os outros testes contam com ela)
  await post('/api/admin/metodos', { id: 'nequi', gateway: 'xpag' });
  assert.deepEqual((await (await realFetch(B + '/config')).json()).dadosPagador, []);
});

test('LeonaPay: pagou a menos não libera; llave atrasada chega pela consulta /status', async () => {
  const login = await realFetch(B + '/api/admin/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ senha: 'x' }) });
  const ck = login.headers.get('set-cookie').split(';')[0];
  const post = (u, b) => realFetch(B + u, { method: 'POST', headers: { 'content-type': 'application/json', cookie: ck }, body: JSON.stringify(b) });
  await post('/api/admin/metodos', { id: 'breb', gateway: 'leonapay' });
  lp.semInstrucao = true;
  const r = await iniciar({ metodo: 'breb', email: 'leona.atraso@gmail.com', documento: '52123456', celular: '3109876543' });
  const p = await r.json(); lp.semInstrucao = false;
  assert.equal(p.aguardando, true); assert.equal(p.instrucao, null);
  const st = await (await realFetch(B + '/status/' + p.reference)).json();
  assert.equal(st.status, 'pending'); assert.match(st.instrucao.chave, /^@LPKEY/);
  const ped = db().pedidos[p.reference]; const t = lp.tx.get(ped.leonaId);
  t.status = 'PAID'; t.pago = 5000;
  await new Promise(r => setTimeout(r, 4100));
  assert.equal((await (await realFetch(B + '/status/' + p.reference)).json()).status, 'pending');
  assert.equal(db().pedidos[p.reference].status, 'pendente');
  await post('/api/admin/metodos', { id: 'breb', gateway: 'xpag' });
});
