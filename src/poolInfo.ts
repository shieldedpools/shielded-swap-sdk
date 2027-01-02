// A pool as the exchange's ledger holds it, as the SDK hands it out. Its colours are the raw token
// types a wallet shows, which the ledger and the contract's runtime both work out, so whichever
// read the state gives its own.
import type { ExchangeLedger } from "./exchangeState.ts";
import { toHex } from "./hex.ts";
import { type Price, type Reserves, spotPrice, type Terms } from "./math.ts";

/** A pool as it stands. Tokens are raw unshielded types, and colours what a wallet shows. */
export interface PoolInfo {
  id: string;
  exchange: string;
  terms: Terms;
  tokenA: string;
  tokenB: string;
  reserves: Reserves;
  /** The price now, in base units of tokenB per base unit of tokenA. */
  price: Price;
  /** Entries waiting in the queue, and the number of the next to settle. */
  queueLength: number;
  next: bigint;
  /** The colours of the wrapped coins traded, and of the pool's share coins. */
  colours: { a: string; b: string; shares: string };
}

/** A token's raw type, from its domain separator and the contract that issues it. */
export type RawTokenType = (domain: Uint8Array, contract: string) => string;

export function poolInfoWith(
  rawTokenType: RawTokenType,
  ledger: ExchangeLedger,
  exchange: string,
  wrapper: string,
  id: Uint8Array,
): PoolInfo {
  const terms = ledger.pools.lookup(id);
  const market = ledger.markets.lookup(id);
  const reserves = { a: market.reserveA, b: market.reserveB, shares: market.shares };
  return {
    id: toHex(id),
    exchange,
    terms,
    tokenA: toHex(terms.tokenA),
    tokenB: toHex(terms.tokenB),
    reserves,
    price: spotPrice(terms, reserves),
    queueLength: Number(ledger.queues.lookup(id).size()),
    next: market.next,
    colours: {
      a: rawTokenType(terms.tokenA, wrapper),
      b: rawTokenType(terms.tokenB, wrapper),
      shares: rawTokenType(id, exchange),
    },
  };
}

/** Every pool in the ledger. */
export const poolsWith = (
  rawTokenType: RawTokenType,
  ledger: ExchangeLedger,
  { address, wrapper }: { address: string; wrapper: string },
): PoolInfo[] =>
  [...ledger.pools].map(([id]) => poolInfoWith(rawTokenType, ledger, address, wrapper, id));
