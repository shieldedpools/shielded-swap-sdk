// A short history of the exchange for PoolFeed's tests, made by running the compiled contract
// in-process (the SDK's test support), and served as the indexer would: each call's state after its
// block, and each transaction that queued something as the SDK assembles it to be sent, from which
// the feed decodes the entries. The wallet proves a transaction before it's sent, which can't be
// done here, so a transaction's `raw` bytes are the unproven ones, and `unprovenCalls`, served
// through the feed's `calls` option, reads them as the SDK's publicCalls reads proven ones.
//
// It makes two pools of one pair, one each way round, places a swap split over both in one
// placeOrders call and settles it in each, both in one block, then places one order more and a
// deposit, and settles those. Last, a limit order placed in the first pool misses its price and
// rests; the second pool's price moves, the order is queued again there and fills in part, the
// requeue and the settlement in one block, and the rest rests; then the first pool's price moves,
// and the rest is queued again there and fills. Orders tip the first pool's least tip, and
// settlements send their tips to a settler's address.
//
// To hold the feed to a real chain as well, record a history from a local deployment of this
// contract (from a fresh stack, one split swap, its settlements) by serving the
// indexer's answers to the queries poolStatsFeed.ts makes, and serve its transactions' `raw` bytes
// without a `calls` option.
import * as R from "@midnightntwrk/compact-runtime-v1";
import * as L from "@midnightntwrk/ledger-v9";

import { assemble, type Module, runCircuit, toLedgerState } from "../../src/assemble.ts";
import {
  cancelHash,
  entryId,
  exchangeModule,
  type Order,
  poolId,
  wrapperModule,
} from "../../src/contract.ts";
import { fromHex, toHex } from "../../src/hex.ts";
import type { IndexedTransaction } from "../../src/indexer.ts";
import {
  liquidityOf,
  type OrderEntry,
  partOf,
  quoteSwap,
  settleOrder,
  type Terms,
} from "../../src/math.ts";
import type { PublicCall } from "../../src/published.ts";
import { Book, planNext, type PoolQueue } from "../../src/settle.ts";
import {
  call,
  EMPTY,
  EXCHANGE,
  KEY,
  ledgerOf,
  TIPS_TO,
  toUser,
  UNUSED_LEG,
  UNUSED_SLOT,
  WRAPPER,
  wrapped,
  wrapperState,
} from "./local.ts";

export type Action = {
  entryPoint?: string;
  state: string;
  transaction: { hash: string; block: { height: number; timestamp: number } };
};

export interface FeedHistory {
  exchange: string;
  /** The pools: `first` holds the pair as tokenA, tokenB, and `second` the other way round. */
  first: string;
  second: string;
  /** The quote token, and the token valued at `first`'s price. */
  quote: string;
  other: string;
  /**
   * The limit order placed in `first` that filled in part in `second` and the rest in `first`, by
   * its id as placed.
   */
  movedOrder: bigint;
  /** What it sold in `second`. */
  movedPart: bigint;
  /** Each requeue of it, with the id of the entry queued again. */
  requeues: { kind: "requeue"; pool: string; id: bigint }[];
  tip: { height: number; timestamp: number };
  /** Every block's timestamp, by height, from 0 to the tip. */
  times: Record<string, number>;
  actions: Action[];
  /** What the indexer serves for each transaction, by its hash. */
  transactions: Record<string, unknown[]>;
}

/**
 * The calls of a transaction served here, read from its unproven bytes as publicCalls reads a
 * proven transaction's: every contract call, with the transcripts of it that applied.
 */
export function unprovenCalls(tx: IndexedTransaction): PublicCall[] {
  const failed = new Set(tx.segments.filter((s) => !s.success).map((s) => s.id));
  const parsed = L.Transaction.deserialize(
    "signature",
    "pre-proof",
    "pre-binding",
    fromHex(tx.raw),
  );
  const calls: PublicCall[] = [];
  for (const [segment, intent] of parsed.intents ?? []) {
    for (const action of intent.actions) {
      if (!(action instanceof L.ContractCall)) continue;
      const transcripts = [
        action.guaranteedTranscript,
        failed.has(segment) ? undefined : action.fallibleTranscript,
      ];
      calls.push({
        address: action.address,
        entryPoint: String(action.entryPoint),
        transcripts: transcripts.filter((t) => t !== undefined),
      });
    }
  }
  return calls;
}

const TOKEN = new Uint8Array(32).fill(1);
const QUOTE = new Uint8Array(32).fill(2);
const FIRST: Terms = {
  tokenA: TOKEN,
  tokenB: QUOTE,
  sqrtLow: 65_536n,
  sqrtHigh: 262_144n,
  feeBps: 30n,
  leastA: 1n,
  leastB: 1n,
  leastShares: 1n,
  leastTipA: 5n,
  leastTipB: 5n,
};
const SECOND: Terms = {
  ...FIRST,
  leastTipA: 0n,
  leastTipB: 0n,
  tokenA: QUOTE,
  tokenB: TOKEN,
  sqrtLow: 16_384n,
  sqrtHigh: 65_536n,
  feeBps: 5n,
};
const MODULES = new Map<string, Module>([
  [EXCHANGE, exchangeModule as unknown as Module],
  [WRAPPER, wrapperModule as unknown as Module],
]);
// Joins and settlements are fetched and decoded by the feed, so those are assembled as the SDK
// sends them.
const ASSEMBLED = new Set(["placeOrders", "addLiquidity", "removeLiquidity", "requeue", "settle"]);

const holding = (state: R.ChargedState) => {
  const holder = new R.ContractState();
  holder.data = state;
  return holder;
};
const serialized = (state: R.ChargedState) => toHex(holding(state).serialize());

const queueOf = (state: R.ChargedState, id: Uint8Array): PoolQueue => {
  const ledger = ledgerOf(state);
  const m = ledger.markets.lookup(id);
  return {
    terms: ledger.pools.lookup(id),
    held: { a: m.reserveA, b: m.reserveB, shares: m.shares },
    queued: [...ledger.queues.lookup(id)].sort(([, x], [, y]) => (x < y ? -1 : 1)).map(([e]) => e),
  };
};

const START = Date.UTC(2027, 0, 4);
const BLOCK_MS = 6_000;
// The exchange is deployed a little after the chain starts.
const DEPLOYED = 10;

type Ran = { entryPoint?: string; raw?: string };

/** Runs the history. Takes a few seconds: every call is the compiled contract's. */
export async function feedHistory(): Promise<FeedHistory> {
  const book = new Book(EXCHANGE);
  const blocks: Ran[][] = [];
  let state = EMPTY;
  const states: R.ChargedState[] = [];
  let n = 0;
  const run = async (circuit: string, ...args: unknown[]): Promise<Ran> => {
    let raw: string | undefined;
    if (ASSEMBLED.has(circuit)) {
      const ledgerStates = new Map([
        [EXCHANGE, toLedgerState(holding(state))],
        [WRAPPER, toLedgerState(wrapperState)],
      ]);
      const ran = await runCircuit(
        MODULES,
        async (address) => ledgerStates.get(address)!,
        EXCHANGE,
        toHex(new Uint8Array(32).fill(7)),
        circuit,
        args,
      );
      const tx = assemble(
        ran,
        {
          network: "undeployed",
          params: L.LedgerParameters.initialParameters(),
          ttl: new Date(START + 3_600_000),
          tipsTo: toHex(TIPS_TO.bytes),
        },
        () => new L.ContractOperation(),
      );
      raw = toHex(tx.serialize());
    }
    const done = await call(state, circuit as never, ...args);
    book.read(done.calls);
    state = done.state;
    return { entryPoint: circuit, ...(raw === undefined ? {} : { raw }) };
  };
  const block = (...calls: Ran[]) => {
    blocks.push(calls);
    states.push(state);
  };
  const order = (
    terms: Terms,
    forward: boolean,
    amountIn: bigint,
    more: Partial<Order> = {},
  ): Order => ({
    sells: forward ? terms.tokenA : terms.tokenB,
    buys: forward ? terms.tokenB : terms.tokenA,
    amountIn,
    tip: 5n,
    leastOut: 1n,
    waits: false,
    to: KEY,
    cancelHash: cancelHash(new Uint8Array(32).fill(++n)),
    ...more,
  });
  const settle = async (id: Uint8Array) => {
    const plan = planNext(queueOf(state, id), book);
    const nonce = BigInt(++n);
    if (plan.kind === "settle") {
      const slots = [...plan.slots, ...Array(3 - plan.slots.length).fill(UNUSED_SLOT)];
      return run("settle", id, slots, nonce, TIPS_TO);
    }
    if (plan.kind === "settleDeposit") {
      const { deposit, shares, takeA, takeB } = plan;
      return run("settleDeposit", id, deposit, shares, takeA, takeB, nonce, TIPS_TO);
    }
    throw new Error(`Nothing to settle in this history: ${plan.kind}`);
  };
  const create = (t: Terms, a: bigint, b: bigint) =>
    run(
      "createPool",
      t,
      a,
      b,
      liquidityOf(t, a, b),
      wrapped(t.tokenA, a),
      wrapped(t.tokenB, b),
      new Uint8Array(32),
      toUser,
    );
  const place = (legs: { pool: Uint8Array; order: Order }[], token: Uint8Array) =>
    run(
      "placeOrders",
      [...legs, ...Array(3 - legs.length).fill(UNUSED_LEG)],
      wrapped(
        token,
        legs.reduce((sum, l) => sum + l.order.amountIn + l.order.tip, 0n),
      ),
    );
  const held = (id: Uint8Array) => queueOf(state, id).held;
  // The entry of `o` resting now, as the book followed it, if one is.
  const restingOf = (o: Order): OrderEntry<Order> | undefined => {
    for (const id of ledgerOf(state).resting) {
      const found = book.get(id);
      if (found?.kind === "order" && found.order.cancelHash === o.cancelHash) return found;
    }
    return undefined;
  };
  const requeues: FeedHistory["requeues"] = [];
  const requeue = (pool: Uint8Array, entry: OrderEntry<Order>) => {
    requeues.push({
      kind: "requeue",
      pool: toHex(pool),
      id: entryId(entry.order, entry.left, entry.tip, entry.origin),
    });
    return run("requeue", pool, entry.order, entry.left, entry.tip, entry.origin);
  };
  const [first, second] = [poolId(FIRST), poolId(SECOND)];

  block({});
  block(await create(FIRST, 10_000_000n, 40_000_000n));
  block(await create(SECOND, 40_000_000n, 10_000_000n));
  // One swap, selling TOKEN, split over both: the first pool's tokenA and the second's tokenB.
  block(
    await place(
      [
        { pool: first, order: order(FIRST, true, 300_000n) },
        { pool: second, order: order(SECOND, false, 200_000n) },
      ],
      TOKEN,
    ),
  );
  // Each pool settles its part, in one block.
  block(await settle(first), await settle(second));
  // A deposit's tips are paid on top of its amounts, and aren't part of the reserves.
  const deposit = {
    amountA: 400_000n,
    amountB: 100_000n,
    tipA: 3n,
    tipB: 0n,
    leastShares: 1n,
    to: KEY,
    salt: 7n,
  };
  block(
    await place([{ pool: first, order: order(FIRST, false, 1_000_000n) }], QUOTE),
    await run("addLiquidity", second, deposit, wrapped(QUOTE, 400_003n), wrapped(TOKEN, 100_000n)),
  );
  block(await settle(first), await settle(second));

  // A limit order selling TOKEN in the first pool, for 5% more than it pays now: it rests.
  const now = quoteSwap(FIRST, held(first), true, 100_000n).amountOut;
  const limit = order(FIRST, true, 100_000n, { leastOut: (now * 105n) / 100n, waits: true });
  block(await place([{ pool: first, order: limit }], TOKEN));
  block(await settle(first));
  const rested = restingOf(limit);
  if (rested?.left !== limit.amountIn) throw new Error("The limit order should rest unfilled");
  // TOKEN gets dearer in the second pool, by as much as has it fill about half the order.
  let size = 0n;
  for (let s = 100_000n; s <= 20_000_000n && size === 0n; s += 100_000n) {
    const after = settleOrder(SECOND, held(second), order(SECOND, true, s)).held;
    const part = partOf(SECOND, after, rested);
    if (part * 10n >= 3n * rested.left && part * 10n <= 7n * rested.left) size = s;
  }
  if (size === 0n) throw new Error("No price in the second pool fills about half the order");
  block(await place([{ pool: second, order: order(SECOND, true, size) }], QUOTE));
  block(await settle(second));
  block(await requeue(second, rested), await settle(second));
  const rest = restingOf(limit);
  if (rest === undefined || rest.left === rested.left) throw new Error("It should fill in part");
  // TOKEN gets dearer in the first pool too, which then fills the rest, queued again there.
  block(await place([{ pool: first, order: order(FIRST, false, 4_000_000n) }], QUOTE));
  block(await settle(first));
  if (partOf(FIRST, held(first), rest) !== rest.left)
    throw new Error("The first pool should fill the rest now");
  block(await requeue(first, rest), await settle(first));
  if (restingOf(limit) !== undefined) throw new Error("It should have filled");

  // As the indexer serves them: every call in a block with the state after the block's last.
  const actions: Action[] = [];
  const transactions: Record<string, unknown[]> = {};
  let tx = 0;
  for (const [i, inBlock] of blocks.entries()) {
    const height = DEPLOYED + i;
    for (const c of inBlock) {
      const hash = (++tx).toString(16).padStart(64, "0");
      transactions[hash] = [
        {
          hash,
          raw: c.raw ?? "",
          block: { height },
          transactionResult: { status: "SUCCESS", segments: [{ id: 1, success: true }] },
        },
      ];
      actions.push({
        ...(c.entryPoint === undefined ? {} : { entryPoint: c.entryPoint }),
        state: serialized(states[i]!),
        transaction: { hash, block: { height, timestamp: START + height * BLOCK_MS } },
      });
    }
  }
  const tipHeight = DEPLOYED + blocks.length + 2;
  const times: Record<string, number> = {};
  for (let h = 0; h <= tipHeight; h++) times[h] = START + h * BLOCK_MS;
  return {
    exchange: EXCHANGE,
    first: toHex(first),
    second: toHex(second),
    quote: toHex(QUOTE),
    other: toHex(TOKEN),
    movedOrder: entryId(limit, limit.amountIn, limit.tip, 0n),
    movedPart: rested.left - rest.left,
    requeues,
    tip: { height: tipHeight, timestamp: times[tipHeight]! },
    times,
    actions,
    transactions,
  };
}
