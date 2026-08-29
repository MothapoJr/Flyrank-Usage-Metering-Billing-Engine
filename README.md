# FlyRank Usage Metering & Billing Engine

A backend service that meters per-tenant API usage, enforces monthly quotas, prices usage by token category, and keeps tenant plan/status in sync with Stripe — built to stay correct under retries, duplicate webhooks, and exact quota boundaries.

## What it does

- Meters a dummy billable action (`POST /generate`) exactly once per request, even under retries, using a client-supplied `Idempotency-Key`.
- Enforces two plans (Free / Pro) against two usage types (API calls, AI tokens) per tenant per month.
- Prices four token categories (fresh input, cached input, output, reasoning) individually, in integer micros.
- Syncs subscription state from Stripe via signature-verified, deduplicated webhooks — Stripe is the source of truth; the local database is a mirror.

## Architecture

```mermaid
flowchart TD
    Client([Client]) -->|"Authorization: Bearer <api_key>"| Auth[Tenant Auth Middleware]
    Auth -->|hash lookup, never trusts tenant_id from the request| DB[(Postgres)]

    Auth --> Generate["POST /generate"]
    Auth --> Usage["GET /usage"]
    Auth --> Checkout["POST /checkout"]

    Generate -->|"claim-then-decide INSERT<br/>UNIQUE(tenant_id, idempotency_key)"| DB
    Generate -->|subscription + quota check, then price it| DB

    Usage -->|"rollup: COUNT + SUM over current period"| DB

    Checkout -->|creates Checkout Session| Stripe[(Stripe API)]
    Stripe -->|webhook events| Webhook["POST /webhooks/stripe"]
    Webhook -->|"verify signature, dedup by stripe_event_id"| DB
    Webhook -->|sync plan / status / period| DB
```

## Data model

| Table | Purpose |
|---|---|
| `tenants` | One row per customer. `api_key_hash` resolves auth; `stripe_customer_id` links to Stripe. |
| `plans` | `free` / `pro` rows with their quotas and Stripe Price ID. |
| `subscriptions` | One mutable row per tenant — Stripe is the durable history, this is just current state. |
| `usage_events` | One row per billable call. `status` (`pending` → `completed` / `rejected_quota` / `rejected_payment`) implements claim-then-decide; `response_snapshot` stores the exact response body so a retried request replays byte-for-byte, not just equivalently. |
| `webhook_events` | Dedupes Stripe events by `stripe_event_id`, same claim-then-decide pattern as usage. |

## Key design decisions

- **Pro plan quotas: 20,000 API calls / 2,000,000 AI tokens per month** — a flat 20x over Free, inside the 10–50x range typical for this kind of tier.
- **Pricing constants anchored to Gemini 2.5 Flash's published rates, unscaled**: fresh input $0.30/1M, cached input $0.03/1M, output (and reasoning, billed at the same rate) $2.50/1M tokens — stored as integer micros, each category priced and rounded individually, then summed.
- **Non-goal: no mid-cycle quota re-evaluation on plan change.** A webhook-driven plan change applies prospectively only; existing usage in the period isn't retroactively re-judged against the new limits.
- **Idempotency key scope is per-tenant** (`UNIQUE(tenant_id, idempotency_key)`), so two different tenants can reuse the same key string with zero collision.

## Setup & running

### Prerequisites
Node.js (LTS), Docker Desktop, a free Stripe account in test mode, the Stripe CLI.

### 1. Install dependencies
```
npm install
```

### 2. Start Postgres
```
docker run --name flyrank-db -e POSTGRES_PASSWORD=devpassword -e POSTGRES_DB=flyrank -p 5432:5432 -d postgres:16
```

### 3. Configure environment
Copy `.env.example` to `.env` and fill in `DATABASE_URL`, `STRIPE_SECRET_KEY`, `STRIPE_PRO_PRICE_ID` (from your Stripe test-mode Product), and `STRIPE_WEBHOOK_SECRET` (from `stripe listen`, step 8).

### 4. Run migrations
```
npm run migrate
```

### 5. Seed the plans
```
npm run seed
```

### 6. Run the tests
```
npm test
```

### 7. Start the server
```
npm start
```

### 8. Forward Stripe webhooks (separate terminal, while developing locally)
```
stripe listen --forward-to localhost:3000/webhooks/stripe
```
Paste the `whsec_...` it prints into `.env` as `STRIPE_WEBHOOK_SECRET`, then restart `npm start`.

### 9. Create a demo tenant
```
node db/seed-tenant.js
```
Prints a tenant API key and ready-to-run example requests for both bash and PowerShell.

## API

| Endpoint | Auth | Purpose |
|---|---|---|
| `POST /generate` | Bearer + `Idempotency-Key` header | Dummy billable action; exactly-once, quota-checked, priced |
| `GET /usage` | Bearer | Current-period usage, limits, and cost for the tenant |
| `POST /checkout` | Bearer | Creates a Stripe Checkout Session to upgrade to Pro |
| `POST /webhooks/stripe` | Stripe signature | Verified, deduped sync of plan/status from Stripe |

## Limitations (honest)

- No real AI model call — token counts are caller-supplied/simulated, as the brief specifies.
- Single-process design. Quota checks are transactionally safe within one Postgres connection pool, but true multi-instance horizontal scaling hasn't been load-tested — the database is already the single source of truth, so it should hold up, but that's an assumption, not a proven claim.
- No proration on mid-cycle plan changes (explicit non-goal, not an oversight).
- Webhook handling (signature verification, dedup, plan/status sync) and the full Stripe Checkout flow have both been verified: signature/dedup/sync logic against real, validly-signed Stripe events in automated tests, and the live Checkout → webhook → plan flip end-to-end with a real test-mode payment and a genuine `customer.subscription.created` event landing successfully.
- No reconciliation background job yet (stretch goal, not yet built).
