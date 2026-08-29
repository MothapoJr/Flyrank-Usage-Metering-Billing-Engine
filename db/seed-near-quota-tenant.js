const crypto = require('crypto');
const pool = require('./pool');

const DEFAULT_CALLS_USED = 999; // one shy of Free's 1,000/month limit

function generateApiKey() {
  return 'flyrank_demo_' + crypto.randomBytes(24).toString('hex');
}

function hashApiKey(key) {
  return crypto.createHash('sha256').update(key).digest('hex');
}

async function seedNearQuotaTenant(callsUsed) {
  const client = await pool.connect();
  try {
    const rawKey = generateApiKey();
    const keyHash = hashApiKey(rawKey);

    await client.query('BEGIN');

    const { rows } = await client.query(`INSERT INTO tenants (name, api_key_hash) VALUES ($1, $2) RETURNING id`, [
      'Demo Tenant (near quota)',
      keyHash,
    ]);
    const tenantId = rows[0].id;

    await client.query(`INSERT INTO subscriptions (tenant_id, plan_id) VALUES ($1, 'free')`, [tenantId]);

    // Bulk-inserts prior "completed" calls directly - this is seeding history for a demo,
    // not simulating real traffic, so it deliberately bypasses POST /generate rather than
    // calling it 999 times. Minimal tokens per call keep ai_tokens_used negligible, so the
    // live boundary is unambiguously about api_calls, not tokens.
    if (callsUsed > 0) {
      const values = [];
      const params = [];
      for (let i = 0; i < callsUsed; i++) {
        const base = i * 6;
        params.push(tenantId, `seed-demo-${i}`, `seed-fingerprint-${i}`, 'completed', 1, '{}');
        values.push(`($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6})`);
      }
      await client.query(
        `INSERT INTO usage_events (tenant_id, idempotency_key, request_fingerprint, status, fresh_input_tokens, response_snapshot)
         VALUES ${values.join(', ')}`,
        params
      );
    }

    await client.query('COMMIT');

    console.log(`Demo tenant seeded at ${callsUsed}/1000 API calls used (Free plan).`);
    console.log(`  tenant_id: ${tenantId}`);
    console.log(`  API key (save this now - it will not be shown again): ${rawKey}`);
    console.log('');
    console.log(`${1000 - callsUsed} call(s) remain before quota is hit.`);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
    await pool.end();
  }
}

const callsUsed = process.argv[2] !== undefined ? Number(process.argv[2]) : DEFAULT_CALLS_USED;
if (!Number.isInteger(callsUsed) || callsUsed < 0 || callsUsed > 1000) {
  console.error('Usage: node db/seed-near-quota-tenant.js [calls-used]  (integer 0-1000, default 999)');
  process.exit(1);
}

seedNearQuotaTenant(callsUsed).catch((err) => {
  console.error(err);
  process.exit(1);
});
