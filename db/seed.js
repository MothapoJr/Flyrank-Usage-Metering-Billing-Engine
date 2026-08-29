const pool = require('./pool');

// Documented quota decisions (see design doc):
// - Free: fixed by the brief at 1,000 calls / 100,000 tokens per month.
// - Pro: a flat 20x over Free on both dimensions - 20,000 calls / 2,000,000 tokens.
const PLANS = [
  {
    id: 'free',
    display_name: 'Free',
    stripe_price_id: null,
    api_call_limit: 1000,
    ai_token_limit: 100000,
  },
  {
    id: 'pro',
    display_name: 'Pro',
    stripe_price_id: process.env.STRIPE_PRO_PRICE_ID || null, // set once you've created the Pro Price in Stripe
    api_call_limit: 20000,
    ai_token_limit: 2000000,
  },
];

async function seedPlans() {
  const client = await pool.connect();
  try {
    for (const plan of PLANS) {
      await client.query(
        `INSERT INTO plans (id, display_name, stripe_price_id, api_call_limit, ai_token_limit)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (id) DO UPDATE SET
           display_name    = EXCLUDED.display_name,
           stripe_price_id = EXCLUDED.stripe_price_id,
           api_call_limit  = EXCLUDED.api_call_limit,
           ai_token_limit  = EXCLUDED.ai_token_limit`,
        [plan.id, plan.display_name, plan.stripe_price_id, plan.api_call_limit, plan.ai_token_limit]
      );
      console.log(`Seeded plan: ${plan.id} (${plan.api_call_limit} calls / ${plan.ai_token_limit} tokens)`);
    }
    console.log('Plan seeding complete.');
  } finally {
    client.release();
    await pool.end();
  }
}

seedPlans().catch((err) => {
  console.error(err);
  process.exit(1);
});
