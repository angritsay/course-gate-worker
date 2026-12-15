# course-gate-worker

**Sell your course from a static site: the first lesson is free and the rest opens the moment the payment goes through.**

Most people who teach online either pay a course platform every month or send students a password by hand. This is one Cloudflare Worker that sits in front of your static pages. Lesson 1 is public. The buyer pays on Stripe or lava.top, and the course opens in their browser on its own, with a spare code for a second device. If they get a refund, the course closes again. There's no database and no monthly platform fee, and a small course site usually fits in Cloudflare's free plan.

It comes from the Worker behind my own paid AI course.

## Start in ten minutes

You need a Cloudflare account and a Stripe account (or lava.top for roubles).

1. Put your pages in `public/`: the landing in `index.html`, free lessons in `free/`, paid lessons in `course/`. Keep `buy/`, `paid/` and `unlock/`, or restyle them.
2. Create the storage: `npx wrangler kv namespace create GATE` and paste the id into `wrangler.jsonc`.
3. In Stripe, create a product with a one-time price and paste its `price_…` id into `wrangler.jsonc`.
4. Set the secrets, one by one. Each command asks you to paste the value, so it never ends up in a file:
   ```
   npx wrangler secret put COOKIE_SECRET        # any long random string
   npx wrangler secret put ADMIN_TOKEN          # another one, for making gift codes
   npx wrangler secret put HOOK_TOKEN           # another one, goes in the webhook URL
   npx wrangler secret put STRIPE_SECRET_KEY
   npx wrangler secret put STRIPE_WEBHOOK_SECRET
   ```
5. `npx wrangler deploy`.
6. In Stripe, add a webhook to `https://your-site/api/webhook?token=YOUR_HOOK_TOKEN` for `checkout.session.completed`, `charge.refunded` and `charge.dispute.created`.
7. Buy your own course once in Stripe's test mode and check that `/course/` opens.

With Claude Code, say: "Set up course-gate-worker for my course in ./site with Stripe." It follows `AGENTS.md` and leaves the secrets for you to paste.

## How it works

| Step | What happens |
| --- | --- |
| Buy | `/buy/` sends the email to `/api/buy`. The Worker opens a Stripe Checkout and remembers this browser with an HttpOnly cookie |
| Pay | Stripe sends the buyer back to `/paid/`, which asks `/api/status` every few seconds |
| Unlock | When the webhook says "paid" (or Stripe confirms it, if the webhook is late), the Worker sets a signed access cookie and shows a spare code for a second device |
| Refund | A refund or a dispute marks the order revoked. The access cookie and the spare code stop working |
| Gifts | `POST /api/admin/code?token=ADMIN_TOKEN` makes a one-time code. `/unlock/` takes it |

## Where is what

| Path | What it does |
| --- | --- |
| `src/worker.js` | Pages, the paid folder, buying, unlocking, codes, refunds, rate limits |
| `src/providers/stripe.js` | Stripe Checkout and its signed webhooks |
| `src/providers/lava.js` | lava.top, for selling in roubles |
| `src/providers/index.js` | How to add another payment provider: four small functions |
| `public/` | Starter pages: landing, free lesson, buy, paid, unlock, course |
| `test/` | Twelve tests of the whole path with a fake store and a fake Stripe: `npm test` |

## What it never does

- It never stores a card or a password. Payment happens on Stripe's or lava.top's page.
- It never keeps a secret in the code or in `wrangler.jsonc`. Every key is a Wrangler secret.
- It never trusts a webhook without its token and the provider's signature.
- It never opens `/course/` from a cookie it didn't sign, or for an order that was refunded.
- It ships no GitHub Actions workflow, so it spends none of your CI minutes.

## Honest limits

- Rate limits use Cloudflare KV, which is eventually consistent. They slow down guessing; they aren't a wall.
- Anyone who has paid can copy the lesson text. A gate protects your checkout, not your words.
- The Stripe path is covered by tests with a fake Stripe. Before your first real sale, run step 7.

## Credits

Made by [Nastia Gritsay](https://github.com/angritsay), a product designer who makes AI-built apps earn. I took this from the Worker that sells my own AI course and cut it down to the part every course needs.

If it makes your first sale easier, a ⭐ helps other creators find it. More kits like this: [my GitHub](https://github.com/angritsay).

Code under MIT, written method under CC BY 4.0. See `LICENSE` and `LICENSE-docs.md`.
