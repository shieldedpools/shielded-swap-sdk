import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { toHex } from "../../src/hex.ts";
import {
  liquidityOf,
  type Price,
  type Reserves,
  rangeBetween,
  settleOrder,
  spotPrice,
  type Terms,
} from "../../src/math.ts";
import { bytes, Chain } from "../support/statsChain.ts";
import { pairPrice } from "../../src/history/pairPrice.ts";
import {
  type ChainBlock,
  DAY,
  feeGrowth,
  HOUR,
  pairKey,
  pairTotals,
  type PoolStatsResult,
  PRICE_POINTS,
  PoolStats,
  TVL_BUCKET,
  TVL_POINTS,
  WEEK,
  YEAR,
} from "../../src/history/poolStats.ts";

const NIGHT = bytes(0);
const USD = bytes(0xac);
const OTHER = bytes(0x3e);
const MAIN = "01".repeat(32);
const REVERSED = "02".repeat(32);
const BTC = bytes(0xb7);
const BTC_POOL = "05".repeat(32);
const T0 = 1_800_000_000_000;
// sUSD is the quote token, and sNIGHT and sBTC are valued at their pairs' prices with it.
const VALUATION = { quote: toHex(USD), tokens: new Set([toHex(NIGHT), toHex(BTC)]) };

// The local stack's pool: 0.01 to 0.16 sUSD per sNIGHT, both with 6 decimals.
const termsOf = (
  fee: bigint,
  tokenA = NIGHT,
  tokenB = USD,
  range = rangeBetween({ num: 1n, den: 100n }, { num: 16n, den: 100n }),
): Terms => ({
  tokenA,
  tokenB,
  ...range,
  feeBps: fee,
  leastA: 1n,
  leastB: 1n,
  leastShares: 1n,
  leastTipA: 0n,
  leastTipB: 0n,
});
// An order of a pool's terms, selling its tokenA when `forward`, for any price.
const sale = (terms: Terms, forward: boolean, amountIn: bigint) => ({
  sells: forward ? terms.tokenA : terms.tokenB,
  buys: forward ? terms.tokenB : terms.tokenA,
  amountIn,
  tip: 0n,
  leastOut: 1n,
  waits: false,
});
// The same range, in sNIGHT per sUSD.
const REVERSED_RANGE = rangeBetween({ num: 100n, den: 16n }, { num: 100n, den: 1n });

// A chain whose first block has the main pool: 0.04 sUSD per sNIGHT, 5,000 sUSD and 125,000 sNIGHT.
function started(fee = 30n) {
  const chain = new Chain();
  const stats = new PoolStats(VALUATION);
  chain.create(MAIN, termsOf(fee), 125_000_000_000n, 5_000_000_000n);
  stats.add(chain.block(T0));
  return { chain, stats };
}

const NIGHT_1K = 1_000_000_000n;
const samePrice = (x: Price, y: Price) => x.num * y.den === y.num * x.den;
const USD_40 = 40_000_000n;

describe("volume", () => {
  it("counts both sides of opposite trades settled together, not the net change", () => {
    const { chain, stats } = started();
    const before = chain.pools.get(MAIN)!.held;
    chain.order(MAIN, true, NIGHT_1K);
    chain.order(MAIN, false, USD_40);
    chain.order(MAIN, true, NIGHT_1K / 2n);
    stats.add(chain.block(T0 + 6_000));
    const paid = chain.settle(MAIN);
    stats.add(chain.block(T0 + 12_000));
    const after = chain.pools.get(MAIN)!.held;
    const volume = stats.stats(MAIN, T0 + HOUR)!.volume!;
    assert.equal(volume.amount, paid[0]! + USD_40 + paid[2]!);
    assert.ok(volume.complete);
    const net = after.b > before.b ? after.b - before.b : before.b - after.b;
    assert.ok(volume.amount > 5n * net);
    assert.deepEqual(stats.replays, { matched: 1, failed: 0 });
  });

  it("doesn't count an order that isn't filled, until it's queued again and fills", () => {
    const { chain, stats } = started();
    chain.order(MAIN, true, NIGHT_1K, { leastOut: 10n ** 12n });
    const waiting = chain.order(MAIN, true, NIGHT_1K, { leastOut: 40_500_000n, waits: true });
    stats.add(chain.block(T0 + 6_000));
    assert.deepEqual(chain.settle(MAIN), [0n, 0n]);
    stats.add(chain.block(T0 + 12_000));
    assert.equal(stats.stats(MAIN, T0 + HOUR)!.volume!.amount, 0n);
    // The price rises, and the resting order fills when it's queued again.
    chain.order(MAIN, false, 400_000_000n);
    stats.add(chain.block(T0 + 18_000));
    const [bought] = chain.settle(MAIN);
    chain.requeue(MAIN, waiting);
    stats.add(chain.block(T0 + 24_000));
    const [filled] = chain.settle(MAIN);
    assert.ok(filled! >= 40_500_000n);
    stats.add(chain.block(T0 + 30_000));
    const volume = stats.stats(MAIN, T0 + HOUR)!.volume!;
    assert.equal(volume.amount, 400_000_000n + filled!);
    assert.ok(volume.complete && bought! > 0n);
    assert.equal(stats.replays.failed, 0);
  });

  it("counts an order placed in one pool, that rests and fills in another, as the other's", () => {
    for (const sameBlock of [false, true]) {
      const { chain, stats } = started();
      chain.create(
        REVERSED,
        termsOf(5n, USD, NIGHT, REVERSED_RANGE),
        5_000_000_000n,
        125_000_000_000n,
      );
      stats.add(chain.block(T0 + 6_000));
      // Selling sNIGHT in the main pool, for more than it pays now.
      const waiting = chain.order(MAIN, true, NIGHT_1K, { leastOut: 40_500_000n, waits: true });
      stats.add(chain.block(T0 + 12_000));
      assert.deepEqual(chain.settle(MAIN), [0n]);
      stats.add(chain.block(T0 + 18_000));
      assert.ok(chain.restingOf(waiting) !== undefined);
      // sNIGHT gets dearer in the other pool, where sUSD is tokenA, and the order is queued there.
      chain.order(REVERSED, true, 400_000_000n);
      stats.add(chain.block(T0 + 24_000));
      chain.settle(REVERSED);
      chain.requeue(REVERSED, waiting);
      if (!sameBlock) stats.add(chain.block(T0 + 30_000));
      const [filled] = chain.settle(REVERSED);
      assert.ok(filled! >= 40_500_000n);
      stats.add(chain.block(T0 + 36_000));

      assert.equal(stats.replays.failed, 0, `same block: ${sameBlock}`);
      assert.deepEqual(stats.tradeHistory(MAIN)!.trades, []);
      assert.equal(stats.stats(MAIN, T0 + HOUR)!.volume!.amount, 0n);
      const trade = stats.tradeHistory(REVERSED)!.trades.at(-1)!;
      // The ticket's id, and the other pool's terms: it sold that pool's tokenB.
      assert.equal(trade.id, waiting);
      assert.equal(trade.forward, false);
      assert.deepEqual([trade.a, trade.b], [filled, NIGHT_1K]);
      assert.equal(stats.stats(REVERSED, T0 + HOUR)!.volume!.amount, 400_000_000n + filled!);
      // Its fee is the other pool's: 0.05% of what it sold, valued at the main pool's price.
      const fee = (NIGHT_1K * 5n + 9_999n) / 10_000n;
      assert.ok(stats.lifetime([REVERSED])!.fees > (fee * 4n) / 100n);
    }
  });

  it("follows copies of one order apart, each a trade of the one ticket where it filled", () => {
    const { chain, stats } = started();
    chain.create(
      REVERSED,
      termsOf(5n, USD, NIGHT, REVERSED_RANGE),
      5_000_000_000n,
      125_000_000_000n,
    );
    stats.add(chain.block(T0 + 6_000));
    const waiting = chain.order(MAIN, true, NIGHT_1K, { leastOut: 40_500_000n, waits: true });
    stats.add(chain.block(T0 + 12_000));
    chain.settle(MAIN);
    // A copy, placed in the other pool once it pays more, fills there while the first rests.
    chain.order(REVERSED, true, 400_000_000n);
    chain.copy(REVERSED, waiting);
    stats.add(chain.block(T0 + 18_000));
    const [, copyFilled] = chain.settle(REVERSED);
    assert.ok(copyFilled! > 0n && chain.restingOf(waiting) !== undefined);
    stats.add(chain.block(T0 + 24_000));
    // The one resting is queued again in its own pool, after the price rises there too.
    chain.order(MAIN, false, 400_000_000n);
    chain.requeue(MAIN, waiting);
    stats.add(chain.block(T0 + 30_000));
    const [, filled] = chain.settle(MAIN);
    assert.ok(filled! > 0n);
    stats.add(chain.block(T0 + 36_000));
    assert.equal(stats.replays.failed, 0);
    assert.equal(stats.tradeHistory(MAIN)!.trades.at(-1)!.id, waiting);
    assert.equal(stats.tradeHistory(REVERSED)!.trades.at(-1)!.id, waiting);
  });

  it("counts a reversed pool's trades by token, not by side", () => {
    const { chain, stats } = started();
    // The same reserves, with sUSD as tokenA.
    chain.create(
      REVERSED,
      termsOf(30n, USD, NIGHT, REVERSED_RANGE),
      5_000_000_000n,
      125_000_000_000n,
    );
    stats.add(chain.block(T0 + 6_000));
    for (const [pool, sellsUsd] of [
      [MAIN, false],
      [REVERSED, true],
    ] as const) {
      chain.order(pool, sellsUsd, USD_40);
      chain.order(pool, sellsUsd, 2n * USD_40);
    }
    stats.add(chain.block(T0 + 12_000));
    chain.settle(MAIN);
    chain.settle(REVERSED);
    stats.add(chain.block(T0 + 18_000));
    const main = stats.stats(MAIN, T0 + HOUR)!;
    const reversed = stats.stats(REVERSED, T0 + HOUR)!;
    assert.equal(main.volume!.amount, 3n * USD_40);
    assert.deepEqual(reversed.volume, main.volume);
    // sUSD paid out, on whichever side it is.
    chain.order(REVERSED, false, NIGHT_1K);
    stats.add(chain.block(T0 + 24_000));
    const [out] = chain.settle(REVERSED);
    stats.add(chain.block(T0 + 30_000));
    assert.equal(stats.stats(REVERSED, T0 + HOUR)!.volume!.amount, 3n * USD_40 + out!);
  });

  it("counts a fill for 24 hours and not a moment more", () => {
    const { chain, stats } = started();
    chain.order(MAIN, false, USD_40);
    stats.add(chain.block(T0 + 6_000));
    chain.settle(MAIN);
    const filled = T0 + 12_000;
    stats.add(chain.block(filled));
    assert.equal(stats.stats(MAIN, filled)!.volume!.amount, USD_40);
    assert.equal(stats.stats(MAIN, filled + DAY - 1)!.volume!.amount, USD_40);
    assert.equal(stats.stats(MAIN, filled + DAY)!.volume!.amount, 0n);
    // And once a later block has passed the edge, the fill is dropped.
    stats.add(chain.block(filled + DAY + 1));
    assert.equal(stats.stats(MAIN, filled + DAY - 1)!.volume!.amount, 0n);
  });

  it("is incomplete for a block whose replay doesn't match, until a day has passed", () => {
    const { chain, stats } = started();
    chain.order(MAIN, false, USD_40);
    stats.add(chain.block(T0 + 6_000));
    chain.settle(MAIN);
    const block = chain.block(T0 + 12_000);
    const p = block.pools.get(MAIN)!;
    stats.add({
      ...block,
      pools: new Map([[MAIN, { ...p, held: { ...p.held, b: p.held.b + 1n } }]]),
    });
    assert.deepEqual(stats.stats(MAIN, T0 + HOUR)!.volume, { amount: 0n, complete: false });
    assert.equal(stats.replays.failed, 1);
    assert.equal(stats.stats(MAIN, T0 + 12_000 + DAY)!.volume!.complete, true);
    // Its fees still count, as its shares didn't change.
    const y = stats.stats(MAIN, T0 + DAY)!.yield;
    assert.ok(y.kind === "annual" && y.rate > 0 && y.complete);
  });

  it("is incomplete when an entry settled isn't known", () => {
    const { chain, stats } = started();
    chain.order(MAIN, false, USD_40);
    const block = chain.block(T0 + 6_000);
    stats.add({ ...block, joined: [] });
    chain.settle(MAIN);
    stats.add(chain.block(T0 + 12_000));
    assert.deepEqual(stats.stats(MAIN, T0 + HOUR)!.volume, { amount: 0n, complete: false });
  });

  it("is incomplete for a pool seen less than a day", () => {
    const chain = new Chain();
    chain.create(MAIN, termsOf(30n), 125_000_000_000n, 5_000_000_000n);
    const stats = new PoolStats(VALUATION);
    stats.begin(chain.block(T0));
    assert.equal(stats.stats(MAIN, T0 + HOUR)!.volume!.complete, false);
    assert.equal(stats.stats(MAIN, T0 + DAY)!.volume!.complete, true);
  });
});

describe("orders filled in part", () => {
  // Selling 400 sUSD at the price 200 sUSD gets now: about the first half fills.
  const limitAtHalf = (chain: Chain, pool = MAIN) => {
    const p = chain.pools.get(pool)!;
    const forward = toHex(p.terms.tokenA) === toHex(USD);
    const half = settleOrder(p.terms, p.held, sale(p.terms, forward, 200_000_000n)).amountOut;
    return chain.order(pool, forward, 400_000_000n, {
      leastOut: 2n * half,
      waits: true,
      tip: 1_000n,
    });
  };

  it("counts each part as a trade of its size at its turn, by the part's volume and fee", () => {
    const { chain, stats } = started();
    const ticket = limitAtHalf(chain);
    stats.add(chain.block(T0 + 6_000));
    chain.settle(MAIN);
    const [first] = chain.turns;
    assert.ok(first!.part > 0n && first!.part < 400_000_000n && first!.rests !== undefined);
    stats.add(chain.block(T0 + 12_000));
    // sNIGHT gets cheaper, a little and then a lot, and the rest fills when it's queued again
    // after each: in part, then whole.
    const parts = [first!.part];
    const outs = [first!.amountOut];
    let t = T0 + 12_000;
    for (const night of [4n * NIGHT_1K, 20n * NIGHT_1K]) {
      chain.order(MAIN, true, night);
      stats.add(chain.block((t += 6_000)));
      chain.settle(MAIN);
      chain.requeue(MAIN, ticket);
      stats.add(chain.block((t += 6_000)));
      chain.settle(MAIN);
      const [turn] = chain.turns;
      parts.push(turn!.part);
      outs.push(turn!.amountOut);
      stats.add(chain.block((t += 6_000)));
    }
    assert.ok(parts.every((part) => part > 0n));
    assert.equal(
      parts.reduce((sum, part) => sum + part, 0n),
      400_000_000n,
    );
    assert.equal(chain.restingOf(ticket), undefined);
    assert.equal(stats.replays.failed, 0);

    const mine = stats.tradeHistory(MAIN)!.trades.filter((t) => t.id === ticket);
    assert.deepEqual(
      mine.map((t) => [t.forward, t.amountIn, t.amountOut, t.b, t.a]),
      parts.map((part, i) => [false, part, outs[i], part, outs[i]]),
    );
    // The day's volume is in sUSD: what each part paid in, and the sNIGHT sales' sUSD out.
    const others = stats.tradeHistory(MAIN)!.trades.filter((t) => t.id !== ticket);
    const volume = stats.stats(MAIN, T0 + HOUR)!.volume!;
    assert.equal(volume.amount, 400_000_000n + others.reduce((sum, t) => sum + t.b, 0n));
    assert.ok(volume.complete);
    // Each part pays the pool's fee on itself alone, in sUSD; each sNIGHT sale's is valued at the
    // price its block left, as it's alone in its block.
    const fee = (amount: bigint) => (amount * 30n + 9_999n) / 10_000n;
    const partFees = parts.reduce((sum, part) => sum + fee(part), 0n);
    const othersFees = others.reduce((sum, t) => sum + (fee(t.a) * t.after.num) / t.after.den, 0n);
    assert.equal(stats.dayFees([MAIN], T0 + HOUR)!.amount, partFees + othersFees);
    assert.equal(stats.lifetime([MAIN])!.trades, parts.length + others.length);
  });

  it("counts a part in one pool and the rest in another, either way round", () => {
    for (const [placedIn, filledIn] of [
      [MAIN, REVERSED],
      [REVERSED, MAIN],
    ] as const) {
      const { chain, stats } = started();
      chain.create(
        REVERSED,
        termsOf(5n, USD, NIGHT, REVERSED_RANGE),
        5_000_000_000n,
        125_000_000_000n,
      );
      stats.add(chain.block(T0 + 6_000));
      const ticket = limitAtHalf(chain, placedIn);
      stats.add(chain.block(T0 + 12_000));
      chain.settle(placedIn);
      const [part] = chain.turns;
      assert.ok(part!.part > 0n && part!.rests !== undefined);
      stats.add(chain.block(T0 + 18_000));
      // sNIGHT gets cheaper in the other pool, which then fills the rest, in the same block.
      const nightIsA = filledIn === MAIN;
      chain.order(filledIn, nightIsA, 2_000n * NIGHT_1K);
      stats.add(chain.block(T0 + 24_000));
      chain.settle(filledIn);
      chain.requeue(filledIn, ticket);
      chain.settle(filledIn);
      const [rest] = chain.turns;
      assert.equal(chain.restingOf(ticket), undefined);
      stats.add(chain.block(T0 + 30_000));

      const at = `placed in ${placedIn.slice(0, 2)}`;
      assert.equal(stats.replays.failed, 0, at);
      const trade = (pool: string) =>
        stats.tradeHistory(pool)!.trades.filter((t) => t.id === ticket);
      const [here, there] = [trade(placedIn), trade(filledIn)];
      assert.deepEqual(
        here.map((t) => t.amountIn),
        [part!.part],
        at,
      );
      assert.deepEqual(
        there.map((t) => t.amountIn),
        [rest!.part],
        at,
      );
      assert.equal(part!.part + rest!.part, 400_000_000n, at);
      // It sold sUSD: the main pool's tokenB, and the other's tokenA.
      assert.equal(here[0]!.forward, placedIn === REVERSED, at);
      assert.equal(there[0]!.forward, filledIn === REVERSED, at);
    }
  });

  it("doesn't take a rest a settlement publishes unless it's what the turn left", () => {
    const { chain, stats } = started();
    const ticket = limitAtHalf(chain);
    stats.add(chain.block(T0 + 6_000));
    chain.settle(MAIN);
    const resting = chain.restingOf(ticket)!;
    // Anyone may send odd data: here, more left than the turn left, under the id it did rest as.
    chain.tamper((rest) => ({ ...rest, left: rest.left + 1n }));
    stats.add(chain.block(T0 + 12_000));
    assert.deepEqual([...stats.missing()], [resting]);
    // So when it's queued again and fills, that block can't be replayed.
    chain.order(MAIN, true, 2_000n * NIGHT_1K);
    stats.add(chain.block(T0 + 18_000));
    chain.settle(MAIN);
    chain.requeue(MAIN, ticket);
    stats.add(chain.block(T0 + 24_000));
    chain.settle(MAIN);
    stats.add(chain.block(T0 + 30_000));
    assert.equal(stats.replays.failed, 1);
    assert.equal(stats.stats(MAIN, T0 + HOUR)!.volume!.complete, false);
  });

  it("leaves tips out of the reserves, for orders, deposits and withdrawals", () => {
    const { chain, stats } = started();
    chain.order(MAIN, true, NIGHT_1K, { tip: 5_000n });
    chain.deposit(MAIN, 1_000_000_007n, 39_000_003n, { tipA: 11n, tipB: 0n });
    chain.withdraw(MAIN, 1_000_000n, { tipA: 3n, tipB: 7n });
    stats.add(chain.block(T0 + 6_000));
    chain.settle(MAIN);
    stats.add(chain.block(T0 + 12_000));
    assert.deepEqual(stats.replays, { matched: 1, failed: 0 });
    assert.equal(stats.tradeHistory(MAIN)!.trades.at(-1)!.amountIn, NIGHT_1K);
  });
});

describe("feeding", () => {
  it("ignores a block fed twice, or a read that overlaps the last", () => {
    const { chain, stats } = started();
    const blocks: ChainBlock[] = [];
    for (let i = 1; i <= 4; i++) {
      chain.order(MAIN, i % 2 === 0, i % 2 === 0 ? NIGHT_1K : USD_40);
      blocks.push(chain.block(T0 + i * 12_000));
      chain.settle(MAIN);
      blocks.push(chain.block(T0 + i * 12_000 + 6_000));
    }
    for (const b of blocks.slice(0, 5)) assert.ok(stats.add(b));
    for (const b of blocks.slice(3)) stats.add(b);
    assert.equal(stats.add(blocks.at(-1)!), false);
    // A second stats fed each block once gives the same.
    const fresh = started();
    for (const b of blocks) fresh.stats.add(b);
    assert.deepEqual(stats.stats(MAIN, T0 + DAY), fresh.stats.stats(MAIN, T0 + DAY));
    assert.deepEqual(stats.replays, { matched: 4, failed: 0 });
  });

  it("keeps at most a set number of a pair's price points, and says when some were dropped", () => {
    const { chain, stats } = started();
    const [night, usd] = [toHex(NIGHT), toHex(USD)];
    let t = T0;
    for (let i = 0; i < PRICE_POINTS + 20; i++) {
      chain.order(MAIN, i % 2 === 0, i % 2 === 0 ? NIGHT_1K : USD_40);
      stats.add(chain.block((t += 6_000)));
      chain.settle(MAIN);
      stats.add(chain.block((t += 6_000)));
    }
    const prices = stats.pairPrices(night, usd);
    assert.equal(prices.length, PRICE_POINTS);
    const held = chain.pools.get(MAIN)!;
    assert.ok(samePrice(prices.at(-1)!.price, spotPrice(held.terms, held.held)));
    const [pair] = stats.pairList();
    assert.deepEqual(pair, { first: night, second: usd, cutBefore: prices[0]!.t - 12_000 });
  });
});

describe("value locked", () => {
  it("values a pool's sNIGHT at its pair's price, which a pool at a silly price barely moves", () => {
    const { chain, stats } = started();
    const main = chain.pools.get(MAIN)!;
    const before = spotPrice(main.terms, main.held);
    // Someone's pool at 1,000 sUSD per sNIGHT, with 1 sNIGHT and 1,000 sUSD in it.
    const absurd = "03".repeat(32);
    const range = rangeBetween({ num: 100n, den: 1n }, { num: 10_000n, den: 1n });
    chain.create(absurd, termsOf(30n, NIGHT, USD, range), 1_000_000n, 1_000_000_000n);
    stats.add(chain.block(T0 + 6_000));
    const own = spotPrice(chain.pools.get(absurd)!.terms, chain.pools.get(absurd)!.held);
    assert.ok(own.num / own.den > 100n);
    // Brought down to the main pool's price, it would buy about 3 sNIGHT with its 1,000 sUSD, 2
    // more than it has, which moves the main pool's price by about 2 sNIGHT's worth.
    const price = stats.pairPriceNow(toHex(NIGHT), toHex(USD))!;
    const moved = Number((price.num * before.den * 10n ** 12n) / (price.den * before.num)) / 1e12;
    assert.ok(moved > 1 && moved - 1 < 1e-4, `moved by ${moved}`);
    assert.equal(
      stats.stats(absurd, T0 + HOUR)!.tvl,
      1_000_000_000n + (1_000_000n * price.num) / price.den,
    );
    assert.equal(stats.stats(absurd, T0 + HOUR)!.tvl! / 1000n, 1_000_040n - 1n);
    assert.equal(
      stats.stats(MAIN, T0 + HOUR)!.tvl,
      5_000_000_000n + (125_000_000_000n * price.num) / price.den,
    );
  });

  it("is the same for the same reserves on either side", () => {
    const { chain, stats } = started();
    chain.create(
      REVERSED,
      termsOf(30n, USD, NIGHT, REVERSED_RANGE),
      5_000_000_000n,
      125_000_000_000n,
    );
    stats.add(chain.block(T0 + 6_000));
    assert.equal(stats.stats(REVERSED, T0)!.tvl, stats.stats(MAIN, T0)!.tvl);
  });

  it("has no value or volume for a pool with a token the app doesn't know, but has a yield", () => {
    const { chain, stats } = started();
    const odd = "04".repeat(32);
    chain.create(odd, termsOf(30n, NIGHT, OTHER), 125_000_000_000n, 5_000_000_000n);
    stats.add(chain.block(T0 + 6_000));
    chain.order(odd, true, NIGHT_1K);
    stats.add(chain.block(T0 + 12_000));
    chain.settle(odd);
    stats.add(chain.block(T0 + 18_000));
    const s = stats.stats(odd, T0 + DAY)!;
    assert.equal(s.tvl, undefined);
    assert.equal(s.volume, undefined);
    assert.ok(s.yield.kind === "annual" && s.yield.rate > 0);
  });

  it("values a pair's only pool at its own price, the other way round too", () => {
    const chain = new Chain();
    chain.create(
      REVERSED,
      termsOf(30n, USD, NIGHT, REVERSED_RANGE),
      5_000_000_000n,
      125_000_000_000n,
    );
    const stats = new PoolStats(VALUATION);
    stats.add(chain.block(T0));
    const { terms, held } = chain.pools.get(REVERSED)!;
    // sNIGHT per sUSD: the sNIGHT is worth held.b / price of sUSD.
    const own = spotPrice(terms, held);
    assert.equal(
      stats.stats(REVERSED, T0)!.tvl,
      5_000_000_000n + (125_000_000_000n * own.den) / own.num,
    );
    assert.equal(stats.stats(MAIN, T0), undefined);
  });
});

describe("yield", () => {
  // A trade's fee as a part of the pool's worth, at its price before the trade.
  const feePart = (fee: number, sold: bigint, held: Reserves) => {
    const price = 0.04;
    return (Number(sold) * fee * price) / (Number(held.a) * price + Number(held.b));
  };

  it("matches the fee worked out by hand", () => {
    const { chain, stats } = started(30n);
    const held = chain.pools.get(MAIN)!.held;
    chain.order(MAIN, true, NIGHT_1K);
    stats.add(chain.block(T0 + 6_000));
    chain.settle(MAIN);
    stats.add(chain.block(T0 + 12_000));
    const y = stats.stats(MAIN, T0 + DAY)!.yield;
    assert.ok(y.kind === "annual");
    assert.equal(y.window, DAY);
    // 1,000 sNIGHT at 0.30% is 3 sNIGHT, 0.12 sUSD, of a pool worth 10,000 sUSD: 0.0012%.
    const expected = feePart(0.003, NIGHT_1K, held) * 365;
    assert.ok(Math.abs(y.rate / expected - 1) < 0.01, `${y.rate} against ${expected}`);
  });

  it("is what L / shares grows by, for a pool that's earned nothing yet", () => {
    const terms = termsOf(30n);
    const before = { a: 125_000_000_000n, b: 5_000_000_000n, shares: 0n };
    before.shares = liquidityOf(terms, before.a, before.b);
    const after = settleOrder(terms, before, sale(terms, true, 10n * NIGHT_1K)).held;
    const K = 1n << 48n;
    const ratio = (h: Reserves) =>
      Number(liquidityOf(terms, h.a * K, h.b * K)) / Number(h.shares * K);
    const byL = ratio(after) / ratio(before) - 1;
    assert.ok(Math.abs(feeGrowth(terms, before, after) / byL - 1) < 0.001);
  });

  it("isn't moved by the price in a pool that has earned a lot, as L / shares would be", () => {
    const terms = termsOf(0n);
    const fresh = { a: 125_000_000_000n, b: 5_000_000_000n, shares: 0n };
    fresh.shares = liquidityOf(terms, fresh.a, fresh.b);
    // A fifth more in both reserves than its shares need, as if from fees, then a large trade.
    const before = { a: (fresh.a * 6n) / 5n, b: (fresh.b * 6n) / 5n, shares: fresh.shares };
    const after = settleOrder(terms, before, sale(terms, false, before.b)).held;
    const K = 1n << 48n;
    const ratio = (h: Reserves) =>
      Number(liquidityOf(terms, h.a * K, h.b * K)) / Number(h.shares * K);
    assert.ok(Math.abs(ratio(after) / ratio(before) - 1) > 0.001);
    assert.ok(feeGrowth(terms, before, after) < 1e-12);
  });

  it("is nearly 0 for a price round trip without a fee, and never below it", () => {
    const { chain, stats } = started(0n);
    chain.order(MAIN, true, 50n * NIGHT_1K);
    stats.add(chain.block(T0 + 6_000));
    const [out] = chain.settle(MAIN);
    stats.add(chain.block(T0 + 12_000));
    chain.order(MAIN, false, out!);
    stats.add(chain.block(T0 + 18_000));
    chain.settle(MAIN);
    stats.add(chain.block(T0 + 24_000));
    const y = stats.stats(MAIN, T0 + 2 * HOUR)!.yield;
    assert.ok(y.kind === "annual");
    assert.ok(y.rate >= 0 && y.rate < 1e-6, String(y.rate));
  });

  it("doesn't count deposits or withdrawals, alone or in the same block as trades", () => {
    const trades = (withLiquidity: boolean) => {
      const { chain, stats } = started(30n);
      chain.order(MAIN, true, NIGHT_1K);
      if (withLiquidity) chain.deposit(MAIN, 12_500_000_000n, 500_000_001n);
      stats.add(chain.block(T0 + 6_000));
      chain.settle(MAIN);
      stats.add(chain.block(T0 + 12_000));
      if (withLiquidity) {
        chain.withdraw(MAIN, chain.pools.get(MAIN)!.held.shares / 3n);
        chain.deposit(MAIN, 1_000_000_007n, 39_000_003n);
        stats.add(chain.block(T0 + 18_000));
        chain.settle(MAIN, 1);
        stats.add(chain.block(T0 + 24_000));
        chain.settle(MAIN, 1);
        stats.add(chain.block(T0 + 30_000));
      }
      return { chain, stats };
    };
    const plain = trades(false);
    const mixed = trades(true);
    assert.equal(mixed.stats.replays.failed, 0);
    assert.notEqual(
      mixed.chain.pools.get(MAIN)!.held.shares,
      plain.chain.pools.get(MAIN)!.held.shares,
    );
    assert.deepEqual(mixed.stats.stats(MAIN, T0 + DAY), {
      ...plain.stats.stats(MAIN, T0 + DAY)!,
      tvl: mixed.stats.stats(MAIN, T0 + DAY)!.tvl,
    });
  });

  it("is too new under an hour, and then runs from the pool's creation to now", () => {
    const { chain, stats } = started(30n);
    chain.order(MAIN, true, NIGHT_1K);
    stats.add(chain.block(T0 + 6_000));
    chain.settle(MAIN);
    stats.add(chain.block(T0 + 12_000));
    assert.deepEqual(stats.stats(MAIN, T0 + HOUR - 1)!.yield, {
      kind: "too new",
      history: HOUR - 1,
    });
    const early = stats.stats(MAIN, T0 + 2 * HOUR)!.yield;
    const late = stats.stats(MAIN, T0 + 4 * HOUR)!.yield;
    assert.ok(early.kind === "annual" && late.kind === "annual");
    assert.equal(early.window, 2 * HOUR);
    // The same fees over twice as long, as nothing traded since.
    assert.ok(Math.abs(early.rate / late.rate - 2) < 1e-9);
  });

  it("uses the last week, from the state before it", () => {
    const { chain, stats } = started(30n);
    const trade = (at: number) => {
      chain.order(MAIN, true, NIGHT_1K);
      stats.add(chain.block(at));
      chain.settle(MAIN);
      stats.add(chain.block(at + 6_000));
    };
    trade(T0 + HOUR);
    const first = stats.stats(MAIN, T0 + WEEK)!.yield;
    trade(T0 + 3 * WEEK);
    const y = stats.stats(MAIN, T0 + 3 * WEEK + DAY)!.yield;
    assert.ok(first.kind === "annual" && y.kind === "annual");
    assert.equal(y.window, WEEK);
    // Only the second trade is in the window, and it earned about what the first did.
    const second = (y.rate * WEEK) / YEAR;
    assert.ok(Math.abs(second / ((first.rate * WEEK) / YEAR) - 1) < 0.01);
  });

  it("is 0 for a week without trades, however small the pool", () => {
    const chain = new Chain();
    chain.create(MAIN, termsOf(30n), 50_000n, 2_000n);
    const stats = new PoolStats(VALUATION);
    stats.add(chain.block(T0));
    chain.deposit(MAIN, 25_000n, 1_001n);
    stats.add(chain.block(T0 + 6_000));
    chain.settle(MAIN);
    stats.add(chain.block(T0 + 12_000));
    chain.withdraw(MAIN, chain.pools.get(MAIN)!.held.shares / 2n);
    stats.add(chain.block(T0 + 18_000));
    chain.settle(MAIN);
    stats.add(chain.block(T0 + 24_000));
    assert.equal(stats.replays.failed, 0);
    const y = stats.stats(MAIN, T0 + 2 * HOUR)!.yield;
    assert.deepEqual(y, { kind: "annual", rate: 0, window: 2 * HOUR, complete: true });
  });
});

describe("more than one pair", () => {
  // sBTC with 8 decimals at about 60,000 sUSD: 600 base units of sUSD per base unit, from 150
  // to 2,400. 10 sBTC and 600,000 sUSD, with sUSD as tokenA, so the pool is the pair's other way round.
  const BTC_RANGE = rangeBetween({ num: 1n, den: 2_400n }, { num: 1n, den: 150n });
  const withBtc = () => {
    const { chain, stats } = started();
    chain.create(BTC_POOL, termsOf(30n, USD, BTC, BTC_RANGE), 600_000_000_000n, 1_000_000_000n);
    stats.add(chain.block(T0 + 6_000));
    return { chain, stats };
  };
  const NIGHT_BTC = "06".repeat(32);
  const NIGHT_BTC_RANGE = rangeBetween({ num: 1n, den: 60_000n }, { num: 16n, den: 60_000n });

  it("values sBTC at its pair's price, whichever side the quote token is on", () => {
    const { chain, stats } = withBtc();
    const p = chain.pools.get(BTC_POOL)!;
    const price = spotPrice(p.terms, p.held);
    // sBTC per sUSD, so sUSD per sBTC is its inverse.
    assert.equal(
      stats.stats(BTC_POOL, T0 + HOUR)!.tvl,
      600_000_000_000n + (1_000_000_000n * price.den) / price.num,
    );
    // About 1,200,000 sUSD in all.
    const tvl = Number(stats.stats(BTC_POOL, T0 + HOUR)!.tvl!);
    assert.ok(Math.abs(tvl / 1.2e12 - 1) < 0.001, String(tvl));
  });

  it("values a pool of two non-quote tokens at their pairs' prices with the quote token", () => {
    const { chain, stats } = withBtc();
    // 1 sBTC and 1,500,000 sNIGHT, at 0.04 sUSD per sNIGHT both about 60,000 sUSD.
    chain.create(
      NIGHT_BTC,
      termsOf(30n, NIGHT, BTC, NIGHT_BTC_RANGE),
      1_500_000_000_000n,
      100_000_000n,
    );
    stats.add(chain.block(T0 + 12_000));
    const tvl = stats.stats(NIGHT_BTC, T0 + HOUR)!.tvl!;
    assert.ok(tvl > 119_000_000_000n && tvl < 121_000_000_000n, String(tvl));
  });

  it("values a fill of two non-quote tokens at their pairs' prices after its block", () => {
    const { chain, stats } = withBtc();
    chain.create(
      NIGHT_BTC,
      termsOf(30n, NIGHT, BTC, NIGHT_BTC_RANGE),
      1_500_000_000_000n,
      100_000_000n,
    );
    stats.add(chain.block(T0 + 12_000));
    chain.order(NIGHT_BTC, true, 10n * NIGHT_1K);
    stats.add(chain.block(T0 + 18_000));
    chain.settle(NIGHT_BTC);
    stats.add(chain.block(T0 + 24_000));
    const main = chain.pools.get(MAIN)!;
    const price = spotPrice(main.terms, main.held);
    const volume = stats.stats(NIGHT_BTC, T0 + HOUR)!.volume!;
    assert.deepEqual(volume, { amount: (10n * NIGHT_1K * price.num) / price.den, complete: true });
    // A later move of sNIGHT's price leaves it as it was.
    chain.order(MAIN, false, 1_000_000_000n);
    stats.add(chain.block(T0 + 30_000));
    chain.settle(MAIN);
    stats.add(chain.block(T0 + 36_000));
    assert.deepEqual(stats.stats(NIGHT_BTC, T0 + HOUR)!.volume, volume);
  });

  it("values such a fill at the price now if its pair had no price then", () => {
    const chain = new Chain();
    const stats = new PoolStats(VALUATION);
    chain.create(
      NIGHT_BTC,
      termsOf(30n, NIGHT, BTC, NIGHT_BTC_RANGE),
      1_500_000_000_000n,
      100_000_000n,
    );
    stats.add(chain.block(T0));
    chain.order(NIGHT_BTC, true, 10n * NIGHT_1K);
    stats.add(chain.block(T0 + 6_000));
    chain.settle(NIGHT_BTC);
    stats.add(chain.block(T0 + 12_000));
    assert.equal(stats.stats(NIGHT_BTC, T0 + HOUR)!.volume, undefined);
    chain.create(MAIN, termsOf(30n), 125_000_000_000n, 5_000_000_000n);
    stats.add(chain.block(T0 + 18_000));
    const main = chain.pools.get(MAIN)!;
    const price = spotPrice(main.terms, main.held);
    assert.equal(
      stats.stats(NIGHT_BTC, T0 + HOUR)!.volume!.amount,
      (10n * NIGHT_1K * price.num) / price.den,
    );
  });

  it("has no value for a token the config doesn't value, even beside the quote token", () => {
    const { chain, stats } = started();
    const odd = "07".repeat(32);
    chain.create(odd, termsOf(30n, OTHER, USD), 125_000_000_000n, 5_000_000_000n);
    stats.add(chain.block(T0 + 6_000));
    assert.equal(stats.stats(odd, T0)!.tvl, undefined);
    assert.equal(stats.stats(odd, T0)!.volume, undefined);
    // sBTC is valued, but its pair with sUSD has no pool yet.
    chain.create(
      NIGHT_BTC,
      termsOf(30n, NIGHT, BTC, NIGHT_BTC_RANGE),
      1_500_000_000_000n,
      100_000_000n,
    );
    stats.add(chain.block(T0 + 12_000));
    assert.equal(stats.stats(NIGHT_BTC, T0)!.tvl, undefined);
  });

  it("totals a pair's pools, and has no total if any pool's is unknown or incomplete", () => {
    assert.equal(
      pairKey(toHex(USD), toHex(NIGHT)),
      pairKey(toHex(NIGHT).toUpperCase(), toHex(USD)),
    );
    assert.notEqual(pairKey(toHex(USD), toHex(NIGHT)), pairKey(toHex(USD), toHex(BTC)));
    const y = { kind: "too new", history: 0 } as const;
    const pool = (tvl?: bigint, amount?: bigint, complete = true): PoolStatsResult => ({
      tvl,
      volume: amount === undefined ? undefined : { amount, complete },
      yield: y,
    });
    assert.deepEqual(pairTotals([pool(5n, 2n), pool(7n, 3n)]), { tvl: 12n, volume: 5n });
    assert.deepEqual(pairTotals([pool(5n, 2n), pool(undefined, 3n)]), {
      tvl: undefined,
      volume: 5n,
    });
    assert.deepEqual(pairTotals([pool(5n, 2n), pool(7n, 3n, false)]), {
      tvl: 12n,
      volume: undefined,
    });
    assert.deepEqual(pairTotals([pool(5n), undefined]), { tvl: undefined, volume: undefined });
    assert.deepEqual(pairTotals([]), { tvl: 0n, volume: 0n });
  });
});

describe("lifetime", () => {
  it("matches fees and volume worked out by hand, and the day's while the pool is young", () => {
    const { chain, stats } = started(30n);
    chain.order(MAIN, false, USD_40);
    chain.order(MAIN, true, NIGHT_1K + 1n);
    stats.add(chain.block(T0 + 6_000));
    const paid = chain.settle(MAIN);
    stats.add(chain.block(T0 + 12_000));
    // 0.3% of 40 sUSD is 0.12 sUSD exactly. Of 1,000.000001 sNIGHT it's 3.000000003, rounded up
    // to 3.000001, at the pair's price after the block, the main pool's as it's the only one.
    const main = chain.pools.get(MAIN)!;
    const price = spotPrice(main.terms, main.held);
    const fees = 120_000n + (3_000_001n * price.num) / price.den;
    const volume = USD_40 + paid[1]!;
    const life = stats.lifetime([MAIN])!;
    assert.deepEqual(life, {
      fees,
      volume,
      trades: 2,
      from: T0,
      sinceCreation: true,
      complete: true,
    });
    // About 0.24 sUSD in fees: 0.12 and 3 sNIGHT at 0.04.
    assert.ok(fees > 239_000n && fees < 241_000n, String(fees));
    assert.equal(life.volume, stats.stats(MAIN, T0 + HOUR)!.volume!.amount);
    assert.deepEqual(stats.dayFees([MAIN], T0 + HOUR), { amount: fees, complete: true });
  });

  it("keeps counting after the day's window has passed, and adds a pair's pools", () => {
    const { chain, stats } = started(30n);
    chain.create(
      REVERSED,
      termsOf(100n, USD, NIGHT, REVERSED_RANGE),
      5_000_000_000n,
      125_000_000_000n,
    );
    stats.add(chain.block(T0 + 6_000));
    for (const day of [0, 1, 2]) {
      chain.order(MAIN, false, USD_40);
      chain.order(REVERSED, true, USD_40);
      stats.add(chain.block(T0 + day * DAY + 12_000));
      chain.settle(MAIN);
      chain.settle(REVERSED);
      stats.add(chain.block(T0 + day * DAY + 18_000));
    }
    const now = T0 + 2 * DAY + HOUR;
    assert.equal(stats.stats(MAIN, now)!.volume!.amount, USD_40);
    const main = stats.lifetime([MAIN])!;
    const reversed = stats.lifetime([REVERSED])!;
    assert.equal(main.volume, 3n * USD_40);
    // The reversed pool sold sUSD as its tokenA, at 1%: 0.4 sUSD each time.
    assert.equal(reversed.volume, 3n * USD_40);
    assert.equal(reversed.fees, 3n * 400_000n);
    assert.equal(main.fees, 3n * 120_000n);
    assert.deepEqual(stats.lifetime([MAIN, REVERSED]), {
      fees: main.fees + reversed.fees,
      volume: 6n * USD_40,
      trades: 6,
      from: T0,
      sinceCreation: true,
      complete: true,
    });
    assert.deepEqual(stats.dayFees([MAIN, REVERSED], now), {
      amount: 120_000n + 400_000n,
      complete: true,
    });
    assert.equal(stats.lifetime([MAIN, "09".repeat(32)]), undefined);
    assert.equal(stats.dayFees(["09".repeat(32)], now), undefined);
  });

  it("is incomplete for good once a block's replay doesn't match", () => {
    const { chain, stats } = started();
    // An order the stats never see join, so its settlement can't be replayed.
    chain.order(MAIN, false, USD_40);
    stats.add({ ...chain.block(T0 + 6_000), joined: [] });
    chain.settle(MAIN);
    stats.add(chain.block(T0 + 12_000));
    assert.equal(stats.replays.failed, 1);
    chain.order(MAIN, false, USD_40);
    stats.add(chain.block(T0 + 2 * WEEK));
    chain.settle(MAIN);
    stats.add(chain.block(T0 + 2 * WEEK + 6_000));
    // The day's volume is whole again, but what the failed block traded is never known.
    assert.equal(stats.stats(MAIN, T0 + 2 * WEEK + HOUR)!.volume!.complete, true);
    const life = stats.lifetime([MAIN])!;
    assert.equal(life.complete, false);
    assert.equal(life.volume, USD_40);
    assert.equal(life.trades, 1);
  });

  it("runs from when the pools were first seen if their creation wasn't read", () => {
    const chain = new Chain();
    chain.create(MAIN, termsOf(30n), 125_000_000_000n, 5_000_000_000n);
    const stats = new PoolStats(VALUATION);
    stats.begin(chain.block(T0));
    chain.create(REVERSED, termsOf(30n, USD, NIGHT, REVERSED_RANGE), 5_000_000n, 125_000_000n);
    stats.add(chain.block(T0 + HOUR));
    assert.deepEqual(stats.lifetime([REVERSED]), {
      fees: 0n,
      volume: 0n,
      trades: 0,
      from: T0 + HOUR,
      sinceCreation: true,
      complete: true,
    });
    const both = stats.lifetime([REVERSED, MAIN])!;
    assert.equal(both.from, T0);
    assert.equal(both.sinceCreation, false);
  });

  it("values a fill without a pair's price then at the price now, as the day's volume does", () => {
    const NIGHT_BTC = "06".repeat(32);
    const chain = new Chain();
    const stats = new PoolStats(VALUATION);
    const range = rangeBetween({ num: 1n, den: 60_000n }, { num: 16n, den: 60_000n });
    chain.create(NIGHT_BTC, termsOf(30n, NIGHT, BTC, range), 1_500_000_000_000n, 100_000_000n);
    stats.add(chain.block(T0));
    chain.order(NIGHT_BTC, true, 10n * NIGHT_1K);
    stats.add(chain.block(T0 + 6_000));
    chain.settle(NIGHT_BTC);
    stats.add(chain.block(T0 + 12_000));
    assert.equal(stats.lifetime([NIGHT_BTC])?.volume, 0n);
    assert.equal(stats.lifetime([NIGHT_BTC])?.complete, false);
    chain.create(MAIN, termsOf(30n), 125_000_000_000n, 5_000_000_000n);
    stats.add(chain.block(T0 + 18_000));
    const main = chain.pools.get(MAIN)!;
    const price = spotPrice(main.terms, main.held);
    const life = stats.lifetime([NIGHT_BTC])!;
    assert.equal(life.volume, stats.stats(NIGHT_BTC, T0 + HOUR)!.volume!.amount);
    assert.equal(life.volume, (10n * NIGHT_1K * price.num) / price.den);
    // 0.3% of 10,000 sNIGHT is 30 sNIGHT.
    assert.equal(life.fees, (30n * 1_000_000n * price.num) / price.den);
    assert.equal(life.complete, true);
  });
});

describe("value locked over time", () => {
  it("adds a pool created midway from its creation, and follows its pair's price", () => {
    const { chain, stats } = started();
    const truth: { t: number; value: bigint }[] = [];
    const record = (t: number) => {
      stats.add(chain.block(t));
      const value = [MAIN, REVERSED]
        .map((p) => stats.stats(p, t)?.tvl ?? 0n)
        .reduce((x, y) => x + y);
      truth.push({ t, value });
    };
    truth.push({ t: T0, value: stats.stats(MAIN, T0)!.tvl! });
    chain.create(
      REVERSED,
      termsOf(30n, USD, NIGHT, REVERSED_RANGE),
      5_000_000_000n,
      125_000_000_000n,
    );
    record(T0 + HOUR);
    // A trade in the main pool alone moves both, as it moves the pair's price of sNIGHT.
    chain.order(MAIN, false, 100n * USD_40);
    record(T0 + 2 * HOUR);
    const before = stats.stats(REVERSED, T0)!.tvl!;
    chain.settle(MAIN);
    record(T0 + 3 * HOUR);
    assert.notEqual(stats.stats(REVERSED, T0)!.tvl, before);
    const history = stats.tvlHistory([MAIN, REVERSED], T0 + 4 * HOUR);
    // The block that only queued an order changed nothing, so has no point.
    assert.deepEqual(history, [
      truth[0],
      truth[1],
      truth[3],
      { t: T0 + 4 * HOUR, value: truth[3]!.value },
    ]);
    assert.equal(history[0]!.value, stats.tvlHistory([MAIN], T0)[0]!.value);
    assert.equal(stats.tvlHistory([REVERSED], T0 + 4 * HOUR)[0]!.t, T0 + HOUR);
  });

  it("has nothing for a pool that isn't known or can't be valued", () => {
    const { chain, stats } = started();
    const odd = "04".repeat(32);
    chain.create(odd, termsOf(30n, NIGHT, OTHER), 125_000_000_000n, 5_000_000_000n);
    stats.add(chain.block(T0 + 6_000));
    assert.deepEqual(stats.tvlHistory([MAIN, odd], T0 + HOUR), []);
    assert.deepEqual(stats.tvlHistory(["09".repeat(32)], T0 + HOUR), []);
    assert.deepEqual(stats.tvlHistory([], T0 + HOUR), []);
  });

  it("keeps the last value in each bucket, and doubles the buckets to stay small", () => {
    const { chain, stats } = started();
    const truth = new Map<number, bigint>([[T0, stats.stats(MAIN, T0)!.tvl!]]);
    // A trade every 2 minutes for 6 days: over 4,000 changes.
    const STEP = 120_000;
    let t = T0;
    for (let i = 0; i < 4_320; i++) {
      chain.order(MAIN, i % 2 === 0, i % 2 === 0 ? NIGHT_1K : USD_40);
      stats.add(chain.block((t += STEP / 2)));
      chain.settle(MAIN);
      stats.add(chain.block((t += STEP / 2)));
      truth.set(t, stats.stats(MAIN, t)!.tvl!);
    }
    const history = stats.tvlHistory([MAIN], t);
    const points = history.slice(0, -1);
    assert.ok(points.length <= TVL_POINTS + 1, String(points.length));
    // Four days in 5 minute buckets is 1,152, so they've doubled at least once.
    assert.ok(points.length > 200 && points.length < (6 * DAY) / TVL_BUCKET, String(points.length));
    assert.deepEqual(points[0], { t: T0, value: truth.get(T0) });
    for (const p of points) assert.equal(p.value, truth.get(p.t), `at ${p.t}`);
    assert.deepEqual(history.at(-1), { t, value: stats.stats(MAIN, t)!.tvl });
    // Each point after the first is the last change in its bucket, all of one doubled size.
    const times = [...truth.keys()];
    const lastIn = (bucket: number) => {
      const last = new Map<number, number>();
      for (const time of times.slice(1)) last.set(Math.floor(time / bucket), time);
      return [...last.values()];
    };
    const sizes = [2, 4, 8, 16, 32].map((n) => n * TVL_BUCKET);
    const bucket = sizes.find((b) => {
      const expected = lastIn(b);
      return (
        expected.length === points.length - 1 && expected.every((e, i) => e === points[i + 1]!.t)
      );
    });
    assert.ok(bucket !== undefined, "The points are the last of each bucket of one size");
  });
});

describe("a pair's price", () => {
  const [night, usd] = [toHex(NIGHT), toHex(USD)];
  // The pair's price as pairPrice works it out from the pools as the chain has them now.
  const combined = (chain: Chain) =>
    pairPrice(
      [...chain.pools.values()].map((p) => ({
        tokenA: toHex(p.terms.tokenA),
        tokenB: toHex(p.terms.tokenB),
        terms: p.terms,
        reserves: p.held,
      })),
      night,
      usd,
    )!;
  const withReversed = () => {
    const { chain, stats } = started();
    // 1,000 sUSD and 20,000 sNIGHT, at 0.05 sUSD per sNIGHT: dearer than the main pool.
    chain.create(
      REVERSED,
      termsOf(30n, USD, NIGHT, REVERSED_RANGE),
      1_000_000_000n,
      20_000_000_000n,
    );
    stats.add(chain.block(T0 + 6_000));
    return { chain, stats };
  };

  it("starts at its first pool's, and moves to what all its pools make when another's created", () => {
    const { chain, stats } = withReversed();
    const points = stats.pairPrices(night, usd);
    assert.equal(points.length, 2);
    const main = chain.pools.get(MAIN)!;
    assert.ok(samePrice(points[0]!.price, spotPrice(main.terms, main.held)));
    assert.equal(points[0]!.t, T0);
    assert.deepEqual(points[1], { t: T0 + 6_000, price: combined(chain) });
    const reversed = chain.pools.get(REVERSED)!;
    const own = [spotPrice(main.terms, main.held), spotPrice(reversed.terms, reversed.held)];
    const n = (p: Price) => Number(p.num) / Number(p.den);
    assert.ok(n(own[0]!) < n(points[1]!.price) && n(points[1]!.price) < 1 / n(own[1]!));
    // The other way round, exactly its inverse.
    assert.deepEqual(
      stats.pairPrices(usd, night),
      points.map((p) => ({ t: p.t, price: { num: p.price.den, den: p.price.num } })),
    );
    assert.deepEqual(stats.pairPriceNow(usd.toUpperCase(), night), {
      num: points[1]!.price.den,
      den: points[1]!.price.num,
    });
    assert.deepEqual(stats.pairPrices(night, toHex(OTHER)), []);
    assert.equal(stats.pairPriceNow(night, toHex(OTHER)), undefined);
  });

  it("has a point for each block that moved it, once all its pools have moved", () => {
    const { chain, stats } = withReversed();
    // Both pools trade in one block, opposite ways: one point, at what the block left.
    chain.order(MAIN, false, 10n * USD_40);
    chain.order(REVERSED, false, 10n * NIGHT_1K);
    chain.settle(MAIN);
    chain.settle(REVERSED);
    stats.add(chain.block(T0 + 12_000));
    assert.equal(stats.pairPrices(night, usd).length, 3);
    assert.deepEqual(stats.pairPrices(night, usd).at(-1), {
      t: T0 + 12_000,
      price: combined(chain),
    });
    // A block that only queues, or trades another pair, doesn't.
    chain.order(MAIN, true, NIGHT_1K);
    stats.add(chain.block(T0 + 18_000));
    const odd = "04".repeat(32);
    chain.create(odd, termsOf(30n, NIGHT, OTHER), 125_000_000_000n, 5_000_000_000n);
    stats.add(chain.block(T0 + 24_000));
    assert.equal(stats.pairPrices(night, usd).length, 3);
    assert.equal(stats.pairPrices(night, toHex(OTHER)).length, 1);
    // A deposit moves it only as much as it moves the pools' prices.
    chain.settle(MAIN);
    stats.add(chain.block(T0 + 30_000));
    assert.equal(stats.pairPrices(night, usd).length, 4);
    const before = combined(chain);
    chain.deposit(REVERSED, 100_000_000n, 2_000_000_000n);
    chain.settle(REVERSED);
    stats.add(chain.block(T0 + 36_000));
    const after = combined(chain);
    const points = stats.pairPrices(night, usd);
    if (samePrice(before, after)) assert.equal(points.length, 4);
    else assert.deepEqual(points.at(-1), { t: T0 + 36_000, price: after });
    // What the block traded is valued at the price it left.
    chain.order(REVERSED, true, USD_40);
    chain.settle(REVERSED);
    stats.add(chain.block(T0 + 42_000));
    const moved = stats.pairPriceNow(night, usd)!;
    assert.deepEqual(moved, combined(chain));
    const reversed = chain.pools.get(REVERSED)!;
    assert.equal(
      stats.stats(REVERSED, T0 + HOUR)!.tvl,
      reversed.held.a + (reversed.held.b * moved.num) / moved.den,
    );
  });

  it("runs over the week, from its price at the week's start", () => {
    const { chain, stats } = withReversed();
    let t = T0 + 6_000;
    for (let i = 0; i < 30; i++) {
      chain.order(i % 2 === 0 ? MAIN : REVERSED, i % 3 === 0, i % 3 === 0 ? NIGHT_1K : USD_40);
      chain.settle(MAIN);
      chain.settle(REVERSED);
      stats.add(chain.block((t += 8 * HOUR)));
    }
    const points = stats.pairPrices(night, usd);
    assert.equal(points[0]!.t, t - WEEK);
    assert.ok(points.slice(1).every((p) => p.t > t - WEEK));
    assert.equal(points.length, 22);
    assert.deepEqual(stats.pairList(), [{ first: night, second: usd, cutBefore: undefined }]);
  });

  it("comes back the same from a snapshot, and goes on the same", () => {
    const { chain, stats } = withReversed();
    chain.order(MAIN, false, USD_40);
    chain.settle(MAIN);
    const last = chain.block(T0 + 12_000);
    stats.add(last);
    const snapshot = structuredClone(stats.snapshot());
    const restored = PoolStats.restore(VALUATION, snapshot, last);
    assert.deepEqual(restored.snapshot(), stats.snapshot());
    assert.deepEqual(restored.pairPriceNow(night, usd), stats.pairPriceNow(night, usd));
    chain.order(REVERSED, false, NIGHT_1K);
    chain.settle(REVERSED);
    const next = chain.block(T0 + 18_000);
    stats.add(next);
    restored.add(next);
    assert.deepEqual(restored.snapshot(), stats.snapshot());
    assert.deepEqual(restored.pairPrices(usd, night), stats.pairPrices(usd, night));
    assert.deepEqual(restored.stats(REVERSED, T0 + HOUR), stats.stats(REVERSED, T0 + HOUR));
    // A snapshot for other pairs, or of another shape, isn't taken.
    assert.throws(
      () => PoolStats.restore(VALUATION, { ...snapshot, pairs: [] }, last),
      /different pairs/,
    );
    const { pairs: _, ...without } = snapshot;
    assert.throws(() => PoolStats.restore(VALUATION, without, last), /pairs/);
    const wrong = snapshot.pairs.map((p) => ({ ...p, first: p.second, second: p.first }));
    assert.throws(() => PoolStats.restore(VALUATION, { ...snapshot, pairs: wrong }, last));
  });
});

describe("a history longer than a week", () => {
  it("gives the windows the same as reading from a week back", () => {
    const chain = new Chain();
    chain.create(MAIN, termsOf(30n), 125_000_000_000n, 5_000_000_000n);
    const blocks: ChainBlock[] = [chain.block(T0)];
    let t = T0;
    const trade = (forward: boolean, gap: number) => {
      chain.order(MAIN, forward, forward ? NIGHT_1K : USD_40);
      blocks.push(chain.block((t += gap)));
      chain.settle(MAIN);
      blocks.push(chain.block((t += 6_000)));
    };
    for (let i = 0; i < 40; i++) trade(i % 3 === 0, 12 * HOUR);
    // An order that joins before the week starts and settles after it.
    chain.order(MAIN, false, USD_40);
    chain.deposit(MAIN, 12_500_000_000n, 500_000_001n);
    blocks.push(chain.block((t += 6_000)));
    const end = t + WEEK - HOUR;
    blocks.push(chain.block((t += 2 * HOUR)));
    chain.settle(MAIN);
    blocks.push(chain.block((t += 6_000)));
    while (t < end) trade(t % 2 === 0, 5 * HOUR);
    const now = t + HOUR;

    const full = new PoolStats(VALUATION);
    for (const b of blocks) full.add(b);
    // The other starts from the state at the last block before the week, as the feed would.
    const start = blocks.findLastIndex((b) => b.time <= t - WEEK);
    const week = new PoolStats(VALUATION);
    week.remember(chain.entries.values());
    week.begin(blocks[start]!);
    for (const b of blocks.slice(start + 1)) week.add(b);

    const [a, b] = [full.stats(MAIN, now)!, week.stats(MAIN, now)!];
    assert.deepEqual({ ...a, yield: undefined }, { ...b, yield: undefined });
    assert.ok(a.yield.kind === "annual" && b.yield.kind === "annual");
    assert.equal(a.yield.window, WEEK);
    assert.ok(Math.abs(a.yield.rate / b.yield.rate - 1) < 1e-9);
    // The same trades, numbered from wherever each started reading.
    const unnumbered = (h: ReturnType<PoolStats["tradeHistory"]>) => ({
      ...h!,
      trades: h!.trades.map(({ seq: _, ...t }) => t),
    });
    assert.deepEqual(unnumbered(full.tradeHistory(MAIN)), unnumbered(week.tradeHistory(MAIN)));
    const seqs = week.tradeHistory(MAIN)!.trades.map((t) => t.seq);
    assert.deepEqual(
      seqs,
      [...seqs].sort((x, y) => x - y),
    );
    const [night, usd] = [toHex(NIGHT), toHex(USD)];
    assert.deepEqual(full.pairPrices(night, usd), week.pairPrices(night, usd));
    assert.equal(full.pairPrices(night, usd)[0]!.t, t - WEEK);
    assert.equal(full.replays.failed + week.replays.failed, 0);
    // Only the lifetime figures see more.
    const [life, weekLife] = [full.lifetime([MAIN])!, week.lifetime([MAIN])!];
    assert.ok(life.trades > weekLife.trades && life.volume > weekLife.volume);
    assert.equal(life.sinceCreation, true);
    assert.equal(weekLife.sinceCreation, false);
  });
});

describe("what settlements paid out", () => {
  const THIRD = "03".repeat(32);
  const [night, usd] = [toHex(NIGHT), toHex(USD)];

  it("lists each fill's payout in the token it bought, and no refund", () => {
    const { chain, stats } = started();
    chain.order(MAIN, true, NIGHT_1K);
    // Wants more than the pool can pay, and doesn't wait: refunded.
    chain.order(MAIN, true, NIGHT_1K, { leastOut: 10n ** 12n });
    chain.order(MAIN, false, USD_40);
    stats.add(chain.block(T0 + 6_000));
    const quiet = chain.height;
    const paid = chain.settle(MAIN);
    assert.equal(paid[1], 0n);
    stats.add(chain.block(T0 + 12_000));
    const settled = chain.height;
    assert.deepEqual(stats.settlements([settled, quiet, settled + 1, 0]), [
      {
        height: settled,
        known: true,
        bought: [
          { token: usd, amount: paid[0] },
          { token: night, amount: paid[2] },
        ],
      },
      // A block without a settlement, and one after the last read or before the first.
      { height: quiet, known: true, bought: [] },
      { height: settled + 1, known: false, bought: [] },
      { height: 0, known: false, bought: [] },
    ]);
  });

  it("lists what each part of an order filled in part paid", () => {
    const { chain, stats } = started();
    const p = chain.pools.get(MAIN)!;
    const half = settleOrder(p.terms, p.held, sale(p.terms, false, 200_000_000n)).amountOut;
    const ticket = chain.order(MAIN, false, 400_000_000n, { leastOut: 2n * half, waits: true });
    stats.add(chain.block(T0 + 6_000));
    chain.settle(MAIN);
    const [part] = chain.turns;
    assert.ok(part!.part > 0n && part!.rests !== undefined);
    stats.add(chain.block(T0 + 12_000));
    const first = chain.height;
    // sNIGHT gets cheaper, and the rest fills when it's queued again.
    chain.order(MAIN, true, 20n * NIGHT_1K);
    stats.add(chain.block(T0 + 18_000));
    const [sold] = chain.settle(MAIN);
    chain.requeue(MAIN, ticket);
    stats.add(chain.block(T0 + 24_000));
    const between = chain.height;
    chain.settle(MAIN);
    const [rest] = chain.turns;
    stats.add(chain.block(T0 + 30_000));
    assert.equal(stats.replays.failed, 0);
    assert.deepEqual(
      stats.settlements([first, between, chain.height]).map((s) => s.bought),
      [
        [{ token: night, amount: part!.amountOut }],
        [{ token: usd, amount: sold }],
        [{ token: night, amount: rest!.amountOut }],
      ],
    );
  });

  it("lists the same payout twice, over two pools, in the order the block lists them", () => {
    const { chain, stats } = started();
    chain.create(THIRD, termsOf(30n), 125_000_000_000n, 5_000_000_000n);
    stats.add(chain.block(T0 + 6_000));
    chain.order(MAIN, true, NIGHT_1K);
    chain.order(THIRD, true, NIGHT_1K);
    chain.order(THIRD, false, USD_40);
    stats.add(chain.block(T0 + 12_000));
    const [main] = chain.settle(MAIN);
    const [third, back] = chain.settle(THIRD);
    stats.add(chain.block(T0 + 18_000));
    assert.equal(main, third);
    assert.deepEqual(stats.settlements([chain.height])[0]!.bought, [
      { token: usd, amount: main },
      { token: usd, amount: third },
      { token: night, amount: back },
    ]);
  });

  it("doesn't know a block with a failed replay, and keeps it all past the week", () => {
    const { chain, stats } = started();
    chain.create(THIRD, termsOf(30n), 125_000_000_000n, 5_000_000_000n);
    chain.order(MAIN, true, NIGHT_1K);
    chain.order(THIRD, false, USD_40);
    stats.add(chain.block(T0 + 6_000));
    const [paid] = chain.settle(MAIN);
    stats.add(chain.block(T0 + 12_000));
    const good = chain.height;
    // The third pool's settlement doesn't replay, though the main pool's in the block would.
    chain.order(MAIN, true, NIGHT_1K);
    stats.add(chain.block(T0 + 18_000));
    chain.settle(MAIN);
    chain.settle(THIRD);
    const block = chain.block(T0 + 24_000);
    const p = block.pools.get(THIRD)!;
    const pools = new Map(block.pools);
    pools.set(THIRD, { ...p, held: { ...p.held, a: p.held.a + 1n } });
    stats.add({ ...block, pools });
    const bad = chain.height;
    assert.equal(stats.replays.failed, 1);
    // Two weeks on, the trades have gone, and what was paid stays.
    stats.add(chain.block(T0 + 2 * WEEK));
    assert.deepEqual(stats.tradeHistory(MAIN)!.trades, []);
    assert.deepEqual(stats.settlements([good, bad]), [
      { height: good, known: true, bought: [{ token: usd, amount: paid }] },
      { height: bad, known: false, bought: [] },
    ]);
  });

  it("doesn't know a block from before the state the stats began at", () => {
    const chain = new Chain();
    chain.create(MAIN, termsOf(30n), 125_000_000_000n, 5_000_000_000n);
    chain.order(MAIN, true, NIGHT_1K);
    const placed = chain.block(T0);
    chain.settle(MAIN);
    const settled = chain.block(T0 + 6_000);
    const stats = new PoolStats(VALUATION);
    stats.remember(chain.entries.values());
    stats.begin(settled);
    chain.order(MAIN, true, NIGHT_1K);
    stats.add(chain.block(T0 + 12_000));
    assert.deepEqual(
      stats.settlements([placed.height, settled.height, chain.height]).map((s) => s.known),
      [false, false, true],
    );
  });

  it("comes back the same from a snapshot", () => {
    const { chain, stats } = started();
    chain.order(MAIN, true, NIGHT_1K);
    chain.order(MAIN, false, USD_40);
    stats.add(chain.block(T0 + 6_000));
    chain.settle(MAIN);
    stats.add(chain.block(T0 + 12_000));
    chain.order(MAIN, true, NIGHT_1K);
    stats.add({ ...chain.block(T0 + 18_000), joined: [] });
    chain.settle(MAIN);
    const last = chain.block(T0 + 24_000);
    stats.add(last);
    const heights = Array.from({ length: chain.height + 2 }, (_, i) => i);
    const restored = PoolStats.restore(VALUATION, structuredClone(stats.snapshot()), last);
    assert.deepEqual(restored.settlements(heights), stats.settlements(heights));
    assert.deepEqual(
      restored.settlements(heights).map((s) => [s.known, s.bought.length]),
      [
        [false, 0],
        [true, 0],
        [true, 0],
        [true, 2],
        [true, 0],
        [false, 0],
        [false, 0],
      ],
    );
  });

  // They're never pruned, so a snapshot can hold more than a call can take as arguments.
  it("comes back from a snapshot of very many", () => {
    const { chain, stats } = started();
    const last = chain.block(T0 + 6_000);
    stats.add(last);
    const many = Array.from({ length: 300_000 }, (_, i) => i - 300_000);
    const snapshot = {
      ...stats.snapshot(),
      paid: many.map((height) => ({ height, bought: [{ token: "ab".repeat(32), amount: 1n }] })),
      failedAt: many,
    };
    const again = PoolStats.restore(VALUATION, snapshot, last).snapshot();
    assert.equal(again.paid.length, many.length);
    assert.equal(again.failedAt.length, many.length);
  });
});
