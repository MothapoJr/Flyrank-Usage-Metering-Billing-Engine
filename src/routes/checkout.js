const pool = require('../../db/pool');
const stripe = require('../../lib/stripe');

const SUCCESS_URL = process.env.CHECKOUT_SUCCESS_URL || 'http://localhost:3000/checkout/success';
const CANCEL_URL = process.env.CHECKOUT_CANCEL_URL || 'http://localhost:3000/checkout/cancel';

async function checkoutHandler(req, res) {
  const tenant = req.tenant;

  if (!process.env.STRIPE_PRO_PRICE_ID) {
    return res.status(500).json({
      error: 'stripe_not_configured',
      message: 'STRIPE_PRO_PRICE_ID is not set. Create a Pro price in Stripe test mode and add it to .env.',
    });
  }

  try {
    const { rows } = await pool.query('SELECT stripe_customer_id FROM tenants WHERE id = $1', [tenant.id]);
    let stripeCustomerId = rows[0]?.stripe_customer_id;

    // Only create a Stripe customer the first time a tenant checks out - reuse it after that.
    if (!stripeCustomerId) {
      const customer = await stripe.customers.create({
        name: tenant.name,
        metadata: { tenant_id: tenant.id },
      });
      stripeCustomerId = customer.id;
      await pool.query('UPDATE tenants SET stripe_customer_id = $2 WHERE id = $1', [tenant.id, stripeCustomerId]);
    }

    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      customer: stripeCustomerId,
      line_items: [{ price: process.env.STRIPE_PRO_PRICE_ID, quantity: 1 }],
      success_url: `${SUCCESS_URL}?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: CANCEL_URL,
      // Belt-and-suspenders: the webhook handler maps back to a tenant via stripe_customer_id,
      // but metadata gives checkout.session.completed a second, independent way to find it too.
      metadata: { tenant_id: tenant.id },
    });

    return res.status(200).json({ checkout_url: session.url });
  } catch (err) {
    console.error('Failed to create Checkout Session:', err);
    return res.status(502).json({ error: 'stripe_error', message: 'Failed to create a Stripe Checkout Session.' });
  }
}

module.exports = checkoutHandler;
