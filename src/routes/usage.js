const pool = require('../../db/pool');

async function usageHandler(req, res) {
  const tenant = req.tenant;

  const { rows: subRows } = await pool.query(
    `SELECT s.status, s.current_period_start, s.current_period_end,
            p.id AS plan_id, p.display_name, p.api_call_limit, p.ai_token_limit
     FROM subscriptions s
     JOIN plans p ON p.id = s.plan_id
     WHERE s.tenant_id = $1`,
    [tenant.id]
  );

  if (subRows.length === 0) {
    return res.status(404).json({
      error: 'no_subscription',
      message: 'No subscription found for this tenant.',
    });
  }

  const sub = subRows[0];

  // Same shape as the quota check in POST /generate: only 'completed' events count,
  // half-open [period_start, period_end) window, plus a cost rollup on top.
  const { rows: usageRows } = await pool.query(
    `SELECT
       COUNT(*)::int AS api_calls_used,
       COALESCE(SUM(fresh_input_tokens + cached_input_tokens + output_tokens + reasoning_tokens), 0)::bigint AS ai_tokens_used,
       COALESCE(SUM(cost_micros), 0)::bigint AS cost_micros
     FROM usage_events
     WHERE tenant_id = $1 AND status = 'completed'
       AND created_at >= $2 AND created_at < $3`,
    [tenant.id, sub.current_period_start, sub.current_period_end]
  );

  const usage = usageRows[0];

  return res.status(200).json({
    plan: sub.plan_id,
    plan_display_name: sub.display_name,
    subscription_status: sub.status,
    period: {
      start: sub.current_period_start,
      end: sub.current_period_end,
    },
    usage_period: {
      api_calls_used: Number(usage.api_calls_used),
      api_calls_limit: sub.api_call_limit,
      ai_tokens_used: Number(usage.ai_tokens_used),
      ai_tokens_limit: sub.ai_token_limit,
    },
    cost_micros: Number(usage.cost_micros),
  });
}

module.exports = usageHandler;
