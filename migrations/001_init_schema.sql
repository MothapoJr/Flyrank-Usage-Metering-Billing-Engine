-- Needed pre-PG13 for gen_random_uuid(); harmless no-op on modern Docker Postgres images
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE tenants (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name                TEXT NOT NULL,
    api_key_hash        TEXT NOT NULL UNIQUE,   -- SHA-256 of the tenant's API key; raw key shown once, at creation
    stripe_customer_id  TEXT UNIQUE,             -- NULL until the tenant's first Checkout
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE plans (
    id              TEXT PRIMARY KEY,            -- 'free' | 'pro' — stable slug, referenced directly in code/seeds
    display_name    TEXT NOT NULL,
    stripe_price_id TEXT UNIQUE,                 -- NULL for 'free'; set for 'pro' once the Stripe Price exists
    api_call_limit  INTEGER NOT NULL CHECK (api_call_limit > 0),
    ai_token_limit  INTEGER NOT NULL CHECK (ai_token_limit > 0),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE subscriptions (
    id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id              UUID NOT NULL UNIQUE REFERENCES tenants(id),  -- one row per tenant; webhooks UPDATE it
    plan_id                TEXT NOT NULL REFERENCES plans(id),
    status                 TEXT NOT NULL DEFAULT 'active'
                               CHECK (status IN ('active', 'past_due', 'canceled')),
    stripe_subscription_id TEXT UNIQUE,           -- NULL while on Free with no Stripe sub yet
    current_period_start   TIMESTAMPTZ NOT NULL DEFAULT date_trunc('month', now()),
    current_period_end     TIMESTAMPTZ NOT NULL DEFAULT date_trunc('month', now()) + interval '1 month',
    updated_at             TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE usage_events (
    id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id            UUID NOT NULL REFERENCES tenants(id),
    idempotency_key      TEXT NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 255),
    request_fingerprint  TEXT NOT NULL,          -- hash of the request body; catches key-reused-with-different-payload
    status               TEXT NOT NULL DEFAULT 'pending'
                             CHECK (status IN ('pending', 'completed', 'rejected_quota', 'rejected_payment')),
    fresh_input_tokens   INTEGER NOT NULL DEFAULT 0 CHECK (fresh_input_tokens >= 0),
    cached_input_tokens  INTEGER NOT NULL DEFAULT 0 CHECK (cached_input_tokens >= 0),
    output_tokens        INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
    reasoning_tokens     INTEGER NOT NULL DEFAULT 0 CHECK (reasoning_tokens >= 0),
    cost_micros          BIGINT NOT NULL DEFAULT 0 CHECK (cost_micros >= 0),
    created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, idempotency_key)           -- <- the DB-level exactly-once guarantee
);

CREATE INDEX idx_usage_events_tenant_period ON usage_events (tenant_id, created_at);

CREATE TABLE webhook_events (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    stripe_event_id  TEXT NOT NULL UNIQUE,        -- <- the DB-level dedupe guarantee
    event_type       TEXT NOT NULL,
    received_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
