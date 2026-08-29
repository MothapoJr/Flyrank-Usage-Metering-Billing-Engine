const crypto = require('crypto');
const pool = require('../../db/pool');

function hashApiKey(rawKey) {
  return crypto.createHash('sha256').update(rawKey).digest('hex');
}

// tenant_id is never accepted from the request body or query string - it's always
// derived server-side from the API key, which is the cross-tenant-spoofing door
// this middleware exists to close.
async function authenticateTenant(req, res, next) {
  const authHeader = req.get('Authorization') || '';
  const match = authHeader.match(/^Bearer\s+(.+)$/);

  if (!match) {
    return res.status(401).json({
      error: 'unauthorized',
      message: 'Missing or malformed Authorization header. Expected: Bearer <api_key>.',
    });
  }

  const keyHash = hashApiKey(match[1].trim());

  try {
    const { rows } = await pool.query('SELECT id, name FROM tenants WHERE api_key_hash = $1', [keyHash]);
    if (rows.length === 0) {
      return res.status(401).json({ error: 'unauthorized', message: 'API key not recognized.' });
    }
    req.tenant = rows[0];
    next();
  } catch (err) {
    next(err);
  }
}

module.exports = { authenticateTenant, hashApiKey };
