import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import worker, { hmac } from '../src/worker.js';
import { verifyStripeSignature } from '../src/providers/stripe.js';

class KV {
  constructor() { this.m = new Map(); }
  async get(k) { return this.m.get(k) ?? null; }
  async put(k, v) { this.m.set(k, v); }
  async delete(k) { this.m.delete(k); }
}

let env;
beforeEach(() => {
  env = {
    GATE: new KV(),
    ASSETS: { fetch: async (req) => new Response(`asset ${new URL(req.url).pathname}`, { headers: { 'content-type': 'text/html' } }) },
    COOKIE_SECRET: 'test-cookie-secret',
    ADMIN_TOKEN: 'admin-token-123',
    HOOK_TOKEN: 'hook-token-123',
    PROVIDER: 'stripe',
    STRIPE_SECRET_KEY: 'sk_test_x',
    STRIPE_PRICE_ID: 'price_x',
    STRIPE_WEBHOOK_SECRET: 'whsec_x',
  };
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).endsWith('/checkout/sessions') && init.method === 'POST') {
      return Response.json({ id: 'cs_1', url: 'https://checkout.stripe.test/cs_1' });
    }
    if (String(url).includes('/checkout/sessions/cs_1')) return Response.json({ payment_status: 'unpaid' });
    return new Response('{}', { status: 404 });
  };
});

const call = (path, { body, cookie, headers = {}, method = 'POST' } = {}) =>
  worker.fetch(
    new Request(`https://course.test${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...headers },
      body: method === 'POST' ? (typeof body === 'string' ? body : JSON.stringify(body ?? {})) : undefined,
    }),
    env,
  );
const cookiesOf = (res) => res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');

async function stripeHook(event) {
  const body = JSON.stringify(event);
  const t = Math.floor(Date.now() / 1000);
  const sig = await hmac(env.STRIPE_WEBHOOK_SECRET, `${t}.${body}`, 'hex');
  return call('/api/webhook?token=hook-token-123', { body, headers: { 'stripe-signature': `t=${t},v1=${sig}` } });
}

test('the course is closed without access', async () => {
  const res = await call('/course/', { method: 'GET' });
  assert.equal(res.status, 302);
  assert.match(res.headers.get('location'), /\/unlock\/$/);
});

test('free pages are public', async () => {
  assert.equal(await (await call('/free/', { method: 'GET' })).text(), 'asset /free/');
});

test('buy, pay, open: the whole path', async () => {
  const buy = await call('/api/buy', { body: { email: 'Ana@Example.com ' } });
  assert.deepEqual(await buy.json(), { url: 'https://checkout.stripe.test/cs_1' });
  const buyCookie = cookiesOf(buy);

  const before = await (await call('/api/status', { cookie: buyCookie })).json();
  assert.deepEqual(before, { paid: false, known: true });

  const hook = await stripeHook({ type: 'checkout.session.completed', data: { object: { id: 'cs_1', payment_status: 'paid', payment_intent: 'pi_1' } } });
  assert.equal(hook.status, 200);

  const after = await call('/api/status', { cookie: buyCookie });
  const d = await after.json();
  assert.equal(d.paid, true);
  assert.match(d.code, /^C-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  const course = await call('/course/', { method: 'GET', cookie: cookiesOf(after) });
  assert.equal(course.status, 200);
  assert.equal(course.headers.get('cache-control'), 'private, no-store');
});

test('a refund closes the course again', async () => {
  const buy = await call('/api/buy', { body: { email: 'a@b.co' } });
  await stripeHook({ type: 'checkout.session.completed', data: { object: { id: 'cs_1', payment_status: 'paid', payment_intent: 'pi_1' } } });
  const access = cookiesOf(await call('/api/status', { cookie: cookiesOf(buy) }));
  await stripeHook({ type: 'charge.refunded', data: { object: { payment_intent: 'pi_1' } } });
  assert.equal((await call('/course/', { method: 'GET', cookie: access })).status, 302);
});

test('the return link opens the course once without the purchase cookie', async () => {
  const buy = await call('/api/buy', { body: { email: 'a@b.co' } });
  const t = cookiesOf(buy).split('=')[1];
  await stripeHook({ type: 'checkout.session.completed', data: { object: { id: 'cs_1', payment_status: 'paid' } } });
  assert.equal((await call('/api/status', { body: { t } })).status, 200);
  assert.equal((await call('/api/status', { body: { t } })).status, 410);
});

test('a forged access cookie does not open the course', async () => {
  const res = await call('/course/', { method: 'GET', cookie: 'course_access=p.cs_1.forged' });
  assert.equal(res.status, 302);
});

test('webhooks need the token and a valid signature', async () => {
  assert.equal((await call('/api/webhook?token=wrong', { body: {} })).status, 403);
  const bad = await call('/api/webhook?token=hook-token-123', { body: '{}', headers: { 'stripe-signature': 't=1,v1=00' } });
  assert.equal(bad.status, 403);
});

test('an old signature is refused', async () => {
  const sig = await hmac('whsec_x', '1000.{}', 'hex');
  assert.equal(await verifyStripeSignature('whsec_x', `t=1000,v1=${sig}`, '{}', 1000 + 301), false);
  assert.equal(await verifyStripeSignature('whsec_x', `t=1000,v1=${sig}`, '{}', 1000 + 10), true);
});

test('a code opens the course once', async () => {
  const minted = await (await call('/api/admin/code?token=admin-token-123', { body: { note: 'gift' } })).json();
  const first = await call('/api/redeem', { body: { code: minted.code.toLowerCase() } });
  assert.equal(first.status, 200);
  assert.equal((await call('/course/', { method: 'GET', cookie: cookiesOf(first) })).status, 200);
  assert.equal((await call('/api/redeem', { body: { code: minted.code } })).status, 410);
});

test('admin needs its token', async () => {
  assert.equal((await call('/api/admin/code?token=nope', { body: {} })).status, 403);
});

test('a bad email is refused before any payment call', async () => {
  let called = false;
  globalThis.fetch = async () => { called = true; return Response.json({}); };
  assert.equal((await call('/api/buy', { body: { email: 'nope' } })).status, 400);
  assert.equal(called, false);
});

test('lava.top webhooks work the same way', async () => {
  env.PROVIDER = 'lava';
  env.LAVA_BASIC = 'login:pass';
  const auth = `Basic ${btoa('login:pass')}`;
  const res = await call('/api/webhook?token=hook-token-123', { body: { eventType: 'payment.success', contractId: 'c1' }, headers: { authorization: auth } });
  assert.equal(res.status, 200);
  assert.ok(await env.GATE.get('paid:c1'));
  const wrong = await call('/api/webhook?token=hook-token-123', { body: { eventType: 'payment.success', contractId: 'c2' }, headers: { authorization: `Basic ${btoa('x:y')}` } });
  assert.equal(wrong.status, 403);
});
