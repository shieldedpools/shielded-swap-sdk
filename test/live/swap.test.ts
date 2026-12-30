// End to end on the local network, through the fake connector: a pool is created, supplied,
// traded on, filled in part over several turns, split over with a second pool, and left, and every
// payout is collected into the ordinary wallet balance. A settler with a book of its own settles,
// knowing only what's on chain, and is paid its tips at its unshielded address. It pays with the
// same wallet: genesis seeds 1 and 3 belong to the contract's network test and to an app's local
// stack, and the dev preset funds no others.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import * as sdk from "../../src/index.ts";
import { Book, settleNext } from "../../src/settle.ts";
import { SwapError } from "../../src/transaction.ts";
import {
  deployLocal,
  fakeConnector,
  fileZkFiles,
  genesisSeed,
  type Local,
  localNetwork,
  mintToken,
  openWallet,
  shieldedBalance,
  shieldFor,
  syncedState,
  type Wallet,
} from "../../testkit/index.ts";

const started = Date.now();
const log = (message: string) =>
  console.log(`[${((Date.now() - started) / 1000).toFixed(0)}s] ${message}`);

let user: Wallet;
let local: Local;
let providers: sdk.Providers;
let settler: sdk.Providers;
let book: Book;
let pool: sdk.PoolInfo;
const saved = new Map<string, sdk.Ticket>();
const save = async (ticket: sdk.Ticket) =>
  void saved.set(ticket.id, JSON.parse(JSON.stringify(ticket)));
const saveAll = async (tickets: sdk.Ticket[]) => {
  for (const ticket of tickets) await save(ticket);
};
// Places one order in `pool`, and returns its ticket.
const placeOne = async (order: Omit<sdk.NewOrder, "pool">, at = pool.id) =>
  (
    await sdk.placeOrders(providers, local.exchange, [{ pool: at, ...order }], {
      saveTickets: saveAll,
    })
  ).tickets[0]!;

// Waits for the wallet's balance of `colour` to move by `delta` from `from`.
async function balanceMoves(colour: string, from: bigint, delta: bigint) {
  for (let i = 0; i < 120; i++) {
    const now = await shieldedBalance(user, colour);
    if (now === from + delta) return;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  assert.equal(await shieldedBalance(user, colour), from + delta, `balance of ${colour}`);
}

// The settler's unshielded balance of a raw token, where its tips go.
const unshieldedBalance = async (raw: string) =>
  (await syncedState(user)).unshielded.balances[raw] ?? 0n;
// Waits for the settler's unshielded balance of `raw` to move by `delta` from `from`.
async function tipsArrive(raw: string, from: bigint, delta: bigint) {
  for (let i = 0; i < 120; i++) {
    if ((await unshieldedBalance(raw)) === from + delta) return;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  assert.equal(await unshieldedBalance(raw), from + delta, `tips of ${raw}`);
}

const status = async (ticket: sdk.Ticket) =>
  (await sdk.ticketStatus(providers, local.exchange, [ticket]))[0]!;
const settleAll = async (at = pool.id) => {
  for (;;) {
    const { plan } = await settleNext(settler, book, at);
    if (plan.kind === "idle") return;
    log(`settled: ${plan.kind}`);
  }
};
// Collects tickets' coins in one call, and checks they arrive in the wallet.
async function collectInto(...tickets: sdk.Ticket[]) {
  const before = new Map<string, bigint>();
  for (const ticket of tickets) {
    const { ready } = await status(ticket);
    assert.ok(ready.length > 0, "coins to collect");
    for (const coin of ready) before.set(coin.colour, await shieldedBalance(user, coin.colour));
  }
  const { coins } = await sdk.collect(providers, local.exchange, tickets);
  for (const [colour, from] of before) {
    const sum = coins.filter((c) => c.colour === colour).reduce((s, c) => s + c.value, 0n);
    await balanceMoves(colour, from, sum);
  }
  for (const ticket of tickets) assert.equal((await status(ticket)).state, "collected");
  return coins;
}

before(async () => {
  user = await openWallet(localNetwork, genesisSeed(2));
  local = await deployLocal(user);
  log(`deployed: exchange ${local.exchange}, wrapper ${local.wrapper}`);
  await mintToken(user, local, 1_000_000_000n);
  await shieldFor(user, local, local.NIGHT, 50_000_000n);
  await shieldFor(user, local, local.TOKEN, 200_000_000n);
  log("user holds wrapped NIGHT and TOKEN");
  providers = await sdk.connectorProviders(fakeConnector(user), fileZkFiles);
  settler = providers;
  book = new Book(local.exchange);
});

after(async () => {
  await user?.facade.stop();
});

describe("a pool's life on the local network", () => {
  it("creates a pool, whose shares reach the creator's wallet", async () => {
    const range = sdk.rangeBetween({ num: 1n, den: 1n }, { num: 16n, den: 1n });
    const created = await sdk.createPool(providers, local.exchange, {
      tokenA: local.NIGHT,
      tokenB: local.TOKEN,
      ...range,
      feeBps: 30n,
      leastShares: 1_000n,
      leastTipA: 100n,
      leastTipB: 400n,
      amountA: 10_000_000n,
      amountB: 40_000_000n,
    });
    pool = await sdk.readPool(providers, local.exchange, created.pool);
    assert.equal(await shieldedBalance(user, pool.colours.shares), created.shares);
    assert.deepEqual([pool.terms.leastTipA, pool.terms.leastTipB], [100n, 400n]);
    assert.equal((await sdk.listPools(providers, local.exchange)).length, 1);
    log(`pool ${pool.id}: ${created.shares} shares, price ${pool.price.num}/${pool.price.den}`);
  });

  it("adds liquidity, settled by someone else, who is tipped, and collects the shares", async () => {
    const quote = sdk.quoteDeposit(pool.terms, pool.reserves, "a", 1_000_000n);
    // One side's least is all a deposit tips: here A's, worth no more than B's at this price.
    assert.deepEqual([quote.tipA, quote.tipB], [100n, 0n]);
    const tipsFrom = await unshieldedBalance(local.NIGHT);
    const { ticket } = await sdk.addLiquidity(providers, local.exchange, pool.id, quote, {
      saveTicket: save,
    });
    assert.deepEqual(saved.get(ticket.id), ticket);
    assert.equal((await status(ticket)).state, "queued");
    await settleAll();
    const done = await status(ticket);
    assert.equal(done.state, "deposited");
    assert.equal(done.ready.find((c) => c.token === "shares")?.value, quote.shares);
    await tipsArrive(local.NIGHT, tipsFrom, quote.tipA);
    await collectInto(ticket);
  });

  it("swaps, from placing the order to the coins in the wallet", async () => {
    pool = await sdk.readPool(providers, local.exchange, pool.id);
    const quote = sdk.quoteSwap(pool.terms, pool.reserves, true, 100_000n, 50n);
    assert.ok(quote.fills);
    assert.deepEqual([quote.tip, quote.cost], [100n, 100_100n]);
    const t0 = Date.now();
    const order = { forward: true, amountIn: 100_000n, leastOut: quote.leastOut, waits: false };
    const paidFrom = await shieldedBalance(user, pool.colours.a);
    const ticket = await placeOne(order);
    await balanceMoves(pool.colours.a, paidFrom, -quote.cost);
    const placed = Date.now();
    const queued = await status(ticket);
    assert.equal(queued.state, "queued");
    assert.equal(queued.place, 0);
    await settleAll();
    const settledAt = Date.now();
    const filled = await status(ticket);
    assert.equal(filled.state, "filled");
    assert.equal(filled.ready[0]!.value, quote.amountOut);
    assert.equal(filled.ready[0]!.colour, pool.colours.b);
    await collectInto(ticket);
    const t3 = Date.now();
    log(
      `swap timings: placed ${(placed - t0) / 1000}s, settled ${(settledAt - placed) / 1000}s, ` +
        `collected ${(t3 - settledAt) / 1000}s, total ${(t3 - t0) / 1000}s`,
    );
  });

  it("rests a limit order that can't fill, cancels it and collects the refund", async () => {
    pool = await sdk.readPool(providers, local.exchange, pool.id);
    const limit = sdk.limitOrder(pool.terms, pool.reserves, true, 50_000n, { num: 100n, den: 1n });
    assert.equal(limit.fillsNow, false);
    // Tipping more than the least: the first turn tips the least, and the rest comes back.
    const order = {
      forward: true,
      amountIn: 50_000n,
      leastOut: limit.leastOut,
      waits: true,
      tip: 300n,
    };
    const ticket = await placeOne(order);
    await settleAll();
    const resting = await status(ticket);
    assert.equal(resting.state, "waiting");
    assert.deepEqual(
      resting.entries!.map((e) => [e.state, e.left, e.tip]),
      [["resting", 50_000n, 200n]],
    );
    const { refunds } = await sdk.cancelOrder(providers, ticket);
    assert.equal(refunds, true);
    const cancelled = await status(ticket);
    assert.equal(cancelled.state, "cancelled");
    assert.deepEqual(
      cancelled.ready.map((c) => [c.colour, c.value]),
      [[pool.colours.a, 50_200n]],
    );
    await collectInto(ticket);
  });

  it("refunds an order that can't fill and doesn't wait", async () => {
    pool = await sdk.readPool(providers, local.exchange, pool.id);
    const quote = sdk.quoteSwap(pool.terms, pool.reserves, false, 80_000n);
    const order = {
      forward: false,
      amountIn: 80_000n,
      leastOut: quote.amountOut * 2n,
      waits: false,
    };
    const ticket = await placeOne(order);
    const tipsFrom = await unshieldedBalance(local.TOKEN);
    await settleAll();
    const refunded = await status(ticket);
    assert.equal(refunded.state, "refunded");
    // It tips all of its tip, as it leaves for good.
    await tipsArrive(local.TOKEN, tipsFrom, 400n);
    assert.deepEqual(
      refunded.ready.map((c) => [c.colour, c.value]),
      [[pool.colours.b, 80_000n]],
    );
    await collectInto(ticket);
  });

  it("removes liquidity and collects both tokens", async () => {
    pool = await sdk.readPool(providers, local.exchange, pool.id);
    const shares = 2_000_000n;
    const quote = sdk.quoteWithdrawal(pool.terms, pool.reserves, shares);
    // Both sides' least, out of what each pays.
    assert.deepEqual([quote.tipA, quote.tipB, quote.ok], [100n, 400n, true]);
    const { ticket } = await sdk.removeLiquidity(providers, local.exchange, pool.id, shares, {
      saveTicket: save,
    });
    await settleAll();
    const withdrawn = await status(ticket);
    assert.equal(withdrawn.state, "withdrawn");
    assert.deepEqual(
      withdrawn.ready.map((c) => [c.token, c.value]).sort(),
      [
        ["a", quote.toA],
        ["b", quote.toB],
      ].sort(),
    );
    await collectInto(ticket);
  });

  it("fills an order in part over two turns, tipping as it goes, and cancels the rest", async () => {
    pool = await sdk.readPool(providers, local.exchange, pool.id);
    // A limit a little below the price now, but above what the pool pays for all of it.
    const amountIn = 2_000_000n;
    const spot = sdk.spotPrice(pool.terms, pool.reserves);
    let limit: ReturnType<typeof sdk.limitOrder> | undefined;
    for (let k = 1n; k <= 200n && limit === undefined; k++) {
      const tried = sdk.limitOrder(pool.terms, pool.reserves, true, amountIn, {
        num: spot.num * (1_000n - k),
        den: spot.den * 1_000n,
      });
      if (tried.partNow > 0n && tried.partNow < amountIn) limit = tried;
    }
    assert.ok(limit, "a limit that fills in part");
    const order = { forward: true, amountIn, leastOut: limit.leastOut, waits: true, tip: 1_000n };
    const ticket = await placeOne(order);
    const tipsFrom = await unshieldedBalance(local.NIGHT);
    await settleAll();
    let now = await status(ticket);
    assert.equal(now.state, "waiting");
    assert.equal(now.progress!.sold, limit.partNow);
    assert.equal(now.progress!.turns, 1);
    assert.equal(now.coins.length, 1);
    assert.equal(now.progress!.tipped + now.progress!.tipLeft, 1_000n);
    await tipsArrive(local.NIGHT, tipsFrom, now.progress!.tipped);
    log(`filled ${limit.partNow} of ${amountIn}, tipped ${now.progress!.tipped}`);

    // Selling TOKEN raises NIGHT's price; then what's left goes back in the queue, and fills more.
    const push = await placeOne({
      forward: false,
      amountIn: 8_000_000n,
      leastOut: 1n,
      waits: false,
    });
    await settleAll();
    await collectInto(push);
    await sdk.requeue(providers, ticket, pool.id);
    assert.equal((await status(ticket)).state, "queued");
    await settleAll();
    now = await status(ticket);
    assert.equal(now.progress!.turns, 2);
    assert.equal(now.coins.length, 2, "a coin for each turn that filled some of it");
    assert.ok(now.progress!.sold > limit.partNow, "the second turn filled more");
    await tipsArrive(local.NIGHT, tipsFrom, now.progress!.tipped);
    if (now.state === "waiting") {
      // Cancelled with some left: that and the rest of its tip come back in one coin.
      const [rest] = now.entries!;
      await sdk.cancelOrder(providers, ticket);
      now = await status(ticket);
      assert.equal(now.state, "cancelled");
      assert.equal(now.coins.at(-1)!.value, rest!.left + rest!.tip);
      assert.equal(now.progress!.sold + rest!.left, amountIn);
    } else {
      assert.equal(now.state, "filled");
      assert.equal(now.progress!.tipped, 1_000n);
    }
    await collectInto(ticket);
  });

  it("splits a swap over two pools, settled in each, and collects both with one call", async () => {
    // A second pool of the pair, the other way round and a little dearer, beside the first.
    const range = sdk.rangeBetween({ num: 1n, den: 16n }, { num: 1n, den: 1n });
    const created = await sdk.createPool(providers, local.exchange, {
      tokenA: local.TOKEN,
      tokenB: local.NIGHT,
      ...range,
      feeBps: 31n,
      amountA: 40_000_000n,
      amountB: 10_000_000n,
    });
    const pools = await sdk.listPools(providers, local.exchange);
    assert.equal(pools.length, 2);
    const route = sdk.bestRoute(pools, local.NIGHT, local.TOKEN, 3_000_000n, { minGainBps: 0n });
    assert.ok(route.fills);
    assert.equal(route.legs.length, 2, "a trade this big is split");
    assert.deepEqual(new Set(route.legs.map((l) => l.pool)), new Set([pool.id, created.pool]));
    const orders = route.legs.map((l) => ({
      pool: l.pool,
      forward: l.forward,
      amountIn: l.amountIn,
      leastOut: l.quote.leastOut,
      waits: false,
    }));
    let savedTogether: sdk.Ticket[] = [];
    const before = await shieldedBalance(user, pool.colours.a);
    const { tickets } = await sdk.placeOrders(providers, local.exchange, orders, {
      saveTickets: async (all) => {
        savedTogether = all;
        await saveAll(all);
      },
    });
    assert.equal(tickets.length, 2);
    assert.deepEqual(savedTogether, tickets);
    assert.deepEqual(
      tickets.map((t) => t.pool),
      orders.map((o) => o.pool),
    );
    assert.equal(route.cost, 3_000_000n + route.tip);
    await balanceMoves(pool.colours.a, before, -route.cost);
    for (const ticket of tickets) assert.equal((await status(ticket)).state, "queued");
    for (const leg of route.legs) await settleAll(leg.pool);
    for (const [i, ticket] of tickets.entries()) {
      const filled = await status(ticket);
      assert.equal(filled.state, "filled");
      assert.equal(filled.ready[0]!.value, route.legs[i]!.quote.amountOut);
    }
    const coins = await collectInto(...tickets);
    assert.equal(
      coins.reduce((s, c) => s + c.value, 0n),
      route.amountOut,
    );
  });

  it("queues an order resting in one pool in another, which fills it", async () => {
    // Move the first pool's price, so that the second pays more for NIGHT.
    pool = await sdk.readPool(providers, local.exchange, pool.id);
    const push = sdk.quoteSwap(pool.terms, pool.reserves, true, 1_000_000n, 50n);
    const pushed = await placeOne({
      forward: true,
      amountIn: 1_000_000n,
      leastOut: 1n,
      waits: false,
    });
    await settleAll();
    assert.equal((await status(pushed)).state, "filled");
    await collectInto(pushed);
    log(`moved pool ${pool.id.slice(0, 8)}: ${push.amountOut} TOKEN for 1000000 NIGHT`);
    pool = await sdk.readPool(providers, local.exchange, pool.id);
    const other = (await sdk.listPools(providers, local.exchange)).find((p) => p.id !== pool.id)!;
    const amountIn = 50_000n;
    const here = sdk.quoteSwap(pool.terms, pool.reserves, true, amountIn).amountOut;
    const there = sdk.quoteSwap(other.terms, other.reserves, false, amountIn).amountOut;
    assert.ok(there > here, `the second pool pays ${there}, the first ${here}`);
    const leastOut = (here + there) / 2n;
    const ticket = await placeOne({ forward: true, amountIn, leastOut, waits: true });
    await settleAll();
    const resting = await status(ticket);
    assert.equal(resting.state, "waiting");
    assert.equal(resting.pool, pool.id);
    await assert.rejects(sdk.requeue(providers, ticket, "00".repeat(32)), /No pool/);
    await sdk.requeue(providers, ticket, other.id);
    const queued = await status(ticket);
    assert.equal(queued.state, "queued");
    assert.equal(queued.pool, other.id);
    assert.equal(queued.place, 0);
    await settleAll(other.id);
    const filled = await status(ticket);
    assert.equal(filled.state, "filled");
    assert.equal(filled.pool, other.id);
    assert.ok(filled.ready[0]!.value >= leastOut);
    assert.equal(filled.ready[0]!.colour, pool.colours.b);
    await collectInto(ticket);
  });

  it("refuses orders in one call that sell different tokens", async () => {
    const pools = await sdk.listPools(providers, local.exchange);
    const orders = pools.map((p) => ({
      pool: p.id,
      forward: true,
      amountIn: 10_000n,
      leastOut: 1n,
      waits: false,
    }));
    await assert.rejects(
      sdk.placeOrders(providers, local.exchange, orders, { saveTickets: saveAll }),
      /sell the same token/,
    );
  });

  it("sends nothing when the ticket can't be saved", async () => {
    pool = await sdk.readPool(providers, local.exchange, pool.id);
    const before = await shieldedBalance(user, pool.colours.a);
    const order = { forward: true, amountIn: 10_000n, leastOut: 1n, waits: false };
    const failing = async () => {
      throw new Error("disk full");
    };
    await assert.rejects(
      sdk.placeOrders(providers, local.exchange, [{ pool: pool.id, ...order }], {
        saveTickets: failing,
      }),
      (error) => {
        assert.ok(error instanceof SwapError);
        assert.equal(error.outcome, "failed");
        return true;
      },
    );
    assert.equal((await sdk.readPool(providers, local.exchange, pool.id)).queueLength, 0);
    assert.equal(await shieldedBalance(user, pool.colours.a), before);
  });

  it("rebuilds the settler's book from the chain alone", async () => {
    const fresh = new Book(local.exchange);
    const { plan } = await settleNext(settler, fresh, pool.id);
    assert.equal(plan.kind, "idle");
    assert.equal(fresh.size, book.size);
  });
});
