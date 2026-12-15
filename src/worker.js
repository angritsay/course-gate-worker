/**
 * Sell a course from a static site. One Cloudflare Worker serves your pages, keeps /course/
 * behind payment and unlocks it automatically when the payment provider says "paid".
 *
 *   /            landing (static, public)
 *   /free/       the free part, for example lesson 1 (static, public)
 *   /buy/        email form -> POST /api/buy -> the provider's payment page
 *   /paid/       the buyer comes back here; the page polls /api/status and opens the course
 *   /course/     the paid part, served only with a valid access cookie
 *   /unlock/     enter a one-time code (a gift, a second device)
 *
 *   POST /api/buy {email}            creates a checkout for this browser, returns {url}
 *   POST /api/status {t?}            paid? -> sets the access cookie, returns {paid, next, code}
 *   POST /api/webhook?token=...      the provider's payment and refund notifications
 *   POST /api/redeem {code}          burns a one-time code, sets the access cookie
 *   POST /api/admin/code?token=...   mints a code by hand {note, email}
 *
 * How access works: the access cookie is "p.<order>" or "c.<CODE>" signed with HMAC-SHA256 and
 * COOKIE_SECRET, HttpOnly and Secure. There is no user database: a refund writes
 * revoked:<order>, and every request to /course/ checks it.
 *
 * KV "GATE": buy:<token>       -> {order, email, createdAt, unlockedAt}
 *            paid:<order>      -> ISO time
 *            revoked:<order>   -> ISO time (refund or chargeback)
 *            code:<CODE>       -> {email, order, note, used, usedAt}
 *            order:<id>        -> CODE (one spare code per purchase, for a second device)
 *            alias:<id>        -> order (the provider's other id for it, used by refunds)
 *            rl:<bucket>:<ip>:<window> -> count
 *
 * Secrets (wrangler secret put): COOKIE_SECRET, ADMIN_TOKEN, HOOK_TOKEN and your provider's keys.
 */
import { providerFor } from "./providers/index.js";

const ACCESS = "course_access";
const BUY = "course_buy";
const FIVE_YEARS = 60 * 60 * 24 * 365 * 5;
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I

export const json = (obj, status = 200, headers = {}) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });

const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/[+/=]/g, (c) => ({ "+": "-", "/": "_", "=": "" })[c]);
export const randomToken = (n = 24) => b64url(crypto.getRandomValues(new Uint8Array(n)));
function newCode() {
  const s = [...crypto.getRandomValues(new Uint8Array(8))].map((x) => ALPHABET[x % ALPHABET.length]).join("");
  return `C-${s.slice(0, 4)}-${s.slice(4)}`;
}
const normCode = (c) => String(c || "").toUpperCase().replace(/[^A-Z0-9]/g, "").replace(/^C(?=.{8}$)/, "").replace(/^(.{4})(.{4})$/, "C-$1-$2");
const normEmail = (e) => String(e || "").trim().toLowerCase();
const emailOk = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) && e.length <= 254;
const tokenOk = (t) => typeof t === "string" && /^[A-Za-z0-9_-]{20,64}$/.test(t);

/** Compares secrets in constant time. */
export function same(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
function cookie(req, name) {
  const m = (req.headers.get("cookie") || "").match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  return m ? m[1] : "";
}
export async function hmac(secret, msg, encoding = "b64url") {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(msg)));
  return encoding === "hex" ? [...sig].map((b) => b.toString(16).padStart(2, "0")).join("") : b64url(sig);
}
async function accessCookie(env, subject) {
  return `${ACCESS}=${subject}.${await hmac(env.COOKIE_SECRET, subject)}; Path=/; Max-Age=${FIVE_YEARS}; HttpOnly; Secure; SameSite=Lax`;
}
async function hasAccess(env, req) {
  const v = cookie(req, ACCESS);
  const i = v.lastIndexOf(".");
  if (i < 0 || !env.COOKIE_SECRET) return false;
  const subject = v.slice(0, i);
  if (!same(v.slice(i + 1), await hmac(env.COOKIE_SECRET, subject))) return false;
  if (subject.startsWith("p.") && (await env.GATE.get(`revoked:${subject.slice(2)}`))) return false;
  return subject.startsWith("p.") || subject.startsWith("c.");
}

/** Fixed-window limiter. KV is eventually consistent, so this is a brake, not a wall. */
async function limited(env, req, bucket, max, windowSec) {
  const ip = req.headers.get("cf-connecting-ip") || "unknown";
  const key = `rl:${bucket}:${ip}:${Math.floor(Date.now() / 1000 / windowSec)}`;
  const n = parseInt((await env.GATE.get(key)) || "0", 10);
  if (n >= max) return true;
  await env.GATE.put(key, String(n + 1), { expirationTtl: Math.max(60, windowSec * 2) });
  return false;
}
const slowDown = () => json({ error: "Too many tries. Wait a few minutes and try again." }, 429);

async function mint(env, { email = "", order = "", note = "" }) {
  if (order) {
    const existing = await env.GATE.get(`order:${order}`);
    if (existing) return existing;
  }
  let code;
  do code = newCode();
  while (await env.GATE.get(`code:${code}`));
  await env.GATE.put(`code:${code}`, JSON.stringify({ email, order, note, used: false, createdAt: new Date().toISOString() }));
  if (order) await env.GATE.put(`order:${order}`, code);
  return code;
}

async function buy(req, env, url, provider) {
  if (await limited(env, req, "buy", 10, 3600)) return slowDown();
  const { email } = await req.json().catch(() => ({}));
  const e = normEmail(email);
  if (!emailOk(e)) return json({ error: "Check your email: the receipt goes there." }, 400);
  const token = randomToken();
  let checkout;
  try {
    checkout = await provider.createCheckout(env, { email: e, returnUrl: `${url.origin}/paid/?t=${token}`, cancelUrl: `${url.origin}/buy/?status=cancelled` });
  } catch (err) {
    console.error(`buy: ${err.message}`);
    return json({ error: "Payment couldn't open. Try again in a minute." }, 502);
  }
  await env.GATE.put(`buy:${token}`, JSON.stringify({ order: checkout.id, email: e, createdAt: new Date().toISOString() }), { expirationTtl: FIVE_YEARS });
  return json({ url: checkout.url }, 200, { "set-cookie": `${BUY}=${token}; Path=/; Max-Age=${FIVE_YEARS}; HttpOnly; Secure; SameSite=Lax` });
}

async function isPaid(env, provider, order) {
  if (await env.GATE.get(`revoked:${order}`)) return false;
  if (await env.GATE.get(`paid:${order}`)) return true;
  // The webhook hasn't arrived yet: ask the provider directly.
  if (!(await provider.isPaid(env, order).catch(() => false))) return false;
  await env.GATE.put(`paid:${order}`, new Date().toISOString());
  return true;
}

async function status(req, env, provider) {
  if (await limited(env, req, "status", 120, 600)) return slowDown();
  const body = await req.json().catch(() => ({}));
  const fromCookie = cookie(req, BUY);
  const token = tokenOk(fromCookie) ? fromCookie : tokenOk(body.t) ? body.t : "";
  const raw = token && (await env.GATE.get(`buy:${token}`));
  if (!raw) return json({ paid: false, known: false });
  const rec = JSON.parse(raw);
  if (!(await isPaid(env, provider, rec.order))) return json({ paid: false, known: true });
  // The return link opens the course once in a browser without the purchase cookie, so it can't be passed around.
  if (rec.unlockedAt && token !== fromCookie) {
    return json({ paid: true, used: true, error: "This link already opened the course on another device. Use the spare code shown there, or write to us." }, 410);
  }
  const code = await mint(env, { email: rec.email, order: rec.order, note: "spare code for a second device" });
  if (!rec.unlockedAt) {
    rec.unlockedAt = new Date().toISOString();
    await env.GATE.put(`buy:${token}`, JSON.stringify(rec), { expirationTtl: FIVE_YEARS });
  }
  const headers = new Headers({ "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  headers.append("set-cookie", await accessCookie(env, `p.${rec.order}`));
  headers.append("set-cookie", `${BUY}=${token}; Path=/; Max-Age=${FIVE_YEARS}; HttpOnly; Secure; SameSite=Lax`);
  return new Response(JSON.stringify({ paid: true, next: "/course/", code }), { status: 200, headers });
}

async function webhook(req, env, url, provider) {
  if (!env.HOOK_TOKEN || !same(url.searchParams.get("token") || "", env.HOOK_TOKEN)) return json({ error: "forbidden" }, 403);
  const ev = await provider.parseWebhook(req, env);
  if (!ev.ok) return json({ error: ev.error || "forbidden" }, ev.status || 403);
  const now = new Date().toISOString();
  if (ev.type === "paid") {
    await env.GATE.put(`paid:${ev.order}`, now);
    // Some providers name the refund by another id (Stripe: the payment intent). Remember it.
    if (ev.alias) await env.GATE.put(`alias:${ev.alias}`, ev.order);
    return json({ ok: true });
  }
  if (ev.type === "refunded" && !ev.order && ev.alias) ev.order = (await env.GATE.get(`alias:${ev.alias}`)) || "";
  if (ev.type === "refunded" && !ev.order) return json({ ok: true, ignored: "refund for an unknown order" });
  if (ev.type === "refunded") {
    await env.GATE.put(`revoked:${ev.order}`, now);
    const code = await env.GATE.get(`order:${ev.order}`);
    if (code) {
      const rec = JSON.parse((await env.GATE.get(`code:${code}`)) || "{}");
      await env.GATE.put(`code:${code}`, JSON.stringify({ ...rec, used: true, usedAt: rec.usedAt || now, revoked: true }));
    }
    return json({ ok: true });
  }
  return json({ ok: true, ignored: ev.type });
}

async function redeem(req, env) {
  if (await limited(env, req, "redeem", 10, 600)) return slowDown();
  const { code } = await req.json().catch(() => ({}));
  const c = normCode(code);
  const raw = await env.GATE.get(`code:${c}`);
  if (!raw) return json({ error: "There's no such code. Check it for a typo." }, 404);
  const rec = JSON.parse(raw);
  if (rec.used) return json({ error: "This code has been used. A code opens the course once, on one device." }, 410);
  rec.used = true;
  rec.usedAt = new Date().toISOString();
  await env.GATE.put(`code:${c}`, JSON.stringify(rec));
  return json({ ok: true, next: "/course/" }, 200, { "set-cookie": await accessCookie(env, `c.${c}`) });
}

const admin = (env, url) => env.ADMIN_TOKEN && same(url.searchParams.get("token") || "", env.ADMIN_TOKEN);

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const p = url.pathname;
    if (p.startsWith("/api/")) {
      if (!env.COOKIE_SECRET) return json({ error: "COOKIE_SECRET is not set" }, 503);
      if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
      const provider = providerFor(env);
      if (p === "/api/buy") return buy(req, env, url, provider);
      if (p === "/api/status") return status(req, env, provider);
      if (p === "/api/webhook") return webhook(req, env, url, provider);
      if (p === "/api/redeem") return redeem(req, env);
      if (p === "/api/admin/code") {
        if (!admin(env, url)) return json({ error: "forbidden" }, 403);
        const { note = "", email = "" } = await req.json().catch(() => ({}));
        return json({ code: await mint(env, { note, email: normEmail(email) }) });
      }
      return json({ error: "not found" }, 404);
    }
    if (p === "/course" || p.startsWith("/course/")) {
      if (!(await hasAccess(env, req))) return Response.redirect(`${url.origin}/unlock/`, 302);
      const res = await env.ASSETS.fetch(req);
      const h = new Headers(res.headers);
      h.set("cache-control", "private, no-store");
      h.set("x-robots-tag", "noindex");
      return new Response(res.body, { status: res.status, headers: h });
    }
    return env.ASSETS.fetch(req);
  },
};
