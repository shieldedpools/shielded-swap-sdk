// What the SDK needs of a connected wallet and the network it's on. The wallet holds the keys,
// proves, balances and signs: this side never sees its seed or a secret key of its own.
import type { ConnectedAPI } from "@midnightntwrk/dapp-connector-api";
import * as L from "@midnightntwrk/ledger-v9";

import { parseShieldedAddress, type ShieldedKeys } from "./address.ts";
import { fromHex, toHex } from "./hex.ts";
import { contractState, type Indexer, query } from "./indexer.ts";
import { keyMaterial, type ZkFiles } from "./keys.ts";
import { exchangeModule, readLedger } from "./contract.ts";
import { toRuntimeState } from "./assemble.ts";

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

/** Whether nobody can ever change a contract: its threshold is above its committee's size. */
export const isImmutable = (state: L.ContractState) =>
  state.maintenanceAuthority.threshold > state.maintenanceAuthority.committee.length;

/**
 * The exchange at `address`, checked to be this release's exchange and immutable, with the
 * wrapper it calls, also immutable. A mistyped address, or one on another network, fails here.
 */
export async function openExchange(providers: Providers, address: string): Promise<Exchange> {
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
  const own = await state(exchange);
  await checkRelease(own);
  const wrapper = toHex(readLedger(toRuntimeState(own)).wrapper.bytes);
  if (!isImmutable(own) || !isImmutable(await state(wrapper))) {
    throw new Error(
      "The exchange or its wrapper can be changed by someone, so the SDK won't use it",
    );
  }
  const params = await ledgerParameters(providers.indexer);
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

// The deployed exchange has exactly this build's circuits, by the hashes of their verifier keys.
async function checkRelease(state: L.ContractState) {
  const expected = exchangeModule.expectedVk as Record<string, string>;
  const deployed = state.operations().map(String).sort();
  if (deployed.join() !== Object.keys(expected).sort().join()) {
    throw new Error("The contract at this address isn't this release's exchange");
  }
  for (const circuit of deployed) {
    const key = state.operation(circuit)!.verifierKey;
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(key)));
    if (toHex(digest) !== expected[circuit]) {
      throw new Error(`The contract's ${circuit} isn't this release's`);
    }
  }
}
