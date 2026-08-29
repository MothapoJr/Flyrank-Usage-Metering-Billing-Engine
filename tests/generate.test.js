const request = require('supertest');
const crypto = require('crypto');
const app = require('../src/app');
const pool = require('../db/pool');

function hashApiKey(key) {
  return crypto.createHash('sha256').update(key).digest('hex');
}

async function makeTenant(namePrefix) {
  const rawKey = `${namePrefix}_${crypto.randomBytes(12).toString('hex')}`;
  const { rows } = await pool.query(
    `INSERT INTO tenants (name, api_key_hash) VALUES ($1, $2) RETURNING id`,
    [namePrefix, hashApiKey(rawKey)]
  );
  const tenantId = rows[0].id;
  await pool.query(`INSERT INTO subscriptions (tenant_id, plan_id) VALUES ($1, 'free')`, [tenantId]);
  return { tenantId, rawKey };
}

async function cleanupTenant(tenantId) {
  await pool.query('DELETE FROM usage_events WHERE tenant_id = $1', [tenantId]);
  await pool.query('DELETE FROM subscriptions WHERE tenant_id = $1', [tenantId]);
  await pool.query('DELETE FROM tenants WHERE id = $1', [tenantId]);
}

const validBody = { prompt: 'test', tokens: { fresh_input: 100, cached_input: 0, output: 50, reasoning: 0 } };

// Closes the shared pool once, after every describe block in this file has finished -
// not per-block, since they all share the same db/pool.js singleton.
afterAll(async () => {
  await pool.end();
});

describe('POST /generate', () => {
  let tenantId;
  let rawApiKey;

  beforeAll(async () => {
    ({ tenantId, rawKey: rawApiKey } = await makeTenant('jest-main'));
  });

  afterAll(async () => {
    await cleanupTenant(tenantId);
  });

  test('rejects requests with no Authorization header (401)', async () => {
    const res = await request(app).post('/generate').send(validBody);
    expect(res.status).toBe(401);
  });

  test('rejects requests with no Idempotency-Key header (400)', async () => {
    const res = await request(app).post('/generate').set('Authorization', `Bearer ${rawApiKey}`).send(validBody);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_idempotency_key');
  });

  test('exactly-once: same key + same body -> exactly one usage_event row, second response mirrors the first byte-for-byte', async () => {
    const key = `dup-${Date.now()}`;

    const first = await request(app)
      .post('/generate')
      .set('Authorization', `Bearer ${rawApiKey}`)
      .set('Idempotency-Key', key)
      .send(validBody);
    expect(first.status).toBe(200);

    const second = await request(app)
      .post('/generate')
      .set('Authorization', `Bearer ${rawApiKey}`)
      .set('Idempotency-Key', key)
      .send(validBody);

    expect(second.status).toBe(first.status);
    expect(second.text).toBe(first.text); // raw body string, not just deep-equal - true byte-for-byte

    const { rows } = await pool.query(
      'SELECT count(*) FROM usage_events WHERE tenant_id = $1 AND idempotency_key = $2',
      [tenantId, key]
    );
    expect(Number(rows[0].count)).toBe(1);
  });

  test('same key, different body -> 409 conflict, no new event created', async () => {
    const key = `conflict-${Date.now()}`;
    await request(app).post('/generate').set('Authorization', `Bearer ${rawApiKey}`).set('Idempotency-Key', key).send(validBody);

    const conflicting = await request(app)
      .post('/generate')
      .set('Authorization', `Bearer ${rawApiKey}`)
      .set('Idempotency-Key', key)
      .send({ prompt: 'different', tokens: { fresh_input: 999, cached_input: 0, output: 0, reasoning: 0 } });

    expect(conflicting.status).toBe(409);
    expect(conflicting.body.error).toBe('idempotency_key_conflict');

    const { rows } = await pool.query(
      'SELECT count(*) FROM usage_events WHERE tenant_id = $1 AND idempotency_key = $2',
      [tenantId, key]
    );
    expect(Number(rows[0].count)).toBe(1);
  });

  test('past_due subscription is rejected with 402, not 429', async () => {
    await pool.query(`UPDATE subscriptions SET status = 'past_due' WHERE tenant_id = $1`, [tenantId]);

    const res = await request(app)
      .post('/generate')
      .set('Authorization', `Bearer ${rawApiKey}`)
      .set('Idempotency-Key', `past-due-${Date.now()}`)
      .send(validBody);

    expect(res.status).toBe(402);
    expect(res.body.error).toBe('subscription_inactive');

    await pool.query(`UPDATE subscriptions SET status = 'active' WHERE tenant_id = $1`, [tenantId]);
  });
});

describe('POST /generate - quota boundary', () => {
  let tenantId;
  let rawApiKey;

  beforeAll(async () => {
    ({ tenantId, rawKey: rawApiKey } = await makeTenant('jest-boundary'));
    // Pre-fill 999 completed events directly - one call under Free's 1,000/month limit.
    const values = [];
    const params = [];
    for (let i = 0; i < 999; i++) {
      params.push(tenantId, `seed-${i}`, 'seed-fingerprint', 'completed', 1, '{}');
      const base = i * 6;
      values.push(`($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6})`);
    }
    await pool.query(
      `INSERT INTO usage_events (tenant_id, idempotency_key, request_fingerprint, status, fresh_input_tokens, response_snapshot)
       VALUES ${values.join(', ')}`,
      params
    );
  });

  afterAll(async () => {
    await cleanupTenant(tenantId);
  });

  test('the 1,000th call (usage-so-far = 999, under the limit) succeeds', async () => {
    const res = await request(app)
      .post('/generate')
      .set('Authorization', `Bearer ${rawApiKey}`)
      .set('Idempotency-Key', 'boundary-call-1000')
      .send(validBody);
    expect(res.status).toBe(200);
    expect(res.body.usage_period.api_calls_used).toBe(1000);
  });

  test('the 1,001st call (usage-so-far = 1000, at the limit) is rejected with 429 and a Retry-After header', async () => {
    const res = await request(app)
      .post('/generate')
      .set('Authorization', `Bearer ${rawApiKey}`)
      .set('Idempotency-Key', 'boundary-call-1001')
      .send(validBody);
    expect(res.status).toBe(429);
    expect(res.body.error).toBe('quota_exceeded');
    expect(res.headers['retry-after']).toBeDefined();
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
  });

  test('a retried 429 also replays byte-for-byte', async () => {
    const first = await request(app)
      .post('/generate')
      .set('Authorization', `Bearer ${rawApiKey}`)
      .set('Idempotency-Key', 'boundary-call-1001')
      .send(validBody);
    const second = await request(app)
      .post('/generate')
      .set('Authorization', `Bearer ${rawApiKey}`)
      .set('Idempotency-Key', 'boundary-call-1001')
      .send(validBody);
    expect(first.status).toBe(429);
    expect(second.status).toBe(429);
    expect(second.text).toBe(first.text);
  });
});
