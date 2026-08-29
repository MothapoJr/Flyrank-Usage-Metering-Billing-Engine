const crypto = require('crypto');
const pool = require('./pool');

function generateApiKey() {
  return 'flyrank_' + crypto.randomBytes(24).toString('hex');
}

function hashApiKey(key) {
  return crypto.createHash('sha256').update(key).digest('hex');
}

async function seedDemoTenant() {
  const client = await pool.connect();
  try {
    const rawKey = generateApiKey();
    const keyHash = hashApiKey(rawKey);

    await client.query('BEGIN');

    const { rows } = await client.query(
      `INSERT INTO tenants (name, api_key_hash) VALUES ($1, $2) RETURNING id`,
      ['Demo Tenant', keyHash]
    );
    const tenantId = rows[0].id;

    await client.query(`INSERT INTO subscriptions (tenant_id, plan_id) VALUES ($1, 'free')`, [tenantId]);

    await client.query('COMMIT');

    console.log('Demo tenant created on the Free plan.');
    console.log(`  tenant_id: ${tenantId}`);
    console.log(`  API key (save this now - it will not be shown again): ${rawKey}`);
    console.log('');
    console.log('Try it (macOS/Linux/bash):');
    console.log(
      `  curl -X POST http://localhost:3000/generate -H "Authorization: Bearer ${rawKey}" -H "Idempotency-Key: demo-1" -H "Content-Type: application/json" -d '{"tokens":{"fresh_input":120,"cached_input":30,"output":80,"reasoning":40}}'`
    );
    console.log('');
    console.log('Try it (Windows PowerShell - curl.exe commonly mangles inline JSON quoting, so use Invoke-RestMethod instead):');
    console.log(`  $headers = @{ "Authorization" = "Bearer ${rawKey}"; "Idempotency-Key" = "demo-1" }`);
    console.log('  $body = @{ tokens = @{ fresh_input = 120; cached_input = 30; output = 80; reasoning = 40 } } | ConvertTo-Json');
    console.log('  Invoke-RestMethod -Uri "http://localhost:3000/generate" -Method Post -Headers $headers -ContentType "application/json" -Body $body');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
    await pool.end();
  }
}

seedDemoTenant().catch((err) => {
  console.error(err);
  process.exit(1);
});
