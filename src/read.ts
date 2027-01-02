// Reading the exchange without the ledger: checking it's this release's and that nobody can change
// it or its wrapper, as openExchange does, and listing its pools, with the compiled contract and its
// runtime alone. Sending needs the SDK's root, which opens the exchange again for that.
import * as R from "@midnightntwrk/compact-runtime-v1";

import {
  checkRelease,
  isImmutable,
  MUTABLE,
  readLedger,
  wrapperOf,
} from "./exchangeState.ts";
import { fromHex } from "./hex.ts";
import { contractState, type Indexer } from "./indexer.ts";
import { type PoolInfo, poolsWith } from "./poolInfo.ts";

/**
 * An exchange checked for reading, and the wrapper it calls. It holds no circuits or parameters,
 * so nothing can be sent with it: every write takes the exchange's address and opens it itself.
 */
export interface ExchangeReader {
  readonly address: string;
  readonly wrapper: string;
}

export interface ReadOptions {
  /**
   * The wrapper the exchange is expected to call, if known, so its state is asked for at once,
   * beside the exchange's. Only a hint: the wrapper checked and used is always the one the
   * exchange's own state names, and a hint that isn't it is ignored.
   */
  wrapper?: string;
}

export type { PoolInfo } from "./poolInfo.ts";

const HEX_32 = /^[0-9a-f]{64}$/i;

async function runtimeState(indexer: Indexer, address: string): Promise<R.ContractState> {
  const raw = await contractState(indexer, address);
  if (raw === undefined) throw new Error(`No contract at ${address} on this network`);
  return R.ContractState.deserialize(fromHex(raw));
}

const rawTokenType = (domain: Uint8Array, contract: string) => R.rawTokenType(domain, contract);

/**
 * The exchange at `address`, checked as openExchange checks it, and its pools as its state was
 * then, from that one read: this release's exchange by its verifier keys, and it and the wrapper it
 * calls both immutable. Its pools are as listPools gives them. A mistyped address, or one on
 * another network, fails here.
 */
export async function openReader(
  providers: { indexer: Indexer },
  address: string,
  options: ReadOptions = {},
): Promise<{ exchange: ExchangeReader; pools: PoolInfo[] }> {
  if (!HEX_32.test(address)) throw new Error("A contract address is 64 hex characters");
  const exchange = address.toLowerCase();
  const hint = options.wrapper?.toLowerCase();
  // Asked beside the exchange's, and used only if it's the wrapper the exchange names.
  const hinted =
    hint !== undefined && HEX_32.test(hint) && hint !== exchange
      ? runtimeState(providers.indexer, hint)
      : undefined;
  hinted?.catch(() => undefined);
  const own = await runtimeState(providers.indexer, exchange);
  await checkRelease(own);
  const ledger = readLedger(own);
  const wrapper = wrapperOf(ledger);
  if (!isImmutable(own)) throw new Error(MUTABLE);
  const theirs = await (wrapper === hint && hinted !== undefined
    ? hinted
    : runtimeState(providers.indexer, wrapper));
  if (!isImmutable(theirs)) throw new Error(MUTABLE);
  const opened: ExchangeReader = Object.freeze({ address: exchange, wrapper });
  return { exchange: opened, pools: poolsWith(rawTokenType, ledger, opened) };
}

/**
 * Every pool on an exchange opened for reading, read anew with one request to the indexer, as
 * refreshPools reads them.
 */
export async function readPools(
  providers: { indexer: Indexer },
  exchange: ExchangeReader,
): Promise<PoolInfo[]> {
  const state = await runtimeState(providers.indexer, exchange.address);
  return poolsWith(rawTokenType, readLedger(state), exchange);
}
