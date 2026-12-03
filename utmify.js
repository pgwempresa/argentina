// Envio de vendas para a UTMify (rastreamento de campanhas). Sem dependências.
// Docs: https://docs.utmify.com.br  — POST /api-credentials/orders com o cabeçalho x-api-token.
// O mesmo orderId enviado de novo com outro status atualiza a venda (createdAt tem de ser sempre o mesmo).

export const UTMIFY_URL = 'https://api.utmify.com.br/api-credentials/orders';

/** Data no formato da UTMify: "YYYY-MM-DD HH:MM:SS" em UTC. */
export function dataUtmify(d) {
  if (!d) return null;
  const x = new Date(d);
  return Number.isNaN(x.getTime()) ? null : x.toISOString().slice(0, 19).replace('T', ' ');
}

const METODO = { cartao: 'credit_card', nequi: 'pix', breb: 'pix', transferencia: 'pix' };

/**
 * Monta a venda no formato da UTMify.
 * @param {object} p pedido guardado (amount em centavos da moeda local)
 * @param {{ status: 'waiting_payment'|'paid'|'refused'|'refunded'|'chargedback', moeda: string, pais: string,
 *           produtos: {id:string,name:string,priceInCents:number}[], aprovadoEm?: string, estornadoEm?: string, teste?: boolean }} o
 */
export function vendaUtmify(p, o) {
  const u = p.utms || {};
  const s = v => (v == null || v === '' ? null : String(v).slice(0, 300));
  return {
    orderId: p.utmifyId || p.id, // renovação de um pagamento vencido continua a mesma venda
    platform: 'TuHistoria',
    paymentMethod: METODO[p.metodo] || 'pix',
    status: o.status,
    createdAt: dataUtmify(p.utmifyCriadoEm || p.criadoEm),
    approvedDate: o.status === 'waiting_payment' || o.status === 'refused' ? null : dataUtmify(o.aprovadoEm || p.utmifyAprovadoEm || new Date()),
    refundedAt: o.status === 'refunded' || o.status === 'chargedback' ? dataUtmify(o.estornadoEm || new Date()) : null,
    customer: {
      name: p.nome, email: p.email, phone: p.celular ? '57' + p.celular : null, document: p.documento || null,
      country: o.pais, ip: p.ip || undefined,
    },
    products: o.produtos.map(x => ({ id: x.id, name: x.name, planId: null, planName: null, quantity: 1, priceInCents: x.priceInCents })),
    trackingParameters: {
      src: s(u.src), sck: s(u.sck), utm_source: s(u.utm_source), utm_campaign: s(u.utm_campaign),
      utm_medium: s(u.utm_medium), utm_content: s(u.utm_content), utm_term: s(u.utm_term),
    },
    // a taxa real da XPag/Stripe não vem no pedido: comissão = total (a UTMify pede isso quando não há o valor)
    commission: { totalPriceInCents: p.amount, gatewayFeeInCents: 0, userCommissionInCents: p.amount, currency: o.moeda },
    ...(o.teste ? { isTest: true } : {}),
  };
}

/** Envia a venda. Devolve { ok, http, corpo }. Nunca lança (o checkout não pode parar por causa disto). */
export async function enviarUtmify(token, venda, { fetch: f = globalThis.fetch, timeoutMs = 8000 } = {}) {
  if (!token) return { ok: false, motivo: 'sem_token' };
  try {
    const r = await f(UTMIFY_URL, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-token': token },
      body: JSON.stringify(venda), signal: AbortSignal.timeout(timeoutMs),
    });
    const corpo = (await r.text()).slice(0, 500);
    return { ok: r.ok, http: r.status, corpo };
  } catch (e) {
    return { ok: false, motivo: e?.name === 'TimeoutError' ? 'timeout' : 'rede', corpo: String(e?.message || '').slice(0, 200) };
  }
}
