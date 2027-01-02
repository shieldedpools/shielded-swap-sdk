// What the SDK needs of a connected wallet and the network it's on. The wallet holds the keys,
// proves, balances and signs: this side never sees its seed or a secret key of its own.
import type { ConnectedAPI } from "@midnightntwrk/dapp-connector-api";
import * as L from "@midnightntwrk/ledger-v9";

import { parseShieldedAddress, type ShieldedKeys } from "./address.ts";
import { fromHex, toHex } from "./hex.ts";
import { contractState, type Indexer, query } from "./indexer.ts";
import { keyMaterial, type ZkFiles } from "./keys.ts";
import { readLedger } from "./contract.ts";
import { toRuntimeState } from "./assemble.ts";
import { checkRelease, isImmutable, MUTABLE, wrapperOf } from "./exchangeState.ts";

export { isImmutable } from "./exchangeState.ts";

export interface Providers {
  connected: ConnectedAPI;
  networkId: string;
  indexer: Indexer;
  zk: ZkFiles;
  /** The connected wallet's shielded address and the keys it's made of. */
  wallet: ShieldedKeys & { address: string };
}

/** Providers that go through a connected wallet, with the contracts' keys from `zk`. */
export async function connectorProviders(connected: ConnectedAPI, zk: ZkFiles): Promise<Providers> {
  const { indexerUri, indexerWsUri, networkId } = await connected.getConfiguration();
  const { shieldedAddress } = await connected.getShieldedAddresses();
  return {
    connected,
    networkId,
    indexer: { http: indexerUri, ws: indexerWsUri },
    zk,
    wallet: { ...parseShieldedAddress(shieldedAddress, networkId), address: shieldedAddress },
  };
}

/** The exchange at an address, with the wrapper it calls, as one call needs them. */
export interface Exchange {
  address: string;
  wrapper: string;
  /** Each contract's latest state, read once per call. */
  state(address: string): Promise<L.ContractState>;
  params: L.LedgerParameters;
  operation(address: string, circuit: string): L.ContractOperation;
  prover(): Promise<L.ProvingProvider>;
}

const HEX_32 = /^[0-9a-f]{64}$/i;

export async function readState(indexer: Indexer, address: string): Promise<L.ContractState> {
  const raw = await contractState(indexer, address);
  if (raw === undefined) throw new Error(`No contract at ${address} on this network`);
  return L.ContractState.deserialize(fromHex(raw));
}

/** The chain's ledger parameters, which fix the gas a transaction may use. */
export async function ledgerParameters(indexer: Indexer): Promise<L.LedgerParameters> {
  const { block } = await query<{ block: { ledgerParameters: string } }>(
    indexer,
    "{block{ledgerParameters}}",
  );
  return L.LedgerParameters.deserialize(fromHex(block.ledgerParameters));
}

export interface OpenOptions {
  /**
   * The wrapper the exchange is expected to call, if known, so its state is asked for at once,
   * beside the exchange's. Only a hint: the wrapper used is always the one the exchange's own state
   * names, and a hint that isn't it is ignored.
   */
  wrapper?: string;
}

/**
 * The exchange at `address`, checked to be this release's exchange and immutable, with the
 * wrapper it calls, also immutable. A mistyped address, or one on another network, fails here.
 */
export async function openExchange(
  providers: Providers,
  address: string,
  options: OpenOptions = {},
): Promise<Exchange> {
  if (!HEX_32.test(address)) throw new Error("A contract address is 64 hex characters");
  const exchange = address.toLowerCase();
  const states = new Map<string, Promise<L.ContractState>>();
  const state = (at: string) => {
    let found = states.get(at);
    if (found === undefined) {
      found = readState(providers.indexer, at);
      states.set(at, found);
    }
    return found;
  };
  const hint = options.wrapper?.toLowerCase();
  // Asked beside the exchange's, and left unread if the exchange names another wrapper. Its failure
  // is only seen if it's the wrapper after all.
  if (hint !== undefined && HEX_32.test(hint) && hint !== exchange) void state(hint).catch(() => undefined);
  const own = await state(exchange);
  await checkRelease(own);
  const wrapper = wrapperOf(readLedger(toRuntimeState(own)));
  if (!isImmutable(own)) throw new Error(MUTABLE);
  // The parameters don't depend on the wrapper, so they're asked for while its state is read.
  const parameters = ledgerParameters(providers.indexer);
  parameters.catch(() => undefined);
  if (!isImmutable(await state(wrapper))) throw new Error(MUTABLE);
  const params = await parameters;
  const operations = new Map<string, L.ContractOperation>();
  for (const at of [exchange, wrapper]) {
    const contract = await state(at);
    for (const circuit of contract.operations())
      operations.set(`${at}/${String(circuit)}`, contract.operation(circuit)!);
  }
  const operation = (at: string, circuit: string) => {
    const found = operations.get(`${at}/${circuit}`);
    if (found === undefined) throw new Error(`No circuit ${circuit} at ${at}`);
    return found;
  };
  const keys = keyMaterial(
    providers.zk,
    { exchange, wrapper },
    async (at, circuit) => operations.get(`${at}/${circuit}`)?.verifierKey,
  );
  return {
    address: exchange,
    wrapper,
    state,
    params,
    operation,
    prover: async () => ({
      ...(await providers.connected.getProvingProvider(keys)),
      lookupKey: keys.lookupKey,
    }),
  };
}

/** A prover for transactions with no contract calls, whose circuits are the ledger's own. */
export async function plainProver(providers: Providers): Promise<L.ProvingProvider> {
  const none = async (location: string): Promise<never> => {
    throw new Error(`No keys for ${location}`);
  };
  const proving = await providers.connected.getProvingProvider({
    getZKIR: none,
    getProverKey: none,
    getVerifierKey: none,
  });
  return { ...proving, lookupKey: async () => undefined };
}
