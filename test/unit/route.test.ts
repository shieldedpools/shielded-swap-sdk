// bestRoute against brute force: on random pools of one pair, every split of a fine grid over two
// and three pools, each leg quoted exactly. The route must do as well as the grid's best, net of
// what each extra order has to bring, and never better than its own legs' quotes.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { MAX_U64 } from "../../src/contract.ts";
import { toHex } from "../../src/hex.ts";
import { isqrt, liquidityOf, quoteSwap, RANGE_UNIT, type Terms } from "../../src/math.ts";
import { bestRoute, type RoutePool } from "../../src/route.ts";
import { Rng } from "../support/local.ts";

const SEEDS = Number(process.env.ROUTE_SEEDS ?? 150);
const CROWDED = Number(process.env.ROUTE_CROWDED ?? 12);
const GRID = 240;
const GRID3 = 48;
const BPS = 10_000n;
const X = "aa".repeat(32);
const Y = "BB".repeat(32);

// A pool of X and Y, either way round, near `price` Y per X, with a range around it.
function randomPool(rng: Rng, price: number, n: number, most = 1n << 50n): RoutePool | undefined {
  const flip = rng.chance(0.5);
  // In the pool's own terms: tokenB per tokenA.
  // Mostly close to the others, where splitting pays.
  const jitter = rng.chance(0.7) ? 0.98 + 0.04 * rng.next() : 0.8 + 0.4 * rng.next();
  const p = (flip ? 1 / price : price) * jitter;
  const [lowBy, highBy] = [0.05 + 0.9 * rng.next(), 1.05 + 8 * rng.next()];
  const root = (v: number) => BigInt(Math.max(1, Math.floor(Math.sqrt(v) * Number(RANGE_UNIT))));
  const sqrtLow = root(p * lowBy);
  const sqrtHigh = root(p * highBy) + 1n;
  if (sqrtHigh >= 1n << 32n || sqrtHigh <= sqrtLow) return undefined;
  const size = rng.big(1_000n, most);
  // Sometimes at the end of its range, holding only one token.
  const end = rng.next();
  const a = end < 0.08 ? 0n : size;
  const b = end > 0.92 ? 0n : BigInt(Math.floor(Number(size) * p * (0.5 + rng.next())));
  if (b > MAX_U64 >> 2n || (a === 0n && b === 0n)) return undefined;
  const terms: Terms = {
    tokenA: new Uint8Array(32).fill(flip ? 0xbb : 0xaa),
    tokenB: new Uint8Array(32).fill(flip ? 0xaa : 0xbb),
    sqrtLow,
    sqrtHigh,
    feeBps: rng.chance(0.2) ? 0n : rng.big(1n, 100n),
    leastA: rng.chance(0.5) ? 1n : rng.big(1n, isqrt(size) * 50n),
    leastB: rng.chance(0.5) ? 1n : rng.big(1n, isqrt(size) * 50n),
    leastShares: 1n,
    leastTipA: 0n,
    leastTipB: 0n,
  };
  const shares = liquidityOf(terms, a, b);
  if (shares < 1_000n || shares > MAX_U64) return undefined;
  const id = n.toString(16).padStart(64, "0");
  return {
    id,
    tokenA: toHex(terms.tokenA),
    tokenB: toHex(terms.tokenB),
    terms,
    reserves: { a, b, shares },
  };
}

const forwardOf = (pool: RoutePool) => pool.tokenA === X;
// Exactly what a split pays, or undefined if a leg wouldn't fill.
function pays(pools: RoutePool[], amounts: bigint[]): bigint | undefined {
  let sum = 0n;
  for (const [i, a] of amounts.entries()) {
    const pool = pools[i]!;
    const q = quoteSwap(pool.terms, pool.reserves, forwardOf(pool), a);
    if (!q.fills) return undefined;
    sum += q.amountOut;
  }
  return sum;
}

// The grid's best of each size: all single pools, pairs and triples, every leg used.
function gridBest(pools: RoutePool[], total: bigint, maxOrders: number, steps = GRID): bigint[] {
  const steps3 = Math.min(GRID3, steps);
  const best = [0n, 0n, 0n, 0n];
  const better = (k: number, out: bigint | undefined) => {
    if (out !== undefined && out > best[k]!) best[k] = out;
  };
  for (const p of pools) better(1, pays([p], [total]));
  for (let i = 0; i < pools.length && maxOrders >= 2; i++) {
    for (let j = i + 1; j < pools.length; j++) {
      for (let s = 1; s < steps; s++) {
        const a = (total * BigInt(s)) / BigInt(steps);
        if (a === 0n || a === total) continue;
        better(2, pays([pools[i]!, pools[j]!], [a, total - a]));
      }
    }
  }
  for (let i = 0; i < pools.length && maxOrders >= 3; i++) {
    for (let j = i + 1; j < pools.length; j++) {
      for (let k = j + 1; k < pools.length; k++) {
        for (let s = 1; s < steps3; s++) {
          for (let u = 1; s + u < steps3; u++) {
            const a = (total * BigInt(s)) / BigInt(steps3);
            const b = (total * BigInt(u)) / BigInt(steps3);
            if (a === 0n || b === 0n || a + b >= total) continue;
            better(3, pays([pools[i]!, pools[j]!, pools[k]!], [a, b, total - a - b]));
          }
        }
      }
    }
  }
  return best;
}

describe("bestRoute", () => {
  for (let seed = 1; seed <= SEEDS; seed++) {
    it(`splits as well as a grid, on random pools ${seed}`, () => {
      const rng = new Rng(seed * 104_729);
      const price = 10 ** (rng.next() * 8 - 4);
      const pools: RoutePool[] = [];
      const count = 2 + Math.floor(rng.next() * 3);
      for (let n = 1; pools.length < count && n < 50; n++) {
        const pool = randomPool(rng, price, n);
        if (pool) pools.push(pool);
      }
      // Something of the other pair, which is never used.
      pools.push({ ...pools[0]!, id: "ff".repeat(32), tokenB: "cc".repeat(32) });
      const pair = pools.slice(0, -1);
      const held = pair.reduce((s, p) => s + (forwardOf(p) ? p.reserves.a : p.reserves.b), 0n);
      // Mostly a good part of what the pools hold, and sometimes anything at all.
      const part = BigInt(Math.floor((0.02 + 1.5 * rng.next()) * 1e6));
      const total =
        rng.chance(0.75) && held > 0n
          ? (held * part) / 1_000_000n + 1n
          : rng.big(1n, held > 0n ? held * 2n : 1n << 30n);
      const minGainBps = rng.chance(0.3) ? 0n : rng.big(1n, 30n);
      const maxOrders = rng.chance(0.6) ? 3 : 1 + Math.floor(rng.next() * 2);
      const route = bestRoute(pools, X, Y, total, { minGainBps, maxOrders, slippageBps: 100n });

      // Its sums are its legs'.
      assert.equal(route.amountIn, total);
      assert.equal(
        route.legs.reduce((s, l) => s + l.amountIn, 0n),
        route.legs.length === 0 ? 0n : total,
      );
      const exact = route.legs.map((l) => {
        const pool = pools.find((p) => p.id === l.pool)!;
        assert.equal(l.forward, forwardOf(pool));
        const q = quoteSwap(pool.terms, pool.reserves, l.forward, l.amountIn, 100n);
        assert.deepEqual(l.quote, q);
        return q;
      });
      assert.equal(
        route.amountOut,
        exact.reduce((s, q) => s + q.amountOut, 0n),
      );
      assert.equal(
        route.leastOut,
        exact.reduce((s, q) => s + q.leastOut, 0n),
      );
      assert.equal(
        route.fee,
        exact.reduce((s, q) => s + q.fee, 0n),
      );
      assert.ok(route.legs.length <= maxOrders);
      assert.equal(new Set(route.legs.map((l) => l.pool)).size, route.legs.length);

      // The grid's choice by the same rule: an extra order must bring minGainBps more each.
      const best = gridBest(pair, total, maxOrders);
      let [gridOut, gridSize] = [0n, 0];
      for (let k = 1; k <= maxOrders; k++) {
        if (best[k] === 0n) continue;
        if (gridSize === 0 || best[k]! * BPS >= gridOut * (BPS + minGainBps * BigInt(k - gridSize)))
          [gridOut, gridSize] = [best[k]!, k];
      }
      if (gridSize === 0) {
        // A route the grid misses may still fill, but never one that pays more than nothing.
        if (!route.fills) assert.ok(route.reason !== undefined);
        return;
      }
      assert.ok(route.fills, `fills, as the grid's best does: ${route.reason}`);
      // Never worse than the best single pool.
      if (best[1]! > 0n) {
        assert.ok(route.amountOut >= best[1]!, "at least the best single pool");
        if (route.legs.length > 1)
          assert.ok(
            route.amountOut * BPS >= best[1]! * (BPS + minGainBps * BigInt(route.legs.length - 1)),
            "each extra order brings its gain",
          );
      }
      // As good as the grid, net of what the grid's extra orders had to bring.
      const extra = BigInt(Math.max(0, gridSize - route.legs.length));
      const slack = gridOut / 1_000_000_000n + 3n;
      assert.ok(
        route.amountOut * (BPS + minGainBps * extra) + slack * BPS >= gridOut * BPS,
        `route ${route.amountOut} in ${route.legs.length}, grid ${gridOut} in ${gridSize}`,
      );
    });
  }

  it("says why nothing can take a trade", () => {
    const rng = new Rng(5);
    const pool = randomPool(rng, 1, 1)!;
    const small = { ...pool, terms: { ...pool.terms, leastA: 1_000n, leastB: 1_000n } };
    const other = {
      ...small,
      id: "02".padStart(64, "0"),
      terms: { ...small.terms, leastA: 700n, leastB: 700n },
    };
    const none = bestRoute([small], X, "cc".repeat(32), 10n);
    assert.deepEqual(
      [none.fills, none.reason, none.legs.length, none.amountOut],
      [false, "no pool", 0, 0n],
    );
    const tiny = bestRoute([small, other], X, Y, 10n);
    assert.deepEqual(
      [tiny.fills, tiny.reason, tiny.least, tiny.legs.length],
      [false, "too small", 700n, 1],
    );
    // Too much for both together: the best single pool is still shown.
    const huge = bestRoute([small, other], Y, X, MAX_U64);
    assert.equal(huge.fills, false);
    assert.equal(huge.legs.length, 1);
    assert.ok(huge.reason === "pool too full" || huge.reason === "empties the pool");
    assert.throws(() => bestRoute([small], X, Y, 0n), RangeError);
    assert.throws(() => bestRoute([small], X, Y, 1n, { maxOrders: 4 }), RangeError);
  });

  it("splits a trade too big for any one pool", () => {
    const terms: Terms = {
      tokenA: new Uint8Array(32).fill(0xaa),
      tokenB: new Uint8Array(32).fill(0xbb),
      sqrtLow: 65_000n,
      sqrtHigh: 66_000n,
      feeBps: 30n,
      leastA: 1n,
      leastB: 1n,
      leastShares: 1n,
      leastTipA: 0n,
      leastTipB: 0n,
    };
    const reserves = {
      a: 1_000_000n,
      b: 1_000_000n,
      shares: liquidityOf(terms, 1_000_000n, 1_000_000n),
    };
    const pools = [1, 2].map((n) => ({
      id: n.toString(16).padStart(64, "0"),
      tokenA: X,
      tokenB: Y.toLowerCase(),
      terms: { ...terms, feeBps: 30n + BigInt(n) },
      reserves,
    }));
    const one = quoteSwap(terms, reserves, true, 1_500_000n);
    assert.equal(one.fills, false);
    const route = bestRoute(pools, X, Y, 1_500_000n);
    assert.equal(route.fills, true);
    assert.equal(route.legs.length, 2);
    // Two like pools take nearly the same each.
    const [p, q] = route.legs.map((l) => l.amountIn) as [bigint, bigint];
    assert.ok(p - q < 10_000n, `${p} and ${q}`);
  });

  it("weighs each order's tip, and splits only when what it brings pays for it", () => {
    const terms: Terms = {
      tokenA: new Uint8Array(32).fill(0xaa),
      tokenB: new Uint8Array(32).fill(0xbb),
      sqrtLow: 60_000n,
      sqrtHigh: 70_000n,
      feeBps: 30n,
      leastA: 1n,
      leastB: 1n,
      leastShares: 1n,
      leastTipA: 0n,
      leastTipB: 0n,
    };
    const reserves = {
      a: 1_000_000_000n,
      b: 1_000_000_000n,
      shares: liquidityOf(terms, 1_000_000_000n, 1_000_000_000n),
    };
    const poolsTipping = (tip: bigint) =>
      [1, 2].map((n) => ({
        id: n.toString(16).padStart(64, "0"),
        tokenA: X,
        tokenB: Y.toLowerCase(),
        terms: { ...terms, leastTipA: tip },
        reserves,
      }));
    const amount = 20_000_000n;
    const free = bestRoute(poolsTipping(0n), X, Y, amount, { minGainBps: 0n });
    assert.equal(free.legs.length, 2);
    assert.deepEqual([free.tip, free.cost], [0n, amount]);
    const one = bestRoute(poolsTipping(0n), X, Y, amount, { maxOrders: 1 });
    const gain = free.amountOut - one.amountOut;
    assert.ok(gain > 100n, `${gain}`);
    // A tip worth more than the split gains keeps it to one order; one worth less doesn't.
    const dear = bestRoute(poolsTipping(gain * 2n), X, Y, amount, { minGainBps: 0n });
    assert.deepEqual([dear.legs.length, dear.tip, dear.cost], [1, gain * 2n, amount + gain * 2n]);
    const cheap = bestRoute(poolsTipping(gain / 4n), X, Y, amount, { minGainBps: 0n });
    assert.deepEqual([cheap.legs.length, cheap.tip], [2, gain / 2n]);
  });

  // Anyone can make pools, so a pair can have many that are tiny or absurdly priced. Only the best
  // few are combined: the best split over any of them must still be found.
  for (let seed = 1; seed <= CROWDED; seed++) {
    it(`splits as well as a grid among many pools ${seed}`, () => {
      const rng = new Rng(seed * 7_919 + 3);
      const price = 10 ** (rng.next() * 6 - 3);
      const pools: RoutePool[] = [];
      for (let n = 1; pools.length < 34 && n < 400; n++) {
        const kind = pools.length < 6 ? "real" : rng.chance(0.5) ? "tiny" : "absurd";
        const pool =
          kind === "real"
            ? randomPool(rng, price, n)
            : kind === "tiny"
              ? randomPool(rng, price, n, 1n << 20n)
              : randomPool(
                  rng,
                  price * 10 ** ((rng.chance(0.5) ? 1 : -1) * (2 + 4 * rng.next())),
                  n,
                );
        if (pool) pools.push(pool);
      }
      const held = pools.reduce((s, p) => s + (forwardOf(p) ? p.reserves.a : p.reserves.b), 0n);
      const total = (held * BigInt(Math.floor((0.01 + 0.5 * rng.next()) * 1e6))) / 1_000_000n + 1n;
      const route = bestRoute(pools, X, Y, total, { minGainBps: 0n });
      // The grid over every pair, and over the triples of the ten that pay most for a third.
      const third = (p: RoutePool) => {
        const q = quoteSwap(p.terms, p.reserves, forwardOf(p), total / 3n + 1n);
        return q.fills ? q.amountOut : 0n;
      };
      const top = [...pools]
        .sort((p, q) => (third(q) > third(p) ? 1 : third(q) < third(p) ? -1 : 0))
        .slice(0, 10);
      const pairs = gridBest(pools, total, 2, 120);
      const triples = gridBest(top, total, 3, 30);
      const gridOut = [pairs[1]!, pairs[2]!, triples[3]!].reduce((x, y) => (y > x ? y : x));
      if (gridOut === 0n) return;
      assert.ok(route.fills);
      const slack = gridOut / 1_000_000_000n + 3n;
      assert.ok(route.amountOut + slack >= gridOut, `route ${route.amountOut}, grid ${gridOut}`);
    });
  }

  it("is quick with hundreds of pools for one pair", () => {
    const rng = new Rng(300);
    const pools: RoutePool[] = [];
    for (let n = 1; pools.length < 300; n++) {
      const pool = randomPool(
        rng,
        2 * (rng.chance(0.2) ? 10 ** (rng.next() * 8 - 4) : 1),
        n,
        rng.chance(0.7) ? 1n << 24n : 1n << 50n,
      );
      if (pool) pools.push(pool);
    }
    const amounts = Array.from({ length: 20 }, (_, i) => 10n ** BigInt(4 + (i % 10)) + BigInt(i));
    bestRoute(pools, X, Y, amounts[0]!);
    const started = performance.now();
    for (const amount of amounts) bestRoute(pools, X, Y, amount);
    const each = (performance.now() - started) / amounts.length;
    console.log(`bestRoute over 300 pools: ${each.toFixed(2)}ms a call`);
    assert.ok(each < 50, `${each}ms`);
  });

  it("is quick enough to run on every keystroke", () => {
    const rng = new Rng(99);
    const pools: RoutePool[] = [];
    for (let n = 1; pools.length < 8; n++) {
      const pool = randomPool(rng, 2, n);
      if (pool && pool.reserves.a > 0n && pool.reserves.b > 0n) pools.push(pool);
    }
    const amounts = Array.from({ length: 50 }, (_, i) => 10n ** BigInt(3 + (i % 12)) + BigInt(i));
    const started = performance.now();
    for (const amount of amounts) bestRoute(pools, X, Y, amount);
    const each = (performance.now() - started) / amounts.length;
    console.log(`bestRoute over 8 pools: ${each.toFixed(2)}ms a call`);
    assert.ok(each < 20, `${each}ms`);
  });
});
