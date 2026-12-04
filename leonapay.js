// Cliente da LeonaPay (https://docs.leonapay.com.br). Sem dependências.
// Colômbia (COP): NEQUI (QR | PUSH), BREB (QR | KEY), PSE e BANK_TRANSFER no endpoint unificado POST /api/v2/payments.
//  - Autenticação: cabeçalho x-api-key. A chave define o ambiente: leonapay_test_… → Sandbox, leonapay_live_… → Produção.
//  - Valor em UNIDADES da moeda (COP inteiro: 23900 = $ 23.900), não em centavos.
//  - payer completo é obrigatório: name, email, phone (+57…), taxId e documentType (CC, NIT, CE ou TI).
//  - A instrução (llave / QR / push) chega de forma ASSÍNCRONA: o POST devolve PENDING sem nextAction e a
//    consulta GET /api/v2/transactions/{id} traz data.nextAction alguns segundos depois (medido: ~6 s).
//  - Webhook: x-leonapay-signature = "sha256=<hex>" de HMAC-SHA256("{timestamp}.{eventId}.{corpo bruto}", whsec_…),
//    com x-leonapay-timestamp (segundos Unix) e x-leonapay-event-id; recusar timestamp a mais de 5 min.
import crypto from 'node:crypto';

export const LEONA_BASE = { live: 'https://api.leonapay.com.br', test: 'https://sandbox.api.leonapay.com.br' };
export const ambienteLeona = chave => (/^leonapay_test_/.test(String(chave || '')) ? 'test' : 'live');

export class LeonaError extends Error {
  /** @param {string} message @param {{ http?: number, code?: string, incerto?: boolean, campo?: string, requestId?: string }} info */
  constructor(message, info = {}) {
    super(message);
    this.name = 'LeonaError';
    Object.assign(this, info);
  }
}

// idempotency-key estável por pedido (formato UUID): uma retentativa do mesmo pedido nunca cria outra cobrança
export function idemLeona(reference) {
  const h = crypto.createHash('sha256').update('tuhistoria:' + reference).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** @param {{ apiKey: string, fetch?: typeof fetch, timeoutMs?: number, baseUrl?: string }} cfg */
export function criarLeona(cfg) {
  const fazerFetch = cfg.fetch || globalThis.fetch;
  const base = (cfg.baseUrl || LEONA_BASE[ambienteLeona(cfg.apiKey)]).replace(/\/$/, '');
  const timeoutMs = cfg.timeoutMs || 20000;

  async function pedido(method, caminho, body, idem) {
    if (!cfg.apiKey) throw new LeonaError('Chave LeonaPay em falta', { code: 'LEONA_SEM_CHAVE' });
    const headers = { 'x-api-key': cfg.apiKey, Accept: 'application/json' };
    if (body) headers['Content-Type'] = 'application/json';
    if (idem) headers['idempotency-key'] = idem;
    let r;
    try {
      r = await fazerFetch(base + caminho, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      const timeout = e?.name === 'TimeoutError' || e?.name === 'AbortError';
      throw new LeonaError(timeout ? 'Tempo esgotado a contactar a LeonaPay' : 'Sem ligação à LeonaPay', { code: timeout ? 'TIMEOUT' : 'REDE', incerto: true });
    }
    const d = await r.json().catch(() => ({}));
    if (!r.ok || d.success === false) {
      const er = d.error || {};
      const code = er.leonapayCode || d.leonapayCode || er.code || d.onpayCode;
      // doc: 502/503 temporário (repetir com a mesma idempotência); 504 inconclusivo (não duplicar: consultar); 409 em andamento
      const incerto = r.status >= 500 || r.status === 429 || code === 'LP409_IDEMPOTENCY_IN_PROGRESS' || er.retryable === true;
      throw new LeonaError(er.message || d.leonapayDescription || d.onpayDescription || `LeonaPay respondeu ${r.status}`,
        { http: r.status, code, incerto, campo: er.field, requestId: er.requestId || d.requestId });
    }
    return d.data !== undefined ? d.data : d;
  }

  return {
    /** POST /api/v2/payments — cria a cobrança (PENDING). */
    criar: (payload, idem) => pedido('POST', '/api/v2/payments', payload, idem),
    /** GET /api/v2/transactions/{id} — estado atual + nextAction (llave/QR/push) quando já existir. */
    consultar: id => pedido('GET', '/api/v2/transactions/' + encodeURIComponent(id)),
    /** GET /api/v2/payment-methods — métodos habilitados para esta credencial. */
    metodos: () => pedido('GET', '/api/v2/payment-methods'),
    /** Webhooks da empresa. O secret (whsec_…) só aparece na criação. */
    listarWebhooks: () => pedido('GET', '/api/v2/webhooks'),
    criarWebhook: (url, events) => pedido('POST', '/api/v2/webhooks', { url, events }, crypto.randomUUID()),
    /** Só no Sandbox: força PAID | FAILED | EXPIRED. */
    simular: (id, status) => pedido('POST', '/api/v2/simulations/payments/' + encodeURIComponent(id), { status }),
  };
}

/** Webhook assinado: sha256=<hex> de HMAC-SHA256("{timestamp}.{eventId}.{corpo bruto}") com o secret whsec_… inteiro. */
export function validarAssinaturaLeona({ rawBody, timestamp, eventId, signature, secret, agoraMs = Date.now(), toleranciaS = 300 }) {
  if (!secret || !timestamp || !eventId || !signature) return { ok: false, motivo: 'faltando' };
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(agoraMs / 1000 - ts) > toleranciaS) return { ok: false, motivo: 'fora_do_prazo' };
  const corpo = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody || '');
  const esperado = crypto.createHmac('sha256', secret).update(`${timestamp}.${eventId}.${corpo}`, 'utf8').digest('hex');
  const recebido = String(signature).replace(/^sha256=/i, '').trim().toLowerCase();
  const a = Buffer.from(esperado, 'utf8'), b = Buffer.from(recebido, 'utf8');
  return { ok: a.length === b.length && crypto.timingSafeEqual(a, b), motivo: 'assinatura' };
}

/** Status da LeonaPay → status da página. */
export function mapearEstadoLeona(s) {
  switch (String(s || '').toUpperCase()) {
    case 'PAID': return 'approved';
    case 'EXPIRED': return 'expired';
    case 'FAILED': case 'CANCELLED': case 'CANCELED': case 'REJECTED': return 'rejected';
    case 'REFUNDED': case 'CHARGEBACK': case 'PARTIALLY_REFUNDED': return 'refunded';
    default: return 'pending'; // CREATED, PENDING, ACTION_REQUIRED, AUTHORIZED, PROCESSING…
  }
}

/**
 * data.nextAction → instrução no mesmo formato da página (o que a XPag já usava).
 *  PAYMENT_KEY { keyType, keyValue, expiresAt } → llave Bre-B
 *  QR_CODE { code } → QR (EMV)        PUSH_CONFIRMATION { phone } → aviso no app
 *  HOSTED_CHECKOUT { url } → link     (sem nextAction: ainda a caminho)
 */
export function instrucaoLeona(t, agoraMs = Date.now()) {
  const na = t && typeof t.nextAction === 'object' && t.nextAction ? t.nextAction : null;
  if (!na) return null;
  const txt = (v, n = 120) => (typeof v === 'string' || typeof v === 'number') && String(v).trim() ? String(v).trim().slice(0, n) : undefined;
  const expira = Date.parse(na.expiresAt || t.expiresAt || '');
  const out = {
    chave: na.type === 'PAYMENT_KEY' ? txt(na.keyValue, 80) : undefined,
    qr: na.type === 'QR_CODE' && /^0002\d{2}/.test(String(na.code || '')) ? txt(na.code, 1000) : undefined,
    push: na.type === 'PUSH_CONFIRMATION' ? true : undefined,
    celular: na.type === 'PUSH_CONFIRMATION' && na.phone ? '•••• ' + String(na.phone).slice(-4) : undefined,
    checkoutUrl: na.type === 'HOSTED_CHECKOUT' && /^https:\/\//.test(String(na.url || na.redirectUrl || '')) ? String(na.url || na.redirectUrl).slice(0, 1000) : undefined,
    expiraMin: Number.isFinite(expira) ? Math.max(1, Math.min(10080, Math.round((expira - agoraMs) / 60e3))) : undefined,
    expiraEm: Number.isFinite(expira) ? new Date(expira).toISOString() : undefined,
    metodo: txt(t.method, 30),
  };
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out.chave || out.qr || out.push || out.checkoutUrl ? out : null;
}

/** Documento colombiano: só dígitos, 5 a 11 (CC/CE/TI) ou NIT com 9–10. */
export function documentoCO(v) {
  const d = String(v || '').replace(/\D/g, '');
  return /^\d{5,11}$/.test(d) ? d : null;
}
export const TIPOS_DOC_CO = ['CC', 'CE', 'NIT', 'TI'];
