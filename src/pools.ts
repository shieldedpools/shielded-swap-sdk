// Reading pools: their terms, reserves, price and queue, from the exchange's state on the indexer.
import * as L from "@midnightntwrk/ledger-v9";

import { toRuntimeState } from "./assemble.ts";
import { type Exchange, openExchange, type Providers, readState } from "./connector.ts";
import { readLedger, type ExchangeLedger } from "./contract.ts";
import { fromHex, isHex32, toHex } from "./hex.ts";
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

export function poolInfo(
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
      a: L.rawTokenType(terms.tokenA, wrapper),
      b: L.rawTokenType(terms.tokenB, wrapper),
      shares: L.rawTokenType(id, exchange),
    },
  };
}

/** Every pool on the exchange at `contractAddress`. */
export async function listPools(
  providers: Providers,
  contractAddress: string,
): Promise<PoolInfo[]> {
  const exchange = await openExchange(providers, contractAddress);
  return poolsIn(await exchange.state(exchange.address), exchange);
}

/**
 * Every pool on an exchange already opened, read anew with one request to the indexer. To poll the
 * pools, open the exchange once and call this: `listPools` opens and checks it every time.
 */
export async function refreshPools(
  providers: Pick<Providers, "indexer">,
  exchange: Pick<Exchange, "address" | "wrapper">,
): Promise<PoolInfo[]> {
  return poolsIn(await readState(providers.indexer, exchange.address), exchange);
}

function poolsIn(
  state: L.ContractState,
  { address, wrapper }: Pick<Exchange, "address" | "wrapper">,
): PoolInfo[] {
  const ledger = readLedger(toRuntimeState(state));
  return [...ledger.pools].map(([id]) => poolInfo(ledger, address, wrapper, id));
}

/** One pool, by its id. */
export async function readPool(
  providers: Providers,
  contractAddress: string,
  pool: string,
): Promise<PoolInfo> {
  if (!isHex32(pool)) throw new Error("A pool id is 64 hex characters");
  const exchange = await openExchange(providers, contractAddress);
  const ledger = readLedger(toRuntimeState(await exchange.state(exchange.address)));
  if (!ledger.pools.member(fromHex(pool))) throw new Error(`No pool ${pool} on this exchange`);
  return poolInfo(ledger, exchange.address, exchange.wrapper, fromHex(pool));
}
