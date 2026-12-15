/**
 * Stripe Checkout. Secrets: STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET. Var: STRIPE_PRICE_ID.
 * Webhook events to send: checkout.session.completed, charge.refunded, charge.dispute.created.
 */
import { hmac, same } from "../worker.js";

const API = "https://api.stripe.com/v1";
const TOLERANCE_SEC = 300;

async function call(env, path, init = {}) {
  const r = await fetch(`${API}${path}`, {
    signal: AbortSignal.timeout(20000),
    ...init,
    headers: { authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, "content-type": "application/x-www-form-urlencoded", ...(init.headers || {}) },
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`stripe ${path} ${r.status} ${d.error?.message || ""}`.trim());
  return d;
}

/** Checks the Stripe-Signature header: "t=<time>,v1=<hex hmac of `${t}.${body}`>". */
export async function verifyStripeSignature(secret, header, body, now = Date.now() / 1000) {
  const parts = Object.fromEntries(String(header || "").split(",").map((kv) => kv.split("=").map((x) => x.trim())));
  const t = Number(parts.t);
  if (!secret || !t || !parts.v1 || Math.abs(now - t) > TOLERANCE_SEC) return false;
  return same(parts.v1, await hmac(secret, `${t}.${body}`, "hex"));
}

export const stripe = {
  async createCheckout(env, { email, returnUrl, cancelUrl }) {
    if (!env.STRIPE_SECRET_KEY || !env.STRIPE_PRICE_ID) throw new Error("Stripe is not set up");
    const form = new URLSearchParams({
      mode: "payment",
      "line_items[0][price]": env.STRIPE_PRICE_ID,
      "line_items[0][quantity]": "1",
      customer_email: email,
      success_url: returnUrl,
      cancel_url: cancelUrl,
    });
    const d = await call(env, "/checkout/sessions", { method: "POST", body: form });
    return { id: d.id, url: d.url };
  },
  async isPaid(env, id) {
    if (!env.STRIPE_SECRET_KEY) return false;
    const d = await call(env, `/checkout/sessions/${encodeURIComponent(id)}`);
    return d.payment_status === "paid";
  },
  async parseWebhook(req, env) {
    const body = await req.text();
    if (!(await verifyStripeSignature(env.STRIPE_WEBHOOK_SECRET, req.headers.get("stripe-signature"), body))) {
      return { ok: false, status: 403, error: "bad signature" };
    }
    let ev;
    try {
      ev = JSON.parse(body);
    } catch {
      return { ok: false, status: 400, error: "not json" };
    }
    const o = ev.data?.object || {};
    if (ev.type === "checkout.session.completed" && o.payment_status === "paid") {
      return { ok: true, type: "paid", order: o.id, alias: o.payment_intent || "" };
    }
    if (ev.type === "charge.refunded" || ev.type === "charge.dispute.created") {
      return { ok: true, type: "refunded", alias: o.payment_intent || "" };
    }
    return { ok: true, type: ev.type || "unknown" };
  },
};
