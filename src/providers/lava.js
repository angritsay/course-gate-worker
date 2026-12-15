/**
 * lava.top, for selling in roubles. Secrets: LAVA_API_KEY, LAVA_BASIC ("login:password" you set
 * for the webhook). Vars: LAVA_PRODUCT_ID (filters webhooks), LAVA_OFFER_ID, LAVA_CURRENCY
 * (default RUB). Webhook events: payment.success, refund.success, chargeback.initiated.
 */
import { same } from "../worker.js";

const API = "https://gate.lava.top";

async function call(env, path, init = {}) {
  return fetch(`${API}${path}`, {
    signal: AbortSignal.timeout(25000), // lava.top can be slow; fail visibly rather than hang
    ...init,
    headers: { "X-Api-Key": env.LAVA_API_KEY, accept: "application/json", "content-type": "application/json", ...(init.headers || {}) },
  });
}

function basicOk(expected, header) {
  const raw = (header || "").trim();
  if (!raw.toLowerCase().startsWith("basic ")) return false;
  try {
    const bytes = Uint8Array.from(atob(raw.slice(6).trim()), (c) => c.charCodeAt(0));
    return same((expected || "").trim(), new TextDecoder().decode(bytes));
  } catch {
    return false;
  }
}

export const lava = {
  async createCheckout(env, { email, returnUrl, cancelUrl }) {
    if (!env.LAVA_API_KEY || !env.LAVA_OFFER_ID) throw new Error("lava.top is not set up");
    const r = await call(env, "/api/v3/invoice", {
      method: "POST",
      body: JSON.stringify({
        email,
        offerId: env.LAVA_OFFER_ID,
        currency: env.LAVA_CURRENCY || "RUB",
        successful_return_url: returnUrl,
        failure_return_url: cancelUrl,
        cancel_return_url: cancelUrl,
      }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !d.id || !d.paymentUrl) throw new Error(`lava invoice ${r.status}`);
    return { id: d.id, url: d.paymentUrl };
  },
  async isPaid(env, id) {
    if (!env.LAVA_API_KEY) return false;
    const r = await call(env, `/api/v2/invoices/${encodeURIComponent(id)}`);
    if (!r.ok) return false;
    const d = await r.json().catch(() => ({}));
    return String(d.status).toUpperCase() === "COMPLETED";
  },
  async parseWebhook(req, env) {
    if (!env.LAVA_BASIC || !basicOk(env.LAVA_BASIC, req.headers.get("authorization"))) return { ok: false, status: 403, error: "forbidden" };
    const body = await req.json().catch(() => null);
    const order = typeof body?.contractId === "string" ? body.contractId : "";
    if (!body?.eventType || !order) return { ok: false, status: 400, error: "not a lava notification" };
    const pid = body.product?.id;
    if (env.LAVA_PRODUCT_ID && pid && pid !== env.LAVA_PRODUCT_ID) return { ok: true, type: "other product" };
    if (body.eventType === "payment.success") return { ok: true, type: "paid", order };
    if (body.eventType === "refund.success" || body.eventType === "chargeback.initiated") return { ok: true, type: "refunded", order };
    return { ok: true, type: body.eventType };
  },
};
