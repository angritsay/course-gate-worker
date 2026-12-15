/**
 * A payment provider is four small functions. Add your own by copying one of these files.
 *
 *   createCheckout(env, {email, returnUrl, cancelUrl}) -> {id, url}
 *   isPaid(env, id) -> boolean            asked when the webhook is late
 *   parseWebhook(req, env) -> {ok: true, type: "paid" | "refunded" | other, order?, alias?}
 *                             or {ok: false, status, error}
 */
import { lava } from "./lava.js";
import { stripe } from "./stripe.js";

const PROVIDERS = { lava, stripe };

export function providerFor(env) {
  const name = env.PROVIDER || "stripe";
  const p = PROVIDERS[name];
  if (!p) throw new Error(`unknown PROVIDER "${name}"`);
  return p;
}
