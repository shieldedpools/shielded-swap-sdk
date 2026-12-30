// How a config values amounts: in its quote token, each other token at its price pool's price. Only
// the fields this needs are named, so an app's own config can be given as it is.
import type { Valuation } from "./poolStats.ts";

/** The pool whose price stands for a pair, with the pair's tokens by raw type. */
export interface PricePool {
  pool: string;
  tokenA: string;
  tokenB: string;
}

/** What a config says about how amounts are valued. */
export interface ValuationConfig {
  /** The tokens it knows, by raw type. */
  tokens: readonly { raw: string }[];
  pricePools: readonly PricePool[];
  /** The raw type of the token values are given in. */
  quote: string;
}

const same = (x: string, y: string) => x.toLowerCase() === y.toLowerCase();

/** The config's price pool for two tokens, either way round, if it has one. */
export const pricePoolFor = (
  config: Pick<ValuationConfig, "pricePools">,
  x: string,
  y: string,
): PricePool | undefined =>
  config.pricePools.find(
    (s) => (same(s.tokenA, x) && same(s.tokenB, y)) || (same(s.tokenA, y) && same(s.tokenB, x)),
  );

/** How the config values amounts: in its quote token, each other token at its price pool's price. */
export function valuationOf(config: ValuationConfig): Valuation {
  const quote = config.quote.toLowerCase();
  const references = new Map<string, string>();
  for (const t of config.tokens) {
    const raw = t.raw.toLowerCase();
    if (raw === quote) continue;
    const swap = pricePoolFor(config, raw, quote);
    if (swap !== undefined) references.set(raw, swap.pool.toLowerCase());
  }
  return { quote, references };
}
