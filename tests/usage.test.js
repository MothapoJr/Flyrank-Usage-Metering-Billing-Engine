const request = require('supertest');
const crypto = require('crypto');
const app = require('../src/app');
const pool = require('../db/pool');

function hashApiKey(key) {
  return crypto.createHash('sha256').update(key).digest('hex');
}

async function makeTenant(namePrefix) {
  const rawKey = `${namePrefix}_${crypto.randomBytes(12).toString('hex')}`;
  const { rows } = await pool.query(`INSERT INTO tenants (name, api_key_hash) VALUES ($1, $2) RETURNING id`, [
    namePrefix,
    hashApiKey(rawKey),
  ]);
  const tenantId = rows[0].id;
  await pool.query(`INSERT INTO subscriptions (tenant_id, plan_id) VALUES ($1, 'free')`, [tenantId]);
  return { tenantId, rawKey };
}

async function cleanupTenant(tenantId) {
  await pool.query('DELETE FROM usage_events WHERE tenant_id = $1', [tenantId]);
  await pool.query('DELETE FROM subscriptions WHERE tenant_id = $1', [tenantId]);
  await pool.query('DELETE FROM tenants WHERE id = $1', [tenantId]);
}

afterAll(async () => {
  await pool.end();
});

describe('GET /usage', () => {
  let tenantId;
  let rawApiKey;

  beforeAll(async () => {
    ({ tenantId, rawKey: rawApiKey } = await makeTenant('jest-usage'));
  });

  afterAll(async () => {
    await cleanupTenant(tenantId);
  });

  test('requires auth (401 with no token)', async () => {
    const res = await request(app).get('/usage');
    expect(res.status).toBe(401);
  });

  test('a fresh tenant shows zero usage against the correct Free plan limits', async () => {
    const res = await request(app).get('/usage').set('Authorization', `Bearer ${rawApiKey}`);
    expect(res.status).toBe(200);
    expect(res.body.plan).toBe('free');
    expect(res.body.subscription_status).toBe('active');
    expect(res.body.usage_period).toEqual({
      api_calls_used: 0,
      api_calls_limit: 1000,
      ai_tokens_used: 0,
      ai_tokens_limit: 100000,
    });
    expect(res.body.cost_micros).toBe(0);
  });

  test('reflects a real completed call made through POST /generate, and ignores a rejected one', async () => {
    // A genuine completed call through the actual route - not inserted directly -
    // to prove the two endpoints actually agree with each other, not just with themselves.
    await request(app)
      .post('/generate')
      .set('Authorization', `Bearer ${rawApiKey}`)
      .set('Idempotency-Key', 'usage-check-completed')
      .send({ tokens: { fresh_input: 120, cached_input: 30, output: 80, reasoning: 40 } });

    // A rejected event that should NOT count toward usage or cost.
    await pool.query(
      `INSERT INTO usage_events (tenant_id, idempotency_key, request_fingerprint, status, fresh_input_tokens, cost_micros, response_snapshot)
       VALUES ($1, 'usage-check-rejected', 'fp', 'rejected_quota', 999999, 999999, '{}')`,
      [tenantId]
    );

    const res = await request(app).get('/usage').set('Authorization', `Bearer ${rawApiKey}`);
    expect(res.status).toBe(200);
    expect(res.body.usage_period.api_calls_used).toBe(1); // only the completed one
    expect(res.body.usage_period.ai_tokens_used).toBe(270); // 120+30+80+40
    expect(res.body.cost_micros).toBe(337); // matches the pinned pricing example exactly
  });
});
