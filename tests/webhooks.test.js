const request = require('supertest');
const crypto = require('crypto');
const app = require('../src/app');
const pool = require('../db/pool');
const stripe = require('../lib/stripe');

async function makeTenant(namePrefix) {
  const rawKey = `${namePrefix}_${crypto.randomBytes(12).toString('hex')}`;
  const keyHash = crypto.createHash('sha256').update(rawKey).digest('hex');
  const { rows } = await pool.query(`INSERT INTO tenants (name, api_key_hash) VALUES ($1, $2) RETURNING id`, [
    namePrefix,
    keyHash,
  ]);
  const tenantId = rows[0].id;
  await pool.query(`INSERT INTO subscriptions (tenant_id, plan_id) VALUES ($1, 'free')`, [tenantId]);
  return tenantId;
}

async function cleanupTenant(tenantId) {
  await pool.query('DELETE FROM usage_events WHERE tenant_id = $1', [tenantId]);
  await pool.query('DELETE FROM subscriptions WHERE tenant_id = $1', [tenantId]);
  await pool.query('DELETE FROM tenants WHERE id = $1', [tenantId]);
}

// Builds a real, validly-signed Stripe webhook request using Stripe's own local test
// utility - genuinely exercises stripe.webhooks.constructEvent() with a real signature,
// not a mocked one, without ever calling api.stripe.com.
function signedWebhookRequest(eventPayload) {
  const payload = JSON.stringify(eventPayload);
  const header = stripe.webhooks.generateTestHeaderString({
    payload,
    secret: process.env.STRIPE_WEBHOOK_SECRET,
  });
  return { payload, header };
}

function checkoutCompletedEvent({ id, tenantId, customerId }) {
  return {
    id,
    type: 'checkout.session.completed',
    data: { object: { id: 'cs_test_123', customer: customerId, metadata: { tenant_id: tenantId } } },
  };
}

function subscriptionUpdatedEvent({ id, customerId, priceId, status, periodStart, periodEnd, subscriptionId }) {
  return {
    id,
    type: 'customer.subscription.updated',
    data: {
      object: {
        id: subscriptionId,
        customer: customerId,
        status,
        items: {
          data: [{ price: { id: priceId }, current_period_start: periodStart, current_period_end: periodEnd }],
        },
      },
    },
  };
}

afterAll(async () => {
  await pool.end();
});

describe('POST /webhooks/stripe', () => {
  let tenantId;

  beforeAll(async () => {
    tenantId = await makeTenant('jest-webhook');
  });

  afterAll(async () => {
    await cleanupTenant(tenantId);
  });

  test('rejects a forged/bad signature with 400 and makes no state change', async () => {
    const before = await pool.query('SELECT count(*) FROM webhook_events');

    const res = await request(app)
      .post('/webhooks/stripe')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', 't=1,v1=not_a_real_signature')
      .send(JSON.stringify({ id: 'evt_forged', type: 'checkout.session.completed', data: { object: {} } }));

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_signature');

    const after = await pool.query('SELECT count(*) FROM webhook_events');
    expect(after.rows[0].count).toBe(before.rows[0].count);
  });

  test('a valid checkout.session.completed links the Stripe customer to the tenant', async () => {
    const eventId = `evt_checkout_${Date.now()}`;
    const customerId = `cus_test_${Date.now()}`;
    const { payload, header } = signedWebhookRequest(checkoutCompletedEvent({ id: eventId, tenantId, customerId }));

    const res = await request(app)
      .post('/webhooks/stripe')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', header)
      .send(payload);

    expect(res.status).toBe(200);

    const { rows } = await pool.query('SELECT stripe_customer_id FROM tenants WHERE id = $1', [tenantId]);
    expect(rows[0].stripe_customer_id).toBe(customerId);
  });

  test('a valid customer.subscription.updated flips the tenant Free -> Pro with correct period dates', async () => {
    const eventId = `evt_sub_${Date.now()}`;
    const customerId = (await pool.query('SELECT stripe_customer_id FROM tenants WHERE id = $1', [tenantId])).rows[0]
      .stripe_customer_id;
    const periodStart = Math.floor(Date.now() / 1000);
    const periodEnd = periodStart + 30 * 24 * 60 * 60;

    const { payload, header } = signedWebhookRequest(
      subscriptionUpdatedEvent({
        id: eventId,
        customerId,
        priceId: 'price_test_dummy', // matches STRIPE_PRO_PRICE_ID seeded on the pro plan
        status: 'active',
        periodStart,
        periodEnd,
        subscriptionId: 'sub_test_123',
      })
    );

    const res = await request(app)
      .post('/webhooks/stripe')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', header)
      .send(payload);

    expect(res.status).toBe(200);

    const { rows } = await pool.query(
      'SELECT plan_id, status, stripe_subscription_id, current_period_start, current_period_end FROM subscriptions WHERE tenant_id = $1',
      [tenantId]
    );
    expect(rows[0].plan_id).toBe('pro');
    expect(rows[0].status).toBe('active');
    expect(rows[0].stripe_subscription_id).toBe('sub_test_123');
    expect(Math.floor(new Date(rows[0].current_period_start).getTime() / 1000)).toBe(periodStart);
  });

  test('replaying the exact same event twice is processed only once (acceptance probe 4)', async () => {
    const eventId = `evt_replay_${Date.now()}`;
    const { payload, header } = signedWebhookRequest(checkoutCompletedEvent({ id: eventId, tenantId, customerId: 'cus_replay_test' }));

    const first = await request(app)
      .post('/webhooks/stripe')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', header)
      .send(payload);
    const second = await request(app)
      .post('/webhooks/stripe')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', header)
      .send(payload);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body.duplicate).toBe(true);

    const { rows } = await pool.query('SELECT count(*) FROM webhook_events WHERE stripe_event_id = $1', [eventId]);
    expect(Number(rows[0].count)).toBe(1);
  });

  test('a subscription event with no period data anywhere updates plan/status without crashing', async () => {
    const eventId = `evt_noperiod_${Date.now()}`;
    const customerId = (await pool.query('SELECT stripe_customer_id FROM tenants WHERE id = $1', [tenantId])).rows[0]
      .stripe_customer_id;

    const payload = JSON.stringify({
      id: eventId,
      type: 'customer.subscription.updated',
      data: {
        object: {
          id: 'sub_test_noperiod',
          customer: customerId,
          status: 'active',
          items: { data: [{ price: { id: 'price_test_dummy' } }] }, // no current_period_start/end at all
        },
      },
    });
    const header = stripe.webhooks.generateTestHeaderString({ payload, secret: process.env.STRIPE_WEBHOOK_SECRET });

    const res = await request(app)
      .post('/webhooks/stripe')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', header)
      .send(payload);

    expect(res.status).toBe(200);

    const { rows } = await pool.query('SELECT plan_id, status FROM subscriptions WHERE tenant_id = $1', [tenantId]);
    expect(rows[0].plan_id).toBe('pro');
    expect(rows[0].status).toBe('active');
  });

  test('customer.subscription.deleted marks the subscription canceled without touching plan_id', async () => {
    const eventId = `evt_cancel_${Date.now()}`;
    const customerId = (await pool.query('SELECT stripe_customer_id FROM tenants WHERE id = $1', [tenantId])).rows[0]
      .stripe_customer_id;

    const payload = JSON.stringify({
      id: eventId,
      type: 'customer.subscription.deleted',
      data: { object: { id: 'sub_test_123', customer: customerId } },
    });
    const header = stripe.webhooks.generateTestHeaderString({ payload, secret: process.env.STRIPE_WEBHOOK_SECRET });

    const res = await request(app)
      .post('/webhooks/stripe')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', header)
      .send(payload);

    expect(res.status).toBe(200);

    const { rows } = await pool.query('SELECT plan_id, status FROM subscriptions WHERE tenant_id = $1', [tenantId]);
    expect(rows[0].status).toBe('canceled');
    expect(rows[0].plan_id).toBe('pro'); // stays 'pro' - status is what blocks access, not plan_id
  });
});
