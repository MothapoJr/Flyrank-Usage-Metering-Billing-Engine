const pool = require('../../db/pool');
const stripe = require('../../lib/stripe');

// Stripe's subscription.status has more values than our local 3-state enum
// (active/past_due/canceled) - this collapses them into what our schema expects.
function mapStripeStatus(stripeStatus) {
  if (['active', 'trialing'].includes(stripeStatus)) return 'active';
  if (['past_due', 'unpaid', 'incomplete'].includes(stripeStatus)) return 'past_due';
  return 'canceled'; // canceled, incomplete_expired, paused, or anything else
}

// checkout.session.completed fires once, right after a successful Checkout - its main job
// here is linking the tenant to the Stripe customer that was just created/used, if not linked already.
// The actual plan/status/period sync happens in handleSubscriptionUpdated below, since Stripe
// fires customer.subscription.created/updated with the full authoritative subscription state
// moments later, and that event type is also what fires on every future renewal or change.
async function handleCheckoutSessionCompleted(client, session) {
  const tenantId = session.metadata?.tenant_id;
  if (!tenantId) {
    console.warn(`checkout.session.completed with no tenant_id in metadata (session ${session.id})`);
    return;
  }
  if (session.customer) {
    await client.query(`UPDATE tenants SET stripe_customer_id = $2 WHERE id = $1 AND stripe_customer_id IS NULL`, [
      tenantId,
      session.customer,
    ]);
  }
}

// The authoritative sync point: maps the Stripe price back to our plan_id, translates Stripe's
// subscription status into our enum, and mirrors the current period dates - fires on creation
// and on every subsequent change (renewal, plan swap, payment failure, etc).
async function handleSubscriptionUpdated(client, subscription) {
  const { rows } = await client.query(`SELECT id FROM tenants WHERE stripe_customer_id = $1`, [subscription.customer]);
  if (rows.length === 0) {
    console.warn(`customer.subscription.updated for unrecognized Stripe customer ${subscription.customer}`);
    return;
  }
  const tenantId = rows[0].id;

  const item = subscription.items?.data?.[0];
  const priceId = item?.price?.id;
  let planId = 'pro'; // sensible fallback - this event only fires for paid-plan subscriptions
  if (priceId) {
    const { rows: planRows } = await client.query(`SELECT id FROM plans WHERE stripe_price_id = $1`, [priceId]);
    if (planRows.length > 0) planId = planRows[0].id;
  }

  // As of Stripe's "Basil" API version (2025-03-31), current_period_start/end moved off the
  // top-level subscription object onto each subscription item. Reading item-level first keeps
  // this correct on modern API versions; the top-level fallback costs nothing and doesn't hurt.
  const periodStart = item?.current_period_start ?? subscription.current_period_start;
  const periodEnd = item?.current_period_end ?? subscription.current_period_end;

  if (!periodStart || !periodEnd) {
    // Missing period data shouldn't crash the whole webhook (a real production incident report
    // I found while debugging this described exactly that mistake costing days of pointless
    // Stripe retries). Update what we do know and move on rather than 500ing.
    console.warn(`customer.subscription.updated for ${subscription.id} had no period dates - updating plan/status only.`);
    await client.query(
      `UPDATE subscriptions SET plan_id = $2, status = $3, stripe_subscription_id = $4, updated_at = now() WHERE tenant_id = $1`,
      [tenantId, planId, mapStripeStatus(subscription.status), subscription.id]
    );
    return;
  }

  await client.query(
    `UPDATE subscriptions
     SET plan_id = $2, status = $3, stripe_subscription_id = $4,
         current_period_start = to_timestamp($5), current_period_end = to_timestamp($6), updated_at = now()
     WHERE tenant_id = $1`,
    [tenantId, planId, mapStripeStatus(subscription.status), subscription.id, periodStart, periodEnd]
  );
}

async function handleSubscriptionDeleted(client, subscription) {
  const { rows } = await client.query(`SELECT id FROM tenants WHERE stripe_customer_id = $1`, [subscription.customer]);
  if (rows.length === 0) return;
  await client.query(`UPDATE subscriptions SET status = 'canceled', updated_at = now() WHERE tenant_id = $1`, [rows[0].id]);
}

const HANDLERS = {
  'checkout.session.completed': (client, event) => handleCheckoutSessionCompleted(client, event.data.object),
  'customer.subscription.created': (client, event) => handleSubscriptionUpdated(client, event.data.object),
  'customer.subscription.updated': (client, event) => handleSubscriptionUpdated(client, event.data.object),
  'customer.subscription.deleted': (client, event) => handleSubscriptionDeleted(client, event.data.object),
};

async function webhookHandler(req, res) {
  const signature = req.headers['stripe-signature'];
  let event;

  try {
    // req.body must be the raw Buffer here (see app.js) - signature verification needs the
    // exact original bytes, not a JSON.parse()'d-and-reserialized object.
    event = stripe.webhooks.constructEvent(req.body, signature, process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.error('Webhook signature verification failed:', err.message);
    return res.status(400).json({ error: 'invalid_signature', message: 'Webhook signature verification failed.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Claim-then-decide dedup, same pattern as usage_events: only one INSERT for a given
    // stripe_event_id can ever succeed, so a replayed event is recognized and skipped.
    const inserted = await client.query(
      `INSERT INTO webhook_events (stripe_event_id, event_type) VALUES ($1, $2) ON CONFLICT (stripe_event_id) DO NOTHING RETURNING *`,
      [event.id, event.type]
    );

    if (inserted.rowCount === 0) {
      await client.query('COMMIT');
      return res.status(200).json({ received: true, duplicate: true });
    }

    const handler = HANDLERS[event.type];
    if (handler) {
      await handler(client, event);
    }

    await client.query('COMMIT');
    return res.status(200).json({ received: true });
  } catch (err) {
    // Rolls back the webhook_events insert too - a genuine processing failure means Stripe's
    // retry will be treated as fresh next time, not silently dropped as an already-seen duplicate.
    await client.query('ROLLBACK');
    console.error(`Error handling webhook ${event.type} (${event.id}):`, err);
    return res.status(500).json({ error: 'webhook_processing_failed', message: 'Failed to process webhook event.' });
  } finally {
    client.release();
  }
}

module.exports = webhookHandler;
