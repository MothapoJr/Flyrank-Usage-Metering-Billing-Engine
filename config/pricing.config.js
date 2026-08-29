// Rates in integer micros per 1,000,000 tokens (1,000,000 micros = $1.00).
//
// Anchored to Gemini 2.5 Flash's published standard-tier pricing (see design doc):
//   fresh input   $0.30 / 1M tokens
//   cached input  $0.03 / 1M tokens  (~90% cheaper - matches Google's general cache discount)
//   output        $2.50 / 1M tokens  ("including thinking tokens" on Google's own page,
//                                      so reasoning bills at this same rate, not a hidden extra)
const RATES_PER_MILLION_MICROS = {
  fresh_input: 300000,
  cached_input: 30000,
  output: 2500000,
  reasoning: 2500000, // billed at the output rate, by design
};

// Multiply-before-divide: at these rates a single fresh-input token costs a fraction
// of a micro, so dividing first would round everything to zero.
function costForCategory(quantity, ratePerMillionMicros) {
  return Math.round((quantity * ratePerMillionMicros) / 1_000_000);
}

// Each category is priced (and rounded) individually, then summed - never combined
// into one quantity before a rate is applied, per the design doc's pricing rule.
function calculateCostMicros({ fresh_input, cached_input, output, reasoning }) {
  return (
    costForCategory(fresh_input, RATES_PER_MILLION_MICROS.fresh_input) +
    costForCategory(cached_input, RATES_PER_MILLION_MICROS.cached_input) +
    costForCategory(output, RATES_PER_MILLION_MICROS.output) +
    costForCategory(reasoning, RATES_PER_MILLION_MICROS.reasoning)
  );
}

module.exports = { RATES_PER_MILLION_MICROS, calculateCostMicros };
