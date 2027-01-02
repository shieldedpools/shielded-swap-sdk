// The exchange's state as the indexer serves it, checked and read with the compiled contract and
// its runtime alone: what reading the pools needs, without the ledger. The ledger's ContractState
// and the runtime's are the same type in two builds, so each check here takes either.
import type * as R from "@midnightntwrk/compact-runtime-v1";

import * as exchangeModule from "../contract/managed/shielded-dex/contract/index.js";
import { toHex } from "./hex.ts";

/** The exchange's ledger, read from its serialized state. */
export const readLedger = (state: R.ContractState) => exchangeModule.ledger(state.data);
export type ExchangeLedger = ReturnType<typeof readLedger>;

/** What the checks read of a contract's state, the same in the ledger's build and the runtime's. */
export interface CheckedState {
  operations(): (string | Uint8Array)[];
  operation(circuit: string | Uint8Array): { verifierKey: Uint8Array } | undefined;
  readonly maintenanceAuthority: { readonly threshold: number; readonly committee: readonly unknown[] };
}

/** Whether nobody can ever change a contract: its threshold is above its committee's size. */
export const isImmutable = (state: CheckedState) =>
  state.maintenanceAuthority.threshold > state.maintenanceAuthority.committee.length;

/** The wrapper the exchange calls, as its own state names it. */
export const wrapperOf = (ledger: ExchangeLedger) => toHex(ledger.wrapper.bytes);

/** Thrown when the exchange or its wrapper could be changed. */
export const MUTABLE = "The exchange or its wrapper can be changed by someone, so the SDK won't use it";

// The deployed exchange has exactly this build's circuits, by the hashes of their verifier keys.
export async function checkRelease(state: CheckedState) {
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
