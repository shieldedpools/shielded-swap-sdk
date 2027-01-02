// Splitting a trade over the pools of its pair, for the most out. placeOrders places up to three
// orders paid with one coin, each in its own pool, so a trade too big for one pool's price can take
// some of each.
//
// A pool in one direction pays out = g a Y / (X + g a) for `a` in, where X and Y are its virtual
// reserves, of the token in and the token out, and g = 1 - fee: math.ts has it exactly. That's
// concave, so the best split over a set of pools pays the same at the margin in each, except where
// a pool's least order or its end holds it back. The split is found in floats, then every leg is
// quoted exactly, and the legs' amounts always add up to the trade.
import { MAX_ORDERS, MAX_U64 } from "./constants.ts";
import {
  amountOut,
  quoteSwap,
  RANGE_UNIT,
  type Reserves,
  type SwapQuote,
  type Terms,
} from "./math.ts";

const BPS = 10_000n;

/** A pool as bestRoute needs it: a PoolInfo will do. */
export interface RoutePool {
  id: string;
  tokenA: string;
  tokenB: string;
  terms: Terms;
  reserves: Reserves;
}

/** One order of a route: what to place in `pool`, and its quote there now. */
export interface RouteLeg {
  pool: string;
  forward: boolean;
  amountIn: bigint;
  quote: SwapQuote;
}

export interface Route {
  /** One to three orders, biggest first, or none if no pool trades the pair. */
  legs: RouteLeg[];
  amountIn: bigint;
  /** What the legs tip in all, in the token paid, and what placing them costs: amountIn and tip. */
  tip: bigint;
  cost: bigint;
  /** What the legs' quotes pay in all, and the least they accept in all. */
  amountOut: bigint;
  leastOut: bigint;
  /** In the token paid. */
  fee: bigint;
  /** Against the used pools' own prices, weighted by what each is paid. */
  priceImpactBps: bigint;
  /** Whether every leg would be filled now: if not, `reason` says why. */
  fills: boolean;
  reason?: SwapQuote["reason"] | "no pool";
  /** The least any pool takes of the token paid, when "too small". */
  least?: bigint;
}

export interface RouteOptions {
  /** The slippage each leg's leastOut allows: 50 by default. */
  slippageBps?: bigint;
  /** The most orders to split over, from 1 to 3: 3 by default. */
  maxOrders?: number;
  /**
   * How much more out for what it costs, in basis points, each order past the first has to bring,
   * on top of paying for its tip: 5 by default.
   */
  minGainBps?: bigint;
}

// A pool in the direction traded: its curve in floats, and exactly the amounts in it fills.
interface Side {
  pool: RoutePool;
  forward: boolean;
  x: number;
  y: number;
  g: number;
  /** The least and most it fills, exactly: under its least order or paying nothing, it refuses,
   * and over it would be emptied or hold more than a coin can. */
  lo: bigint;
  hi: bigint;
}

const Q = Number(RANGE_UNIT);

function sideOf(pool: RoutePool, forward: boolean): Side | undefined {
  const { terms: t, reserves: held } = pool;
  const s = Number(held.shares);
  const xs = Number(held.a) + (s * Q) / Number(t.sqrtHigh);
  const ys = Number(held.b) + (s * Number(t.sqrtLow)) / Q;
  const [x, y] = forward ? [xs, ys] : [ys, xs];
  const [reserveIn, reserveOut] = forward ? [held.a, held.b] : [held.b, held.a];
  const least = forward ? t.leastA : t.leastB;
  const out = (a: bigint) => amountOut(t, held, forward, a);
  if (reserveOut === 0n || reserveIn >= MAX_U64) return undefined;
  // The most in before the pool is emptied or overfilled, and the least that pays anything.
  let top = MAX_U64 - reserveIn;
  if (out(top) >= reserveOut) {
    let [ok, bad] = [0n, top];
    while (bad - ok > 1n) {
      const mid = (ok + bad) / 2n;
      if (out(mid) < reserveOut) ok = mid;
      else bad = mid;
    }
    top = ok;
  }
  if (top === 0n || out(top) === 0n) return undefined;
  let [none, some] = [0n, top];
  while (some - none > 1n) {
    const mid = (none + some) / 2n;
    if (out(mid) > 0n) some = mid;
    else none = mid;
  }
  const lo = some > least ? some : least > 0n ? least : 1n;
  if (lo > top) return undefined;
  return { pool, forward, x, y, g: Number(BPS - t.feeBps) / Number(BPS), lo, hi: top };
}

// How a pool looks for a split, in floats alone: what it pays for `a`, up to about where it would be
// emptied or overfilled, and nothing under its least order. Only to choose which pools to combine.
function roughly(pool: RoutePool, forward: boolean) {
  const { terms: t, reserves: held } = pool;
  const s = Number(held.shares);
  const xs = Number(held.a) + (s * Q) / Number(t.sqrtHigh);
  const ys = Number(held.b) + (s * Number(t.sqrtLow)) / Q;
  const [x, y] = forward ? [xs, ys] : [ys, xs];
  const [reserveIn, reserveOut] = forward ? [held.a, held.b] : [held.b, held.a];
  const g = Number(BPS - t.feeBps) / Number(BPS);
  const r = Number(reserveOut);
  const least = Number(forward ? t.leastA : t.leastB);
  const empties = y > r ? (x * r) / (g * (y - r)) : Number.POSITIVE_INFINITY;
  const cap = Math.min(empties, Number(MAX_U64 - (reserveIn < MAX_U64 ? reserveIn : MAX_U64)));
  const pays = (a: number) => {
    if (r === 0 || x <= 0 || a < least) return 0;
    const at = Math.min(a, cap);
    return (g * at * y) / (x + g * at);
  };
  const usable = r > 0 && x > 0 && cap > 0;
  return {
    pays,
    rate: usable ? (g * y) / x : 0,
    x,
    root: usable ? Math.sqrt(g * x * y) : 0,
    g,
    cap,
  };
}

// The best split over every pool at once, in floats, with no least orders and no limit on how many:
// what each would be given. A pool to fill a split's last part can pay little on its own.
function spread(rough: ReturnType<typeof roughly>[], total: number): number[] {
  const at = (t: number) =>
    rough.map((r) => (r.root === 0 ? 0 : Math.min(r.cap, Math.max(0, (t * r.root - r.x) / r.g))));
  const used = rough.filter((r) => r.root > 0);
  if (used.length === 0) return rough.map(() => 0);
  let low = Math.min(...used.map((r) => r.x / r.root));
  let high = Math.max(...used.map((r) => (r.x + r.g * r.cap) / r.root));
  for (let i = 0; i < 100 && high > low; i++) {
    const mid = (low + high) / 2;
    if (mid === low || mid === high) break;
    if (at(mid).reduce((x, y) => x + y, 0) < total) low = mid;
    else high = mid;
  }
  return at(high);
}

/**
 * The pools worth combining, at most `most` of them: anyone can make any number of pools for a
 * pair. Those the best split over all of them gives most, by amount and by what it pays, and the
 * best for a third, a half and all of the trade, and for a little, taken in turn from each ranking.
 */
function candidates<T extends { pool: RoutePool; forward: boolean }>(
  pair: T[],
  total: bigint,
  most: number,
): T[] {
  if (pair.length <= most) return pair;
  const rough = pair.map(({ pool, forward }) => roughly(pool, forward));
  const t = Number(total);
  const given = spread(rough, t);
  const scores = [
    given,
    given.map((a, i) => rough[i]!.pays(a)),
    rough.map((r) => r.pays(t / 3)),
    rough.map((r) => r.pays(t / 2)),
    rough.map((r) => r.pays(t)),
    rough.map((r) => r.rate),
  ];
  const ranks = scores.map((score) =>
    pair
      .map((_, i) => i)
      .filter((i) => score[i]! > 0)
      .sort((i, j) => score[j]! - score[i]! || i - j),
  );
  const chosen = new Set<number>();
  for (let place = 0; chosen.size < most && ranks.some((r) => place < r.length); place++)
    for (const rank of ranks) {
      const i = rank[place];
      if (i !== undefined && chosen.size < most) chosen.add(i);
    }
  return [...chosen].sort((i, j) => i - j).map((i) => pair[i]!);
}
const COMBINED = 8;

// The marginal rate of a side at `a` in.
const margin = (s: Side, a: number) => (s.g * s.x * s.y) / (s.x + s.g * a) ** 2;

/**
 * The best split of `total` over `sides` with every one used, in exact amounts within each side's
 * bounds, or undefined if they can't take it. Where every side is free, a_i = (t r_i - x_i) / g_i
 * for the same t, with r_i = sqrt(g_i x_i y_i), so t is found by bisection with each a_i held to its
 * bounds; the units lost to rounding go to the side that pays most for them.
 */
function split(sides: Side[], total: bigint): bigint[] | undefined {
  const low = sides.reduce((sum, s) => sum + s.lo, 0n);
  const high = sides.reduce((sum, s) => sum + s.hi, 0n);
  if (total < low || total > high) return undefined;
  const bounds = sides.map((s) => ({ lo: Number(s.lo), hi: Number(s.hi) }));
  const roots = sides.map((s) => Math.sqrt(s.g * s.x * s.y));
  const at = (t: number) =>
    sides.map((s, i) => {
      const a = (t * roots[i]! - s.x) / s.g;
      return Math.min(bounds[i]!.hi, Math.max(bounds[i]!.lo, a));
    });
  const sum = (as: number[]) => as.reduce((x, y) => x + y, 0);
  const goal = Number(total);
  let tLow = Math.min(...sides.map((s, i) => (s.x + s.g * bounds[i]!.lo) / roots[i]!));
  let tHigh = Math.max(...sides.map((s, i) => (s.x + s.g * bounds[i]!.hi) / roots[i]!));
  for (let i = 0; i < 100 && tHigh > tLow; i++) {
    const mid = (tLow + tHigh) / 2;
    if (mid === tLow || mid === tHigh) break;
    if (sum(at(mid)) < goal) tLow = mid;
    else tHigh = mid;
  }
  const amounts = at(tHigh).map((a, i) => {
    const whole = BigInt(Math.floor(a));
    const s = sides[i]!;
    return whole < s.lo ? s.lo : whole > s.hi ? s.hi : whole;
  });
  // Rounding leaves the total a few units off: the sides that pay most at the margin take any
  // more, and those that pay least give any back, each within its bounds.
  let left = total - amounts.reduce((x, y) => x + y, 0n);
  const byMargin = sides
    .map((s, i) => ({ i, m: margin(s, Number(amounts[i]!)) }))
    .sort((p, q) => q.m - p.m || p.i - q.i)
    .map(({ i }) => i);
  for (const i of left > 0n ? byMargin : [...byMargin].reverse()) {
    if (left === 0n) break;
    const s = sides[i]!;
    const room = left > 0n ? s.hi - amounts[i]! : s.lo - amounts[i]!;
    const moved = left > 0n ? (room < left ? room : left) : room > left ? room : left;
    amounts[i]! += moved;
    left -= moved;
  }
  return left === 0n ? amounts : undefined;
}

// Every way to choose `k` of `n`, in order.
function* choices(n: number, k: number, from = 0): Generator<number[]> {
  if (k === 0) return yield [];
  for (let i = from; i <= n - k; i++)
    for (const rest of choices(n, k - 1, i + 1)) yield [i, ...rest];
}

const sumOf = (legs: RouteLeg[], f: (leg: RouteLeg) => bigint) =>
  legs.reduce((sum, leg) => sum + f(leg), 0n);

function routeOf(legs: RouteLeg[], amountIn: bigint, extra: Partial<Route> = {}): Route {
  const sorted = [...legs].sort((p, q) =>
    p.amountIn === q.amountIn ? (p.pool < q.pool ? -1 : 1) : p.amountIn > q.amountIn ? -1 : 1,
  );
  const impact = sumOf(sorted, (leg) => leg.amountIn * leg.quote.priceImpactBps);
  const tip = sumOf(sorted, (leg) => leg.quote.tip);
  return {
    legs: sorted,
    amountIn,
    tip,
    cost: amountIn + tip,
    amountOut: sumOf(sorted, (leg) => leg.quote.amountOut),
    leastOut: sumOf(sorted, (leg) => leg.quote.leastOut),
    fee: sumOf(sorted, (leg) => leg.quote.fee),
    priceImpactBps: amountIn === 0n ? 0n : (impact + amountIn - 1n) / amountIn,
    fills: sorted.length > 0 && sorted.every((leg) => leg.quote.fills),
    ...extra,
  };
}

// Whether `route` pays more for what it costs than `than`, with `gainBps` to spare: out per cost,
// compared exactly. Tips are in the token paid, as amountIn is, so the costs compare directly.
const paysMore = (route: Route, than: Route, gainBps = 0n) =>
  route.amountOut * than.cost * BPS >= than.amountOut * route.cost * (BPS + gainBps);

/**
 * The best way to sell `amountIn` of `tokenIn` for `tokenOut` over the pools given, as up to
 * `maxOrders` orders to place together with placeOrders, each tipping its pool's least tip. Tokens
 * are raw types, matched in either case, and a pool of the pair may hold them either way round.
 * Routes are weighed by what they pay for what they cost, tips included, and an order is only added
 * if that's at least `minGainBps` better than the best route with one order fewer. If nothing can
 * take the trade, `fills` is false and the legs are the best single pool's, if there's any pool of
 * the pair.
 */
export function bestRoute(
  pools: readonly RoutePool[],
  tokenIn: string,
  tokenOut: string,
  amountIn: bigint,
  options: RouteOptions = {},
): Route {
  const { slippageBps = 50n, maxOrders = MAX_ORDERS, minGainBps = 5n } = options;
  if (typeof amountIn !== "bigint" || amountIn <= 0n || amountIn > MAX_U64)
    throw new RangeError("An amount is from 1 to 2^64 - 1");
  if (!Number.isInteger(maxOrders) || maxOrders < 1 || maxOrders > MAX_ORDERS)
    throw new RangeError(`Orders are from 1 to ${MAX_ORDERS}`);
  if (typeof minGainBps !== "bigint" || minGainBps < 0n)
    throw new RangeError("The least gain is 0 basis points or more");
  if (typeof slippageBps !== "bigint" || slippageBps < 0n || slippageBps >= BPS)
    throw new RangeError("Slippage is from 0 to 9,999 basis points");
  const [sell, buy] = [tokenIn.toLowerCase(), tokenOut.toLowerCase()];
  const pair = pools
    .map((pool) => {
      const [a, b] = [pool.tokenA.toLowerCase(), pool.tokenB.toLowerCase()];
      return a === sell && b === buy
        ? { pool, forward: true }
        : a === buy && b === sell
          ? { pool, forward: false }
          : undefined;
    })
    .filter((p) => p !== undefined)
    .sort((p, q) => (p.pool.id.toLowerCase() < q.pool.id.toLowerCase() ? -1 : 1));
  if (pair.length === 0) return routeOf([], amountIn, { fills: false, reason: "no pool" });
  const legOf = (pool: RoutePool, forward: boolean, a: bigint): RouteLeg => ({
    pool: pool.id,
    forward,
    amountIn: a,
    quote: quoteSwap(pool.terms, pool.reserves, forward, a, slippageBps),
  });

  // The best route of each size that fills, every leg used: one pool of them all, or a split over
  // the best few.
  const singles = pair.map(({ pool, forward }) => legOf(pool, forward, amountIn));
  const best: (Route | undefined)[] = [];
  for (const leg of singles) {
    if (!leg.quote.fills) continue;
    const route = routeOf([leg], amountIn);
    if (best[1] === undefined || !paysMore(best[1], route)) best[1] = route;
  }
  const sides =
    maxOrders < 2
      ? []
      : candidates(pair, amountIn, COMBINED)
          .map(({ pool, forward }) => sideOf(pool, forward))
          .filter((s) => s !== undefined);
  for (let k = 2; k <= Math.min(maxOrders, sides.length); k++) {
    for (const chosen of choices(sides.length, k)) {
      const group = chosen.map((i) => sides[i]!);
      const amounts = split(group, amountIn);
      if (amounts === undefined) continue;
      const route = routeOf(
        group.map((s, i) => legOf(s.pool, s.forward, amounts[i]!)),
        amountIn,
      );
      if (route.fills && (best[k] === undefined || !paysMore(best[k]!, route))) best[k] = route;
    }
  }
  let chosen: Route | undefined;
  let size = 0;
  for (let k = 1; k < best.length; k++) {
    const route = best[k];
    if (route === undefined) continue;
    if (chosen === undefined || paysMore(route, chosen, minGainBps * BigInt(k - size))) {
      chosen = route;
      size = k;
    }
  }
  if (chosen !== undefined) return chosen;

  // Nothing fills: the best single pool, to show why.
  const leastIn = pair.reduce(
    (most, { pool, forward }) => {
      const least = forward ? pool.terms.leastA : pool.terms.leastB;
      return most === undefined || least < most ? least : most;
    },
    undefined as bigint | undefined,
  )!;
  const big = singles.filter((leg) => leg.quote.reason !== "too small");
  const shown = (big.length > 0 ? big : singles).reduce((x, y) =>
    y.quote.amountOut > x.quote.amountOut ? y : x,
  );
  const reason = big.length > 0 ? shown.quote.reason : "too small";
  return routeOf([shown], amountIn, {
    fills: false,
    ...(reason ? { reason } : {}),
    ...(reason === "too small" ? { least: leastIn } : {}),
  });
}
