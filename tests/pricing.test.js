const { calculateCostMicros } = require('../config/pricing.config');

describe('pricing: calculateCostMicros', () => {
  test('matches the pinned design-doc example exactly (337 micros)', () => {
    const cost = calculateCostMicros({ fresh_input: 120, cached_input: 30, output: 80, reasoning: 40 });
    expect(cost).toBe(337);
  });

  test('cached input is priced cheaper than fresh input for the same quantity', () => {
    const fresh = calculateCostMicros({ fresh_input: 1_000_000, cached_input: 0, output: 0, reasoning: 0 });
    const cached = calculateCostMicros({ fresh_input: 0, cached_input: 1_000_000, output: 0, reasoning: 0 });
    expect(fresh).toBe(300000); // $0.30 exactly at 1M fresh tokens
    expect(cached).toBe(30000); // $0.03 exactly at 1M cached tokens
    expect(cached).toBeLessThan(fresh);
  });

  test('reasoning tokens bill at the same rate as output tokens, not a separate rate', () => {
    const outputOnly = calculateCostMicros({ fresh_input: 0, cached_input: 0, output: 500000, reasoning: 0 });
    const reasoningOnly = calculateCostMicros({ fresh_input: 0, cached_input: 0, output: 0, reasoning: 500000 });
    expect(reasoningOnly).toBe(outputOnly);
  });

  test('categories are priced individually and summed, not combined into one quantity first', () => {
    // If categories were summed before a rate was applied, this would NOT equal the sum
    // of pricing each one separately (fresh and output have very different rates).
    const combined = calculateCostMicros({ fresh_input: 500000, cached_input: 0, output: 500000, reasoning: 0 });
    const freshOnly = calculateCostMicros({ fresh_input: 500000, cached_input: 0, output: 0, reasoning: 0 });
    const outputOnly = calculateCostMicros({ fresh_input: 0, cached_input: 0, output: 500000, reasoning: 0 });
    expect(combined).toBe(freshOnly + outputOnly);
  });

  test('zero usage costs zero', () => {
    expect(calculateCostMicros({ fresh_input: 0, cached_input: 0, output: 0, reasoning: 0 })).toBe(0);
  });
});
