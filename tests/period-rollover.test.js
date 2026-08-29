const crypto = require('crypto');
const pool = require('../db/pool');
const { runPeriodRollover } = require('../jobs/period-rollover');

async function makeLapsedTenant(planId, hoursLapsed = 24) {
  const rawKey = `jest-rollover-${crypto.randomBytes(8).toString('hex')}`;
  const { rows } = await pool.query(`INSERT INTO tenants (name, api_key_hash) VALUES ($1, $2) RETURNING id`, [
    rawKey,
    crypto.createHash('sha256').update(rawKey).digest('hex'),
  ]);
  const tenantId = rows[0].id;

  const periodEnd = new Date(Date.now() - hoursLapsed * 60 * 60 * 1000);
  const periodStart = new Date(periodEnd.getTime() - 30 * 24 * 60 * 60 * 1000); // a 30-day period

  await pool.query(
    `INSERT INTO subscriptions (tenant_id, plan_id, current_period_start, current_period_end)
     VALUES ($1, $2, $3, $4)`,
    [tenantId, planId, periodStart.toISOString(), periodEnd.toISOString()]
  );

  return { tenantId, periodStart, periodEnd };
}

async function cleanupTenant(tenantId) {
  await pool.query('DELETE FROM subscriptions WHERE tenant_id = $1', [tenantId]);
  await pool.query('DELETE FROM tenants WHERE id = $1', [tenantId]);
}

afterAll(async () => {
  await pool.end();
});

describe('period rollover job', () => {
  test('rolls over a lapsed Free subscription to the next period of the same length', async () => {
    const { tenantId, periodEnd } = await makeLapsedTenant('free', 24);

    await runPeriodRollover();

    const { rows } = await pool.query(
      'SELECT current_period_start, current_period_end FROM subscriptions WHERE tenant_id = $1',
      [tenantId]
    );
    expect(new Date(rows[0].current_period_start).getTime()).toBe(periodEnd.getTime());
    expect(new Date(rows[0].current_period_end).getTime()).toBeGreaterThan(Date.now());

    await cleanupTenant(tenantId);
  });

  test('leaves a Free subscription whose period has not lapsed untouched', async () => {
    const rawKey = `jest-notlapsed-${crypto.randomBytes(8).toString('hex')}`;
    const { rows: tRows } = await pool.query(`INSERT INTO tenants (name, api_key_hash) VALUES ($1, $2) RETURNING id`, [
      rawKey,
      crypto.createHash('sha256').update(rawKey).digest('hex'),
    ]);
    const tenantId = tRows[0].id;
    await pool.query(`INSERT INTO subscriptions (tenant_id, plan_id) VALUES ($1, 'free')`, [tenantId]); // uses schema defaults - current period, not lapsed

    const before = await pool.query('SELECT current_period_start, current_period_end FROM subscriptions WHERE tenant_id = $1', [
      tenantId,
    ]);

    await runPeriodRollover();

    const after = await pool.query('SELECT current_period_start, current_period_end FROM subscriptions WHERE tenant_id = $1', [
      tenantId,
    ]);
    expect(after.rows[0]).toEqual(before.rows[0]);

    await cleanupTenant(tenantId);
  });

  test('flags a lapsed Pro subscription for review instead of guessing new dates', async () => {
    const { tenantId, periodStart, periodEnd } = await makeLapsedTenant('pro', 24);

    await runPeriodRollover();

    const { rows } = await pool.query(
      'SELECT current_period_start, current_period_end FROM subscriptions WHERE tenant_id = $1',
      [tenantId]
    );
    // Untouched - Stripe stays the source of truth for Pro, we don't guess.
    expect(new Date(rows[0].current_period_start).getTime()).toBe(periodStart.getTime());
    expect(new Date(rows[0].current_period_end).getTime()).toBe(periodEnd.getTime());

    await cleanupTenant(tenantId);
  });

  test('processes multiple lapsed subscriptions independently and returns a correct summary', async () => {
    const free1 = await makeLapsedTenant('free', 48);
    const free2 = await makeLapsedTenant('free', 30);
    const pro1 = await makeLapsedTenant('pro', 20);

    const summary = await runPeriodRollover();

    expect(summary.rolled_over).toBeGreaterThanOrEqual(2);
    expect(summary.flagged_for_review).toBeGreaterThanOrEqual(1);

    await cleanupTenant(free1.tenantId);
    await cleanupTenant(free2.tenantId);
    await cleanupTenant(pro1.tenantId);
  });

  test('retries a transient failure and succeeds on a later attempt', async () => {
    const { tenantId } = await makeLapsedTenant('free', 12);

    const realQuery = pool.query.bind(pool);
    let updateAttempts = 0;
    const spy = jest.spyOn(pool, 'query').mockImplementation((text, params) => {
      if (typeof text === 'string' && text.includes('UPDATE subscriptions')) {
        updateAttempts += 1;
        if (updateAttempts < 2) {
          return Promise.reject(new Error('simulated transient connection error'));
        }
      }
      return realQuery(text, params);
    });

    await runPeriodRollover();

    expect(updateAttempts).toBeGreaterThanOrEqual(2); // failed at least once, then succeeded

    const { rows } = await pool.query('SELECT current_period_end FROM subscriptions WHERE tenant_id = $1', [tenantId]);
    expect(new Date(rows[0].current_period_end).getTime()).toBeGreaterThan(Date.now());

    spy.mockRestore();
    await cleanupTenant(tenantId);
  });
});
