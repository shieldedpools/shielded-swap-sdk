// Runs the compiled exchange in-process, with real cross-contract calls to the wrapper, so unit
// tests can hold the SDK's arithmetic to what the contract accepts.
import * as fs from "node:fs";
import * as path from "node:path";

import * as R from "@midnightntwrk/compact-runtime-v1";
import * as L from "@midnightntwrk/ledger-v9";
import * as wrapper from "@shieldedpools/contracts";

import { exchangeModule } from "../../src/contract.ts";
import { type PublicCall, settlementsOfCalls } from "../../src/published.ts";
import { BUILDS } from "../../testkit/deploy.ts";

const WALLET = { bytes: new Uint8Array(32).fill(7) };
export const EXCHANGE = R.sampleContractAddress();
export const WRAPPER = R.sampleContractAddress();

// The wrapper as deployed: with its verifier keys, which the runtime checks before each call.
export const { currentContractState: wrapperState } = await new wrapper.Contract({}).initialState(
  R.createConstructorContext({}, WALLET),
);
for (const circuit of wrapperState.operations()) {
  const operation = wrapperState.operation(circuit)!;
  operation.verifierKey = fs.readFileSync(
    path.join(BUILDS.wrapper, "keys", `${String(circuit)}.verifier`),
  );
  wrapperState.setOperation(circuit, operation);
}
const crossContract = {
  stateProvider: {
    getContractState: async (_: string, address: string) =>
      address === WRAPPER ? wrapperState : undefined,
  },
  moduleProvider: {
    resolve: (address: string) => (address === WRAPPER ? async () => wrapper : undefined),
  },
};

const dex = new exchangeModule.Contract({});
const { currentContractState: deployed } = await dex.initialState(
  R.createConstructorContext({}, WALLET),
  { bytes: Buffer.from(WRAPPER, "hex") },
);
export const EMPTY: R.ChargedState = deployed.data;

/**
 * The exchange as an indexer serves it, holding `data`: with the release's verifier keys, and no
 * one able to change it, as the SDK insists.
 */
export function exchangeContract(data: R.ChargedState): R.ContractState {
  const state = R.ContractState.deserialize(deployed.serialize());
  for (const circuit of state.operations()) {
    const operation = state.operation(circuit)!;
    operation.verifierKey = fs.readFileSync(
      path.join(BUILDS.exchange, "keys", `${String(circuit)}.verifier`),
    );
    state.setOperation(circuit, operation);
  }
  state.maintenanceAuthority = new R.ContractMaintenanceAuthority([], 1);
  state.data = data;
  return state;
}

type Circuit = keyof typeof dex.circuits;
type Run = (
  context: unknown,
  ...args: unknown[]
) => Promise<{ result: unknown; context: R.CircuitContext<unknown> }>;

/** Runs a circuit against `state`, and returns its result and the state it leaves. */
export async function call(state: R.ChargedState, circuit: Circuit, ...args: unknown[]) {
  const context = R.createCircuitContext({
    circuitId: circuit,
    contractAddress: EXCHANGE,
    coinPublicKeyOrZswapState: WALLET,
    contractState: state,
    privateState: {},
    parentBlockHash: "00".repeat(32),
    crossContract,
  } as never);
  const run = dex.circuits[circuit] as unknown as Run;
  const { result, context: after } = await run(context, ...args);
  const done = after as unknown as {
    callContext: { currentQueryContext: { state: R.ChargedState } };
    callProofDataTrace: R.CallProofDataTrace;
  };
  // The calls as anyone reads them from a landed transaction.
  const calls = done.callProofDataTrace.map((data) => ({
    address: data.contractAddress,
    entryPoint: data.circuitId,
    transcripts: [{ program: data.publicTranscript, effects: data.finalQueryContext.effects }],
  })) as unknown as PublicCall[];
  // The commitments of the coins it made, as its transaction's outputs.
  const outputs = new Set<string>();
  for (const data of done.callProofDataTrace) {
    for (const { coinInfo, recipient } of data.zswapLocalState.outputs) {
      if (!recipient.is_left) continue;
      const coin = L.decodeShieldedCoinInfo(coinInfo as never);
      outputs.add(L.coinCommitment(coin, L.decodeCoinPublicKey(recipient.left.bytes)));
    }
  }
  return { result, state: done.callContext.currentQueryContext.state, calls, outputs };
}

let landed = 0;
/**
 * A call's settlements, as anyone reads them once it lands, and the outputs of its transaction:
 * for entryStatus.
 */
export function settlementsOf(run: Awaited<ReturnType<typeof call>>) {
  const tx = { hash: (++landed).toString(16).padStart(64, "0"), height: landed } as never;
  return {
    settlements: settlementsOfCalls(run.calls, EXCHANGE, WRAPPER, tx),
    outputs: run.outputs,
  };
}

export const ledgerOf = (state: R.ChargedState) => exchangeModule.ledger(state);

/** A wrapped coin of `token` worth `value`, as a trader pays one in. */
export const wrapped = (token: Uint8Array, value: bigint) => ({
  nonce: new Uint8Array(32).fill(9),
  color: Buffer.from(R.rawTokenType(token, WRAPPER), "hex"),
  value,
});
export const shareCoin = (pool: Uint8Array, value: bigint) => ({
  nonce: new Uint8Array(32).fill(9),
  color: Buffer.from(R.rawTokenType(pool, EXCHANGE), "hex"),
  value,
});
export const KEY = { bytes: new Uint8Array(32).fill(4) };
/** What an unused leg or slot holds. */
export const UNUSED_ORDER = {
  sells: new Uint8Array(32),
  buys: new Uint8Array(32),
  amountIn: 0n,
  tip: 0n,
  leastOut: 0n,
  waits: false,
  to: KEY,
  cancelHash: 0n,
};
export const UNUSED_SLOT = {
  order: UNUSED_ORDER,
  left: 0n,
  tip: 0n,
  origin: 0n,
  part: 0n,
  amountOut: 0n,
  tipShare: 0n,
};
export const UNUSED_LEG = { pool: new Uint8Array(32), order: UNUSED_ORDER };
/** These slots, with the ones left over unused. */
export const slots = (...used: object[]) => [...used, ...Array(3 - used.length).fill(UNUSED_SLOT)];
/** These legs, with the ones left over unused. */
export const legs = (...used: { pool: Uint8Array; order: object }[]) => [
  ...used,
  ...Array(3 - used.length).fill(UNUSED_LEG),
];
/** Where settlements here send their tips: a user address nobody here holds. */
export const TIPS_TO = { bytes: new Uint8Array(32).fill(0x7e) };
/** The tokens an order sells and buys in a pool of `terms`: its tokenA when `forward`. */
export const tokensOf = (terms: { tokenA: Uint8Array; tokenB: Uint8Array }, forward: boolean) =>
  forward
    ? { sells: terms.tokenA, buys: terms.tokenB }
    : { sells: terms.tokenB, buys: terms.tokenA };
export const toUser = { is_left: true, left: KEY, right: { bytes: new Uint8Array(32) } };

// A small reproducible random source (mulberry32).
export class Rng {
  private s: number;
  constructor(seed: number) {
    this.s = seed >>> 0;
  }
  next(): number {
    this.s = (this.s + 0x6d2b79f5) >>> 0;
    let t = this.s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  /** A bigint from lo to hi, spread over orders of magnitude. */
  big(lo: bigint, hi: bigint): bigint {
    const bits = BigInt(Math.floor(this.next() * (hi.toString(2).length + 1)));
    const top = 1n << bits < hi ? 1n << bits : hi;
    const r =
      (BigInt(Math.floor(this.next() * 2 ** 32)) << 32n) |
      BigInt(Math.floor(this.next() * 2 ** 32));
    const span = top - lo + 1n;
    return span <= 0n ? lo : lo + (r % span);
  }
  chance(p: number) {
    return this.next() < p;
  }
}
