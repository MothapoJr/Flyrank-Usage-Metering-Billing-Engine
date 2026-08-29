const express = require('express');
const { authenticateTenant } = require('./middleware/auth');
const generateHandler = require('./routes/generate');
const usageHandler = require('./routes/usage');
const checkoutHandler = require('./routes/checkout');
const webhookHandler = require('./routes/webhooks');

const app = express();

// Registered BEFORE express.json() below, and with express.raw() instead of it:
// Stripe's signature check needs the exact original request bytes. If the global JSON
// parser touched this body first, constructEvent() would be verifying a re-serialized
// copy that may not byte-match what Stripe actually signed.
app.post('/webhooks/stripe', express.raw({ type: 'application/json' }), webhookHandler);

app.use(express.json());

app.post('/generate', authenticateTenant, generateHandler);
app.get('/usage', authenticateTenant, usageHandler);
app.post('/checkout', authenticateTenant, checkoutHandler);

// Plain landing pages for the Checkout redirect - no real UI needed for this project.
app.get('/checkout/success', (req, res) => res.send('Checkout complete. You can close this tab.'));
app.get('/checkout/cancel', (req, res) => res.send('Checkout canceled.'));

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error(err);

  if (err.type === 'entity.parse.failed') {
    // Malformed JSON in the request body - a client error (400), not a server fault.
    // Common cause: a shell mangling escaped quotes before curl ever sends the request
    // (very common on Windows/PowerShell) - the body that arrives is truncated or garbled.
    return res.status(400).json({
      error: 'invalid_json',
      message: 'Request body is not valid JSON. If you\'re on PowerShell and using curl.exe directly, this is often a shell-quoting issue rather than anything wrong with the request you intended to send.',
    });
  }

  const statusCode = Number.isInteger(err.statusCode) && err.statusCode < 500 ? err.statusCode : 500;
  res.status(statusCode).json({ error: 'internal_error', message: 'Something went wrong.' });
});

module.exports = app;
