const crypto = require('crypto');
const pool = require('../../db/pool');
const { calculateCostMicros } = require('../../config/pricing.config');

const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_-]{1,255}$/;
const STATUS_TO_HTTP = { completed: 200, rejected_quota: 429, rejected_payment: 402 };

function sha256(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function isNonNegativeInt(n) {
  return Number.isInteger(n) && n >= 0;
}

async function generateHandler(req, res) {
  const tenant = req.tenant;

  // --- Validate the Idempotency-Key header ---
  const idempotencyKey = req.get('Idempotency-Key');
  if (!idempotencyKey || !IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
    return res.status(400).json({
      error: 'invalid_idempotency_key',
      message: 'Idempotency-Key header is required and must be 1-255 characters of letters, numbers, underscores, or hyphens.',
    });
  }

  // --- Validate the body ---
  const { tokens } = req.body || {};
  const fields = ['fresh_input', 'cached_input', 'output', 'reasoning'];
  if (!tokens || typeof tokens !== 'object' || fields.some((f) => !isNonNegativeInt(tokens[f]))) {
    return res.status(400).json({
      error: 'invalid_request',
      message: 'Body must include a "tokens" object with non-negative integer fresh_input, cached_input, output, and reasoning fields.',
    });
  }

  // Canonical (fixed key order) representation - so the fingerprint doesn't depend
  // on the raw request's JSON key ordering or whitespace, only on the actual values.
  const canonicalTokens = {
    fresh_input: tokens.fresh_input,
    cached_input: tokens.cached_input,
    output: tokens.output,
    reasoning: tokens.reasoning,
  };
  const requestFingerprint = sha256(JSON.stringify({ tokens: canonicalTokens }));

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Claim-then-decide: try to insert first. If two retries race on the same key,
    // only one INSERT can win - the DB's UNIQUE(tenant_id, idempotency_key) constraint
    // makes the loser read the winner's row back instead of racing the quota logic.
    const inserted = await client.query(
      `INSERT INTO usage_events (tenant_id, idempotency_key, request_fingerprint)
       VALUES ($1, $2, $3)
       ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
       RETURNING *`,
      [tenant.id, idempotencyKey, requestFingerprint]
    );

    if (inserted.rowCount === 0) {
      // Key already exists - this is a retry, not a new request.
      const { rows } = await client.query(
        `SELECT * FROM usage_events WHERE tenant_id = $1 AND idempotency_key = $2`,
        [tenant.id, idempotencyKey]
      );
      const existing = rows[0];
      await client.query('COMMIT');

      if (existing.request_fingerprint !== requestFingerprint) {
        return res.status(409).json({
          error: 'idempotency_key_conflict',
          message: 'This Idempotency-Key was already used with a different request body.',
        });
      }

      if (existing.status === 'pending') {
        // A concurrent request on the same key is still mid-flight.
        return res.status(409).json({
          error: 'request_in_progress',
          message: 'This request is still being processed. Retry shortly.',
        });
      }

      // Same key, same body: replay the original outcome byte-for-byte.
      // .send() of the raw stored string, not .json() of a re-parsed object -
      // re-serializing could reorder keys and would no longer be a true byte-for-byte replay.
      const httpStatus = STATUS_TO_HTTP[existing.status] || 500;
      return res.status(httpStatus).type('application/json').send(existing.response_snapshot);
    }

    const event = inserted.rows[0];

    // --- Subscription status check (402 territory) ---
    const { rows: subRows } = await client.query(
      `SELECT s.status, s.current_period_start, s.current_period_end,
              p.id AS plan_id, p.api_call_limit, p.ai_token_limit
       FROM subscriptions s
       JOIN plans p ON p.id = s.plan_id
       WHERE s.tenant_id = $1`,
      [tenant.id]
    );

    if (subRows.length === 0 || ['past_due', 'canceled'].includes(subRows[0].status)) {
      const body = {
        error: 'subscription_inactive',
        message:
          subRows.length === 0
            ? 'No active subscription found for this tenant.'
            : `Your subscription is ${subRows[0].status}. Resolve payment to continue.`,
      };
      await client.query(
        `UPDATE usage_events SET status = 'rejected_payment', response_snapshot = $2 WHERE id = $1`,
        [event.id, JSON.stringify(body)]
      );
      await client.query('COMMIT');
      return res.status(402).json(body);
    }

    const sub = subRows[0];

    // --- Quota check (429 territory) ---
    // Half-open [period_start, period_end) window so the rollover instant isn't double-counted.
    // Only 'completed' events count - this call's own 'pending' row doesn't count against itself.
    const { rows: usageRows } = await client.query(
      `SELECT
         COUNT(*)::int AS api_calls_used,
         COALESCE(SUM(fresh_input_tokens + cached_input_tokens + output_tokens + reasoning_tokens), 0)::bigint AS ai_tokens_used
       FROM usage_events
       WHERE tenant_id = $1 AND status = 'completed'
         AND created_at >= $2 AND created_at < $3`,
      [tenant.id, sub.current_period_start, sub.current_period_end]
    );

    const apiCallsUsed = Number(usageRows[0].api_calls_used);
    const aiTokensUsed = Number(usageRows[0].ai_tokens_used);
    const callsExceeded = apiCallsUsed >= sub.api_call_limit;
    const tokensExceeded = aiTokensUsed >= sub.ai_token_limit;

    if (callsExceeded || tokensExceeded) {
      let message;
      if (callsExceeded && tokensExceeded) {
        message = `Monthly API call and AI token limits reached (${apiCallsUsed}/${sub.api_call_limit} calls, ${aiTokensUsed}/${sub.ai_token_limit} tokens) for the current billing period.`;
      } else if (callsExceeded) {
        message = `Monthly API call limit reached (${apiCallsUsed}/${sub.api_call_limit}) for the current billing period.`;
      } else {
        message = `Monthly AI token limit reached (${aiTokensUsed}/${sub.ai_token_limit}) for the current billing period.`;
      }

      const body = {
        error: 'quota_exceeded',
        message,
        usage_period: {
          api_calls_used: apiCallsUsed,
          api_calls_limit: sub.api_call_limit,
          ai_tokens_used: aiTokensUsed,
          ai_tokens_limit: sub.ai_token_limit,
        },
      };
      await client.query(
        `UPDATE usage_events SET status = 'rejected_quota', response_snapshot = $2 WHERE id = $1`,
        [event.id, JSON.stringify(body)]
      );
      await client.query('COMMIT');

      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((new Date(sub.current_period_end).getTime() - Date.now()) / 1000)
      );
      res.set('Retry-After', String(retryAfterSeconds));
      return res.status(429).json(body);
    }

    // --- Allowed: price it and complete the call ---
    const costMicros = calculateCostMicros(canonicalTokens);
    const body = {
      status: 'completed',
      tokens: canonicalTokens,
      cost_micros: costMicros,
      usage_period: {
        api_calls_used: apiCallsUsed + 1,
        api_calls_limit: sub.api_call_limit,
        ai_tokens_used:
          aiTokensUsed + canonicalTokens.fresh_input + canonicalTokens.cached_input + canonicalTokens.output + canonicalTokens.reasoning,
        ai_tokens_limit: sub.ai_token_limit,
      },
    };

    await client.query(
      `UPDATE usage_events
       SET status = 'completed', fresh_input_tokens = $2, cached_input_tokens = $3,
           output_tokens = $4, reasoning_tokens = $5, cost_micros = $6, response_snapshot = $7
       WHERE id = $1`,
      [
        event.id,
        canonicalTokens.fresh_input,
        canonicalTokens.cached_input,
        canonicalTokens.output,
        canonicalTokens.reasoning,
        costMicros,
        JSON.stringify(body),
      ]
    );

    await client.query('COMMIT');
    return res.status(200).json(body);
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    return res.status(500).json({ error: 'internal_error', message: 'Something went wrong processing this request.' });
  } finally {
    client.release();
  }
}

module.exports = generateHandler;
