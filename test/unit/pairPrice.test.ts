import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { liquidityOf, type Price, RANGE_UNIT, rangeBetween, spotPrice } from "../../src/math.ts";
import { pairPrice, type PricedPool } from "../../src/history/pairPrice.ts";

const NIGHT = "00".repeat(32);
const USD = "ac".repeat(32);
const Q = Number(RANGE_UNIT);
const p = (num: bigint, den = 1n): Price => ({ num, den });
const n = (x: Price) => Number(x.num) / Number(x.den);
const inverse = (x: Price): Price => ({ num: x.den, den: x.num });
const same = (x: Price, y: Price) => x.num * y.den === y.num * x.den;

/**
 * A pool of the pair, from `low` to `high` sUSD per sNIGHT in base units, holding `a` of its
 * tokenA and `b` of its tokenB. `flipped` has sUSD as its tokenA and the range turned round.
 * `worn` is the part of its shares left, in percent, below 100 as fees widen its ends. `fee` is in hundredths of a percent, 0.3% if not given.
 */
function pool(
  low: Price,
  high: Price,
  a: bigint,
  b: bigint,
  o: { flipped?: boolean; worn?: bigint; fee?: bigint } = {},
): PricedPool {
  const terms = o.flipped ? rangeBetween(inverse(high), inverse(low)) : rangeBetween(low, high);
  const shares = (liquidityOf(terms, a, b) * (o.worn ?? 100n)) / 100n;
  return {
    tokenA: o.flipped ? USD : NIGHT,
    tokenB: o.flipped ? NIGHT : USD,
    terms: { ...terms, feeBps: o.fee ?? 30n },
    reserves: { a, b, shares },
  };
}

/** A pool's own price, in the pair's order: sUSD per sNIGHT. */
const own = (x: PricedPool) => {
  const price = spotPrice(x.terms as Parameters<typeof spotPrice>[0], x.reserves);
  return x.tokenA === NIGHT ? price : inverse(price);
};

/**
 * What a pool would hold of sNIGHT at `price`, sUSD per sNIGHT, worked out in floats from its
 * curve alone: x' * y' = k, less what its range leaves out, with neither side below that.
 */
function nightAt(x: PricedPool, price: number): number {
  const [lo, hi] = [Number(x.terms.sqrtLow), Number(x.terms.sqrtHigh)];
  const { a, b, shares } = x.reserves;
  const s = Number(shares);
  const k = ((Number(a) * hi + s * Q) / hi) * ((Number(b) * Q + s * lo) / Q);
  // In the pool's own order: its price, and the least its x' and y' can be.
  const mine = x.tokenA === NIGHT ? price : 1 / price;
  const [leastX, leastY] = [(s * Q) / hi, (s * lo) / Q];
  let ownX = Math.sqrt(k / mine);
  let ownY = Math.sqrt(k * mine);
  if (ownX < leastX) [ownX, ownY] = [leastX, k / leastX];
  if (ownY < leastY) [ownX, ownY] = [k / leastY, leastY];
  return x.tokenA === NIGHT ? ownX - leastX : ownY - leastY;
}

/** The price at which the pools hold what they hold now of sNIGHT, by bisection, in floats. */
function bisected(pools: readonly PricedPool[]): number {
  const held = pools.filter((x) => x.reserves.a > 0n || x.reserves.b > 0n);
  const total = held.reduce(
    (sum, x) => sum + Number(x.tokenA === NIGHT ? x.reserves.a : x.reserves.b),
    0,
  );
  const prices = held.map((x) => Math.log(n(own(x))));
  let [low, high] = [Math.min(...prices), Math.max(...prices)];
  for (let i = 0; i < 200; i++) {
    const middle = (low + high) / 2;
    const at = held.reduce((sum, x) => sum + nightAt(x, Math.exp(middle)), 0);
    // Less sNIGHT is held at a higher price.
    if (at > total) low = middle;
    else high = middle;
  }
  return Math.exp((low + high) / 2);
}

// A small generator of numbers, the same every run.
function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const shuffled = <T>(items: readonly T[], next: () => number) => {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
};

const bits = (x: bigint) => x.toString(2).length;

// The local stack's pool: 0.01 to 0.16 sUSD per sNIGHT, 0.04 now, 125,000 sNIGHT and 5,000 sUSD.
const MAIN = pool(p(1n, 100n), p(16n, 100n), 125_000_000_000n, 5_000_000_000n);

describe("a pair's price", () => {
  it("is exactly a lone pool's, either way round", () => {
    assert.ok(same(pairPrice([MAIN], NIGHT, USD)!, own(MAIN)));
    assert.ok(same(pairPrice([MAIN], USD, NIGHT)!, inverse(own(MAIN))));
    const flipped = pool(p(1n, 100n), p(16n, 100n), 5_000_000_000n, 125_000_000_000n, {
      flipped: true,
    });
    assert.ok(same(pairPrice([flipped], NIGHT, USD)!, own(flipped)));
    assert.ok(same(pairPrice([flipped], NIGHT.toUpperCase(), USD)!, own(flipped)));
  });

  it("is exactly theirs for pools that agree, and between them for pools that nearly do", () => {
    const twin = pool(p(1n, 100n), p(16n, 100n), 125_000_000_000n, 5_000_000_000n);
    assert.ok(same(pairPrice([MAIN, twin], NIGHT, USD)!, own(MAIN)));
    // A tenth of the size, and a wider range, at nearly the same price.
    const small = pool(p(1n, 100n), p(16n, 100n), 12_500_000_000n, 500_000_000n);
    const wide = pool(p(1n, 1_000n), p(1n), 25_000_000n, 1_000_000n);
    const near = pairPrice([MAIN, small, wide], NIGHT, USD)!;
    const prices = [MAIN, small, wide].map((x) => n(own(x)));
    assert.ok(Math.min(...prices) <= n(near) && n(near) <= Math.max(...prices));
  });

  it("matches a bisection in floats for two pools that disagree, either way round", () => {
    const dear = pool(p(1n, 100n), p(1n, 10n), 10_000_000_000n, 800_000_000n);
    const flipped = pool(p(2n, 100n), p(20n, 100n), 3_000_000_000n, 50_000_000_000n, {
      flipped: true,
      worn: 80n,
    });
    for (const pools of [
      [MAIN, dear],
      [MAIN, flipped],
      [dear, flipped],
    ]) {
      const price = pairPrice(pools, NIGHT, USD)!;
      const expected = bisected(pools);
      assert.ok(Math.abs(n(price) / expected - 1) < 1e-9, `${n(price)} and ${expected}`);
      const [x, y] = pools.map((x) => n(own(x))) as [number, number];
      assert.ok(Math.min(x, y) < n(price) && n(price) < Math.max(x, y));
    }
  });

  it("is one price for the pair, whichever way round it's asked, whatever the pools' order", () => {
    const pools = [
      MAIN,
      pool(p(1n, 100n), p(1n, 10n), 10_000_000_000n, 800_000_000n),
      pool(p(2n, 100n), p(20n, 100n), 3_000_000_000n, 50_000_000_000n, { flipped: true }),
    ];
    const price = pairPrice(pools, NIGHT, USD)!;
    assert.deepEqual(pairPrice(pools, USD, NIGHT), inverse(price));
    assert.deepEqual(pairPrice([...pools].reverse(), NIGHT, USD), price);
    assert.deepEqual(pairPrice([pools[1]!, pools[2]!, pools[0]!], USD, NIGHT), inverse(price));
  });

  it("is moved by a narrow pool at a silly price no more than what it holds would trade", () => {
    const main = own(MAIN);
    // The main pool's curve: its reserves with what its range leaves out.
    const { sqrtLow, sqrtHigh } = MAIN.terms;
    const s = Number(MAIN.reserves.shares);
    const xv = 125e9 + (s * Q) / Number(sqrtHigh);
    const yv = 5e9 + (s * Number(sqrtLow)) / Q;
    const k = xv * yv;
    // $10 in a pool a thousand times dearer, from 40 to 40.004 sUSD per sNIGHT: it would buy about
    // 0.25 sNIGHT with it, far less than $10 of sNIGHT bought from the main pool.
    const dear = pool(p(40n), p(40_004n, 1_000n), 0n, 10_000_000n);
    const up = pairPrice([MAIN, dear], NIGHT, USD)!;
    const boughtFor10 = (yv + 10e6) ** 2 / k;
    assert.ok(n(up) > n(main) && n(up) <= boughtFor10, `${n(up)} over ${boughtFor10}`);
    assert.ok(n(up) / n(main) - 1 < 1e-5);
    // 250 sNIGHT, $10 at the main pool's price, in a pool a hundred times cheaper: no more than
    // 250 sNIGHT sold into the main pool.
    const cheap = pool(p(4n, 10_000n), p(40_004n, 100_000_000n), 250_000_000n, 0n);
    const down = pairPrice([MAIN, cheap], NIGHT, USD)!;
    const soldFor250 = k / (xv + 250e6) ** 2;
    assert.ok(n(down) < n(main) && n(down) >= soldFor250 * (1 - 1e-12), `${n(down)}`);
    assert.ok(Math.abs(n(down) / bisected([MAIN, cheap]) - 1) < 1e-9);
  });

  it("leaves out pools that hold nothing, and pools of other pairs", () => {
    const empty = { ...pool(p(1n), p(2n), 1_000n, 1_000n), reserves: { a: 0n, b: 0n, shares: 0n } };
    const other = { ...pool(p(1n), p(2n), 1_000n, 1_000n), tokenB: "cc".repeat(32) };
    assert.ok(same(pairPrice([empty, MAIN, other], NIGHT, USD)!, own(MAIN)));
    assert.equal(pairPrice([empty, other], NIGHT, USD), undefined);
    assert.equal(pairPrice([], NIGHT, USD), undefined);
    assert.equal(pairPrice([MAIN], NIGHT, NIGHT), undefined);
  });

  it("is the geometric middle where a gap in the pools' liquidity leaves a range of prices", () => {
    // One pool above its range, holding only sUSD, and one below its range, holding only sNIGHT.
    const sold = pool(p(1n, 100n), p(2n, 100n), 0n, 1_000_000_000n);
    const bought = pool(p(4n, 100n), p(8n, 100n), 30_000_000_000n, 0n);
    const price = pairPrice([sold, bought], NIGHT, USD)!;
    const [x, y] = [n(own(sold)), n(own(bought))];
    assert.ok(x < 0.021 && y > 0.039);
    assert.ok(Math.abs(n(price) / Math.sqrt(x * y) - 1) < 1e-12, `${n(price)}`);
    assert.deepEqual(pairPrice([bought, sold], USD, NIGHT), inverse(price));
  });

  it("stays between its pools' prices and matches the bisection, for pools of every kind", () => {
    const next = random(7);
    const int = (most: number) => BigInt(Math.floor(next() * most));
    for (let round = 0; round < 300; round++) {
      const count = 1 + Math.floor(next() * 6);
      const pools = Array.from({ length: count }, () => {
        // A range anywhere from about 1e-6 to 1e6 sUSD per sNIGHT, some of them very narrow.
        const low = Math.exp((next() - 0.5) * 27);
        const width = next() < 0.3 ? 1 + 1e-4 : Math.exp(next() * 6) + 0.01;
        const scale = 1_000_000;
        const lowPrice = p(BigInt(Math.ceil(low * scale)), BigInt(scale));
        const highPrice = p(BigInt(Math.ceil(low * width * scale)) + 1n, BigInt(scale));
        const a = next() < 0.15 ? 0n : int(1e15) + 1n;
        const b = next() < 0.15 && a > 0n ? 0n : int(1e15) + 1n;
        return pool(lowPrice, highPrice, a, b, { flipped: next() < 0.5, worn: 60n + int(41) });
      });
      const price = pairPrice(pools, NIGHT, USD);
      const held = pools.filter((x) => x.reserves.shares > 0n);
      if (held.length === 0) {
        assert.equal(price, undefined);
        continue;
      }
      assert.ok(price !== undefined);
      const prices = held.map(own);
      const least = prices.reduce((x, y) => (x.num * y.den <= y.num * x.den ? x : y));
      const most = prices.reduce((x, y) => (x.num * y.den >= y.num * x.den ? x : y));
      assert.ok(least.num * price.den <= price.num * least.den, `round ${round}: below`);
      assert.ok(price.num * most.den <= most.num * price.den, `round ${round}: above`);
      assert.deepEqual(pairPrice(shuffled(pools, next), NIGHT, USD), price, `round ${round}`);
      assert.deepEqual(pairPrice(pools, USD, NIGHT), inverse(price));
      assert.ok(Math.min(bits(price.num), bits(price.den)) <= 128);
      assert.ok(Math.max(bits(price.num), bits(price.den)) <= 256);
      // Floats lose what's far below the largest amounts, so the bisection is only near.
      const expected = bisected(pools);
      assert.ok(
        Math.abs(n(price) / expected - 1) < 1e-6,
        `round ${round}: ${n(price)}, ${expected}`,
      );
    }
  });

  it("leaves out a pool charging more than 5%, as nobody would trade it into line", () => {
    const wall = (fee: bigint) =>
      pool(p(401n, 10_000n), p(17n, 100n), 1n, 20_000_000_000n, { fee });
    const main = pairPrice([MAIN], NIGHT, USD)!;
    assert.deepEqual(pairPrice([MAIN, wall(501n)], NIGHT, USD), main);
    assert.deepEqual(pairPrice([wall(9_999n), MAIN], USD, NIGHT), inverse(main));
    // At 5% it counts.
    assert.ok(n(pairPrice([MAIN, wall(500n)], NIGHT, USD)!) > 1.5 * n(main));
    // One that holds nothing at a low fee doesn't stand in for those that do.
    const empty = pool(p(1n, 100n), p(16n, 100n), 0n, 0n);
    assert.ok(same(pairPrice([empty, wall(9_999n)], NIGHT, USD)!, own(wall(9_999n))));
    // When every pool charges that much, they all count.
    const dear = pool(p(1n, 100n), p(16n, 100n), 125_000_000_000n, 5_000_000_000n, { fee: 600n });
    const both = pairPrice([dear, wall(9_999n)], NIGHT, USD)!;
    assert.ok(Math.abs(n(both) / bisected([dear, wall(9_999n)]) - 1) < 1e-6);
  });

  it("copes with the largest pools the contract allows, and with hundreds of them", () => {
    const most = 2n ** 64n - 1n;
    const huge: PricedPool = {
      tokenA: NIGHT,
      tokenB: USD,
      terms: { sqrtLow: 1n, sqrtHigh: 2n ** 32n - 1n, feeBps: 30n },
      reserves: { a: most, b: most, shares: 2n ** 96n },
    };
    const tiny: PricedPool = {
      tokenA: USD,
      tokenB: NIGHT,
      terms: { sqrtLow: 2n ** 32n - 2n, sqrtHigh: 2n ** 32n - 1n, feeBps: 30n },
      reserves: { a: 1n, b: 0n, shares: 1n },
    };
    for (const pools of [[huge], [huge, tiny], [tiny, huge, MAIN]]) {
      const price = pairPrice(pools, NIGHT, USD)!;
      assert.ok(price.num > 0n && price.den > 0n);
      assert.deepEqual(pairPrice(pools, USD, NIGHT), inverse(price));
    }
    const next = random(11);
    const many = Array.from({ length: 500 }, (_, i) =>
      pool(
        p(BigInt(1 + Math.floor(next() * 50)), 1_000n),
        p(BigInt(60 + Math.floor(next() * 200)), 1_000n),
        BigInt(Math.floor(next() * 1e12)) + 1n,
        BigInt(Math.floor(next() * 1e11)) + 1n,
        { flipped: i % 3 === 0 },
      ),
    );
    const started = performance.now();
    const price = pairPrice(many, NIGHT, USD)!;
    assert.ok(performance.now() - started < 500);
    assert.ok(Math.abs(n(price) / bisected(many) - 1) < 1e-9);
  });
});
