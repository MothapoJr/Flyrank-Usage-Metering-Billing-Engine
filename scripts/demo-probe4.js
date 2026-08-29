// Run with: node scripts/demo-probe4.js
// Requires: npm start already running in another terminal, .env configured.
//
// Built as a script rather than manual PowerShell commands deliberately - the signed
// webhook header is a long string, and PowerShell's quoting has already caused one real
// problem this session (see BUILDLOG.md). This avoids that whole class of issue.

require('dotenv').config();
const stripe = require('../lib/stripe');

const BASE_URL = process.env.DEMO_BASE_URL || 'http://localhost:3000';

function line(label) {
  console.log('\n' + '─'.repeat(60));
  console.log(label);
  console.log('─'.repeat(60));
}

async function post(body, signatureHeader) {
  const res = await fetch(`${BASE_URL}/webhooks/stripe`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'stripe-signature': signatureHeader,
    },
    body,
  });
  const text = await res.text();
  return { status: res.status, body: text };
}

async function main() {
  line('1. Forged signature - expect 400, no state change');
  const forgedBody = JSON.stringify({ id: 'evt_demo_forged', type: 'checkout.session.completed', data: { object: {} } });
  const forged = await post(forgedBody, 't=1,v1=not_a_real_signature');
  console.log(`Status: ${forged.status}`);
  console.log(`Body:   ${forged.body}`);
  console.log(forged.status === 400 ? '✔ Correctly rejected.' : '✘ Expected 400 - check the server is running with the right STRIPE_WEBHOOK_SECRET.');

  line('2. A real, validly-signed event - first delivery - expect 200');
  const realPayload = JSON.stringify({
    id: `evt_demo_replay_${Date.now()}`,
    type: 'customer.created', // harmless, unhandled event type - dedup is what's being demonstrated, not a plan change
    data: { object: { id: 'cus_demo' } },
  });
  const signature = stripe.webhooks.generateTestHeaderString({
    payload: realPayload,
    secret: process.env.STRIPE_WEBHOOK_SECRET,
  });
  const first = await post(realPayload, signature);
  console.log(`Status: ${first.status}`);
  console.log(`Body:   ${first.body}`);

  line('3. The exact same event, replayed - expect 200 with duplicate: true');
  const second = await post(realPayload, signature);
  console.log(`Status: ${second.status}`);
  console.log(`Body:   ${second.body}`);
  console.log(
    second.status === 200 && JSON.parse(second.body).duplicate === true
      ? '✔ Replay correctly recognized as a duplicate - processed once.'
      : '✘ Expected duplicate: true on the second delivery.'
  );
}

main().catch((err) => {
  console.error('Demo script error:', err);
  process.exit(1);
});
