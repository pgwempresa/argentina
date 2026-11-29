// Testes unitários dos clientes XPag e Stripe (sem rede).
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { criarXPag, validarAssinaturaXPag, mapearEstadoXPag, instrucaoTransferencia, cuitValido } from '../xpag.js';
import { criarStripe, validarWebhookStripe, mapearEstadoStripe, formEncode } from '../stripe.js';

const resp = (s, o) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json' } });

test('XPag: credenciais nos cabeçalhos, erro pelo error_code, 5xx/timeout = incerto', async () => {
  let visto;
  const x = criarXPag({ clientId: 'id', clientSecret: 'sec', fetch: async (u, o) => { visto = { u, o }; return resp(422, { ok: false, error: 'mínimo', error_code: 'amount_below_min' }); } });
  await assert.rejects(x.cashin({ currency: 'ARS' }), e => e.code === 'amount_below_min' && e.http === 422 && !e.incerto);
  assert.equal(visto.u, 'https://api.xpag.global/cashin');
  assert.equal(visto.o.headers['X-Client-Id'], 'id'); assert.equal(visto.o.headers['X-Client-Secret'], 'sec');
  const y = criarXPag({ clientId: 'id', clientSecret: 'sec', fetch: async () => { throw Object.assign(new Error(), { name: 'TimeoutError' }); } });
  await assert.rejects(y.consultar({ external_id: 'a' }), e => e.incerto && e.code === 'TIMEOUT');
  const z = criarXPag({ clientId: 'id', clientSecret: 'sec', fetch: async () => resp(422, { ok: false, error_code: 'provider_unavailable' }) });
  await assert.rejects(z.cashin({}), e => e.incerto);
  await assert.rejects(criarXPag({ clientId: '', clientSecret: '' }).cashin({}), e => e.code === 'XPAG_SEM_CREDENCIAIS');
});

test('XPag: assinatura do webhook = HMAC-SHA256 hex do corpo bruto com o client_secret', () => {
  const raw = '{"status":"confirmed"}';
  const sig = crypto.createHmac('sha256', 's3cr3t').update(raw).digest('hex');
  assert.equal(validarAssinaturaXPag({ rawBody: raw, signature: sig, secret: 's3cr3t' }), true);
  assert.equal(validarAssinaturaXPag({ rawBody: raw + ' ', signature: sig, secret: 's3cr3t' }), false);
  assert.equal(validarAssinaturaXPag({ rawBody: raw, signature: '', secret: 's3cr3t' }), false);
});

test('XPag: estados e instrução da transferência', () => {
  assert.equal(mapearEstadoXPag('confirmed'), 'approved');
  assert.equal(mapearEstadoXPag('pending'), 'pending');
  assert.equal(mapearEstadoXPag('expired'), 'expired');
  assert.equal(mapearEstadoXPag('med'), 'refunded');
  assert.deepEqual(instrucaoTransferencia({ payee_data: { name: 'XPAG SA', accountNumber: '0000031000000000012345', bankName: 'BANCO' } }),
    { cvu: '0000031000000000012345', titular: 'XPAG SA', banco: 'BANCO' });
  assert.equal(instrucaoTransferencia({ awaiting_instruction: true, payee_data: null }), null);
  assert.deepEqual(instrucaoTransferencia({ checkout_url: 'https://pay.xpag.global/x' }), { checkoutUrl: 'https://pay.xpag.global/x' });
  assert.equal(instrucaoTransferencia({ checkout_url: 'javascript:alert(1)' }), null);
});

test('CUIT/CUIL: dígito verificador', () => {
  assert.equal(cuitValido('20-12345678-6'), true);
  assert.equal(cuitValido('30693307062'), true);
  assert.equal(cuitValido('20123456780'), false);
  assert.equal(cuitValido('123'), false);
});

test('Stripe: form-encoding com objetos e listas; Bearer + Idempotency-Key', async () => {
  assert.equal(formEncode({ a: 1, b: { c: 'x' }, d: ['card'], e: undefined }).toString(), 'a=1&b%5Bc%5D=x&d%5B0%5D=card');
  let visto;
  const s = criarStripe({ secretKey: 'sk_test_1', fetch: async (u, o) => { visto = o; return resp(402, { error: { message: 'declined', code: 'card_declined', type: 'card_error' } }); } });
  await assert.rejects(s.criarPaymentIntent({ amount: 100 }, 'idem-1'), e => e.code === 'card_declined' && !e.incerto);
  assert.equal(visto.headers.Authorization, 'Bearer sk_test_1'); assert.equal(visto.headers['Idempotency-Key'], 'idem-1');
});

test('Stripe: assinatura do webhook (t + v1), prazo de 5 min', () => {
  const raw = '{"id":"evt_1"}', t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', 'whsec_x').update(`${t}.${raw}`).digest('hex');
  assert.deepEqual(validarWebhookStripe({ rawBody: raw, header: `t=${t},v1=${v1}`, secret: 'whsec_x' }), { ok: true });
  assert.equal(validarWebhookStripe({ rawBody: raw, header: `t=${t},v1=${'0'.repeat(64)}`, secret: 'whsec_x' }).motivo, 'assinatura');
  assert.equal(validarWebhookStripe({ rawBody: raw, header: `t=${t - 600},v1=${v1}`, secret: 'whsec_x' }).motivo, 'fora_do_prazo');
  assert.equal(mapearEstadoStripe('succeeded'), 'approved');
  assert.equal(mapearEstadoStripe('requires_payment_method'), 'pending');
});
