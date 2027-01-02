// A pair's one price, combined from all its pools: the price at which they would all agree if they
// traded only among themselves, fees left out, with what they hold of the pair's first token
// between them unchanged. Anyone can create a pool, at any price and over any range, so a pool's
// say is bounded by what it holds: to pull the price its way, the others must trade with it, and
// it can pay them no more than it has. Weighting pools by their value or their liquidity would let
// a pool with a narrow range at a silly price move the price far for next to nothing.
//
// That holds only while the others can trade with it, so a pool charging more than MOST_FEE_BPS is
// left out, unless every pool of the pair does: at a fee near 100% it could sit at any price with
// nobody to take it. One that counts can be traded with for a profit once it's further than that
// from the rest. And it holds only as far as the others have something to trade: once they've sold
// out of one token, past the end of their ranges, a pool beyond them sets the price with little in
// it, until someone trades with it. So this is a price to show and to value amounts at, never one
// to settle a trade or lend against.
//
// A pool trades on XS * YS = const (math.ts), which is x' * y' = L^2 with x' = XS / sqrtHigh and
// y' = YS / Q. At a price P, second per first, it holds L / sqrt(P) of x', less what its range
// leaves out, s * Q / sqrtHigh, and that only between the ends its reserves reach: none of the first
// token above its range, none of the second below it. So in u = 1 / sqrt(P) what each pool holds of
// the first token is L * u - c, clamped to [0, m], and their sum is linear in u between the ends,
// and never falls as u rises. The price is found exactly on that: the ends are sorted, the piece
// where the sum comes to what the pools hold now is found, and it's solved there. A pool the other
// way round from the pair holds the first token as its tokenB, which is y' less s * sqrtLow / Q,
// and the same holds of it with the two sides swapped. A pool whose curve is at a price of 0 or
// infinity can't trade at any other, so what it holds counts the same at every price, and it's
// left out; so is one that holds nothing.
//
// When the pools disagree, keeping the first token's total and keeping the second's give slightly
// different prices, as trading between them leaves a profit in one or the other. So that a pair
// has one price whichever way round it's shown, it's always worked out keeping the total of the
// token whose raw type is the lower in hex, and turned round for the other order. If a whole range
// of prices would do, as where the pools' liquidity has a gap, it's the geometric middle of the
// range, kept within the pools' own prices. The price always lies between the lowest and highest
// of the counted pools' own prices, and with one, or pools that all agree, it's exactly theirs.
//
// Bigints throughout, in fixed point to 2^-128 of a base unit, so it's the same everywhere.
import { type Price, RANGE_UNIT, type Reserves, spotPrice, type Terms } from "../math.ts";

const Q = RANGE_UNIT;
const SCALE = 128n;
const ONE = 1n << SCALE;
/** The bits the smaller of a price's two parts is cut to: ample for any price drawn or valued. */
const PRICE_BITS = 128n;
/** The highest fee, in hundredths of a percent, of a pool that counts: 5%. */
export const MOST_FEE_BPS = 500n;

/** What pairPrice reads of a pool: PoolInfo will do. Tokens are raw types in hex. */
export interface PricedPool {
  tokenA: string;
  tokenB: string;
  terms: Pick<Terms, "sqrtLow" | "sqrtHigh" | "feeBps">;
  reserves: Reserves;
}

/**
 * The pair's price, combined from every pool of `pools` that trades `first` and `second`: the
 * second token per the first, in base units. Undefined if none of them holds anything.
 */
export function pairPrice(
  pools: Iterable<PricedPool>,
  first: string,
  second: string,
): Price | undefined {
  const [x, y] = [first.toLowerCase(), second.toLowerCase()];
  if (x === y) return undefined;
  // Worked out keeping the total of the lower raw type, whichever is asked for first.
  const lower = x < y ? x : y;
  const chosen: { terms: PricedPool["terms"]; reserves: Reserves; flipped: boolean }[] = [];
  for (const p of pools) {
    const [a, b] = [p.tokenA.toLowerCase(), p.tokenB.toLowerCase()];
    if ((a === x && b === y) || (a === y && b === x))
      chosen.push({ terms: p.terms, reserves: p.reserves, flipped: a !== lower });
  }
  const price = combinedPrice(chosen);
  return price === undefined || x === lower ? price : { num: price.den, den: price.num };
}

/** A number n / d, kept as both, so that it can be compared exactly. */
interface Ratio {
  n: bigint;
  d: bigint;
}

const below = (p: Ratio, q: Ratio) => p.n * q.d < q.n * p.d;

/**
 * A pool's curve in u = 1 / sqrt(P), P in the pair's computing order: it holds l * u - c of the
 * first token, in fixed point, from u = c / l up to u = top / l, where it holds top - c, or without
 * end if `top` is undefined. `own` is its own price, in the same order, exactly.
 */
interface Curve {
  l: bigint;
  c: bigint;
  top: bigint | undefined;
  /** What it holds of the first token now, in fixed point, and where it is, u = (held + c) / l. */
  held: bigint;
  at: Ratio;
  own: Price;
}

function curveOf(terms: PricedPool["terms"], r: Reserves, flipped: boolean): Curve | undefined {
  if (r.a === 0n && r.b === 0n) return undefined;
  const { sqrtLow, sqrtHigh } = terms;
  // What a side's range leaves out, per share: Q / sqrtHigh of tokenA, and sqrtLow / Q of tokenB.
  const sideA = { held: r.a, num: Q, den: sqrtHigh };
  const sideB = { held: r.b, num: sqrtLow, den: Q };
  const [first, second] = flipped ? [sideB, sideA] : [sideA, sideB];
  if (first.den <= 0n || second.den <= 0n || first.num < 0n || second.num < 0n) return undefined;
  const s = r.shares;
  // Each side of the curve, x' and y', in fixed point.
  const virtual = (side: typeof first) => ((side.held * side.den + s * side.num) * ONE) / side.den;
  const [fx, fy] = [virtual(first), virtual(second)];
  if (fx <= 0n || fy <= 0n) return undefined;
  const c = (s * first.num * ONE) / first.den;
  const l = sqrt(fx * fy);
  if (l === 0n) return undefined;
  // Where it holds none of the second token: L^2 / (s * sqrtLow / Q), for a pool the pair's way.
  const endless = s === 0n || second.num === 0n;
  const top = endless ? undefined : max((fx * fy * second.den) / (s * second.num * ONE), fx);
  const own = spotPrice(terms as Terms, r);
  return {
    l,
    c,
    top,
    held: fx - c,
    at: { n: fx, d: l },
    own: flipped ? { num: own.den, den: own.num } : own,
  };
}

const max = (x: bigint, y: bigint) => (x > y ? x : y);

/**
 * The combined price of pools of one pair, each `flipped` if its tokenA is the pair's second, with
 * the pair's first token's total kept. For the pair's one price, the first is the lower raw type:
 * pairPrice sees to that. Undefined if none of them holds anything.
 */
export function combinedPrice(
  pools: readonly { terms: PricedPool["terms"]; reserves: Reserves; flipped: boolean }[],
): Price | undefined {
  const curvesOf = (from: typeof pools) =>
    from.flatMap((p) => curveOf(p.terms, p.reserves, p.flipped) ?? []);
  const tradable = curvesOf(pools.filter((p) => p.terms.feeBps <= MOST_FEE_BPS));
  const curves = tradable.length > 0 ? tradable : curvesOf(pools);
  if (curves.length === 0) return undefined;
  const asRatio = (p: Price): Ratio => ({ n: p.num, d: p.den });
  let [lowest, highest] = [curves[0]!.own, curves[0]!.own];
  for (const { own } of curves) {
    if (below(asRatio(own), asRatio(lowest))) lowest = own;
    if (below(asRatio(highest), asRatio(own))) highest = own;
  }
  // Pools that agree agree on their own price, exactly.
  if (!below(asRatio(lowest), asRatio(highest))) return reduced(lowest);
  const solved = shortened(solve(curves));
  // Rounding can't take it past the pools' own prices.
  if (below(asRatio(solved), asRatio(lowest))) return reduced(lowest);
  if (below(asRatio(highest), asRatio(solved))) return reduced(highest);
  return solved;
}

/**
 * The price at which the pools hold what they hold now of the first token between them. What they
 * would hold, F(u), is S * u - C on each piece between the curves' ends, S the sum of l over the
 * pools in range there, and C their c less what the pools past their ends hold, all of it.
 */
function solve(curves: readonly Curve[]): Price {
  type End = { u: Ratio; curve: Curve; starts: boolean };
  const ends: End[] = [];
  for (const curve of curves) {
    ends.push({ u: { n: curve.c, d: curve.l }, curve, starts: true });
    if (curve.top !== undefined)
      ends.push({ u: { n: curve.top, d: curve.l }, curve, starts: false });
  }
  ends.sort((p, q) => {
    const [x, y] = [p.u.n * q.u.d, q.u.n * p.u.d];
    return x < y ? -1 : x > y ? 1 : 0;
  });
  const total = curves.reduce((sum, c) => sum + c.held, 0n);
  // Between the pools' own positions, where the answer lies.
  let [least, most] = [curves[0]!.at, curves[0]!.at];
  for (const { at } of curves) {
    if (below(at, least)) least = at;
    if (below(most, at)) most = at;
  }
  let [S, C] = [0n, 0n];
  const pass = (e: End) => {
    if (e.starts) [S, C] = [S + e.curve.l, C + e.curve.c];
    else [S, C] = [S - e.curve.l, C - e.curve.top!];
  };
  // F(u) compared with the total, at u = n / d.
  const against = (u: Ratio) => S * u.n - C * u.d - total * u.d;
  let k = 0;
  // The least u at which F reaches the total...
  while (k < ends.length && against(ends[k]!.u) < 0n) pass(ends[k++]!);
  const from: Ratio = S === 0n ? { n: 0n, d: 1n } : { n: total + C, d: S };
  // ...and the most at which it's still no more, where a gap in the pools' liquidity ends.
  while (k < ends.length && against(ends[k]!.u) <= 0n) pass(ends[k++]!);
  const to: Ratio | undefined = S === 0n ? undefined : { n: total + C, d: S };
  const low = below(from, least) ? least : from;
  const high = to === undefined || below(most, to) ? most : to;
  // P = 1 / u^2, and the geometric middle of two prices is one over the product of their u's.
  return { num: low.d * high.d, den: low.n * high.n };
}

const bits = (n: bigint) => n.toString(2).length;

/** The price with its smaller part cut to PRICE_BITS, so its size stays bounded. */
function shortened(p: Price): Price {
  const cut = BigInt(Math.min(bits(p.num), bits(p.den))) - PRICE_BITS;
  return cut > 0n ? { num: p.num >> cut, den: p.den >> cut } : p;
}

function reduced(p: Price): Price {
  let [x, y] = [p.num, p.den];
  while (y !== 0n) [x, y] = [y, x % y];
  return x <= 1n ? p : { num: p.num / x, den: p.den / x };
}

/** The floor of the square root, from a first guess by bit length, as it may be beyond a float. */
function sqrt(n: bigint): bigint {
  if (n < 2n) return n;
  let x = 1n << BigInt(Math.ceil(bits(n) / 2));
  for (;;) {
    const next = (x + n / x) >> 1n;
    if (next >= x) return x;
    x = next;
  }
}
