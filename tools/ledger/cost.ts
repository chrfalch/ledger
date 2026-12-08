/** The tokens of one message, cache writes by how long they live. */
export type Usage = { input: number; output: number; cacheRead: number; cacheWrite5m: number; cacheWrite1h: number };

/** USD per million tokens. `longPrompt` multiplies every rate of a message whose prompt holds more than `over` tokens. */
type Price = { input: number; output: number; cacheRead: number; longPrompt?: { over: number; factor: number } };

// From the Claude API price list as of 2026-11-03 (D77 in LLP 0001).
const PRICES: Readonly<Record<string, Price>> = {
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1 },
  'claude-fable-5-2': { input: 8, output: 40, cacheRead: 0.2 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01, longPrompt: { over: 100_000, factor: 5 } },
};
const CACHE_WRITE_5M = 1.25;
const CACHE_WRITE_1H = 2;

/** The price of `model`, an id of the table or one with a suffix such as a date after it. */
function priceOf(model: string): Price | undefined {
  const known = Object.keys(PRICES).find((id) => model === id || model.startsWith(`${id}-`));
  return known === undefined ? undefined : PRICES[known];
}

export const tokensOf = ({ input, output, cacheRead, cacheWrite5m, cacheWrite1h }: Usage): number => input + output + cacheRead + cacheWrite5m + cacheWrite1h;

/** What one message of `model` cost in USD; undefined for a model with no price. */
export function usdCost(model: string, usage: Usage): number | undefined {
  const price = priceOf(model);
  if (price === undefined) return undefined;
  const { input, output, cacheRead, cacheWrite5m, cacheWrite1h } = usage;
  const prompt = input + cacheRead + cacheWrite5m + cacheWrite1h;
  const factor = price.longPrompt !== undefined && prompt > price.longPrompt.over ? price.longPrompt.factor : 1;
  const perMillion = input * price.input + output * price.output + cacheRead * price.cacheRead + (cacheWrite5m * CACHE_WRITE_5M + cacheWrite1h * CACHE_WRITE_1H) * price.input;
  return (perMillion / 1_000_000) * factor;
}
