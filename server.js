// Tu Historia — servidor do funil (Express). Um código, dois países: PAIS=CO (padrão) ou PAIS=AR.
//   AR: transferência ARS por CVU (XPag) + cartão (Stripe)
//   CO: Nequi e Bre-B em COP (XPag) + cartão (Stripe)
// Roda local (npm start) e na Vercel (export default app).
//   GET  /config               preços (ARS), pixels e métodos ligados
//   POST /pagamento/iniciar    XPag (CVU / Nequi / Bre-B) ou cartão (Stripe: PaymentIntent)
//   GET  /status/:id           estado do pedido (approved | pending | expired | rejected) + dados da transferência
//   POST /webhooks/xpag        avisos da XPag (assinatura HMAC; sem assinatura válida → confirmado por consulta)
//   POST /webhooks/stripe      avisos da Stripe (Stripe-Signature; sem secret → confirmado por consulta)
//   POST /registrar-falha      falhas detetadas na página (lista fechada de campos)
//   GET  /admin/               painel (public/admin) + /api/admin/* com sessão
// Os arquivos de /public são servidos pelo express.static localmente e pela CDN da Vercel.

import 'dotenv/config';
import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { criarXPag, XPAG_SANDBOX, validarAssinaturaXPag, mapearEstadoXPag, instrucaoPagamento, cuitValido, celularCO } from './xpag.js';
import { criarStripe, validarWebhookStripe, mapearEstadoStripe } from './stripe.js';
import { criarLeona, validarAssinaturaLeona, mapearEstadoLeona, instrucaoLeona, idemLeona, documentoCO, TIPOS_DOC_CO, ambienteLeona } from './leonapay.js';
import { vendaUtmify, enviarUtmify } from './utmify.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const env = process.env;

// ─────────────────────────── Configuração ───────────────────────────
const PORT          = Number(env.PORT || 3000);
// ── Países ── preços em centavos (1 peso = 100) — inteiros, sem erro de arredondamento.
// A Stripe recebe em centavos; a XPag em pesos (centavos / 100).
const PAISES = {
  AR: {
    moeda: 'ARS', prefixo: 'sh-ar-', metodos: ['transferencia', 'cartao'],
    GR: { base: 2990000, discount: 1500000, colorir: 390000, colorirOriginal: 790000, expressa: 290000, expressaOriginal: 590000,
          extras: 690000, extrasOriginal: 1390000, cartinha: 390000 },
  },
  CO: {
    moeda: 'COP', prefixo: 'sh-co-', metodos: ['nequi', 'breb', 'cartao'],
    // ticket ≈ R$ 20 (cotação ~590 COP/BRL em nov/2026): 23.900 − 12.000 = 11.900 COP.
    // A XPag exige no mínimo 10.000 COP por cobrança — não baixar o ticket disso.
    GR: { base: 2390000, discount: 1200000, colorir: 290000, colorirOriginal: 590000, expressa: 190000, expressaOriginal: 390000,
          extras: 490000, extrasOriginal: 990000, cartinha: 290000 },
  },
};
const PAIS          = PAISES[String(env.PAIS || '').toUpperCase()] ? String(env.PAIS).toUpperCase() : 'CO';
const CFG           = PAISES[PAIS];
const MOEDA         = CFG.moeda;
// método da página → method da XPag (cartão vai para a Stripe)
// CO: a doc da XPag diz que os dois trilhos pagam por QR (NEQUI_QR é o padrão; o push cai sempre no QR)
const METODO_XPAG   = { transferencia: 'BANK_TRANSFER', nequi: 'NEQUI_QR', breb: 'BREB' };
const ehXPag        = m => !!METODO_XPAG[m]; // método local (QR / llave / transferência), seja qual for o gateway
// LeonaPay: [method, instructionType]. Nequi também vai por llave Bre-B: no celular ninguém escaneia o próprio QR,
// e o app Nequi paga llaves (Bre-B → Envía plata con llaves) — o fluxo que já converte.
const METODO_LEONA  = { nequi: ['BREB', 'KEY'], breb: ['BREB', 'KEY'] };
const NOME_METODO   = { transferencia: 'Transferência (CVU)', nequi: 'Nequi', breb: 'Bre-B', cartao: 'Cartão' };
const PIXEL_ID      = env.META_PIXEL_ID || '2140188446636514';  // Meta (tulibrito.tech)
const META_TOKEN    = env.META_TOKEN || '';      // token da API de Conversões (opcional)
const UTMIFY_TOKEN  = env.UTMIFY_TOKEN || '';    // UTMify: credencial de API (Integrações → Webhooks → Credenciais de API)
const ADMIN_SENHA   = env.ADMIN_SENHA || '';     // senha do /admin
// Upstash ligado pela Vercel: KV_REST_API_URL/TOKEN, com ou sem prefixo (ex.: STORAGE_KV_REST_API_URL)
const KV_PREFIXO    = Object.keys(env).find(k => k.endsWith('KV_REST_API_URL') && env[k])?.slice(0, -'KV_REST_API_URL'.length);
const REDIS_URL     = (KV_PREFIXO != null ? env[KV_PREFIXO + 'KV_REST_API_URL'] : env.UPSTASH_REDIS_REST_URL) || '';
const REDIS_TOKEN   = (KV_PREFIXO != null ? env[KV_PREFIXO + 'KV_REST_API_TOKEN'] : env.UPSTASH_REDIS_REST_TOKEN) || '';

// ─────────────────────────── Gateways ───────────────────────────
// Chaves padrão vêm do .env; o /admin → Pagamentos pode trocar (guardadas no banco, valem sem reiniciar).
// Um gateway novo entra aqui (nome, métodos que atende, campos) + o código de cobrança/consulta dele.
const GATEWAYS = {
  xpag: {
    nome: 'XPag', metodos: ['transferencia', 'nequi', 'breb'], webhook: '/webhooks/xpag', painel: 'https://xpag.global',
    campos: [
      { k: 'ambiente', rotulo: 'Ambiente', opcoes: ['production', 'sandbox'] },
      { k: 'clientId', rotulo: 'Client ID', teste: v => v.length >= 6 },
      { k: 'clientSecret', rotulo: 'Client Secret', secreto: true, teste: v => v.length >= 8 },
    ],
  },
  // LeonaPay (Colômbia): Nequi e Bre-B pagos com llave Bre-B (instructionType KEY) — o mesmo fluxo que já vende
  // (no Nequi: Bre-B → Envía plata con llaves). Exige do pagador cédula e celular.
  leonapay: {
    nome: 'LeonaPay', metodos: ['nequi', 'breb'], webhook: '/webhooks/leonapay', painel: 'https://leonapay.com.br', criaWebhook: true,
    campos: [
      { k: 'apiKey', rotulo: 'API key (leonapay_live_… ou leonapay_test_…)', secreto: true, teste: v => /^leonapay_(live|test)_[\w-]{10,}$/.test(v) },
      { k: 'webhookSecret', rotulo: 'Webhook secret (whsec_…)', secreto: true, opcional: true, teste: v => /^whsec_[\w-]+$/.test(v) },
    ],
  },
  stripe: {
    nome: 'Stripe', metodos: ['cartao'], webhook: '/webhooks/stripe', painel: 'https://dashboard.stripe.com/apikeys',
    campos: [
      { k: 'publishableKey', rotulo: 'Publishable key (pk_…)', teste: v => /^pk_(live|test)_\w+$/.test(v) },
      { k: 'secretKey', rotulo: 'Secret key (sk_… ou rk_…)', secreto: true, teste: v => /^(sk|rk)_(live|test)_\w+$/.test(v) },
      { k: 'webhookSecret', rotulo: 'Webhook secret (whsec_…)', secreto: true, opcional: true, teste: v => /^whsec_\w+$/.test(v) },
    ],
  },
};
const CRED_ENV = {
  xpag: { ambiente: env.XPAG_ENV === 'sandbox' ? 'sandbox' : 'production', clientId: env.XPAG_CLIENT_ID || '', clientSecret: env.XPAG_CLIENT_SECRET || '' },
  stripe: { publishableKey: env.STRIPE_PUBLISHABLE_KEY || '', secretKey: env.STRIPE_SECRET_KEY || '', webhookSecret: env.STRIPE_WEBHOOK_SECRET || '' },
  leonapay: { apiKey: env.LEONAPAY_API_KEY || '', webhookSecret: env.LEONAPAY_WEBHOOK_SECRET || '' },
};
// .env + o que foi salvo no painel (campo vazio no painel = usa o do .env)
function juntarCred(painel = {}) {
  const c = {};
  for (const g of Object.keys(GATEWAYS)) c[g] = { ...CRED_ENV[g], ...Object.fromEntries(Object.entries(painel[g] || {}).filter(([, v]) => v)) };
  // sandbox sem chaves próprias: as públicas de teste da doc (nunca as de produção do .env)
  if (c.xpag.ambiente === 'sandbox' && !painel.xpag?.clientId && CRED_ENV.xpag.ambiente !== 'sandbox') {
    c.xpag.clientId = XPAG_SANDBOX.clientId; c.xpag.clientSecret = XPAG_SANDBOX.clientSecret;
  }
  if (c.xpag.ambiente === 'sandbox') { c.xpag.clientId ||= XPAG_SANDBOX.clientId; c.xpag.clientSecret ||= XPAG_SANDBOX.clientSecret; }
  return c;
}
const novoXPag = c => criarXPag({ clientId: c.clientId, clientSecret: c.clientSecret, timeoutMs: 20000 });
const novoStripe = c => criarStripe({ secretKey: c.secretKey, timeoutMs: 20000 });
const novoLeona = c => criarLeona({ apiKey: c.apiKey, timeoutMs: 20000 });
let XPAG_ENV, XPAG_ID, XPAG_SECRET, TEM_XPAG, xpag, STRIPE_SK, STRIPE_PK, STRIPE_WH, TEM_STRIPE, STRIPE_MODO, stripe;
let LEONA_KEY, LEONA_WH, TEM_LEONA, LEONA_MODO, leona;
let credAtual = '';
function aplicarCredenciais(painel) {
  const c = juntarCred(painel), chave = JSON.stringify(c);
  if (chave === credAtual) return; credAtual = chave;
  XPAG_ENV = c.xpag.ambiente === 'sandbox' ? 'sandbox' : 'production';
  XPAG_ID = c.xpag.clientId; XPAG_SECRET = c.xpag.clientSecret; TEM_XPAG = !!(XPAG_ID && XPAG_SECRET); xpag = novoXPag(c.xpag);
  STRIPE_SK = c.stripe.secretKey; STRIPE_PK = c.stripe.publishableKey; STRIPE_WH = c.stripe.webhookSecret;
  TEM_STRIPE = !!(STRIPE_SK && /^pk_/.test(STRIPE_PK)); STRIPE_MODO = /^sk_live_|^rk_live_/.test(STRIPE_SK) ? 'live' : 'test'; stripe = novoStripe(c.stripe);
  LEONA_KEY = c.leonapay.apiKey; LEONA_WH = c.leonapay.webhookSecret; TEM_LEONA = !!LEONA_KEY; LEONA_MODO = ambienteLeona(LEONA_KEY); leona = novoLeona(c.leonapay);
}
aplicarCredenciais({});
const stripeWhSecret = () => STRIPE_WH;
// Texto na fatura do cartão (máx. 22 caracteres; a Stripe junta ao prefixo da conta)
const STRIPE_DESCRITOR = (env.STRIPE_DESCRITOR || '').replace(/[^A-Za-z0-9 .-]/g, '').slice(0, 22) || undefined;

const PRODUTO = {
  nome: 'Tu Historia',
  imagem: '/img/og-pl.jpg',
};
const GR = CFG.GR;
const emPesos = c => c / 100;
const PRECOS = {
  base: emPesos(GR.base), discount: emPesos(GR.discount), colorir: emPesos(GR.colorir), colorirOriginal: emPesos(GR.colorirOriginal),
  expressa: emPesos(GR.expressa), expressaOriginal: emPesos(GR.expressaOriginal),
};
const ORDER_BUMP = { id: 'historinhas-extras', titulo: '+2 cuentos extra, 100 % personalizados', preco: emPesos(GR.extras), precoOriginal: emPesos(GR.extrasOriginal) };
const ORDER_BUMP_CARTINHA = { id: 'carta-nino-dios', titulo: 'Carta del Niño Dios', preco: emPesos(GR.cartinha), ativo: true };

// ─────────────────────────── Utilitários ───────────────────────────
const isEmail = v => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(v || ''));
const sha256  = v => crypto.createHash('sha256').update(String(v)).digest('hex');
const log     = (...a) => console.log(new Date().toISOString(), ...a);
const comTimeout = (p, ms) => Promise.race([p, new Promise(r => setTimeout(r, ms))]);
const espera  = ms => new Promise(r => setTimeout(r, ms));
const corta   = (v, n = 160) => v == null ? undefined : String(v).slice(0, n);
const ID_OK   = v => /^[A-Za-z0-9_-]{6,120}$/.test(String(v || ''));

// Nome e apelido reais (a XPag concilia a transferência pelo nome do titular da conta)
function normalizarNome(v) {
  const n = String(v || '').normalize('NFC').replace(/\s+/g, ' ').trim();
  const partes = n.split(' ');
  // CO: basta um nome (a XPag preenche o pagador sozinha). AR: nome + sobrenome (a transferência é conciliada pelo titular)
  const ok = partes.length >= (PAIS === 'AR' ? 2 : 1) && partes.every(p => /^[\p{L}][\p{L}'’.-]*$/u.test(p)) && n.replace(/[^\p{L}]/gu, '').length >= 2 && n.length <= 140;
  return ok ? n : null;
}

// O total é sempre recalculado aqui (em centavos): o valor enviado pelo browser é ignorado
export function calcularTotalGr({ quizData = {}, obExtras, obCartinha, addon_colorir, addon_expressa }) {
  let t = GR.base;
  if (quizData.has_discount === 'Sim') t -= GR.discount;
  if (addon_colorir)  t += GR.colorir;
  if (addon_expressa) t += GR.expressa;
  if (obExtras)       t += GR.extras;
  if (obCartinha && ORDER_BUMP_CARTINHA.ativo) t += GR.cartinha;
  return t;
}

function clientIp(req) {
  return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
}

// ─────────────────────────── Armazenamento ───────────────────────────
// Na Vercel: Upstash Redis. Local sem Redis: arquivo data/pedidos.json.
//   pedido:<id>   JSON do pedido (id = reference 'sh-ar-…' / 'sh-co-…' = external_id na XPag = metadata.reference na Stripe)
//   intent:<id>   tentativa de pagamento: dados e resposta (24 h)
//   config:<PAIS> métodos de pagamento desligados no /admin
//   reuso:<hash>  último pagamento XPag com os mesmos dados (1 h) — o cliente que pede de novo recebe o mesmo
//   pi:<id>       PaymentIntent da Stripe → reference do pedido (30 dias)
//   evt:<id>      eventos de webhook já processados (30 dias)
//   gerados / pagos / pendentes   zsets por data
//   falhas / logs                 listas para o /admin
const store = REDIS_URL ? redisStore() : arquivoStore();

function redisStore() {
  async function cmd(...cmds) {
    const r = await fetch(REDIS_URL.replace(/\/$/, '') + '/pipeline', {
      method: 'POST', headers: { Authorization: 'Bearer ' + REDIS_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify(cmds), signal: AbortSignal.timeout(8000),
    });
    const d = await r.json();
    if (!Array.isArray(d)) throw new Error('Redis: ' + JSON.stringify(d).slice(0, 200));
    return d.map(x => { if (x.error) throw new Error('Redis: ' + x.error); return x.result; });
  }
  const pares = a => { const o = []; for (let i = 0; i < a.length; i += 2) o.push({ id: a[i], criado: Number(a[i + 1]) }); return o; };
  return {
    async salvar(p) {
      const agora = String(Date.now());
      await cmd(['SET', 'pedido:' + p.id, JSON.stringify(p)], ['ZADD', 'gerados', agora, p.id], ['ZADD', 'pendentes', agora, p.id]);
    },
    async get(id) { const [v] = await cmd(['GET', 'pedido:' + id]); return v ? JSON.parse(v) : null; },
    async marcarPago(id) {
      const p = await this.get(id);
      if (!p || p.status === 'pago') return null;
      Object.assign(p, { status: 'pago', pagoEm: new Date().toISOString() });
      await cmd(['SET', 'pedido:' + id, JSON.stringify(p)], ['ZADD', 'pagos', String(Date.now()), id], ['ZREM', 'pendentes', id]);
      return p;
    },
    async encerrar(id, status) { // devolve o pedido se o estado mudou
      const p = await this.get(id);
      const mudou = p && p.status !== 'pago' && p.status !== status;
      if (mudou) { p.status = status; p.encerradoEm = new Date().toISOString(); await cmd(['SET', 'pedido:' + id, JSON.stringify(p)]); }
      await cmd(['ZREM', 'pendentes', id]);
      return mudou ? p : null;
    },
    async atualizar(p) { await cmd(['SET', 'pedido:' + p.id, JSON.stringify(p)]); },
    async pendentes() { const [ids] = await cmd(['ZRANGE', 'pendentes', '0', '99', 'WITHSCORES']); return pares(ids); },
    async intent(id) { const [v] = await cmd(['GET', 'intent:' + id]); return v ? JSON.parse(v) : null; },
    async salvarIntent(id, i) { await cmd(['SET', 'intent:' + id, JSON.stringify(i), 'EX', String(86400)]); },
    async config() { const [v] = await cmd(['GET', 'config:' + PAIS]); return v ? JSON.parse(v) : null; },
    async salvarConfig(c) { await cmd(['SET', 'config:' + PAIS, JSON.stringify(c)]); },
    async reuso(hash) { const [v] = await cmd(['GET', 'reuso:' + hash]); return v || null; },
    async salvarReuso(hash, ref) { await cmd(['SET', 'reuso:' + hash, ref, 'EX', String(3600)]); },
    async eventoVisto(id) { const [v] = await cmd(['EXISTS', 'evt:' + id]); return v === 1; },
    async marcarEvento(id) { await cmd(['SET', 'evt:' + id, '1', 'EX', String(30 * 86400)]); },
    async ligarPi(pi, ref) { await cmd(['SET', 'pi:' + pi, ref, 'EX', String(30 * 86400)]); },
    async porPi(pi) { const [v] = await cmd(['GET', 'pi:' + pi]); return v || null; },
    async falha(f) { await cmd(['LPUSH', 'falhas', JSON.stringify(f)], ['LTRIM', 'falhas', '0', '999']); },
    async falhas() { const [l] = await cmd(['LRANGE', 'falhas', '0', '999']); return l.map(v => JSON.parse(v)); },
    async log(e) { await cmd(['LPUSH', 'logs', JSON.stringify(e)], ['LTRIM', 'logs', '0', '1999']); },
    async logs() { const [l] = await cmd(['LRANGE', 'logs', '0', '1999']); return l.map(v => JSON.parse(v)); },
    async listar(lista) {
      const [ids] = await cmd(['ZREVRANGE', lista, '0', '999']);
      if (!ids.length) return [];
      const [vals] = await cmd(['MGET', ...ids.map(i => 'pedido:' + i)]);
      return vals.filter(Boolean).map(v => JSON.parse(v));
    },
  };
}

function arquivoStore() {
  const FILE = env.DATA_FILE || path.join(__dirname, 'data', 'pedidos.json');
  let db = {};
  try { db = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { /* primeiro arranque */ }
  for (const k of ['pedidos', 'gerados', 'pagos', 'pendentes', 'intents', 'eventos', 'pis', 'reusos', 'config']) db[k] ||= {};
  for (const k of ['falhas', 'logs']) db[k] ||= [];
  const gravar = () => { fs.mkdirSync(path.dirname(FILE), { recursive: true }); fs.writeFileSync(FILE, JSON.stringify(db, null, 1)); };
  return {
    async salvar(p) { db.pedidos[p.id] = p; db.gerados[p.id] = db.pendentes[p.id] = Date.now(); gravar(); },
    async get(id) { return db.pedidos[id] || null; },
    async marcarPago(id) {
      const p = db.pedidos[id];
      if (!p || p.status === 'pago') return null;
      Object.assign(p, { status: 'pago', pagoEm: new Date().toISOString() });
      db.pagos[id] = Date.now(); delete db.pendentes[id]; gravar();
      return p;
    },
    async encerrar(id, status) {
      const p = db.pedidos[id];
      const mudou = p && p.status !== 'pago' && p.status !== status;
      if (mudou) { p.status = status; p.encerradoEm = new Date().toISOString(); }
      delete db.pendentes[id]; gravar();
      return mudou ? p : null;
    },
    async atualizar(p) { db.pedidos[p.id] = p; gravar(); },
    async pendentes() { return Object.entries(db.pendentes).map(([id, criado]) => ({ id, criado })); },
    async intent(id) { return db.intents[id] || null; },
    async salvarIntent(id, i) { db.intents[id] = i; gravar(); },
    async config() { return db.config[PAIS] || null; },
    async salvarConfig(c) { db.config[PAIS] = c; gravar(); },
    async reuso(hash) { const r = db.reusos[hash]; return r && r.ate > Date.now() ? r.ref : null; },
    async salvarReuso(hash, ref) {
      const agora = Date.now();
      for (const [h, r] of Object.entries(db.reusos)) if (r.ate < agora) delete db.reusos[h];
      db.reusos[hash] = { ref, ate: agora + 3600e3 }; gravar();
    },
    async eventoVisto(id) { return !!db.eventos[id]; },
    async marcarEvento(id) { db.eventos[id] = Date.now(); gravar(); },
    async ligarPi(pi, ref) { db.pis[pi] = ref; gravar(); },
    async porPi(pi) { return db.pis[pi] || null; },
    async falha(f) { db.falhas.unshift(f); db.falhas = db.falhas.slice(0, 1000); gravar(); },
    async falhas() { return db.falhas; },
    async log(e) { db.logs.unshift(e); db.logs = db.logs.slice(0, 2000); gravar(); },
    async logs() { return db.logs; },
    async listar(lista) { return Object.entries(db[lista]).sort((a, b) => b[1] - a[1]).map(([id]) => db.pedidos[id]).filter(Boolean); },
  };
}

// ─────────────────────── Métodos ligados (/admin) ───────────────────────
// Desligar um método no painel tira-o só das NOVAS cobranças (ex.: gateway fora do ar).
// Pagamentos já gerados continuam valendo (webhook, consulta, tela de pagamento) até pagar ou vencer.
// config (banco): { metodos: { nequi: { ligado, gateway } }, ordem: [...], gateways: { xpag: { ligado, cred } } }
let painelCfg = { em: 0, c: {} };
async function configPainel(forcar) {
  if (forcar || Date.now() - painelCfg.em > 5000) {
    const c = await comTimeout(store.config().catch(() => undefined), 3000);
    if (c !== undefined) {
      const n = c || {};
      // formato antigo: { metodosDesligados: [...] }
      if (Array.isArray(n.metodosDesligados) && !n.metodos) n.metodos = Object.fromEntries(n.metodosDesligados.map(m => [m, { ligado: false }]));
      painelCfg = { em: Date.now(), c: n };
      aplicarCredenciais(Object.fromEntries(Object.entries(n.gateways || {}).map(([g, v]) => [g, v.cred || {}])));
    } else painelCfg.em = Date.now();
  }
  return painelCfg.c;
}
await configPainel(true);
const gatewaysDoMetodo = m => Object.keys(GATEWAYS).filter(g => GATEWAYS[g].metodos.includes(m));
const gatewayDe = (m, c = painelCfg.c) => { const g = c.metodos?.[m]?.gateway; return gatewaysDoMetodo(m).includes(g) ? g : gatewaysDoMetodo(m)[0]; };
const gatewayLigado = (g, c = painelCfg.c) => c.gateways?.[g]?.ligado !== false;
const temChavesGw = g => (g === 'stripe' ? TEM_STRIPE : g === 'xpag' ? TEM_XPAG : g === 'leonapay' ? TEM_LEONA : false);
// gateway de um pedido já criado (pedidos antigos não guardavam: cartão = Stripe, o resto = XPag)
const gwDoPedido = p => p.gateway || (p.metodo === 'cartao' ? 'stripe' : 'xpag');
// LeonaPay pede cédula e celular do pagador
const pedeDadosPagador = m => gatewayDe(m) === 'leonapay';
const temChaves = m => temChavesGw(gatewayDe(m));
const ordemMetodos = (c = painelCfg.c) => { const o = (c.ordem || []).filter(m => CFG.metodos.includes(m)); return [...o, ...CFG.metodos.filter(m => !o.includes(m))]; };
const metodoAtivo = (m, c = painelCfg.c) => c.metodos?.[m]?.ligado !== false && gatewayLigado(gatewayDe(m, c), c);
async function metodosVenda() { const c = await configPainel(); return ordemMetodos(c).filter(m => metodoAtivo(m, c)); }

// ─────────────────────────── Logs ───────────────────────────
// nivel: erro | aviso | sucesso | info
async function registrarLog(nivel, tipo, dados = {}) {
  const e = { em: new Date().toISOString(), pais: PAIS, nivel, tipo, ...dados };
  for (const k of Object.keys(e)) if (e[k] === undefined || e[k] === '') delete e[k];
  await comTimeout(store.log(e).catch(err => log('[logs] erro ao guardar', err.message)), 3000);
}
const resumoPedido = p => p ? {
  pedido: p.id, reference: p.reference, email: p.email, cliente: p.nome, total: p.total, metodo: p.metodo,
  crianca: p.quizData?.child_name_full,
} : {};
// Evita repetir o mesmo aviso — no máximo 1 por chave por minuto
const ultimoAviso = new Map();
function avisoUmaVez(chave) {
  const agora = Date.now();
  if ((ultimoAviso.get(chave) || 0) > agora - 60e3) return false;
  ultimoAviso.set(chave, agora);
  if (ultimoAviso.size > 5000) ultimoAviso.clear();
  return true;
}
async function registrarFalha(req, tipo, dados = {}) {
  const f = { em: new Date().toISOString(), pais: PAIS, tipo, ip: clientIp(req), ...dados };
  log('[falha]', tipo, JSON.stringify(dados));
  await Promise.all([
    comTimeout(store.falha(f).catch(e => log('[falhas] erro ao guardar', e.message)), 3000),
    registrarLog('erro', tipo, { ...dados, ip: f.ip }),
  ]);
}

// ─────────────────────────── Estado dos pagamentos ───────────────────────────
// pedido.metodo: 'transferencia' | 'nequi' | 'breb' (XPag, external_id = reference) | 'cartao' (Stripe, metadata.reference)

// O que a XPag ou a Stripe devolve tem de bater com o pedido guardado antes de liberar qualquer coisa
function confereXPag(pedido, d) {
  if (!pedido || !d) return 'sem_dados';
  if (d.external_id != null && String(d.external_id) !== pedido.reference) return 'external_id';
  if (d.currency != null && String(d.currency).toUpperCase() !== MOEDA) return 'currency';
  // pagou a mais (arredondou para cima) libera; a menos não libera
  if (d.amount != null && Number(d.amount) * 100 < pedido.amount - 1) return 'amount: pagou ' + Number(d.amount) + ' de ' + pedido.amount / 100;
  return null;
}
function confereStripe(pedido, pi) {
  if (!pedido || !pi) return 'sem_dados';
  if (pi.id !== pedido.stripePi) return 'payment_intent';
  if (pi.metadata?.reference != null && pi.metadata.reference !== pedido.reference) return 'reference';
  if (Number(pi.amount) !== pedido.amount) return 'amount';
  if (String(pi.currency || '').toUpperCase() !== MOEDA) return 'currency';
  return null;
}

async function registrarStatus(pedido, status, origem, req) {
  try {
    if (status === 'approved') {
      const p = await store.marcarPago(pedido.id);
      if (p) {
        log('[pago]', p.id);
        await Promise.all([registrarLog('sucesso', 'pagamento_confirmado', { ...resumoPedido(p), metodo: p.metodo, origem }), vendaGerada(p, req, origem, 'paid')]);
      }
    } else if (status === 'expired' || status === 'rejected') {
      const p = await store.encerrar(pedido.id, status);
      // na UTMify continua pendente (o dono só quer pendente e aprovado)
      if (p) await registrarLog('aviso', status === 'expired' ? 'pagamento_expirado' : 'pagamento_recusado', { ...resumoPedido(p), metodo: p.metodo, origem, codigo: p.motivoFalha?.codigo, mensagem: p.motivoFalha?.mensagem });
    } else if (status === 'refunded') {
      if (avisoUmaVez('estorno:' + pedido.id)) await Promise.all([registrarLog('aviso', 'pagamento_estornado', { ...resumoPedido(pedido), metodo: pedido.metodo, origem }), utmify(pedido, 'refunded')]);
    }
  } catch (e) { log('[pedidos] erro ao atualizar', pedido.id, e.message); }
}

// Consulta autenticada (servidor → XPag/Stripe). Devolve { status, instrucao? }.
async function consultarPedido(pedido) {
  if (gwDoPedido(pedido) === 'leonapay') {
    if (!pedido.leonaId) return { status: 'pending' };
    const t = await leona.consultar(pedido.leonaId);
    if (!pedido.instrucao) {
      const instr = instrucaoLeona(t);
      if (instr) {
        instr.metodo = METODO_LEONA[pedido.metodo]?.join(' ');
        if (instr.expiraEm) pedido.expiraEm = instr.expiraEm; delete instr.expiraEm;
        pedido.instrucao = instr; await store.atualizar(pedido).catch(() => {});
      }
    }
    let status = mapearEstadoLeona(t.status);
    if (status === 'approved') {
      const div = confereLeona(pedido, t);
      if (div) {
        if (avisoUmaVez('div:' + pedido.id)) await registrarLog('erro', 'pagamento_divergente', { ...resumoPedido(pedido), campo: div, mensagem: 'Pagamento LeonaPay confirmado não confere com o pedido — não foi liberado' });
        status = 'pending';
      }
    }
    if ((status === 'rejected' || status === 'expired') && t.error && !pedido.motivoFalha?.codigo) {
      pedido.motivoFalha = { codigo: corta(t.error.leonapayCode, 80), mensagem: corta(t.error.message, 300) };
      await store.atualizar(pedido).catch(() => {});
    }
    return { status, instrucao: pedido.instrucao };
  }
  if (gwDoPedido(pedido) === 'xpag' && ehXPag(pedido.metodo)) {
    let r = await xpag.consultar(pedido.xpagRequest ? { request_number: pedido.xpagRequest } : { external_id: pedido.reference });
    // busca por external_id devolve uma lista { count, payments: [...] }
    if (Array.isArray(r.payments)) r = r.payments.find(x => x.external_id === pedido.reference) || r.payments[0] || {};
    // ARS é assíncrono: o CVU pode chegar só na consulta (awaiting_instruction: false)
    if (!pedido.instrucao) {
      const instr = instrucaoPagamento(r);
      if (instr) { pedido.instrucao = instr; await store.atualizar(pedido).catch(() => {}); }
    }
    let status = mapearEstadoXPag(r.status);
    if (status === 'approved') {
      const div = confereXPag(pedido, r);
      if (div) {
        if (avisoUmaVez('div:' + pedido.id)) await registrarLog('erro', 'pagamento_divergente', { ...resumoPedido(pedido), campo: div, mensagem: 'Transferência confirmada não confere com o pedido — não foi liberado' });
        status = 'pending';
      }
    }
    return { status, instrucao: pedido.instrucao };
  }
  if (pedido.metodo === 'cartao') {
    if (!pedido.stripePi) return { status: 'pending' };
    const pi = await stripe.paymentIntent(pedido.stripePi);
    let status = mapearEstadoStripe(pi.status);
    const erro = pi.last_payment_error;
    if (erro && !pedido.motivoFalha?.codigo) {
      pedido.motivoFalha = { codigo: corta(erro.decline_code || erro.code, 80), mensagem: corta(erro.message, 300) };
      await store.atualizar(pedido).catch(() => {});
    }
    if (status === 'approved') {
      const div = confereStripe(pedido, pi);
      if (div) {
        if (avisoUmaVez('div:' + pedido.id)) await registrarLog('erro', 'pagamento_divergente', { ...resumoPedido(pedido), campo: div, mensagem: 'Pagamento com cartão não confere com o pedido — não foi liberado' });
        status = 'pending';
      }
    }
    return { status };
  }
  return { status: 'pending' };
}

// O pagamento confirmado tem de ser deste pedido, nesta moeda e pelo valor (pagar a mais libera; a menos não)
function confereLeona(pedido, t) {
  if (t.reference && t.reference !== pedido.reference) return 'reference: ' + corta(t.reference, 60);
  if (t.currency && String(t.currency).toUpperCase() !== MOEDA) return 'moeda: ' + corta(t.currency, 10);
  if (t.amount != null && Number(t.amount) < pedido.total - 1) return 'amount: pagou ' + Number(t.amount) + ' de ' + pedido.total;
  return null;
}

// Cache curto do status por pedido: vários polls seguidos geram uma só consulta
const statusCache = new Map(); // id -> { status, ate }
function cacheStatus(id, status, ms) {
  statusCache.set(id, { status, ate: Date.now() + ms, instrucao: statusCache.get(id)?.instrucao });
  if (statusCache.size > 5000) for (const [k, v] of statusCache) if (v.ate < Date.now()) statusCache.delete(k);
}

// ─────────────────────────── Meta (API de Conversões) ───────────────────────────
// Pagamento confirmado = compra no Facebook. Mesmo eventID do Pixel no browser → conta uma vez só.
async function metaPurchase(p, req) {
  if (!META_TOKEN) return;
  const ip = (req && clientIp(req)) || p.ip, ua = (req && req.get('user-agent')) || p.ua, pagina = (req && req.get('referer')) || p.pagina;
  const [fn, ...resto] = p.nome.toLowerCase().split(' ');
  const user_data = {
    em: [sha256(p.email.trim().toLowerCase())],
    fn: [sha256(fn)], ln: resto.length ? [sha256(resto.join(' '))] : undefined,
    country: [sha256(PAIS.toLowerCase())],
    client_ip_address: ip || undefined,
    client_user_agent: ua || undefined,
    fbp: p.fbp || undefined, fbc: p.fbc || undefined,
  };
  const body = {
    data: [{
      event_name: 'Purchase', event_time: Math.floor(Date.now() / 1000), event_id: 'purchase_' + p.id,
      action_source: 'website', event_source_url: pagina || undefined, user_data,
      custom_data: { value: p.total, currency: MOEDA, content_name: PRODUTO.nome, order_id: p.id },
    }],
  };
  try {
    const r = await fetch(`https://graph.facebook.com/v21.0/${PIXEL_ID}/events?access_token=${encodeURIComponent(META_TOKEN)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
    });
    if (!r.ok) {
      const txt = (await r.text()).slice(0, 300);
      log('[meta] Purchase', r.status, txt);
      if (avisoUmaVez('meta:' + r.status)) await registrarLog('aviso', 'meta_capi', { pedido: p.id, http: r.status, mensagem: txt });
    }
  } catch (e) {
    log('[meta] erro', e.message);
    if (avisoUmaVez('meta:rede')) await registrarLog('aviso', 'meta_capi', { pedido: p.id, mensagem: 'Sem resposta da Meta: ' + e.message });
  }
}

// Compra confirmada → Meta (API de Conversões), uma vez por pedido. Vem do webhook, da consulta ou da página;
// o Pixel no browser usa o mesmo eventID ('purchase_' + id), então a Meta conta uma vez só.
async function enviarCompra(pedido, req) {
  const p = (await store.get(pedido.id).catch(() => null)) || pedido;
  if (p.metaEnviado) return;
  p.metaEnviado = true;
  await comTimeout(Promise.all([metaPurchase(p, req), store.atualizar(p)]), 5000);
}

// ── UTMify ──
// Itens do pedido (centavos da moeda local): a soma bate com pedido.amount
function produtosDoPedido(p) {
  const itens = [{ id: 'libro-personalizado', name: 'Libro personalizado', priceInCents: GR.base - (p.quizData?.has_discount === 'Sim' ? GR.discount : 0) }];
  if (p.addon_colorir)  itens.push({ id: 'version-colorear', name: 'Versión para colorear', priceInCents: GR.colorir });
  if (p.addon_expressa) itens.push({ id: 'entrega-expres', name: 'Entrega exprés', priceInCents: GR.expressa });
  if (p.obExtras)       itens.push({ id: ORDER_BUMP.id, name: ORDER_BUMP.titulo, priceInCents: GR.extras });
  if (p.obCartinha && ORDER_BUMP_CARTINHA.ativo) itens.push({ id: ORDER_BUMP_CARTINHA.id, name: ORDER_BUMP_CARTINHA.titulo, priceInCents: GR.cartinha });
  const soma = itens.reduce((s, x) => s + x.priceInCents, 0);
  if (soma !== p.amount) return [{ id: 'pedido-tu-historia', name: PRODUTO.nome, priceInCents: p.amount }];
  return itens;
}
// Envia (ou atualiza) a venda na UTMify com o status REAL, uma vez por status. Nunca trava o checkout.
//   Só dois status (pedido do dono): gerada → pendente (waiting_payment) · confirmada → aprovada (paid).
//   Venceu sem pagar continua pendente. Exceção: estorno de uma venda aprovada → refunded.
const UTMIFY_DE = {
  waiting_payment: [undefined],
  paid: [undefined, 'waiting_payment'],                 // pagamento que chega depois de vencer também vale
  refunded: ['paid'], chargedback: ['paid', 'refunded'],
};
async function utmify(pedido, status) {
  if (!UTMIFY_TOKEN || ehTeste(pedido)) return;
  const p = (await store.get(pedido.id).catch(() => null)) || pedido;
  if (p.utmifyStatus === status || !UTMIFY_DE[status]?.includes(p.utmifyStatus)) return;
  const aprovadoEm = status === 'paid' ? new Date().toISOString() : p.utmifyAprovadoEm;
  const r = await enviarUtmify(UTMIFY_TOKEN, vendaUtmify(p, { status, moeda: MOEDA, pais: PAIS, produtos: produtosDoPedido(p), aprovadoEm }));
  if (r.ok) {
    p.utmifyStatus = status; if (status === 'paid') p.utmifyAprovadoEm = aprovadoEm;
    await store.atualizar(p).catch(() => {});
    pedido.utmifyStatus = status;
  } else if (avisoUmaVez('utmify:' + (r.http || r.motivo))) {
    await registrarLog('aviso', 'utmify', { pedido: p.id, status, http: r.http, codigo: r.motivo, mensagem: corta(r.corpo, 300) });
  }
}

// Regra do dono: VENDA GERADA = COMPRA NO FACEBOOK (Purchase no Pixel + API de Conversões, mesmo eventID, uma vez).
// XPag: assim que a cobrança (Nequi / Bre-B / CVU) é gerada. Cartão: quando a Stripe aprova.
// A UTMify recebe o status real: gerada = pendente (waiting_payment), confirmada = aprovada (paid).
// Pedido de teste (e-mail do próprio domínio): passa por tudo, mas NÃO conta venda no Facebook nem na UTMify
const ehTeste = p => /@tulibrito\.tech$/i.test(String(p?.email || ''));
async function vendaGerada(pedido, req, origem, statusUtmify) {
  if (ehTeste(pedido)) return registrarLog('info', 'teste', { ...resumoPedido(pedido), mensagem: `Pedido de teste (${statusUtmify}) — não enviado ao Facebook nem à UTMify` });
  const ja = (await store.get(pedido.id).catch(() => null)) || pedido;
  await comTimeout(enviarCompra(pedido, req), 6000);
  await comTimeout(utmify(pedido, statusUtmify), 9000);
  if (!ja.vendaGeradaLog) {
    const p = (await store.get(pedido.id).catch(() => null)) || pedido;
    p.vendaGeradaLog = true; await store.atualizar(p).catch(() => {});
    const ut = { waiting_payment: 'pendente', paid: 'aprovada' }[p.utmifyStatus];
    await registrarLog('sucesso', 'venda_gerada', { ...resumoPedido(p), metodo: p.metodo, origem, mensagem: `Purchase na Meta${META_TOKEN ? ' (Pixel + API)' : ' (só Pixel)'}${UTMIFY_TOKEN ? (ut ? ' · UTMify: ' + ut : ' · UTMify: falhou (ver Logs)') : ''}` });
  }
}

// ─────────────────────────── App ───────────────────────────
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);

// Base pública do site (para o webhook_url da XPag). Na Vercel o host já vem certo.
const baseUrl = req => (env.SITE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');

// ── Webhook XPag ──
// Corpo bruto para o HMAC (registado antes do express.json()). Assinatura válida → o corpo é confiável,
// mas ainda tem de bater com o pedido. Assinatura ausente/errada → o corpo não vale nada: só serve de
// aviso para consultarmos a XPag (no máximo 1 consulta por pedido a cada 3 s).
const ultimaConsultaWh = new Map();
async function webhookXPag(req, res) {
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
  let ev; try { ev = JSON.parse(raw.toString('utf8')); } catch { return res.sendStatus(400); }
  const assinado = validarAssinaturaXPag({ rawBody: raw, signature: req.get('x-webhook-signature') || '', secret: XPAG_SECRET });
  try {
    const ref = String(ev.external_id || '');
    const pedido = ID_OK(ref) ? await store.get(ref) : null;
    if (!pedido || !ehXPag(pedido.metodo) || gwDoPedido(pedido) !== 'xpag') {
      if (avisoUmaVez('wh-desconhecido:' + clientIp(req))) await registrarLog('aviso', 'webhook_desconhecido', { provedor: 'xpag', evento: corta(ev.status, 40), pedido: corta(ref, 100), ip: clientIp(req) });
      return res.sendStatus(200);
    }
    if (!assinado) {
      if (avisoUmaVez('wh-assin:' + pedido.id)) await registrarLog('aviso', 'webhook_invalido', { provedor: 'xpag', pedido: pedido.id, ip: clientIp(req), mensagem: 'Assinatura ausente ou errada — estado confirmado por consulta à XPag' });
      if (pedido.status === 'pago' || (ultimaConsultaWh.get(pedido.id) || 0) > Date.now() - 3000) return res.sendStatus(200);
      ultimaConsultaWh.set(pedido.id, Date.now()); if (ultimaConsultaWh.size > 5000) ultimaConsultaWh.clear();
      const { status } = await consultarPedido(pedido);
      if (status !== 'pending') { cacheStatus(pedido.id, status, 10 * 60e3); await registrarStatus(pedido, status, 'webhook (consulta)'); }
      return res.sendStatus(200);
    }
    // instrução de pagamento (CVU no AR) que chega ~2 s depois da cobrança
    const instr = instrucaoPagamento(ev);
    if (instr && !pedido.instrucao) { pedido.instrucao = instr; await store.atualizar(pedido); }
    const div = confereXPag(pedido, ev);
    if (div) {
      await registrarLog('erro', 'webhook_divergente', { ...resumoPedido(pedido), provedor: 'xpag', campo: div, mensagem: 'Aviso não confere com o pedido — ignorado' });
      return res.sendStatus(200);
    }
    // a mesma notificação pode chegar duas vezes: chave = e2e + status
    const chave = 'xpag:' + (ev.e2e || ev.transaction_id || pedido.id) + ':' + ev.status;
    if (await store.eventoVisto(chave)) return res.sendStatus(200);
    const status = mapearEstadoXPag(ev.status);
    await registrarLog('info', 'webhook', { provedor: 'xpag', evento: corta(ev.status, 40), pedido: pedido.id, status, mensagem: ev.fail_reason ? corta(ev.fail_reason, 200) : undefined });
    if (status === 'rejected' && ev.fail_reason && !pedido.motivoFalha) { pedido.motivoFalha = { mensagem: corta(ev.fail_reason, 300) }; await store.atualizar(pedido); }
    // disputa encerrada a favor do vendedor não é um pagamento novo: não libera de novo
    if (status !== 'pending' && !(ev.status === 'med_closed' && ev.med?.result === 'merchant')) {
      cacheStatus(pedido.id, status, 10 * 60e3); await registrarStatus(pedido, status, 'webhook');
    }
    await store.marcarEvento(chave); // só depois de processado
    res.sendStatus(200);
  } catch (e) {
    log('[webhook xpag] erro', e.message);
    res.sendStatus(500);
  }
}
app.post(['/webhooks/xpag', '/webhook/xpag'], express.raw({ type: '*/*', limit: '1mb' }), webhookXPag);

// ── Webhook Stripe ──
// Com STRIPE_WEBHOOK_SECRET: valida a assinatura. Sem secret: do corpo só se usa o id do PaymentIntent
// e o estado vem da Stripe por consulta.
const EVENTOS_STRIPE = new Set(['payment_intent.succeeded', 'payment_intent.payment_failed', 'payment_intent.canceled', 'payment_intent.processing', 'charge.refunded', 'charge.dispute.created']);
async function webhookStripe(req, res) {
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
  const secret = stripeWhSecret();
  if (secret) {
    const v = validarWebhookStripe({ rawBody: raw, header: req.get('stripe-signature') || '', secret });
    if (!v.ok) {
      if (avisoUmaVez('wh-stripe:' + clientIp(req))) await registrarLog('erro', 'webhook_invalido', { provedor: 'stripe', ip: clientIp(req), mensagem: v.motivo === 'fora_do_prazo' ? 'Timestamp fora do prazo de 5 min' : 'Assinatura não confere' });
      return res.sendStatus(400);
    }
  }
  let ev; try { ev = JSON.parse(raw.toString('utf8')); } catch { return res.sendStatus(400); }
  if (!EVENTOS_STRIPE.has(ev.type)) return res.sendStatus(200);
  const obj = ev.data?.object || {};
  const piId = String(obj.object === 'payment_intent' ? obj.id : (obj.payment_intent || ''));
  try {
    if (secret && ev.id && await store.eventoVisto('stripe:' + ev.id)) return res.sendStatus(200);
    const ref = String((secret && obj.metadata?.reference) || '');
    const pedido = (ID_OK(ref) ? await store.get(ref) : null) || (/^pi_[A-Za-z0-9]+$/.test(piId) ? await store.get(await store.porPi(piId)) : null);
    if (!pedido || pedido.metodo !== 'cartao' || pedido.stripePi !== piId) {
      if (avisoUmaVez('wh-desconhecido:stripe')) await registrarLog('aviso', 'webhook_desconhecido', { provedor: 'stripe', evento: ev.type, pedido: corta(piId, 100) });
      return res.sendStatus(200);
    }
    let status;
    if (ev.type.startsWith('charge.')) {
      status = 'refunded';
    } else if (secret) {
      if (confereStripe(pedido, obj)) { await registrarLog('erro', 'webhook_divergente', { ...resumoPedido(pedido), provedor: 'stripe', campo: confereStripe(pedido, obj), mensagem: 'Evento não confere com o pedido — ignorado' }); return res.sendStatus(200); }
      status = mapearEstadoStripe(obj.status);
      const erro = obj.last_payment_error;
      if (erro) { pedido.motivoFalha = { codigo: corta(erro.decline_code || erro.code, 80), mensagem: corta(erro.message, 300) }; await store.atualizar(pedido); }
    } else {
      status = (await consultarPedido(pedido)).status;
    }
    const erro = pedido.motivoFalha;
    await registrarLog(ev.type === 'payment_intent.payment_failed' ? 'aviso' : 'info', ev.type === 'payment_intent.payment_failed' ? 'cartao_recusado' : 'webhook',
      { ...resumoPedido(pedido), provedor: 'stripe', evento: ev.type, status, codigo: ev.type === 'payment_intent.payment_failed' ? erro?.codigo : undefined, mensagem: ev.type === 'payment_intent.payment_failed' ? erro?.mensagem : secret ? undefined : 'Sem secret — estado confirmado por consulta à Stripe' });
    if (status !== 'pending') { cacheStatus(pedido.id, status, 10 * 60e3); await registrarStatus(pedido, status, 'webhook'); }
    if (secret && ev.id) await store.marcarEvento('stripe:' + ev.id);
    res.sendStatus(200);
  } catch (e) {
    log('[webhook stripe] erro', e.message);
    res.sendStatus(500);
  }
}
app.post(['/webhooks/stripe', '/webhook/stripe'], express.raw({ type: '*/*', limit: '1mb' }), webhookStripe);

// ── Webhook LeonaPay ──
// Assinatura (doc /docs/webhooks): x-leonapay-signature = sha256=<hex> de HMAC-SHA256("{timestamp}.{eventId}.{corpo bruto}")
// com o secret whsec_…; timestamp a mais de 5 min é recusado. Com ou sem assinatura válida, o estado que vale
// é o da consulta autenticada GET /api/v2/transactions/{id} — o corpo só diz QUAL pagamento consultar.
const eventosLeonaVistos = new Map();
async function webhookLeona(req, res) {
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
  let ev; try { ev = JSON.parse(raw.toString('utf8')); } catch { return res.sendStatus(400); }
  const v = validarAssinaturaLeona({ rawBody: raw, timestamp: req.get('x-leonapay-timestamp'), eventId: req.get('x-leonapay-event-id'),
    signature: req.get('x-leonapay-signature'), secret: LEONA_WH });
  const tipo = String(req.get('x-leonapay-event') || ev.event || ev.type || '');
  if (LEONA_WH && !v.ok) {
    if (avisoUmaVez('wh-leona:' + clientIp(req))) await registrarLog('aviso', 'webhook_invalido', { provedor: 'leonapay', ip: clientIp(req), evento: corta(tipo, 40),
      mensagem: v.motivo === 'fora_do_prazo' ? 'Timestamp fora do prazo de 5 min — estado confirmado por consulta' : 'Assinatura não confere — estado confirmado por consulta' });
  }
  const evId = String(req.get('x-leonapay-event-id') || ev.id || '');
  if (v.ok && evId && eventosLeonaVistos.has(evId)) return res.sendStatus(200); // reentrega do mesmo evento
  const visto = () => { if (v.ok && evId) { eventosLeonaVistos.set(evId, Date.now()); if (eventosLeonaVistos.size > 5000) eventosLeonaVistos.clear(); } };
  try {
    const d = ev.data && typeof ev.data === 'object' ? ev.data : {};
    const ref = String(d.reference || '');
    const pedido = ID_OK(ref) ? await store.get(ref) : null;
    if (!pedido || gwDoPedido(pedido) !== 'leonapay' || (d.id && pedido.leonaId && d.id !== pedido.leonaId)) {
      if (avisoUmaVez('wh-desconhecido:' + clientIp(req))) await registrarLog('aviso', 'webhook_desconhecido', { provedor: 'leonapay', evento: corta(tipo, 40), pedido: corta(ref, 100), ip: clientIp(req) });
      return res.sendStatus(200);
    }
    await registrarLog('info', 'webhook', { ...resumoPedido(pedido), provedor: 'leonapay', evento: corta(tipo, 40),
      mensagem: `LeonaPay ${corta(tipo, 40) || 'evento'} · assinatura ${!LEONA_WH ? 'sem secret configurado' : v.ok ? 'válida' : 'INVÁLIDA (' + v.motivo + ')'}` });
    if (pedido.status === 'pago') return res.sendStatus(200);
    if ((ultimaConsultaWh.get(pedido.id) || 0) > Date.now() - 2000) return res.sendStatus(200);
    ultimaConsultaWh.set(pedido.id, Date.now());
    const { status } = await consultarPedido(pedido);
    if (status !== 'pending') { cacheStatus(pedido.id, status, 10 * 60e3); await registrarStatus(pedido, status, 'webhook'); }
    else if (pedido.instrucao) { const c = statusCache.get(pedido.id); if (c) c.instrucao = pedido.instrucao; }
    visto();
    res.sendStatus(200);
  } catch (e) {
    log('[webhook leonapay] erro', e.message);
    res.sendStatus(500); // a LeonaPay reenvia
  }
}
app.post(['/webhooks/leonapay', '/webhook/leonapay'], express.raw({ type: '*/*', limit: '1mb' }), webhookLeona);

app.use(express.json({ limit: '200kb' }));

app.get('/config', async (req, res) => {
  const ligados = await metodosVenda();
  res.set('Cache-Control', 'no-store');
  res.json({
    produto: PRODUTO, moeda: MOEDA, pais: PAIS,
    precos: PRECOS, orderBump: ORDER_BUMP, orderBumpCartinha: ORDER_BUMP_CARTINHA,
    pixelId: PIXEL_ID,
    metodos: ligados.filter(temChaves),
    dadosPagador: ligados.filter(pedeDadosPagador), // estes métodos pedem cédula e celular
    stripe: TEM_STRIPE ? { pk: STRIPE_PK } : null,
  });
});

// Mensagens que o cliente vê (AR: voseo · CO: tú)
const MSG = PAIS === 'CO' ? {
  email: 'Escribe un correo válido.',
  nome: 'Escribe tu nombre y apellido (p. ej. María Rodríguez).',
  cuit: 'Revisa el documento.',
  celular: 'Escribe tu celular: 10 números, empieza por 3 (p. ej. 300 123 4567).',
  documentoCO: 'Escribe tu número de documento (solo números).',
  rede: 'No pudimos conectar con el sistema de pago. Inténtalo de nuevo: no se te cobrará dos veces.',
  geral: 'No se pudo crear el pago. Inténtalo de nuevo.',
  indisponivel: 'Este medio de pago no está disponible en este momento. Prueba con otro o inténtalo en unos minutos.',
} : {
  email: 'Ingresá un correo válido.',
  nome: 'Ingresá tu nombre y apellido (p. ej. María González).',
  cuit: 'Revisá el CUIT/CUIL: tiene que tener 11 números (o dejalo vacío).',
  celular: 'Revisá el celular.',
  rede: 'No pudimos conectar con el sistema de pago. Intentá de nuevo: no se te va a cobrar dos veces.',
  geral: 'No se pudo crear el pago. Intentá de nuevo.',
  indisponivel: 'Este medio de pago no está disponible en este momento. Probá con el otro o intentá en unos minutos.',
};

// ─────────────────────────── Pagamento ───────────────────────────
// Uma tentativa (intentId) = um pedido. Repetir o mesmo intentId (rede caiu, cliente clicou duas vezes)
// devolve a mesma cobrança: a XPag pelo mesmo external_id e a Stripe pela mesma Idempotency-Key.
app.post('/pagamento/iniciar', iniciarPagamento);
async function iniciarPagamento(req, res) {
  const t0 = Date.now();
  const b = req.body || {};
  const metodo = (await metodosVenda()).includes(b.metodo) ? b.metodo : null;
  const quizData = typeof b.quizData === 'object' && b.quizData ? b.quizData : {};
  const flags = { obExtras: !!b.obExtras, obCartinha: !!b.obCartinha, addon_colorir: !!b.addon_colorir, addon_expressa: !!b.addon_expressa };
  const amount = calcularTotalGr({ quizData, ...flags });
  const total = emPesos(amount);
  const email = String(b.email || '').trim().toLowerCase();
  const nome = normalizarNome(b.nome);
  const gateway = metodo ? gatewayDe(metodo) : null;
  const leonaPede = gateway === 'leonapay';
  const documento = PAIS === 'AR' && metodo === 'transferencia' ? String(b.documento || '').replace(/\D/g, '')
    : leonaPede ? (documentoCO(b.documento) || '') : '';
  const tipoDoc = leonaPede ? (TIPOS_DOC_CO.includes(String(b.tipoDoc || '').toUpperCase()) ? String(b.tipoDoc).toUpperCase() : 'CC') : undefined;
  // LeonaPay exige celular; na XPag o celular é opcional (só identifica quem pagou)
  const celular = (leonaPede || metodo === 'nequi') && b.celular ? celularCO(b.celular) : null;
  const intentId = String(b.intentId || '');
  const ctx = { metodo, email: corta(email), cliente: corta(b.nome), crianca: corta(quizData.child_name_full), total };

  if (!metodo || !/^[A-Za-z0-9_-]{8,80}$/.test(intentId)) return res.status(400).json({ erro: MSG.geral });
  if (!isEmail(email)) { await registrarFalha(req, 'email_invalido', { ...ctx, mensagem: 'E-mail inválido (servidor)' }); return res.status(400).json({ code: 'EMAIL_INVALIDO', erro: MSG.email }); }
  if (!nome) { await registrarFalha(req, 'nome_invalido', { ...ctx, mensagem: 'Nome e apelido inválidos (servidor)' }); return res.status(400).json({ code: 'NOME_INVALIDO', erro: MSG.nome }); }
  if (metodo === 'transferencia' && documento && !cuitValido(documento)) return res.status(400).json({ code: 'CUIT_INVALIDO', erro: MSG.cuit });
  if (leonaPede && !documento) { await registrarFalha(req, 'documento_invalido', { ...ctx, mensagem: 'Documento vazio ou inválido' }); return res.status(400).json({ code: 'DOCUMENTO_INVALIDO', erro: MSG.documentoCO || MSG.cuit }); }
  if (leonaPede && !celular) { await registrarFalha(req, 'celular_invalido', { ...ctx, mensagem: 'Celular vazio ou inválido' }); return res.status(400).json({ code: 'CELULAR_INVALIDO', erro: MSG.celular }); }
  if (gateway === 'leonapay' && !TEM_LEONA) { await registrarFalha(req, 'sem_chave', { ...ctx, mensagem: 'LeonaPay sem API key' }); return res.status(503).json({ erro: MSG.indisponivel }); }
  if (gateway === 'xpag' && !TEM_XPAG) { await registrarFalha(req, 'sem_chave', { ...ctx, mensagem: 'XPAG_CLIENT_ID / XPAG_CLIENT_SECRET não configuradas' }); return res.status(503).json({ erro: MSG.indisponivel }); }
  if (metodo === 'cartao' && !TEM_STRIPE) { await registrarFalha(req, 'sem_chave', { ...ctx, mensagem: 'STRIPE_SECRET_KEY / STRIPE_PUBLISHABLE_KEY não configuradas' }); return res.status(503).json({ erro: MSG.indisponivel }); }

  // Mesma tentativa com os mesmos dados → mesma resposta; dados diferentes → o browser abre outra tentativa
  const assinatura = sha256(JSON.stringify([metodo, amount, email, nome, documento, celular, gateway]));
  let intent = await store.intent(intentId).catch(() => null);
  if (intent && intent.hash !== assinatura) return res.status(409).json({ code: 'INTENCAO_ALTERADA', erro: MSG.geral });
  if (intent?.resposta) return res.json(intent.resposta);
  // Cliente voltou e pediu O MESMO pagamento (mesmo método, valor, e-mail, nome, celular) enquanto o anterior ainda vale:
  // devolve o que já está aberto. Assim não nasce outra cobrança, nem outra compra no Facebook / pendente na UTMify.
  if (!intent && ehXPag(metodo)) {
    const refAnt = await store.reuso(assinatura).catch(() => null);
    const ant = refAnt ? await store.get(refAnt).catch(() => null) : null;
    if (ant && ant.status === 'pendente' && ant.instrucao && Date.parse(ant.expiraEm) - Date.now() > 3 * 60e3) {
      const resposta = { reference: ant.reference, metodo, total: ant.total, instrucao: ant.instrucao, aguardando: false, criadoEm: ant.criadoEm };
      await store.salvarIntent(intentId, { hash: assinatura, reference: ant.reference, criadoEm: new Date().toISOString(), resposta }).catch(() => {});
      await registrarLog('info', 'pagamento_reaproveitado', { ...resumoPedido(ant), ip: clientIp(req),
        mensagem: 'Pediu o mesmo pagamento de novo — devolvido o que já estava aberto (não gerou outro nem contou outra venda)' });
      return res.json(resposta);
    }
  }
  const reference = intent?.reference || (CFG.prefixo + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex'));
  intent = { hash: assinatura, reference, criadoEm: new Date().toISOString() };
  await store.salvarIntent(intentId, intent).catch(e => log('[intent] erro ao guardar', e.message));

  const pedido = {
    id: reference, reference, metodo, gateway, status: 'pendente', amount, currency: MOEDA, total, email, nome, documento: documento || undefined, tipoDoc, celular: celular || undefined,
    ...flags, quizData, utms: b.utms || {}, fbp: b.fbp || null, fbc: b.fbc || null, criadoEm: new Date().toISOString(),
    ip: clientIp(req) || null, ua: corta(req.get('user-agent'), 300) || null, pagina: corta(req.get('referer'), 300) || null,
  };
  // Renovação (venceu / trocou de método): é a MESMA venda — herda o que já foi contado no Facebook e na UTMify
  const anterior = ID_OK(String(b.renovaDe || '')) ? await store.get(b.renovaDe).catch(() => null) : null;
  if (anterior && anterior.email === email && anterior.status !== 'pago') {
    Object.assign(pedido, {
      renovadoDe: anterior.id, utmifyId: anterior.utmifyId || anterior.id, utmifyCriadoEm: anterior.utmifyCriadoEm || anterior.criadoEm,
      utmifyStatus: anterior.utmifyStatus, metaEnviado: anterior.metaEnviado, vendaGeradaLog: anterior.vendaGeradaLog,
    });
  }
  const descricao = `${PRODUTO.nome} — pedido ${reference}`;
  let resposta; const tP = Date.now();

  for (let tentativa = 1; ; tentativa++) {
    try {
      if (gateway === 'leonapay') {
        const [lm, instructionType] = METODO_LEONA[metodo];
        const t = await leona.criar({
          method: lm, currency: MOEDA, amount: Math.round(total), reference, instructionType,
          payer: { name: nome, email, phone: '+57' + celular, taxId: documento, documentType: tipoDoc },
        }, idemLeona(reference));
        pedido.leonaId = corta(t.id, 120); pedido.sandbox = LEONA_MODO === 'test' || undefined;
        await comTimeout(store.salvar(pedido).catch(() => {}), 3000); // o webhook "pending" pode chegar antes da llave
        // a llave chega uns segundos depois da criação: espera até ~9 s para já mostrar na resposta
        let instrucao = instrucaoLeona(t);
        for (let i = 0; !instrucao && i < 6; i++) {
          await espera(1500);
          const c = await leona.consultar(t.id).catch(() => null);
          instrucao = c ? instrucaoLeona(c) : null;
        }
        if (instrucao) { instrucao.metodo = lm + ' ' + instructionType; if (instrucao.expiraEm) pedido.expiraEm = instrucao.expiraEm; delete instrucao.expiraEm; }
        if (instrucao && !pedido.expiraEm && instrucao.expiraMin) pedido.expiraEm = new Date(Date.now() + instrucao.expiraMin * 60e3).toISOString();
        pedido.instrucao = instrucao || undefined;
        resposta = { reference, metodo, total, instrucao: instrucao || null, aguardando: !instrucao, ...(pedido.renovadoDe ? { renovado: true } : {}) };
      } else if (ehXPag(metodo)) {
        const r = await xpag.cashin({
          currency: MOEDA, method: METODO_XPAG[metodo], amount: total,
          // AR: a transferência é conciliada pelo nome do titular (e o CUIT, se vier).
          // CO: a XPag preenche os dados do pagador sozinha; nem o celular é obrigatório (pagamento por QR).
          ...(PAIS === 'AR' ? { name: nome } : {}),
          ...(documento ? { document: documento, document_type: 'CUIT' } : {}),
          ...(celular ? { phone: celular } : {}),
          description: corta(descricao, 80), external_id: reference, webhook_url: baseUrl(req) + '/webhooks/xpag',
          generateCheckout: false, // queremos os dados (CVU, QR, llave) para mostrar na própria página
        });
        Object.assign(pedido, { xpagRequest: corta(r.request_number, 120), xpagTransaction: corta(r.transaction_id, 120), sandbox: !!r.sandbox || undefined });
        let instrucao = instrucaoPagamento(r);
        const usado = String(r.method || METODO_XPAG[metodo]).toUpperCase();
        // NEQUI_PUSH: não há QR, o pedido vai para a app do celular. Se o número não for Nequi, a XPag cai para NEQUI_QR.
        if (metodo === 'nequi' && usado === 'NEQUI_PUSH') instrucao = { push: true, celular: '•••• ' + celular.slice(-4), expiraMin: instrucao?.expiraMin || 45, ...(instrucao?.titular ? { titular: instrucao.titular } : {}) };
        // o sandbox da XPag devolve um modelo genérico (sem CVU nem llave): dados de exemplo só para testar o fluxo
        if (r.sandbox && metodo === 'transferencia' && !instrucao?.cvu) instrucao = { cvu: '0000003100000000000001', alias: 'TU.HISTORIA.PRUEBA', titular: 'XPAG SANDBOX (prueba)', banco: 'Sandbox' };
        if (r.sandbox && metodo === 'breb' && !instrucao?.chave) instrucao = { ...(instrucao || {}), chave: '@TUHISTORIA' + reference.slice(-6).toUpperCase(), expiraMin: 15 };
        if (instrucao) instrucao.metodo = usado;
        if (instrucao?.expiraMin) pedido.expiraEm = new Date(Date.now() + instrucao.expiraMin * 60e3).toISOString();
        pedido.instrucao = instrucao || undefined;
        resposta = { reference, metodo, total, instrucao: instrucao || null, aguardando: !instrucao, ...(pedido.renovadoDe ? { renovado: true } : {}) };
      } else {
        const pi = await stripe.criarPaymentIntent({
          amount, currency: MOEDA.toLowerCase(), payment_method_types: ['card'],
          description: descricao, receipt_email: email, statement_descriptor_suffix: STRIPE_DESCRITOR,
          metadata: { reference, site: 'tu-historia-' + PAIS.toLowerCase() },
        }, 'pi-' + reference);
        pedido.stripePi = pi.id;
        resposta = { reference, metodo, total, clientSecret: pi.client_secret, ...(pedido.renovadoDe ? { renovado: true } : {}) };
      }
      break;
    } catch (e) {
      if (e.incerto && tentativa < 2) { await espera(800); continue; } // mesmo external_id / Idempotency-Key: não duplica
      const prov = gateway;
      await registrarFalha(req, e.incerto ? prov + '_sem_resposta' : 'cobranca_falhou', { ...ctx, provedor: prov, reference, http: e.http, codigo: corta(e.code, 60), mensagem: corta(e.message, 300) });
      if (e.code === 'invalid_document') return res.status(400).json({ code: 'CUIT_INVALIDO', erro: MSG.cuit });
      if (e.code === 'phone_required') return res.status(400).json({ code: 'CELULAR_INVALIDO', erro: MSG.celular });
      if (e.code === 'name_mismatch') return res.status(400).json({ code: 'NOME_INVALIDO', erro: MSG.nome });
      if (e.code === 'email_invalid' || e.code === 'invalid_email') return res.status(400).json({ code: 'EMAIL_INVALIDO', erro: MSG.email });
      // LeonaPay: campo recusado (e.campo = payer.taxId, payer.phone, payer.email, payer.name)
      if (prov === 'leonapay' && /taxId|documentType/.test(e.campo || e.message || '')) return res.status(400).json({ code: 'DOCUMENTO_INVALIDO', erro: MSG.documentoCO || MSG.cuit });
      if (prov === 'leonapay' && /phone/.test(e.campo || e.message || '')) return res.status(400).json({ code: 'CELULAR_INVALIDO', erro: MSG.celular });
      if (prov === 'leonapay' && /email/.test(e.campo || e.message || '')) return res.status(400).json({ code: 'EMAIL_INVALIDO', erro: MSG.email });
      if (prov === 'leonapay' && /name/.test(e.campo || '')) return res.status(400).json({ code: 'NOME_INVALIDO', erro: MSG.nome });
      if (e.incerto) return res.status(502).json({ code: 'INCERTO', erro: MSG.rede });
      return res.status(502).json({ erro: MSG.indisponivel });
    }
  }

  const ms = Date.now() - tP;
  const extras = [flags.addon_colorir && 'Colorir', flags.addon_expressa && 'Expressa', flags.obExtras && '+2 Histórias', flags.obCartinha && 'Cartinha'].filter(Boolean).join(', ');
  await comTimeout(Promise.all([
    store.salvar(pedido).catch(e => log('[pedidos] ERRO ao guardar:', e.message, pedido.id)),
    pedido.stripePi ? store.ligarPi(pedido.stripePi, reference).catch(() => {}) : null,
    store.salvarIntent(intentId, { ...intent, resposta }).catch(e => log('[intent] erro', e.message)),
    ehXPag(metodo) && resposta.instrucao ? store.salvarReuso(assinatura, reference).catch(() => {}) : null,
    registrarLog('info', ehXPag(metodo) ? 'pagamento_gerado' : 'cartao_aberto', { ...resumoPedido(pedido), metodo, extras, origem_utm: b.utms?.utm_source, ip: clientIp(req),
      mensagem: `${pedido.renovadoDe ? 'Renovação de ' + pedido.renovadoDe + ' (mesma venda) · ' : ''}Servidor ${Date.now() - t0} ms (${GATEWAYS[gateway]?.nome || gateway}${ehXPag(metodo) ? ' ' + (resposta.instrucao?.metodo || (gateway === 'leonapay' ? METODO_LEONA[metodo].join(' ') : METODO_XPAG[metodo])) : ''} ${ms} ms)${resposta.aguardando ? ' · instrução ainda a caminho' : ''}` }),
  ]), 5000);
  res.json(resposta);
  // XPag: cobrança gerada = compra no Facebook + pendente na UTMify. Vai depois da resposta para o cliente não esperar.
  // Cartão só conta quando a Stripe aprova (registrarStatus → approved).
  if (ehXPag(metodo)) vendaGerada(pedido, req, 'gerado', 'waiting_payment').catch(e => log('[venda gerada] erro', e.message));
}

// Pagamento em curso, pelo número do pedido (vai na URL da página: ?pedido=…). Serve para a página voltar
// à tela de pagamento depois de recarregar, voltar do app do banco ou abrir o link noutro navegador.
// Sem dados pessoais: só o que aparece na própria tela de pagamento.
app.get('/pagamento/:ref', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const ref = req.params.ref;
  if (!ID_OK(ref)) return res.status(404).json({ status: 'not_found' });
  const p = await store.get(ref).catch(() => null);
  if (!p) return res.status(404).json({ status: 'not_found' });
  const vencido = p.status === 'expired' || p.status === 'rejected' || (p.expiraEm && Date.parse(p.expiraEm) < Date.now());
  const status = p.status === 'pago' ? 'approved' : vencido ? 'expired' : 'pending';
  const [u, dom] = String(p.email || '').split('@');
  res.json({ reference: p.id, metodo: p.metodo, total: p.total, status, instrucao: status === 'pending' ? p.instrucao || null : null,
    criadoEm: p.criadoEm, emailMasc: u && dom ? u.slice(0, 2) + '•••@' + dom : '' });
});

// Gera de novo um pagamento vencido (ou noutro método XPag) com os dados guardados do pedido — o cliente não refaz o quiz.
// Continua a MESMA venda: não conta outra compra no Facebook nem outro pedido na UTMify (ver renovaDe).
app.post('/pagamento/:ref/renovar', async (req, res) => {
  const ref = req.params.ref;
  const p = ID_OK(ref) ? await store.get(ref).catch(() => null) : null;
  if (!p) return res.status(404).json({ erro: MSG.geral });
  if (p.status === 'pago') return res.json({ reference: p.id, status: 'approved' });
  const ligados = await metodosVenda();
  const metodo = ligados.includes(req.body?.metodo) && ehXPag(req.body.metodo) ? req.body.metodo : p.metodo;
  // método desligado agora: a página leva o cliente para outro método (mesma venda)
  if (!ligados.includes(metodo)) return res.status(409).json({ code: 'METODO_DESLIGADO', erro: MSG.geral });
  if (!ehXPag(metodo)) return res.status(400).json({ erro: MSG.geral });
  const intentId = /^[A-Za-z0-9_-]{8,80}$/.test(String(req.body?.intentId || '')) ? req.body.intentId : 'renova_' + crypto.randomUUID();
  req.body = {
    intentId, metodo, email: p.email, nome: p.nome, documento: p.documento, tipoDoc: p.tipoDoc, celular: p.celular, renovaDe: p.id,
    quizData: p.quizData, utms: p.utms, fbp: p.fbp, fbc: p.fbc,
    obExtras: p.obExtras, obCartinha: p.obCartinha, addon_colorir: p.addon_colorir, addon_expressa: p.addon_expressa,
  };
  return iniciarPagamento(req, res);
});

// Falhas detetadas na própria página. Lista fechada de campos.
const limiteFalhas = new Map(); // ip -> { n, ate }
app.post('/registrar-falha', express.text({ type: '*/*', limit: '4kb' }), async (req, res) => {
  res.sendStatus(204);
  const ip = clientIp(req), agora = Date.now();
  const l = limiteFalhas.get(ip);
  if (l && l.ate > agora && l.n >= 20) return;
  limiteFalhas.set(ip, l && l.ate > agora ? { n: l.n + 1, ate: l.ate } : { n: 1, ate: agora + 10 * 60e3 });
  if (limiteFalhas.size > 5000) limiteFalhas.clear();
  let d = {}; try { d = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {}); } catch { return; }
  const tipos = {
    email_invalido: 'E-mail recusado pela página', nome_invalido: 'Nome e apelido recusados pela página',
    pagamento_falhou: 'Pagamento com cartão não concluído no formulário', stripe_js: 'Formulário do cartão não carregou',
  };
  if (!tipos[d.tipo]) return;
  // clicou em Pagar com o campo em branco: a página só pediu para preencher — não é falha (só um aviso no log)
  if ((d.tipo === 'nome_invalido' && !String(d.nome || '').trim()) || (d.tipo === 'email_invalido' && !String(d.email || '').trim())) {
    return registrarLog('aviso', 'campo_vazio', {
      email: corta(d.email), total: Number(d.total) || undefined, ip,
      mensagem: `Clicou em Pagar sem preencher o ${d.tipo === 'nome_invalido' ? 'nome' : 'e-mail'} — a página pediu para preencher`,
    });
  }
  await registrarFalha(req, d.tipo, {
    email: corta(d.email), cliente: corta(d.nome), total: Number(d.total) || undefined, pedido: corta(d.checkout, 100),
    codigo: corta(d.erroCodigo, 80), mensagem: tipos[d.tipo] + (d.erroMensagem ? ': ' + corta(d.erroMensagem, 200) : ''),
  });
});

app.get('/status/:id', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const id = req.params.id;
  if (!ID_OK(id)) return res.status(404).json({ status: 'not_found' });

  const c = statusCache.get(id);
  if (c && c.ate > Date.now()) return res.json({ status: c.status, ...(c.instrucao ? { instrucao: c.instrucao } : {}) });

  try {
    const pedido = await store.get(id);
    if (!pedido) return res.status(404).json({ status: 'not_found' });
    if (pedido.status === 'pago') { cacheStatus(id, 'approved', 10 * 60e3); return res.json({ status: 'approved' }); }
    const { status, instrucao } = await consultarPedido(pedido);
    // LeonaPay: com a llave já na tela, quem confirma é o webhook (comprovado em produção); a consulta só a cada 20 s
    // por pedido — a doc pede para não fazer polling contínuo e o limite é 1.000 req / 5 min por IP do servidor.
    const ttlPend = gwDoPedido(pedido) === 'leonapay' && instrucao ? 20000 : 4000;
    cacheStatus(id, status, status === 'pending' ? ttlPend : 10 * 60e3);
    if (instrucao) statusCache.get(id).instrucao = instrucao;
    await registrarStatus(pedido, status, 'consulta', req);
    res.json({ status: status === 'refunded' ? 'rejected' : status, ...(instrucao ? { instrucao } : {}) });
  } catch (e) {
    log('[status] erro ao consultar', id, e.message);
    if (avisoUmaVez('consulta:' + id)) await registrarLog('aviso', 'consulta_falhou', { pedido: id, http: e.http, codigo: e.code, mensagem: e.message });
    res.json({ status: 'pending' });
  }
});


// ─────────────────────────── /admin ───────────────────────────
// A página fica em public/admin/ (sem dados). Os dados vêm de /api/admin/*, que exige
// sessão: um cookie assinado com a ADMIN_SENHA (trocar a senha encerra todas as sessões).
const COOKIE = 'sh_admin';
const SESSAO_MS = 30 * 86400 * 1000;
const tokenSessao = exp => exp + '.' + crypto.createHmac('sha256', ADMIN_SENHA).update('sessao:' + exp).digest('hex');

function sessaoOk(req) {
  if (!ADMIN_SENHA) return false;
  const m = new RegExp('(?:^|;\\s*)' + COOKIE + '=([^;]+)').exec(req.get('cookie') || '');
  if (!m) return false;
  const exp = m[1].split('.')[0];
  if (!/^\d{13}$/.test(exp) || Number(exp) < Date.now()) return false;
  const esperado = tokenSessao(exp);
  return esperado.length === m[1].length && crypto.timingSafeEqual(Buffer.from(esperado), Buffer.from(m[1]));
}
function exigeSessao(req, res, next) {
  res.set('Cache-Control', 'no-store');
  if (!ADMIN_SENHA) return res.status(503).json({ erro: 'Defina a variável ADMIN_SENHA na Vercel para ativar o painel.' });
  if (!sessaoOk(req)) return res.status(401).json({ erro: 'Sessão expirada.' });
  next();
}

const tentativas = new Map(); // ip -> { n, ate }
app.post('/api/admin/login', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!ADMIN_SENHA) return res.status(503).json({ erro: 'Defina a variável ADMIN_SENHA na Vercel para ativar o painel.' });
  const ip = clientIp(req), agora = Date.now();
  let t = tentativas.get(ip);
  if (!t || t.ate < agora) t = { n: 0, ate: agora + 15 * 60e3 };
  if (t.n >= 10) {
    if (avisoUmaVez('bloq:' + ip)) await registrarLog('erro', 'admin_bloqueado', { ip, mensagem: '10 senhas erradas — login bloqueado por 15 min' });
    return res.status(429).json({ erro: 'Muitas tentativas. Aguarde 15 minutos.' });
  }
  const senha = String(req.body?.senha || '');
  if (!crypto.timingSafeEqual(Buffer.from(sha256(senha)), Buffer.from(sha256(ADMIN_SENHA)))) {
    t.n++; tentativas.set(ip, t);
    await registrarLog('aviso', 'admin_senha_errada', { ip, tentativa: t.n, navegador: corta(req.get('user-agent'), 120) });
    await espera(600);
    return res.status(401).json({ erro: 'Senha incorreta.' });
  }
  tentativas.delete(ip);
  await registrarLog('info', 'admin_login', { ip, navegador: corta(req.get('user-agent'), 120) });
  res.cookie(COOKIE, tokenSessao(agora + SESSAO_MS), { httpOnly: true, secure: req.secure, sameSite: 'strict', path: '/', maxAge: SESSAO_MS });
  res.sendStatus(204);
});
app.post('/api/admin/logout', (req, res) => { res.clearCookie(COOKIE, { path: '/' }); res.sendStatus(204); });
app.get('/api/admin/sessao', exigeSessao, (req, res) => res.sendStatus(204));

// Pedidos que ficaram sem resposta (cliente fechou a página): confere na XPag / Stripe
async function conferirPendentes() {
  const lista = (await store.pendentes()).filter(p => Date.now() - p.criado > 60 * 1000).slice(0, 25);
  await Promise.all(lista.map(async ({ id, criado }) => {
    try {
      const pedido = await store.get(id);
      // pedidos de outro site (dados antigos no mesmo banco) não são consultados
      if (!pedido || pedido.currency !== MOEDA || !CFG.metodos.includes(pedido.metodo)) return store.encerrar(id, 'expired');
      const { status } = await consultarPedido(pedido);
      // transferência AR pode chegar tarde (fim de semana); Nequi/Bre-B vencem em minutos; cartão sem pagar em 1 dia já não vai
      const prazo = pedido.metodo === 'transferencia' ? 3 * 86400e3 : ehXPag(pedido.metodo) ? 2 * 3600e3 : 86400e3;
      if (status === 'pending' && Date.now() - criado > prazo) return store.encerrar(id, 'expired');
      await registrarStatus(pedido, status, 'admin');
    } catch (e) { log('[admin] erro ao conferir', id, e.message); }
  }));
}

// Diagnóstico das integrações para o topo do painel
// Testa as chaves de um gateway (as atuais ou as que o painel quer salvar). Devolve null se ok, ou o erro.
const erroTxt = e => [e.http && 'HTTP ' + e.http, e.code, e.message].filter(Boolean).join(' · ');
async function testarGateway(g, c) {
  try {
    if (g === 'xpag') {
      if (!c.clientId || !c.clientSecret) return 'Faltam Client ID e Client Secret.';
      await novoXPag(c).consultar({ external_id: 'diagnostico-painel' }).catch(e => {
        // "não encontrado" = credenciais aceites (só não existe essa cobrança)
        if (e.http === 404 || /not_found|missing_reference/.test(e.code || '')) return; // inclui transaction_not_found (HTTP 200, ok:false)
        throw e;
      });
      return null;
    }
    if (g === 'stripe') {
      if (!c.secretKey) return 'Falta a Secret key.';
      if (!/^pk_/.test(c.publishableKey || '')) return 'Falta a Publishable key (pk_…).';
      if (/_live_/.test(c.secretKey) !== /_live_/.test(c.publishableKey)) return 'Uma chave é live e a outra é test — use as duas do mesmo modo.';
      await novoStripe(c).conta();
      return null;
    }
    if (g === 'leonapay') {
      if (!c.apiKey) return 'Falta a API key.';
      const ms = await novoLeona(c).metodos();
      const lista = Array.isArray(ms) ? ms : [];
      const falta = GATEWAYS.leonapay.metodos.filter(m => CFG.metodos.includes(m)).map(m => METODO_LEONA[m]?.[0]).filter(Boolean)
        .filter(m => !lista.some(x => x.method === m && x.currency === MOEDA && x.available));
      return falta.length ? `Conta sem ${[...new Set(falta)].join(', ')} em ${MOEDA} habilitado.` : null;
    }
    return 'Gateway sem teste.';
  } catch (e) { return erroTxt(e) || 'Falhou.'; }
}
// sem resposta no prazo = falhou (não pode passar como "ok")
const testarComPrazo = (g, c, ms = 10000) => Promise.race([testarGateway(g, c), espera(ms).then(() => `Sem resposta em ${ms / 1000} s`)]);
async function diagnostico() {
  const cred = juntarCred(Object.fromEntries(Object.entries(painelCfg.c.gateways || {}).map(([g, v]) => [g, v.cred || {}])));
  const xp = { chaves: TEM_XPAG, ambiente: XPAG_ENV, erro: null, webhook: '/webhooks/xpag' };
  const st = { chaves: TEM_STRIPE, modo: STRIPE_MODO, webhookAssinado: !!stripeWhSecret(), erro: null, webhook: '/webhooks/stripe' };
  const tarefas = [];
  if (TEM_XPAG) tarefas.push(testarGateway('xpag', cred.xpag).then(e => { xp.erro = e; }));
  if (STRIPE_SK) tarefas.push(testarGateway('stripe', cred.stripe).then(e => { st.erro = e; if (!e) st.conta = /^rk_/.test(STRIPE_SK) ? 'chave restrita' : 'chave secreta'; }));
  const lp = { chaves: TEM_LEONA, modo: LEONA_MODO, webhookAssinado: !!LEONA_WH, erro: null };
  if (TEM_LEONA && CFG.metodos.some(m => gatewayDe(m) === 'leonapay')) tarefas.push(testarGateway('leonapay', cred.leonapay).then(e => { lp.erro = e; }));
  await comTimeout(Promise.all(tarefas), 6000);
  return { xpag: xp, stripe: st, leonapay: lp, utmify: { chaves: !!UTMIFY_TOKEN }, meta: { pixel: PIXEL_ID, api: !!META_TOKEN }, pais: PAIS, moeda: MOEDA };
}

app.get('/api/admin/pedidos', exigeSessao, async (req, res) => {
  if (env.VERCEL && !REDIS_URL) {
    return res.status(503).json({ erro: 'Banco de pedidos não ligado. Na Vercel: Storage → Upstash (Redis) → Connect ao projeto, e faça redeploy.' });
  }
  try {
    const [, pagamentos] = await Promise.all([comTimeout(conferirPendentes(), 8000), diagnostico()]);
    const [gerados, falhas, logs] = await Promise.all([store.listar('gerados'), store.falhas(), store.logs()]);
    // só os registos deste país; pedidos de outros países no mesmo banco ficam fora do painel
    const pedidos = gerados.filter(p => p.currency === MOEDA && String(p.id).startsWith(CFG.prefixo)).map(({ fbp, fbc, ip, ua, pagina, ...p }) => p);
    res.json({ pedidos, falhas: falhas.filter(f => f.pais === PAIS).map(({ ip, ...f }) => f), logs: logs.filter(l => l.pais === PAIS), moeda: MOEDA, pagamentos });
  } catch (e) {
    log('[admin] erro', e.message);
    res.status(500).json({ erro: 'Erro ao carregar os pedidos: ' + e.message });
  }
});

// ─────────────── /admin → Pagamentos: gateways, chaves, métodos, ordem ───────────────
// Segredos nunca voltam para o navegador: só os 4 últimos caracteres.
const mascara = v => (v ? '••••' + String(v).slice(-4) : '');
async function estadoPagamentos(req, comTeste) {
  const c = await configPainel(true);
  const painelCred = g => c.gateways?.[g]?.cred || {};
  const cred = juntarCred(Object.fromEntries(Object.keys(GATEWAYS).map(g => [g, painelCred(g)])));
  const gateways = await Promise.all(Object.entries(GATEWAYS).map(async ([id, G]) => ({
    id, nome: G.nome, ligado: gatewayLigado(id, c), painel: G.painel, criaWebhook: !!G.criaWebhook,
    webhookUrl: baseUrl(req) + G.webhook,
    metodos: G.metodos.filter(m => CFG.metodos.includes(m)),
    configurado: temChavesGw(id),
    modo: id === 'stripe' ? STRIPE_MODO : id === 'leonapay' ? (LEONA_MODO === 'test' ? 'sandbox' : 'production') : XPAG_ENV,
    erro: comTeste && temChavesGw(id) ? await testarComPrazo(id, cred[id], 8000) : null,
    campos: G.campos.map(f => ({
      k: f.k, rotulo: f.rotulo, secreto: !!f.secreto, opcional: !!f.opcional, opcoes: f.opcoes || null,
      valor: f.secreto ? mascara(cred[id][f.k]) : (cred[id][f.k] || ''),
      origem: painelCred(id)[f.k] ? 'painel' : CRED_ENV[id][f.k] ? 'servidor' : '',
    })),
  })));
  const metodos = ordemMetodos(c).map(m => ({
    id: m, nome: NOME_METODO[m] || m, ligado: c.metodos?.[m]?.ligado !== false, ativo: metodoAtivo(m, c) && temChaves(m),
    gateway: gatewayDe(m, c), gateways: gatewaysDoMetodo(m).map(g => ({ id: g, nome: GATEWAYS[g].nome, ligado: gatewayLigado(g, c), configurado: temChavesGw(g) })),
  }));
  const hist = (await store.logs().catch(() => [])).filter(l => l.pais === PAIS && /^(metodo|gateway)_alterado$/.test(l.tipo)).slice(0, 15)
    .map(l => ({ em: l.em, mensagem: l.mensagem }));
  return { gateways, metodos, historico: hist, alteradoEm: c.alteradoEm || null };
}
// grava a config nova só se sobrar pelo menos 1 método que o cliente consegue usar
async function salvarPainel(novo, req, logTipo, logMsg) {
  const ativos = CFG.metodos.filter(m => metodoAtivo(m, novo) && temChavesGw(gatewayDe(m, novo)));
  if (!ativos.length) return 'Deixe pelo menos um método ligado — senão ninguém consegue pagar.';
  novo.alteradoEm = new Date().toISOString(); delete novo.metodosDesligados;
  try { await store.salvarConfig(novo); } catch (e) { return 'Não consegui salvar: ' + e.message; }
  await configPainel(true);
  await registrarLog('aviso', logTipo, { mensagem: logMsg, ip: clientIp(req) });
  return null;
}
const copia = o => JSON.parse(JSON.stringify(o || {}));
app.get('/api/admin/pagamentos', exigeSessao, async (req, res) => res.json(await estadoPagamentos(req, req.query.testar === '1')));
// compatível com o painel antigo
app.get('/api/admin/metodos', exigeSessao, async (req, res) => res.json({ metodos: (await estadoPagamentos(req)).metodos }));

// método: { id, ligado?, gateway? }
app.post('/api/admin/metodos', exigeSessao, async (req, res) => {
  const id = String(req.body?.id || '');
  if (!CFG.metodos.includes(id)) return res.status(400).json({ erro: 'Método desconhecido.' });
  const novo = copia(await configPainel(true)); novo.metodos ||= {}; novo.metodos[id] ||= {};
  const msg = [];
  if (typeof req.body?.ligado === 'boolean') {
    if (req.body.ligado && !temChavesGw(gatewayDe(id, novo))) return res.status(400).json({ erro: `O gateway de ${NOME_METODO[id]} está sem chaves. Configure as chaves antes de ligar.` });
    novo.metodos[id].ligado = req.body.ligado; msg.push(req.body.ligado ? 'LIGADO' : 'DESLIGADO');
  }
  if (req.body?.gateway != null) {
    const g = String(req.body.gateway);
    if (!gatewaysDoMetodo(id).includes(g)) return res.status(400).json({ erro: `${GATEWAYS[g]?.nome || g} não processa ${NOME_METODO[id]}.` });
    novo.metodos[id].gateway = g; msg.push('agora pelo ' + GATEWAYS[g].nome);
  }
  if (!msg.length) return res.status(400).json({ erro: 'Nada para mudar.' });
  const erro = await salvarPainel(novo, req, 'metodo_alterado', `${NOME_METODO[id]}: ${msg.join(', ')} (painel)`);
  if (erro) return res.status(400).json({ erro });
  const est = await estadoPagamentos(req); res.json({ ...est, metodos: est.metodos });
});

// ordem no checkout: { ordem: ['cartao','nequi',...] }
app.post('/api/admin/metodos/ordem', exigeSessao, async (req, res) => {
  const o = Array.isArray(req.body?.ordem) ? req.body.ordem.map(String).filter(m => CFG.metodos.includes(m)) : [];
  if (new Set(o).size !== CFG.metodos.length) return res.status(400).json({ erro: 'Ordem inválida.' });
  const novo = copia(await configPainel(true)); novo.ordem = o;
  const erro = await salvarPainel(novo, req, 'metodo_alterado', 'Ordem no checkout: ' + o.map(m => NOME_METODO[m]).join(' → '));
  if (erro) return res.status(400).json({ erro });
  res.json(await estadoPagamentos(req));
});

// gateway: { ligado?, cred?: { campo: valor }, limpar?: true (volta às chaves do servidor), forcar?: salva mesmo se o teste falhar }
app.post('/api/admin/gateways/:id', exigeSessao, async (req, res) => {
  const id = req.params.id, G = GATEWAYS[id];
  if (!G) return res.status(404).json({ erro: 'Gateway desconhecido.' });
  const novo = copia(await configPainel(true)); novo.gateways ||= {}; novo.gateways[id] ||= {};
  const gw = novo.gateways[id], msg = [];
  if (typeof req.body?.ligado === 'boolean') { gw.ligado = req.body.ligado; msg.push(req.body.ligado ? 'LIGADO' : 'DESLIGADO'); }
  if (req.body?.limpar) { delete gw.cred; msg.push('chaves voltaram às do servidor'); }
  else if (req.body?.cred && typeof req.body.cred === 'object') {
    const cred = { ...(gw.cred || {}) }, mudou = [];
    for (const f of G.campos) {
      const v = String(req.body.cred[f.k] ?? '').trim();
      if (!v || v.startsWith('••••')) continue; // vazio = não mexe
      if (f.opcoes ? !f.opcoes.includes(v) : (f.teste && !f.teste(v))) return res.status(400).json({ erro: `${f.rotulo}: formato inválido.`, campo: f.k });
      cred[f.k] = v; mudou.push(f.rotulo.replace(/ \(.*/, '') + (f.secreto ? '' : f.opcoes ? ' = ' + v : ''));
    }
    if (!mudou.length && !msg.length) return res.status(400).json({ erro: 'Nenhuma chave nova para salvar.' });
    if (mudou.length) {
      // testa ANTES de salvar: chave errada no ar = cliente sem conseguir pagar
      const teste = juntarCred({ ...Object.fromEntries(Object.entries(novo.gateways).map(([g, v]) => [g, v.cred || {}])), [id]: cred })[id];
      const falha = await testarComPrazo(id, teste);
      if (falha && !req.body.forcar) return res.status(400).json({ erro: `${G.nome} recusou as chaves: ${falha}`, testeFalhou: true });
      gw.cred = cred; msg.push('chaves trocadas (' + mudou.join(', ') + ')' + (falha ? ' — SALVO MESMO COM TESTE FALHANDO' : ''));
    }
  }
  if (!msg.length) return res.status(400).json({ erro: 'Nada para mudar.' });
  const erro = await salvarPainel(novo, req, 'gateway_alterado', `${G.nome}: ${msg.join(', ')} (painel)`);
  if (erro) return res.status(400).json({ erro });
  res.json(await estadoPagamentos(req));
});
// LeonaPay: cria o webhook pela API e guarda o secret (whsec_… só aparece na criação)
const EVENTOS_LEONA = ['payment.paid', 'payment.failed', 'payment.expired', 'payment.refunded', 'payment.pending', 'payment.updated'];
app.post('/api/admin/gateways/leonapay/webhook', exigeSessao, async (req, res) => {
  if (!TEM_LEONA) return res.status(400).json({ erro: 'Salve a API key da LeonaPay primeiro.' });
  const url = baseUrl(req) + GATEWAYS.leonapay.webhook;
  if (!/^https:\/\//.test(url)) return res.status(400).json({ erro: 'O webhook precisa de HTTPS: ' + url });
  try {
    const existentes = await leona.listarWebhooks().catch(() => []);
    const ja = (Array.isArray(existentes) ? existentes : []).find(w => w.url === url && w.enabled !== false);
    if (ja && LEONA_WH && !req.body?.recriar) return res.status(409).json({ erro: 'Já existe webhook para ' + url + ' e o secret está salvo.' });
    let w;
    try { w = await leona.criarWebhook(url, EVENTOS_LEONA); }
    catch (e) { if (e.http === 400) w = await leona.criarWebhook(url, EVENTOS_LEONA.filter(x => x !== 'payment.updated')); else throw e; }
    if (!w?.secret) return res.status(502).json({ erro: 'A LeonaPay não devolveu o secret do webhook.' });
    const novo = copia(await configPainel(true)); novo.gateways ||= {}; novo.gateways.leonapay ||= {};
    novo.gateways.leonapay.cred = { ...(novo.gateways.leonapay.cred || {}), webhookSecret: w.secret };
    const erro = await salvarPainel(novo, req, 'gateway_alterado', `LeonaPay: webhook criado (${url}) e secret salvo (painel)`);
    if (erro) return res.status(400).json({ erro });
    res.json(await estadoPagamentos(req));
  } catch (e) { res.status(502).json({ erro: 'LeonaPay: ' + erroTxt(e) }); }
});
app.post('/api/admin/gateways/:id/testar', exigeSessao, async (req, res) => {
  const id = req.params.id; if (!GATEWAYS[id]) return res.status(404).json({ erro: 'Gateway desconhecido.' });
  await configPainel(true);
  const cred = juntarCred(Object.fromEntries(Object.entries(painelCfg.c.gateways || {}).map(([g, v]) => [g, v.cred || {}])))[id];
  const falha = await testarComPrazo(id, cred);
  res.json({ ok: !falha, erro: falha || null, modo: id === 'stripe' ? STRIPE_MODO : id === 'leonapay' ? LEONA_MODO : XPAG_ENV });
});

// Só no sandbox da XPag: simula a transferência paga/falhada/expirada (dispara o webhook real)
app.post('/api/admin/simular', exigeSessao, async (req, res) => {
  const pedido = ID_OK(req.body?.id) ? await store.get(req.body.id) : null;
  const status = ['paid', 'failed', 'expired'].includes(req.body?.status) ? req.body.status : 'paid';
  if (pedido && gwDoPedido(pedido) === 'leonapay') {
    if (LEONA_MODO !== 'test' || !pedido.leonaId) return res.status(403).json({ erro: 'Só com chave leonapay_test_ (Sandbox).' });
    try { return res.json(await leona.simular(pedido.leonaId, status.toUpperCase())); }
    catch (e) { return res.status(502).json({ erro: e.message, codigo: e.code }); }
  }
  if (XPAG_ENV !== 'sandbox') return res.status(403).json({ erro: 'Só com XPAG_ENV=sandbox.' });
  if (!pedido?.xpagRequest) return res.status(404).json({ erro: 'Pedido de transferência não encontrado.' });
  try { res.json(await xpag.simular(pedido.xpagRequest, status)); }
  catch (e) { res.status(502).json({ erro: e.message, codigo: e.code }); }
});

// /admin → /admin/ (o Express trata os dois como a mesma rota, então confere a barra)
app.get('/admin', (req, res, next) => req.originalUrl.split('?')[0] === '/admin' ? res.redirect(302, '/admin/') : next());

app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'], maxAge: '1h', setHeaders(res, f) {
  if (f.endsWith('.html')) res.setHeader('Cache-Control', 'public, max-age=0');
} }));
app.use((req, res) => res.status(404).send('Página no encontrada'));

export default app;

// Local: sobe o servidor. Na Vercel (ou nos testes) quem chama o app é a plataforma.
if (!env.VERCEL && !env.SEM_LISTEN) {
  app.listen(PORT, () => {
    log(`Tu Historia (${PAIS} / ${MOEDA} · ${CFG.metodos.join(', ')}) em http://localhost:${PORT}`);
    log(`XPag ${XPAG_ENV}${TEM_XPAG ? '' : ' — FALTA XPAG_CLIENT_ID / XPAG_CLIENT_SECRET'} · webhook /webhooks/xpag`);
    log(`Stripe ${STRIPE_MODO}${TEM_STRIPE ? '' : ' — FALTA STRIPE_SECRET_KEY / STRIPE_PUBLISHABLE_KEY'}${stripeWhSecret() ? ' · webhook assinado' : ' · webhook sem secret (confirmado por consulta)'}`);
    log(`Pedidos: ${REDIS_URL ? 'Upstash Redis' : 'arquivo local ' + (env.DATA_FILE || 'data/pedidos.json')}`);
    if (!META_TOKEN) log('Aviso: META_TOKEN vazio — Purchase só pelo Pixel do browser');
    if (!ADMIN_SENHA) log('Aviso: ADMIN_SENHA vazio — /admin desativado');
  });
}
