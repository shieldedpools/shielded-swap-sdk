// The settler's plans, from entries read out of the calls that published them, held to the
// contract run in-process: each plan must land, and do what it says.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type * as R from "@midnightntwrk/compact-runtime-v1";

import { cancelHash, entryId, MAX_U64, type Order, orderId, poolId } from "../../src/contract.ts";
import { toHex } from "../../src/hex.ts";
import {
  leastOf,
  liquidityOf,
  type OrderEntry,
  placed,
  rangeBetween,
  settleEntry,
  type Terms,
} from "../../src/math.ts";
import { tipsPaid } from "../../src/published.ts";
import {
  Book,
  type ExchangeQueues,
  heldAfter,
  type Plan,
  planNext,
  planResting,
  type PoolQueue,
} from "../../src/settle.ts";
import {
  call,
  EMPTY,
  EXCHANGE,
  KEY,
  ledgerOf,
  legs,
  shareCoin,
  slots,
  TIPS_TO,
  tokensOf,
  toUser,
  wrapped,
} from "../support/local.ts";

const [A, B] = [new Uint8Array(32).fill(1), new Uint8Array(32).fill(2)];
const base: Terms = {
  tokenA: A,
  tokenB: B,
  ...rangeBetween({ num: 1n, den: 1n }, { num: 16n, den: 1n }),
  feeBps: 30n,
  leastA: 1n,
  leastB: 1n,
  leastShares: 1n,
  leastTipA: 2n,
  leastTipB: 3n,
};
// The same pair the other way round. Made with 50,000,000 B and 10,000,000 A, it pays more for A
// than `base` made with 10,000,000 A and 40,000,000 B.
const dearer: Terms = {
  ...base,
  tokenA: B,
  tokenB: A,
  ...rangeBetween({ num: 1n, den: 16n }, { num: 1n, den: 1n }),
};
let n = 0;
// An order in a pool of `terms`, selling its tokenA when `forward`.
const order = (
  terms: Terms,
  forward: boolean,
  amountIn: bigint,
  leastOut = 1n,
  waits = false,
  secret = new Uint8Array(32).fill(++n),
  tip = leastOf(terms, forward).leastTip + 7n,
): Order => ({
  ...tokensOf(terms, forward),
  amountIn,
  tip,
  leastOut,
  waits,
  to: KEY,
  cancelHash: cancelHash(secret),
});
/** An order's id as placed. */
const placedId = (o: Order) => entryId(o, o.amountIn, o.tip, 0n);

const queueOf = (state: R.ChargedState, id: Uint8Array): PoolQueue => {
  const ledger = ledgerOf(state);
  const m = ledger.markets.lookup(id);
  return {
    terms: ledger.pools.lookup(id),
    held: { a: m.reserveA, b: m.reserveB, shares: m.shares },
    queued: [...ledger.queues.lookup(id)].sort(([, x], [, y]) => (x < y ? -1 : 1)).map(([e]) => e),
  };
};
const queuesOf = (state: R.ChargedState): ExchangeQueues => {
  const ledger = ledgerOf(state);
  const pools = new Map([...ledger.pools].map(([id]) => [toHex(id), queueOf(state, id)]));
  return { pools, resting: [...ledger.resting], cancelled: new Set(ledger.cancelled) };
};

// An exchange in-process, and a book that reads what's placed on it.
class Exchange {
  state = EMPTY;
  readonly book = new Book(EXCHANGE);
  private nonce = 1n;

  async pool(terms: Terms, a = 10_000_000n, b = 40_000_000n) {
    const s = liquidityOf(terms, a, b);
    const coins = [wrapped(terms.tokenA, a), wrapped(terms.tokenB, b)];
    const args = [terms, a, b, s, ...coins, new Uint8Array(32), toUser];
    this.state = (await call(this.state, "createPool", ...args)).state;
    return poolId(terms);
  }

  async run(circuit: Parameters<typeof call>[1], ...args: unknown[]) {
    const done = await call(this.state, circuit, ...args);
    this.book.read(done.calls);
    this.state = done.state;
    return done;
  }

  place(pool: Uint8Array, o: Order) {
    return this.run("placeOrders", legs({ pool, order: o }), wrapped(o.sells, o.amountIn + o.tip));
  }

  // Carries out a plan, and checks a settlement leaves the reserves it planned and tips what it
  // said, to the settler.
  async carry(pool: Uint8Array, plan: Exclude<Plan, { kind: "idle" }>) {
    const nonce = this.nonce++;
    let done;
    if (plan.kind === "settle") {
      done = await this.run("settle", pool, slots(...plan.slots), nonce, TIPS_TO);
      assert.deepEqual(queueOf(this.state, pool).held, plan.held);
    } else if (plan.kind === "settleDeposit") {
      const { deposit, shares, takeA, takeB } = plan;
      done = await this.run("settleDeposit", pool, deposit, shares, takeA, takeB, nonce, TIPS_TO);
    } else if (plan.kind === "settleWithdrawal") {
      const { withdrawal, outA, outB } = plan;
      done = await this.run("settleWithdrawal", pool, withdrawal, outA, outB, nonce, TIPS_TO);
    } else {
      const { order, left, tip, origin } = plan.entry;
      if (plan.kind === "requeue") await this.run("requeue", pool, order, left, tip, origin);
      else {
        const secret = new Uint8Array(32).fill(0xee);
        await this.run("cancelOrder", pool, order, left, tip, origin, secret, nonce);
      }
      return;
    }
    const terms = queueOf(this.state, pool).terms;
    const tipped = new Map<string, bigint>();
    for (const c of done.calls)
      for (const t of c.transcripts)
        for (const tip of tipsPaid(t)) {
          assert.equal(tip.to, toHex(TIPS_TO.bytes));
          tipped.set(tip.token, (tipped.get(tip.token) ?? 0n) + tip.value);
        }
    const want = [
      [toHex(terms.tokenA), plan.tips.a],
      [toHex(terms.tokenB), plan.tips.b],
    ] as const;
    assert.deepEqual(tipped, new Map(want.filter(([, v]) => v > 0n)), `${plan.kind} tips`);
  }

  /** Settles a pool's queue to the end: what each step was. */
  async settleAll(pool: Uint8Array) {
    const kinds: string[] = [];
    for (;;) {
      const plan = planNext(queueOf(this.state, pool), this.book);
      if (plan.kind === "idle") return kinds;
      kinds.push(plan.kind === "settle" ? `settle ${plan.slots.length}` : plan.kind);
      await this.carry(pool, plan);
    }
  }

  /** Plans for the resting orders, and carries the plans out. */
  async rest(options: Parameters<typeof planResting>[2] = {}) {
    const plans = planResting(queuesOf(this.state), this.book, options);
    for (const plan of plans)
      if (plan.kind === "requeue" || plan.kind === "refund")
        await this.carry(Buffer.from(plan.pool, "hex"), plan);
    return plans;
  }

  /** The entries resting, as the book has them. */
  get restingEntries() {
    return [...ledgerOf(this.state).resting].map((id) => {
      const found = this.book.get(id);
      assert.ok(found?.kind === "order", "the book follows every entry that rests");
      return found;
    });
  }

  /** The orders resting, by cancelHash, which each order here has its own of. */
  get resting() {
    return this.restingEntries.map((e) => e.order.cancelHash);
  }

  /** What a pool would pay an entry now, and how much of it would fill. */
  turn(pool: Uint8Array, e: OrderEntry<Order>) {
    const queue = queueOf(this.state, pool);
    return settleEntry(queue.terms, queue.held, e).slot;
  }

  due(pool: Uint8Array, o: Order) {
    return this.turn(pool, placed(o)).amountOut;
  }
}

describe("the settler's plan", () => {
  it("settles orders in threes, and a deposit and a withdrawal alone", async () => {
    const ex = new Exchange();
    const id = await ex.pool(base);
    for (const o of [
      order(base, true, 10_000n),
      order(base, false, 30_000n),
      order(base, true, 5_000n),
      order(base, true, 7_000n),
    ])
      await ex.place(id, o);
    const deposit = {
      amountA: 100_000n,
      amountB: 400_000n,
      tipA: 0n,
      tipB: 9n,
      leastShares: 1n,
      to: KEY,
      salt: 1n,
    };
    await ex.run("addLiquidity", id, deposit, wrapped(A, 100_000n), wrapped(B, 400_009n));
    const withdrawal = { shares: 50_000n, tipA: 2n, tipB: 3n, to: KEY, salt: 2n };
    await ex.run("removeLiquidity", id, withdrawal, shareCoin(id, 50_000n));
    assert.equal(ex.book.size, 6);
    // What the queue will leave, worked out before any of it settles.
    const after = heldAfter(queueOf(ex.state, id), ex.book);
    assert.deepEqual(await ex.settleAll(id), [
      "settle 3",
      "settle 1",
      "settleDeposit",
      "settleWithdrawal",
    ]);
    assert.equal(queueOf(ex.state, id).queued.length, 0);
    assert.deepEqual(queueOf(ex.state, id).held, after);
  });

  it("settles the orders of one placeOrders call in each of their pools", async () => {
    const ex = new Exchange();
    const [t1, t2] = [
      { ...base, feeBps: 40n },
      { ...base, tokenA: B, tokenB: A, feeBps: 41n },
    ];
    const [id1, id2] = [await ex.pool(t1), await ex.pool(t2)];
    // Token A of the first is token B of the second: each leg sells it.
    const [a, b, c] = [
      order(t1, true, 10_000n),
      order(t2, false, 20_000n),
      order(t1, true, 30_000n),
    ];
    const all = legs({ pool: id1, order: a }, { pool: id2, order: b }, { pool: id1, order: c });
    await ex.run("placeOrders", all, wrapped(A, 60_000n + a.tip + b.tip + c.tip));
    assert.deepEqual(
      [a, b, c].map((o) => ex.book.get(placedId(o))?.pool),
      [toHex(id1), toHex(id2), toHex(id1)],
    );
    assert.deepEqual(await ex.settleAll(id1), ["settle 2"]);
    assert.deepEqual(await ex.settleAll(id2), ["settle 1"]);
  });
});

describe("the plan for resting orders", () => {
  // P pays about 3.99 B an A for a little, and Q about 4.46.
  async function twoPools() {
    const ex = new Exchange();
    const p = await ex.pool(base);
    const q = await ex.pool(dearer, 50_000_000n, 10_000_000n);
    return { ex, p, q };
  }
  const requeued = (plans: Plan[]) =>
    plans.map((x) => x.kind === "requeue" && [x.entry.order.cancelHash, x.pool]);

  it("queues an order that rests in one pool in another that fills it, which then does", async () => {
    const { ex, p, q } = await twoPools();
    const o = order(base, true, 10_000n, 42_000n, true);
    await ex.place(p, o);
    assert.deepEqual(await ex.settleAll(p), ["settle 1"]);
    assert.deepEqual(ex.resting, [o.cancelHash]);
    const [rest] = ex.restingEntries;
    // Its first turn tipped the least, and it rests whole with the rest of its tip.
    assert.deepEqual([rest!.left, rest!.tip, rest!.pool], [o.amountIn, o.tip - 2n, toHex(p)]);
    const expected = ex.turn(q, rest!);
    assert.ok(expected.part === o.amountIn && expected.amountOut >= 42_000n);
    assert.equal(ex.due(p, o), 0n);
    const plans = await ex.rest();
    assert.deepEqual(
      plans.map((x) => x.kind === "requeue" && [x.pool, x.part, x.amountOut]),
      [[toHex(q), o.amountIn, expected.amountOut]],
    );
    assert.deepEqual(ex.resting, []);
    // It fills as planned, tipping all that's left of its tip.
    const plan = planNext(queueOf(ex.state, q), ex.book);
    assert.ok(plan.kind === "settle" && plan.slots[0]!.amountOut === expected.amountOut);
    assert.deepEqual(plan.tips, { a: 0n, b: o.tip - 2n }, "in Q, A is token B");
    await ex.settleAll(q);
    assert.deepEqual([ex.resting, queueOf(ex.state, q).queued], [[], []]);
  });

  it("follows an order filled in part, and queues what's left where it fills more", async () => {
    const { ex, p, q } = await twoPools();
    // Q fills part of it at this price, and P none.
    const o = order(dearer, false, 3_000_000n, (3_000_000n * 42n) / 10n, true);
    await ex.place(q, o);
    const plan = planNext(queueOf(ex.state, q), ex.book);
    assert.ok(plan.kind === "settle");
    const [slot] = plan.slots;
    assert.ok(slot!.part > 0n && slot!.part < o.amountIn, `${slot!.part}`);
    assert.equal(plan.tips.b, 3n + slot!.tipShare);
    await ex.carry(q, plan);
    const [rest] = ex.restingEntries;
    assert.deepEqual(
      [rest!.left, rest!.tip, rest!.pool],
      [o.amountIn - slot!.part, o.tip - plan.tips.b, toHex(q)],
    );
    // Nothing more fills now, anywhere.
    assert.deepEqual(await ex.rest(), []);
    // Once someone sells B into Q, it pays more for A, and what's left goes back there.
    await ex.place(q, order(dearer, true, 5_000_000n));
    await ex.settleAll(q);
    const plans = await ex.rest();
    assert.deepEqual(requeued(plans), [[o.cancelHash, toHex(q)]]);
    const again = plans[0]!;
    assert.ok(again.kind === "requeue" && again.part > 0n);
    const next = planNext(queueOf(ex.state, q), ex.book);
    assert.ok(next.kind === "settle" && next.slots[0]!.part === again.part);
    // A later turn tips only its share of the pot, with no least.
    assert.equal(
      next.tips.b,
      next.slots[0]!.part === rest!.left ? rest!.tip : next.slots[0]!.tipShare,
    );
    await ex.carry(q, next);
  });

  it("leaves an order resting when no pool would fill it, counting what's queued", async () => {
    const { ex, p, q } = await twoPools();
    const o = order(base, true, 10_000n, 42_000n, true);
    await ex.place(p, o);
    await ex.settleAll(p);
    // A big sale of A queued in Q first leaves too little for it there.
    await ex.place(q, order(dearer, false, 2_000_000n));
    assert.ok(ex.turn(q, ex.restingEntries[0]!).amountOut >= 42_000n, "Q would fill it now");
    assert.deepEqual(await ex.rest(), []);
    assert.deepEqual(ex.resting, [o.cancelHash]);
    // Nor one asking far more, after that settles.
    await ex.settleAll(q);
    await ex.place(p, order(base, true, 10_000n, 1_000_000n, true));
    await ex.settleAll(p);
    assert.equal(ex.resting.length, 2);
    assert.deepEqual(await ex.rest(), []);
  });

  it("gives a pool's price to the older of two orders that want it, and not to both", async () => {
    const { ex, p, q } = await twoPools();
    // Two alike, each big enough to use up Q's better price for the other.
    const size = 1_000_000n;
    const queue = queueOf(ex.state, q);
    const sale = {
      ...tokensOf(dearer, false),
      amountIn: size,
      tip: 0n,
      leastOut: 1n,
      waits: false,
    };
    const first = settleEntry(queue.terms, queue.held, placed(sale));
    const second = settleEntry(queue.terms, first.held, placed(sale)).slot.amountOut;
    const least = (first.slot.amountOut + second) / 2n;
    assert.ok(ex.due(p, order(base, true, size)) < least && second < least);
    // Each waits, but where what's left would be under the least, so it fills whole or not at all.
    const strict = { ...dearer, leastB: size };
    const r = await ex.pool(strict, 50_000_000n, 10_000_000n);
    const older = order(base, true, size, least, true);
    const younger = order(base, true, size, least, true);
    await ex.place(p, older);
    await ex.place(p, younger);
    await ex.settleAll(p);
    assert.equal(ex.resting.length, 2);
    // Whatever order the set lists them in.
    const state = queuesOf(ex.state);
    const only = { pools: [toHex(p), toHex(r)] };
    for (const resting of [state.resting, [...state.resting].reverse()]) {
      const plans = planResting({ ...state, resting }, ex.book, only);
      assert.deepEqual(requeued(plans), [[older.cancelHash, toHex(r)]]);
    }
    // Leaving the older alone gives the younger its chance.
    const olderId = state.resting.find(
      (id) =>
        ex.book.get(id)?.kind === "order" &&
        (ex.book.get(id) as OrderEntry<Order>).order.cancelHash === older.cancelHash,
    )!;
    const skip = new Set([olderId]);
    assert.deepEqual(requeued(planResting(state, ex.book, { ...only, skip })), [
      [younger.cancelHash, toHex(r)],
    ]);
    await ex.rest(only);
    assert.deepEqual(ex.resting, [younger.cancelHash]);
    await ex.settleAll(r);
    assert.deepEqual(ex.resting, [younger.cancelHash], "the older filled");
  });

  it("prefers a pool with a short queue, unless only a busy one fills the order", async () => {
    const { ex, p, q } = await twoPools();
    // A third pool, paying less than Q but enough.
    const r = await ex.pool({ ...dearer, feeBps: 200n }, 50_000_000n, 10_000_000n);
    const o = order(base, true, 10_000n, 43_000n, true);
    await ex.place(p, o);
    await ex.settleAll(p);
    const [rest] = ex.restingEntries;
    const [inR, inQ] = [ex.turn(r, rest!), ex.turn(q, rest!)];
    assert.ok(inR.part === o.amountIn && inR.amountOut < inQ.amountOut);
    // Q has two entries waiting: busy, with the limit at 1.
    await ex.place(q, order(dearer, true, 10n));
    await ex.place(q, order(dearer, true, 10n));
    const plan = (busy: number, pools?: string[]) =>
      planResting(queuesOf(ex.state), ex.book, { busy, ...(pools ? { pools } : {}) }).map(
        (x) => x.kind === "requeue" && x.pool,
      );
    assert.deepEqual(plan(30), [toHex(q)]);
    assert.deepEqual(plan(1), [toHex(r)]);
    assert.deepEqual(plan(1, [toHex(p), toHex(q)]), [toHex(q)]);
    // Only into the pools served.
    assert.deepEqual(plan(30, [toHex(p)]), []);
  });

  it("refunds a cancelled order that rests, naming a pool where it isn't queued", async () => {
    const { ex, p, q } = await twoPools();
    const secret = new Uint8Array(32).fill(0x55);
    const o = order(base, true, 10_000n, 1_000_000n, true, secret);
    await ex.place(p, o);
    // A copy, which anyone can place, queued in Q: the book now has it, as placed, as Q's.
    await ex.place(q, o);
    assert.equal(ex.book.get(placedId(o))?.pool, toHex(q));
    await ex.settleAll(p);
    assert.deepEqual(ex.resting, [o.cancelHash]);
    const [rest] = ex.restingEntries;
    // Its owner cancels the copy queued in Q, which marks it cancelled.
    await ex.run("cancelOrder", q, o, o.amountIn, o.tip, 0n, secret, 9n);
    assert.ok(ledgerOf(ex.state).cancelled.member(orderId(o)));
    const plans = planResting(queuesOf(ex.state), ex.book);
    assert.deepEqual(
      plans.map((x) => [x.kind, x.kind === "refund" && x.pool, x.kind === "refund" && x.entry]),
      [["refund", toHex(p), { order: o, left: rest!.left, tip: rest!.tip, origin: rest!.origin }]],
    );
    await ex.rest();
    assert.deepEqual(ex.resting, []);
    assert.ok(ledgerOf(ex.state).queues.lookup(q).member(placedId(o)), "the copy has its turn");
    // It can't queue again, but it still settles, and what it leaves rests to be refunded.
    await ex.settleAll(q);
    assert.equal(ex.resting.length, 1);
    assert.deepEqual(
      (await ex.rest()).map((x) => x.kind),
      ["refund"],
    );
    assert.deepEqual(ex.resting, []);
  });
});

describe("the most one settlement pays out", () => {
  // Orders that can't fill and don't wait, refunded whole.
  const big: Terms = { ...base, leastTipA: 5n, feeBps: 31n };
  const half = MAX_U64 / 2n;
  const refunded = (amountIn: bigint) => order(big, true, amountIn, MAX_U64, false, undefined, 5n);

  it("counts tips with the payouts in each token, and settles fewer when they'd pass 2^64 - 1", async () => {
    for (const [extra, settled] of [
      [0n, ["settle 2"]],
      [1n, ["settle 1", "settle 1"]],
    ] as const) {
      const ex = new Exchange();
      const id = await ex.pool(big);
      // Two refunds of A, and 10 of A in tips: one more than a coin holds, with `extra`.
      const first = refunded(half);
      const second = refunded(MAX_U64 - half - 10n + extra);
      await ex.place(id, first);
      await ex.place(id, second);
      const plan = planNext(queueOf(ex.state, id), ex.book);
      assert.ok(plan.kind === "settle");
      assert.equal(plan.tips.a, extra === 0n ? 10n : 5n);
      assert.deepEqual(await ex.settleAll(id), settled);
    }
  });
});
