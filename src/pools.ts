// Reading pools: their terms, reserves, price and queue, from the exchange's state on the indexer.
import * as L from "@midnightntwrk/ledger-v9";

import { toRuntimeState } from "./assemble.ts";
import { type Exchange, openExchange, type Providers, readState } from "./connector.ts";
import { readLedger, type ExchangeLedger } from "./contract.ts";
import { fromHex, isHex32 } from "./hex.ts";
import { type PoolInfo, poolInfoWith, poolsWith } from "./poolInfo.ts";

export type { PoolInfo } from "./poolInfo.ts";

export const poolInfo = (
  ledger: ExchangeLedger,
  exchange: string,
  wrapper: string,
  id: Uint8Array,
): PoolInfo => poolInfoWith(L.rawTokenType, ledger, exchange, wrapper, id);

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
  exchange: Pick<Exchange, "address" | "wrapper">,
): PoolInfo[] {
  return poolsWith(L.rawTokenType, readLedger(toRuntimeState(state)), exchange);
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
