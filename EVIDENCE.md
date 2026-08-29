# EVIDENCE.md

One proof per Definition-of-Done checkbox. Items marked **[PASTE HERE]** need a fresh capture from your machine — everything else is drawn directly from test output, real terminal sessions, or real API responses already generated during development.

## Metering

**☑ A billable action creates exactly one usage event, even under retries, via idempotency-key deduplication.**

Proven at the database level directly:
```
INSERT INTO usage_events (tenant_id, idempotency_key, request_fingerprint) VALUES (:'id', 'key-abc', 'fp1');
INSERT INTO usage_events (tenant_id, idempotency_key, request_fingerprint) VALUES (:'id', 'key-abc', 'fp2');
```
```
ERROR:  duplicate key value violates unique constraint "usage_events_tenant_id_idempotency_key_key"
DETAIL:  Key (tenant_id, idempotency_key)=(21522274-62d4-41e6-ac6d-ba0cbe174f5d, key-abc) already exists.
```

And at the API level, `tests/generate.test.js` → `"exactly-once: same key + same body -> exactly one usage_event row, second response mirrors the first byte-for-byte"`: sends an identical `POST /generate` twice with the same `Idempotency-Key`, asserts the second response's raw body **text** matches the first exactly (not just deep-equal), and asserts `SELECT count(*) ... WHERE idempotency_key = $2` returns `1`.

**☑ A test proves double counting cannot happen.**

Same test above, plus `"same key, different body -> 409 conflict, no new event created"` — a reused key with a *different* payload is rejected outright, not silently accepted as the original, and the event count stays at 1.

```
Test Suites: 5 passed, 5 total
Tests:       27 passed, 27 total
Snapshots:   0 total
Time:        13.373 s
Ran all test suites.
```

## Quotas

**☑ Usage is checked against the tenant's plan before work is allowed.**
**☑ Over-limit requests are rejected with correct 429/402 codes and a clear reason.**

`tests/generate.test.js`, describe block `"POST /generate - quota boundary"`:
- `"the 1,000th call (usage-so-far = 999, under the limit) succeeds"` — `200`, `usage_period.api_calls_used === 1000`.
- `"the 1,001st call (usage-so-far = 1000, at the limit) is rejected with 429 and a Retry-After header"` — `429`, `error: 'quota_exceeded'`, `Retry-After` header present.
- `"a retried 429 also replays byte-for-byte"` — the rejection itself is idempotent, not just successes.
- `"past_due subscription is rejected with 402, not 429"` — a payment problem and a usage problem are never conflated.

## Cost calculation

**☑ Monthly usage rolls up to a tenant cost figure.**

Real `GET /usage` response, captured during this session:
```
plan                : free
subscription_status : active
period               : @{start=8/1/2026 12:00:00 AM; end=9/1/2026 12:00:00 AM}
usage_period         : @{api_calls_used=1; api_calls_limit=1000; ai_tokens_used=270; ai_tokens_limit=100000}
cost_micros          : 337
```

**☑ Cached-input, reasoning, and output token pricing are handled correctly.**

`tests/pricing.test.js`:
- `"cached input is priced cheaper than fresh input for the same quantity"` — 1M fresh tokens = 300,000 micros; 1M cached tokens = 30,000 micros.
- `"reasoning tokens bill at the same rate as output tokens, not a separate rate"` — 500k output and 500k reasoning tokens produce identical cost.
- `"categories are priced individually and summed, not combined into one quantity first"` — combined fresh+output cost equals the sum of pricing each separately.

**☑ Pricing constants are pinned and tested.**

`tests/pricing.test.js` → `"matches the pinned design-doc example exactly (337 micros)"`: `calculateCostMicros({fresh_input:120, cached_input:30, output:80, reasoning:40})` asserted to equal exactly `337` — matching the real `GET /usage` output above precisely.

## Stripe integration

**☑ Test-mode checkout works end to end.**

Real, live confirmation, Stripe CLI log:
```
--> checkout.session.completed [evt_1U8Dec22HVSwDgKZH2qDqRzi]
<-- [200] POST http://localhost:3000/webhooks/stripe [evt_1U8Dec22HVSwDgKZH2qDqRzi]
--> customer.subscription.created [evt_1U8Dec22HVSwDgKZwVGuh8WY]
<-- [200] POST http://localhost:3000/webhooks/stripe [evt_1U8Dec22HVSwDgKZwVGuh8WY]
```
Browser landed on the app's own success page after payment: "Checkout complete. You can close this tab."

```
plan                 : pro
plan_display_name    : Pro
subscription_status  : active
period                : @{start=8/25/2026 6:16:12 AM; end=9/25/2026 6:16:12 AM}
usage_period          : @{api_calls_used=0; api_calls_limit=20000; ai_tokens_used=0; ai_tokens_limit=2000000}
cost_micros           : 0
```

**☑ Webhooks verify signatures and ignore duplicates.**

`tests/webhooks.test.js`:
- `"rejects a forged/bad signature with 400 and makes no state change"` — invalid `stripe-signature` header → `400`; `webhook_events` row count unchanged before/after.
- `"replaying the exact same event twice is processed only once (acceptance probe 4)"` — same event ID sent twice; second response has `duplicate: true`; row count for that event ID stays `1`.

**☑ Verified events update tenant plan/status.**

`tests/webhooks.test.js` → `"a valid customer.subscription.updated flips the tenant Free -> Pro with correct period dates"`, confirmed live in this session (see Checkout evidence above) — with a real catch along the way: the first live attempt returned `500` on `customer.subscription.created` due to a genuine Stripe API breaking change (period-date fields moved off the subscription object in the "Basil" API version, which my account is well past). Fixed, retested, reverified live. Full story in `BUILDLOG.md`.

## Data model, tests, docs

**☑ Schema includes tenants, plans, subscriptions, usage events; tenant data is isolated.**

`migrations/001_init_schema.sql` — all five tables (`tenants`, `plans`, `subscriptions`, `usage_events`, `webhook_events`). Every tenant-scoped query is filtered by `tenant_id` resolved server-side from the authenticated API key (`src/middleware/auth.js`); `tenant_id` is never accepted from a request body or query string anywhere in the codebase.

**☑ Tests cover duplicate prevention, quota boundaries, cost calculations, invalid/duplicate webhooks.**

Full suite, 5 files: `pricing.test.js` (5 tests), `generate.test.js` (8 tests), `usage.test.js` (3 tests), `webhooks.test.js` (6 tests), `period-rollover.test.js` (5 tests) — 27 total. See individual sections above for what each proves.

**☑ README has an architecture diagram and setup instructions; all five submission-pack files are present.**

`README.md` contains a Mermaid architecture diagram, a data model table, setup/run steps, and an honest Limitations section. All five required files present in the repo root: `README.md`, `capstone.yaml`, `EVIDENCE.md` (this file), `BUILDLOG.md`, `.env.example`.

## Background job (rubric section 7, not a DoD checkbox, but separately graded)

`jobs/period-rollover.js` — finds subscriptions whose billing period has lapsed. Free-plan subscriptions are safely advanced locally (nothing else tracks their billing cycle); Pro-plan subscriptions are flagged as a likely missed Stripe webhook rather than guessed, since Stripe stays the source of truth.

`tests/period-rollover.test.js` (5 tests):
- `"rolls over a lapsed Free subscription to the next period of the same length"`
- `"leaves a Free subscription whose period has not lapsed untouched"`
- `"flags a lapsed Pro subscription for review instead of guessing new dates"` — proves the job never overwrites Pro period dates
- `"processes multiple lapsed subscriptions independently and returns a correct summary"`
- `"retries a transient failure and succeeds on a later attempt"` — a genuinely forced failure, not a claimed one. Real console output from this test:
```
[period-rollover] attempt 1/3 failed for tenant 8e982b04-...: simulated transient connection error
[period-rollover] tenant 8e982b04-... (free) rolled over to 2026-08-24T23:59:41.243Z - 2026-09-23T23:59:41.243Z
```

Real CLI invocation, clean run, correct exit code for scheduler/monitoring integration:
```
[period-rollover] found 0 subscription(s) with a lapsed period.
[period-rollover] summary: {"checked":0,"rolled_over":0,"flagged_for_review":0,"failed":0}
EXIT CODE: 0
```

