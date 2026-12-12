import { prices, registry, type Price } from '../models.js';

/** The tokens of one message, cache writes by how long they live. */
export type Usage = { input: number; output: number; cacheRead: number; cacheWrite5m: number; cacheWrite1h: number };

let pricedOnce: ReadonlyMap<string, Price> | undefined;

/** The price of `model` (D77 in LLP 0001), an id of the registry or one with a suffix such as a date after it. */
function priceOf(model: string): Price | undefined {
  // Read on the first cost, not on import: every ledger command, hooks included, imports this module.
  const priced = (pricedOnce ??= prices(registry()));
  const known = [...priced.keys()].find((id) => model === id || model.startsWith(`${id}-`));
  return known === undefined ? undefined : priced.get(known);
}

export const tokensOf = ({ input, output, cacheRead, cacheWrite5m, cacheWrite1h }: Usage): number => input + output + cacheRead + cacheWrite5m + cacheWrite1h;

/** What one message of `model` cost in USD; undefined for a model with no price. */
export function usdCost(model: string, usage: Usage): number | undefined {
  const price = priceOf(model);
  if (price === undefined) return undefined;
  const { input, output, cacheRead, cacheWrite5m, cacheWrite1h } = usage;
  const prompt = input + cacheRead + cacheWrite5m + cacheWrite1h;
  const factor = price.longPrompt !== undefined && prompt > price.longPrompt.over ? price.longPrompt.factor : 1;
  const { cacheWrite } = registry().defaults;
  const perMillion = input * price.input + output * price.output + cacheRead * price.cacheRead + (cacheWrite5m * cacheWrite['5m'] + cacheWrite1h * cacheWrite['1h']) * price.input;
  return (perMillion / 1_000_000) * factor;
}
