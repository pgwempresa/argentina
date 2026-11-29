// Cliente server-side da XPag (transferência bancária ARS por CVU). Sem dependências.
// Credenciais só no backend (variáveis de ambiente); nunca vão para o browser nem para os logs.
// Docs: https://xpag.global/docs  (cash-in, consulta, webhooks)

import crypto from 'node:crypto';

export const XPAG_BASE = 'https://api.xpag.global';
// Credenciais públicas do sandbox (publicadas na doc da XPag): usadas só com XPAG_ENV=sandbox
export const XPAG_SANDBOX = { clientId: 'xpagsandbox_00000000', clientSecret: '202620262026202620262026' };

export class XPagError extends Error {
  /** @param {string} message @param {{ http?: number, code?: string, incerto?: boolean }} [info] */
  constructor(message, info = {}) {
    super(message);
    this.name = 'XPagError';
    this.http = info.http;
    this.code = info.code;
    // incerto = timeout, rede ou 5xx: a cobrança pode ter sido criada. Repetir com o MESMO external_id.
    this.incerto = !!info.incerto;
  }
}

/** @param {{ clientId: string, clientSecret: string, fetch?: typeof fetch, baseUrl?: string, timeoutMs?: number }} cfg */
export function criarXPag(cfg) {
  const fazerFetch = cfg.fetch || globalThis.fetch;
  const base = (cfg.baseUrl || XPAG_BASE).replace(/\/$/, '');
  const timeoutMs = cfg.timeoutMs || 20000;

  async function pedido(method, caminho, body) {
    if (!cfg.clientId || !cfg.clientSecret) throw new XPagError('Credenciais XPag em falta', { code: 'XPAG_SEM_CREDENCIAIS' });
    const headers = { 'X-Client-Id': cfg.clientId, 'X-Client-Secret': cfg.clientSecret, Accept: 'application/json' };
    if (body) headers['Content-Type'] = 'application/json';
    let r;
    try {
      r = await fazerFetch(base + caminho, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      const timeout = e?.name === 'TimeoutError' || e?.name === 'AbortError';
      throw new XPagError(timeout ? 'Tempo esgotado a contactar a XPag' : 'Sem ligação à XPag', { code: timeout ? 'TIMEOUT' : 'REDE', incerto: true });
    }
    const d = await r.json().catch(() => ({}));
    if (!r.ok || d.ok === false) {
      const code = d.error_code || (typeof d.code === 'string' ? d.code : undefined);
      // provider_unavailable e rate_limited: a doc manda repetir com o mesmo external_id
      const incerto = r.status >= 500 || code === 'provider_unavailable' || code === 'rate_limited';
      throw new XPagError(d.error || `XPag respondeu ${r.status}`, { http: r.status, code, incerto });
    }
    return d;
  }

  return {
    /** POST /cashin — cobrança. Para ARS: method BANK_TRANSFER (CVU). */
    cashin: payload => pedido('POST', '/cashin', payload),
    /** GET /consult-transaction — estado e, no ARS assíncrono, a instrução (payee_data / checkout_url). */
    consultar: ref => pedido('GET', '/consult-transaction?' + new URLSearchParams(ref)),
    /** POST /sandbox/simulate — só no sandbox: força paid | failed | expired e dispara o webhook. */
    simular: (requestNumber, status) => pedido('POST', '/sandbox/simulate', { request_number: requestNumber, status }),
  };
}

/**
 * Assinatura do webhook: X-Webhook-Signature = HMAC-SHA256 (hex) do corpo BRUTO com o client_secret.
 * @param {{ rawBody: Buffer|string, signature: string, secret: string }} p
 */
export function validarAssinaturaXPag({ rawBody, signature, secret }) {
  if (!secret || !signature) return false;
  const recebido = String(signature).replace(/^sha256=/, '').trim().toLowerCase();
  const esperado = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  return recebido.length === esperado.length && crypto.timingSafeEqual(Buffer.from(recebido), Buffer.from(esperado));
}

/** Estado da XPag → estado que a página entende. Só confirmed/completed liberam o pedido. */
export function mapearEstadoXPag(s) {
  switch (String(s || '').toLowerCase()) {
    case 'confirmed': case 'completed': case 'paid': return 'approved';
    case 'failed': return 'rejected';
    case 'expired': return 'expired';
    case 'med': case 'med_closed': return 'refunded'; // disputa: nunca libera de novo
    default: return 'pending';
  }
}

/**
 * Tira da resposta da XPag (cash-in, consulta ou webhook) os dados que o cliente precisa para transferir.
 * Aceita as variações documentadas: payee_data { name, accountNumber, bankName } e checkout_url.
 * @returns {{ cvu?: string, alias?: string, titular?: string, banco?: string, checkoutUrl?: string } | null}
 */
export function instrucaoTransferencia(d) {
  if (!d || typeof d !== 'object') return null;
  const pd = d.payee_data && typeof d.payee_data === 'object' ? d.payee_data : {};
  const txt = (v, n = 120) => (typeof v === 'string' || typeof v === 'number') && String(v).trim() ? String(v).trim().slice(0, n) : undefined;
  const cvu = txt(pd.accountNumber || pd.account_number || pd.cvu || pd.cbu, 40);
  const https = v => (typeof v === 'string' && /^https:\/\//.test(v) ? v.slice(0, 500) : undefined);
  const out = {
    cvu: cvu && /^\d{22}$/.test(cvu.replace(/\D/g, '')) ? cvu.replace(/\D/g, '') : undefined,
    alias: txt(pd.alias || pd.key, 60),
    titular: txt(pd.name || pd.beneficiary_name || d.beneficiary),
    banco: txt(pd.bankName || pd.bank_name || pd.bank || d.bank_name),
    checkoutUrl: https(d.checkout_url) || https(pd.redirectUrl),
  };
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out.cvu || out.alias || out.checkoutUrl ? out : null;
}

/** CUIT/CUIL argentino: 11 dígitos com dígito verificador (módulo 11). */
export function cuitValido(v) {
  const d = String(v || '').replace(/\D/g, '');
  if (!/^\d{11}$/.test(d)) return false;
  const pesos = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2];
  const soma = pesos.reduce((s, p, i) => s + p * Number(d[i]), 0);
  let dv = 11 - (soma % 11);
  if (dv === 11) dv = 0;
  if (dv === 10) return false;
  return dv === Number(d[10]);
}
