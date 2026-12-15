# Rules for agents working in this repo

- Never write a secret into a file, a commit, a log line or a chat message. Secrets are set by the owner with `npx wrangler secret put`. If a step needs one, stop and tell the owner which command to run.
- Plain JavaScript (ES modules), no dependencies at runtime. The Worker must deploy with `npx wrangler deploy` and nothing else.
- Every change to `src/` keeps `npm test` green and adds a test for the new behaviour. Security paths (cookie signing, webhook token and signature, refunds, one-time codes) always keep a failing-case test.
- A new payment provider is one file in `src/providers/` with the four functions listed in `index.js`, and a webhook test.
- Messages a buyer sees are short and plain, in the site's language.
- No GitHub Actions workflows.
- Write docs in plain English: short sentences, no jargon a creator wouldn't use. No em dashes.
