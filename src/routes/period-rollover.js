const pool = require('../db/pool');

const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 500;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function rolloverOneSubscription(sub) {
  // Advance by exactly one period-length, not "now to now+1month" - so a subscription that's
  // been stale for more than one period catches up correctly instead of skipping ahead.
  const periodLengthMs = new Date(sub.current_period_end).getTime() - new Date(sub.current_period_start).getTime();
  const newStart = new Date(sub.current_period_end);
  const newEnd = new Date(newStart.getTime() + periodLengthMs);

  await pool.query(
    `UPDATE subscriptions SET current_period_start = $2, current_period_end = $3, updated_at = now() WHERE tenant_id = $1`,
    [sub.tenant_id, newStart.toISOString(), newEnd.toISOString()]
  );

  return { newStart, newEnd };
}

async function processSubscription(sub) {
  if (sub.plan_id !== 'free') {
    // Pro subscriptions should be advanced by a verified Stripe webhook on renewal, not guessed
    // locally - a lapsed period here most likely means a renewal webhook was missed.
    console.warn(
      `[period-rollover] tenant ${sub.tenant_id} is on plan '${sub.plan_id}' with a lapsed period ` +
        `(ended ${sub.current_period_end}) but no renewal webhook has updated it. Flagging for review, not guessing new dates.`
    );
    return { tenantId: sub.tenant_id, action: 'flagged_for_review' };
  }

  let lastErr;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      const { newStart, newEnd } = await rolloverOneSubscription(sub);
      console.log(
        `[period-rollover] tenant ${sub.tenant_id} (free) rolled over to ${newStart.toISOString()} - ${newEnd.toISOString()}`
      );
      return { tenantId: sub.tenant_id, action: 'rolled_over' };
    } catch (err) {
      lastErr = err;
      console.warn(`[period-rollover] attempt ${attempt}/${MAX_RETRIES} failed for tenant ${sub.tenant_id}: ${err.message}`);
      if (attempt < MAX_RETRIES) await sleep(RETRY_DELAY_MS * attempt);
    }
  }

  console.error(`[period-rollover] FAILED after ${MAX_RETRIES} attempts for tenant ${sub.tenant_id}: ${lastErr.message}`);
  return { tenantId: sub.tenant_id, action: 'failed', error: lastErr.message };
}

async function runPeriodRollover() {
  const { rows: lapsed } = await pool.query(
    `SELECT tenant_id, plan_id, current_period_start, current_period_end FROM subscriptions WHERE current_period_end <= now()`
  );

  console.log(`[period-rollover] found ${lapsed.length} subscription(s) with a lapsed period.`);

  const results = [];
  for (const sub of lapsed) {
    results.push(await processSubscription(sub));
  }

  const summary = {
    checked: lapsed.length,
    rolled_over: results.filter((r) => r.action === 'rolled_over').length,
    flagged_for_review: results.filter((r) => r.action === 'flagged_for_review').length,
    failed: results.filter((r) => r.action === 'failed').length,
  };
  console.log('[period-rollover] summary:', JSON.stringify(summary));
  return summary;
}

module.exports = { runPeriodRollover, processSubscription };

if (require.main === module) {
  require('dotenv').config();
  runPeriodRollover()
    .then((summary) => {
      pool.end();
      process.exitCode = summary.failed > 0 ? 1 : 0;
    })
    .catch((err) => {
      console.error('[period-rollover] fatal error:', err);
      pool.end();
      process.exitCode = 1;
    });
}
