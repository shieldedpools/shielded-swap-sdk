// What the writes refuse before anything is sent, and what placeOrders does before proving.
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import type { ConnectedAPI } from "@midnightntwrk/dapp-connector-api";
import * as L from "@midnightntwrk/ledger-v9";

import {
  cancelHash,
  entryId,
  MAX_U64,
  type Order,
  orderId,
  originOf,
  poolId,
} from "../../src/contract.ts";
import { fromHex, randomBytes, toHex } from "../../src/hex.ts";
import { liquidityOf, type OrderEntry, placed } from "../../src/math.ts";
import { type Providers, SwapError } from "../../src/index.ts";
import type { Tracker } from "../../src/payouts.ts";
import { newTicket, parseTicket, type Ticket } from "../../src/tickets.ts";
import {
  cancelOrder,
  cancelTarget,
  checkRequeue,
  createPool,
  type NewOrder,
  type OrderOptions,
  placeOrders,
  poolsOfOrders,
} from "../../src/writes.ts";
import {
  call,
  EMPTY,
  EXCHANGE,
  exchangeContract,
  KEY,
  ledgerOf,
  legs,
  slots,
  TIPS_TO,
  toUser,
  WRAPPER,
  wrapped,
  wrapperState,
} from "../support/local.ts";

// Any use of these providers fails the test: a refusal must come before the wallet or chain.
const untouched = new Proxy({} as Providers, {
  get: (_, key) => assert.fail(`providers.${String(key)} was used`),
});

describe("writes refuse before anything is asked of the wallet", () => {
  const pool = {
    tokenA: "01".repeat(32),
    tokenB: "02".repeat(32),
    sqrtLow: 65_536n,
    sqrtHigh: 262_144n,
    feeBps: 30n,
    amountA: 1_000_000_000n,
    amountB: 4_000_000_000n,
  };

  it("a pool whose creator would get under leastShares", async () => {
    const shares = liquidityOf(pool, pool.amountA, pool.amountB);
    assert.ok(shares > 1_000n, `the first deposit makes ${shares} shares`);
    const leastShares = shares - 1_000n + 1n;
    await assert.rejects(
      createPool(untouched, "ab".repeat(32), { ...pool, leastShares }),
      (error) =>
        error instanceof SwapError &&
        error.outcome === "failed" &&
        /leastShares/.test(error.message),
    );
  });
});

describe("placeOrders refuses before anything is proved", () => {
  const order = (more: Partial<NewOrder> = {}): NewOrder => ({
    pool: "11".repeat(32),
    forward: true,
    amountIn: 1_000n,
    leastOut: 1n,
    waits: false,
    ...more,
  });
  const refused = (orders: NewOrder[], pattern: RegExp, options: object = { saveTickets() {} }) =>
    assert.rejects(
      placeOrders(untouched, "ab".repeat(32), orders, options as OrderOptions),
      (error) =>
        error instanceof SwapError && error.outcome === "failed" && pattern.test(error.message),
    );

  it("without a place to save the tickets", () => refused([order()], /saveTickets/, {}));
  it("with no orders, or more than three", async () => {
    await refused([], /No orders/);
    await refused([order(), order(), order(), order()], /At most 3/);
  });
  it("with a bad amount, flag or pool", async () => {
    await refused([order({ amountIn: 0n })], /amountIn/);
    await refused([order({ leastOut: MAX_U64 + 1n })], /leastOut/);
    await refused([order({ waits: "no" as never })], /true or false/);
    await refused([order({ tip: -1n })], /tip/);
    await refused([order({ tip: MAX_U64 + 1n })], /tip/);
    await refused([order({ pool: "xyz" })], /64 hex/);
  });
  it("selling more in all than a coin holds, tips included", async () => {
    await refused(
      [order({ amountIn: MAX_U64 }), order({ amountIn: 1n })],
      /more than a coin holds/,
    );
    await refused([order({ amountIn: MAX_U64, tip: 1n })], /more than a coin holds/);
  });

  it("in a pool that isn't there, under a pool's least, or selling different tokens", async () => {
    let state = EMPTY;
    const pools: string[] = [];
    const base = {
      tokenA: new Uint8Array(32).fill(1),
      tokenB: new Uint8Array(32).fill(2),
      sqrtLow: 65_536n,
      sqrtHigh: 262_144n,
      feeBps: 30n,
      leastA: 500n,
      leastB: 1n,
      leastShares: 1n,
      leastTipA: 4n,
      leastTipB: 6n,
    };
    // The same pair the other way round, and another pair.
    const all = [
      base,
      { ...base, tokenA: base.tokenB, tokenB: base.tokenA },
      { ...base, tokenB: new Uint8Array(32).fill(3) },
    ];
    for (const t of all) {
      const [a, b] = [10_000_000n, 40_000_000n];
      const coins = [wrapped(t.tokenA, a), wrapped(t.tokenB, b)];
      const s = liquidityOf(t, a, b);
      ({ state } = await call(
        state,
        "createPool",
        t,
        a,
        b,
        s,
        ...coins,
        new Uint8Array(32),
        toUser,
      ));
      pools.push(toHex(poolId(t)));
    }
    const ledger = ledgerOf(state);
    const check = (orders: NewOrder[]) => poolsOfOrders(ledger, EXCHANGE, WRAPPER, orders);
    const refusal = (orders: NewOrder[], pattern: RegExp) =>
      assert.throws(
        () => check(orders),
        (error) => error instanceof SwapError && pattern.test(error.message),
      );
    const [ab, ba, ac] = pools as [string, string, string];
    refusal([order({ pool: ab }), order({ pool: "22".repeat(32) })], /No pool 2222/);
    refusal([order({ pool: ab, amountIn: 499n })], /at least 500/);
    refusal([order({ pool: ab, tip: 3n })], /tip at least 4 of the token sold/);
    refusal([order({ pool: ab, forward: false, tip: 5n })], /tip at least 6/);
    refusal([order({ pool: ab, amountIn: MAX_U64 - 3n })], /more than a coin holds/);
    // Token A of one is token B of the other, so forward in both sells different tokens.
    refusal([order({ pool: ab }), order({ pool: ba })], /sell the same token/);
    refusal([order({ pool: ab }), order({ pool: ac, forward: false })], /sell the same token/);
    const {
      pools: infos,
      colour,
      tips,
      total,
    } = check([
      order({ pool: ab }),
      order({ pool: ba, forward: false, tip: 10n }),
      order({ pool: ac }),
    ]);
    // Each tips its pool's least for the token it sells unless it says more.
    assert.deepEqual(tips, [4n, 10n, 4n]);
    assert.equal(total, 3_000n + 18n);
    assert.deepEqual(
      infos.map((p) => p.id),
      [ab, ba, ac],
    );
    assert.equal(colour, infos[0]!.colours.a);
    assert.equal(colour, infos[1]!.colours.b);
  });
});

// ---- With a stand-in indexer serving an in-process exchange, and a wallet that records what it's
// asked: placeOrders saves the tickets once, before anything is proved.

const [TA, TB] = [new Uint8Array(32).fill(1), new Uint8Array(32).fill(2)];
const pair = {
  tokenA: TA,
  tokenB: TB,
  sqrtLow: 65_536n,
  sqrtHigh: 262_144n,
  feeBps: 30n,
  leastA: 1n,
  leastB: 1n,
  leastShares: 1n,
  leastTipA: 2n,
  leastTipB: 3n,
};
// Two pools of one pair, the second the other way round.
async function twoPools() {
  let state = EMPTY;
  const ids: string[] = [];
  for (const t of [pair, { ...pair, tokenA: TB, tokenB: TA }]) {
    const [a, b] = [10_000_000n, 40_000_000n];
    const coins = [wrapped(t.tokenA, a), wrapped(t.tokenB, b)];
    const s = liquidityOf(t, a, b);
    ({ state } = await call(state, "createPool", t, a, b, s, ...coins, new Uint8Array(32), toUser));
    ids.push(toHex(poolId(t)));
  }
  return { state, ids };
}

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});
/** Serves `state` as the exchange's, until the state it returns is changed. */
function serving(state: Parameters<typeof exchangeContract>[0]) {
  const states: Record<string, string> = {
    [EXCHANGE]: toHex(exchangeContract(state).serialize()),
    [WRAPPER]: toHex(wrapperState.serialize()),
  };
  const serve = (next: typeof state) => {
    states[EXCHANGE] = toHex(exchangeContract(next).serialize());
  };
  const params = toHex(L.LedgerParameters.initialParameters().serialize());
  globalThis.fetch = (async (_: unknown, init?: RequestInit) => {
    const { query, variables } = JSON.parse(String(init?.body)) as {
      query: string;
      variables: { a?: string };
    };
    const data = query.includes("contractAction")
      ? { contractAction: { state: states[variables.a!] } }
      : query.includes("ledgerParameters")
        ? { block: { ledgerParameters: params } }
        : { block: { height: 7, zswapEndIndex: 0, timestamp: 0 } };
    return new Response(JSON.stringify({ data }));
  }) as typeof fetch;
  return serve;
}
/** A wallet that records what it's asked, and refuses to prove after running `proving`. */
function recording(proving = () => {}) {
  const seen: string[] = [];
  const connected = {
    getProvingProvider: async () => {
      seen.push("prove");
      proving();
      throw new Error("the stand-in wallet doesn't prove");
    },
    balanceUnsealedTransaction: async () => assert.fail("balanced"),
    submitTransaction: async () => assert.fail("submitted"),
  } as unknown as ConnectedAPI;
  const providers = {
    connected,
    networkId: "undeployed",
    indexer: { http: "http://indexer.invalid", ws: "ws://indexer.invalid" },
    zk: {},
    wallet: { coinPublicKey: toHex(KEY.bytes), encryptionPublicKey: "", address: "" },
  } as unknown as Providers;
  return { providers, seen };
}

describe("placeOrders with a wallet", () => {
  it("saves every ticket in one call before anything is proved, one for each order", async () => {
    const { state, ids } = await twoPools();
    serving(state);
    const { providers, seen } = recording();
    const orders: NewOrder[] = [
      { pool: ids[0]!, forward: true, amountIn: 1_000n, leastOut: 1n, waits: false },
      { pool: ids[1]!, forward: false, amountIn: 2_000n, leastOut: 1n, waits: true, tip: 9n },
    ];
    let saved: Ticket[] = [];
    await assert.rejects(
      placeOrders(providers, EXCHANGE, orders, {
        saveTickets: (tickets) => {
          seen.push("save");
          saved = tickets;
        },
      }),
      (error) => error instanceof SwapError && error.outcome === "failed",
    );
    assert.deepEqual(seen, ["save", "prove"]);
    assert.equal(saved.length, 2);
    assert.deepEqual(
      saved.map((t) => [
        t.pool,
        t.entry.sells,
        t.entry.buys,
        t.entry.amountIn,
        t.entry.tip,
        t.height,
      ]),
      [
        [ids[0], toHex(TA), toHex(TB), "1000", "2", 7],
        [ids[1], toHex(TA), toHex(TB), "2000", "9", 7],
      ],
    );
    assert.notEqual(saved[0]!.seed, saved[1]!.seed);
    assert.notEqual(saved[0]!.secret, saved[1]!.secret);
    for (const t of saved) assert.deepEqual(parseTicket(JSON.stringify(t)), t);
  });

  it("proves nothing when the tickets can't be saved", async () => {
    const { state, ids } = await twoPools();
    serving(state);
    const { providers, seen } = recording();
    const orders: NewOrder[] = [
      { pool: ids[0]!, forward: true, amountIn: 1_000n, leastOut: 1n, waits: false },
    ];
    await assert.rejects(
      placeOrders(providers, EXCHANGE, orders, {
        saveTickets: async () => {
          seen.push("save");
          throw new Error("disk full");
        },
      }),
      (error) =>
        error instanceof SwapError &&
        error.outcome === "failed" &&
        /couldn't be saved, so nothing was sent/.test(error.message),
    );
    assert.deepEqual(seen, ["save"]);
  });
});

// ---- What cancelOrder and requeue name, held to the in-process contract.

describe("cancelling and requeueing an order's entry in any pool", () => {
  const secret = new Uint8Array(32).fill(0x31);
  // Selling A at a price neither pool reaches, so it rests.
  const order: Order = {
    sells: TA,
    buys: TB,
    amountIn: 5_000n,
    tip: 20n,
    leastOut: 10n ** 12n,
    waits: true,
    to: KEY,
    cancelHash: cancelHash(secret),
  };
  const paid = wrapped(TA, order.amountIn + order.tip);
  const settled = async (state: Parameters<typeof call>[0], pool: string, e: OrderEntry<Order>) => {
    const turn = ledgerOf(state).markets.lookup(fromHex(pool)).next;
    const slot = { ...e, part: 0n, amountOut: 0n, tipShare: 0n };
    const done = await call(state, "settle", fromHex(pool), slots(slot), turn + 100n, TIPS_TO);
    // The first turn tips the least, 2, and what rests is renamed.
    const rest =
      e.origin === 0n ? { ...e, tip: e.tip - 2n, origin: originOf(fromHex(pool), turn) } : e;
    return { state: done.state, rest };
  };
  const resting = async () => {
    const { state, ids } = await twoPools();
    const [p, q] = ids as [string, string];
    const queued = (await call(state, "placeOrders", legs({ pool: fromHex(p), order }), paid))
      .state;
    const { state: s, rest } = await settled(queued, p, placed(order));
    return { queued, state: s, p, q, rest };
  };
  const live = (e: OrderEntry<Order>) => ({ left: e.left, tip: e.tip, origin: e.origin });
  const id = (e: OrderEntry<Order>) => entryId(e.order, e.left, e.tip, e.origin);

  it("refunds a resting entry in a pool where it isn't queued, and marks a queued one", async () => {
    const { queued, state, p, q, rest } = await resting();
    const first = placed(order);
    // Queued in P: marked there, whatever pool the ticket names.
    const mark = cancelTarget(ledgerOf(queued), order, [live(first)], q);
    assert.deepEqual([mark.pool, mark.refunds, mark.id], [p, false, id(first)]);
    // Resting: refunded, in the pool it was placed in, with what's left of it and its tip.
    const refund = cancelTarget(ledgerOf(state), order, [live(rest)], p);
    assert.deepEqual([refund.pool, refund.refunds, refund.entry], [p, true, rest]);
    // A copy queued in Q as well as the entry resting: the resting one is refunded.
    const copied = (await call(state, "placeOrders", legs({ pool: fromHex(q), order }), paid))
      .state;
    const both = cancelTarget(ledgerOf(copied), order, [live(first), live(rest)], q);
    assert.deepEqual([both.pool, both.refunds, both.id], [q, true, id(rest)]);
    // The contract refunds it there, left and tip in one coin.
    const { entry } = both;
    const args = [entry.order, entry.left, entry.tip, entry.origin, secret, 3n];
    const refunded = await call(copied, "cancelOrder", fromHex(q), ...args);
    assert.equal(ledgerOf(refunded.state).resting.member(id(rest)), false);
    // Neither: refused.
    const done = (await call(state, "cancelOrder", fromHex(p), ...args)).state;
    assert.throws(
      () => cancelTarget(ledgerOf(done), order, [live(rest)], p),
      /isn't queued or resting/,
    );
    // Queued and cancelled already: refused.
    const marked = (
      await call(
        queued,
        "cancelOrder",
        fromHex(p),
        order,
        order.amountIn,
        order.tip,
        0n,
        secret,
        5n,
      )
    ).state;
    assert.throws(
      () => cancelTarget(ledgerOf(marked), order, [live(first)], p),
      /cancelled already/,
    );
  });

  it("requeues into any pool of its tokens, and refuses what the contract would", async () => {
    const { queued, state, p, q, rest } = await resting();
    const ledger = ledgerOf(state);
    for (const pool of [p, q]) checkRequeue(ledger, rest, pool);
    const refused = (l: typeof ledger, e: OrderEntry<Order>, pool: string, pattern: RegExp) =>
      assert.throws(
        () => checkRequeue(l, e, pool),
        (e) => e instanceof SwapError && pattern.test(e.message),
      );
    refused(ledger, rest, "22".repeat(32), /No pool/);
    refused(ledger, rest, "zz", /64 hex/);
    refused(
      ledger,
      { ...rest, order: { ...order, buys: new Uint8Array(32).fill(3) } },
      p,
      /doesn't trade/,
    );
    refused(ledgerOf(queued), placed(order), p, /queued in that pool already/);
    refused(ledgerOf(queued), placed(order), q, /isn't resting/);
    // Another entry of it than the one that rests.
    refused(ledger, { ...rest, tip: rest.tip - 1n }, q, /isn't resting/);
    // A pool whose least order what's left doesn't meet.
    const strict = { ...pair, leastA: 6_000n, feeBps: 31n };
    const [a, b] = [10_000_000n, 40_000_000n];
    const coins = [wrapped(TA, a), wrapped(TB, b)];
    const withStrict = (
      await call(
        state,
        "createPool",
        strict,
        a,
        b,
        liquidityOf(strict, a, b),
        ...coins,
        new Uint8Array(32),
        toUser,
      )
    ).state;
    refused(ledgerOf(withStrict), rest, toHex(poolId(strict)), /at least 6000/);
    // Cancelled while queued, and resting since: only a refund.
    const marked = (
      await call(
        queued,
        "cancelOrder",
        fromHex(p),
        order,
        order.amountIn,
        order.tip,
        0n,
        secret,
        6n,
      )
    ).state;
    const after = await settled(marked, p, placed(order));
    refused(ledgerOf(after.state), after.rest, q, /cancelled/);
    // What checkRequeue passes, the contract takes, and a later unfilled turn rests the same entry.
    const requeued = (
      await call(state, "requeue", fromHex(q), rest.order, rest.left, rest.tip, rest.origin)
    ).state;
    const again = await settled(requeued, q, rest);
    assert.deepEqual(again.rest, rest);
    assert.ok(ledgerOf(again.state).resting.member(id(rest)));
  });

  it("fails with a code to try again when the entry moves on while the cancel is proved", async () => {
    const { state, ids } = await twoPools();
    const p = ids[0]!;
    const where = { network: "undeployed", exchange: EXCHANGE, pool: p, height: 0 };
    const fields = {
      sells: toHex(order.sells),
      buys: toHex(order.buys),
      amountIn: order.amountIn,
      tip: order.tip,
      leastOut: order.leastOut,
      waits: order.waits,
    };
    const { ticket, entry } = newTicket(where, "order", fields, () => randomBytes());
    if (entry.kind !== "order") throw new Error("unreachable");
    const mine = entry.order;
    const queued = (await call(state, "placeOrders", legs({ pool: fromHex(p), order: mine }), paid))
      .state;
    const { state: rests, rest } = await settled(queued, p, placed(mine));
    const tracker = {
      status: async () => [{ entries: [{ ...live(rest), id: "", state: "resting" }] }],
    } as unknown as Tracker;
    // Refunded by someone else meanwhile.
    const args = [mine, rest.left, rest.tip, rest.origin, fromHex(ticket.secret!), 8n];
    const gone = (await call(rests, "cancelOrder", fromHex(p), ...args)).state;
    for (const [moves, code] of [
      [false, undefined],
      [true, "entry changed"],
    ] as const) {
      const serve = serving(rests);
      const { providers } = recording(() => {
        if (moves) serve(gone);
      });
      await assert.rejects(
        cancelOrder(providers, ticket, { tracker }),
        (error) => error instanceof SwapError && error.outcome === "failed" && error.code === code,
      );
    }
    // Gone before it's built: the same.
    serving(gone);
    await assert.rejects(
      cancelOrder(recording().providers, ticket, { tracker }),
      (error) => error instanceof SwapError && /isn't queued or resting/.test(error.message),
    );
  });
});
