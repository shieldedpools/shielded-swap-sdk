// The exchange and the wrapper it calls, as compiled, and what the SDK reads of their state.
import * as R from "@midnightntwrk/compact-runtime-v1";
import * as wrapperModule from "@shieldedpools/contracts";

import * as exchangeModule from "../contract/managed/shielded-dex/contract/index.js";
import type {
  Deposit,
  Order,
  Pool,
  Rest,
  Slot,
  Withdrawal,
} from "../contract/managed/shielded-dex/contract/index.js";

export { exchangeModule, wrapperModule };
export type { Deposit, Order, Pool, Rest, Slot, Withdrawal };
export const {
  poolId,
  orderId,
  entryId,
  originOf,
  depositId,
  withdrawalId,
  cancelHash,
  payoutNonce,
} = exchangeModule.pureCircuits;

/** Shares a pool's creation locks for good. */
export const LOCKED_SHARES = 1_000n;
/** The most of a token one coin, a reserve or a pool's shares can hold. */
export const MAX_U64 = (1n << 64n) - 1n;
/** The turn in the nonce of a resting order's refund, which isn't taken at any turn. */
export const RESTING_TURN = MAX_U64;
/** How many orders one settlement takes. */
export const SLOTS = 3;
/** How many orders one placeOrders call queues, in one pool or several. */
export const MAX_ORDERS = 3;

// The standard library's evolveNonce, which the contract uses for every coin after the first that
// one entry is paid.
const FIELD_MAX = 52435875175126190479447740508185965837690552500527637822603658699938581184512n;
const EVOLVE = R.convertBytesToUint(
  FIELD_MAX,
  28,
  new TextEncoder().encode("midnight:kernel:nonce_evolve"),
  "Field",
  "evolve",
);
export const evolveNonce = (index: number, nonce: Uint8Array): Uint8Array =>
  R.upgradeFromTransient(
    R.transientHash(new R.CompactTypeVector(3, R.CompactTypeField), [
      EVOLVE,
      BigInt(index),
      R.degradeToTransient(nonce),
    ]),
  );

/** The nonce of coin number `index` an entry is paid, settled as number `turn` with `nonce`. */
export const entryNonce = (nonce: bigint, id: bigint, turn: bigint, index = 0): Uint8Array =>
  index === 0 ? payoutNonce(nonce, id, turn) : evolveNonce(index, payoutNonce(nonce, id, turn));

/** The exchange's ledger, read from its serialized state. */
export const readLedger = (state: R.ContractState) => exchangeModule.ledger(state.data);
export type ExchangeLedger = ReturnType<typeof readLedger>;
