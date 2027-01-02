// How a config values amounts: in its quote token, and each token it pairs with the quote token at
// that pair's price, combined from all the pair's pools. Only the fields this needs are named, so
// an app's own config can be given as it is.
import type { Valuation } from "./poolStats.ts";

/** A pair of tokens a config lists, by raw type, in the order it shows them. */
export interface Pair {
  tokenA: string;
  tokenB: string;
}

/** What a config says about how amounts are valued. */
export interface ValuationConfig {
  /** The tokens it knows, by raw type. */
  tokens: readonly { raw: string }[];
  /** The pairs it lists, in its order: those with the quote token are how tokens are valued. */
  pairs: readonly Pair[];
  /** The raw type of the token values are given in. */
  quote: string;
}

const same = (x: string, y: string) => x.toLowerCase() === y.toLowerCase();

/** The config's pair of two tokens, either way round, if it lists it. */
export const pairFor = (
  config: Pick<ValuationConfig, "pairs">,
  x: string,
  y: string,
): Pair | undefined =>
  config.pairs.find(
    (s) => (same(s.tokenA, x) && same(s.tokenB, y)) || (same(s.tokenA, y) && same(s.tokenB, x)),
  );

/**
 * How the config values amounts: in its quote token, and each token it knows that it pairs with
 * the quote token at that pair's price.
 */
export function valuationOf(config: ValuationConfig): Valuation {
  const quote = config.quote.toLowerCase();
  const tokens = new Set<string>();
  for (const t of config.tokens) {
    const raw = t.raw.toLowerCase();
    if (raw !== quote && pairFor(config, raw, quote) !== undefined) tokens.add(raw);
  }
  return { quote, tokens };
}
