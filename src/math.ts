// The exchange's arithmetic, in exact bigints, rounding exactly as the contract checks it. A pool
// trades as a constant-product pool on its reserves, each made larger by what its range leaves
// out: XS = x * sqrtHigh + s * Q and YS = y * Q + s * sqrtLow, with Q = RANGE_UNIT and s its
// shares.
import { MAX_U64 } from "./constants.ts";
import { toHex } from "./hex.ts";

export const RANGE_UNIT = 65_536n;
const Q = RANGE_UNIT;
const BPS = 10_000n;

export interface Terms {
  tokenA: Uint8Array;
  tokenB: Uint8Array;
  sqrtLow: bigint;
  sqrtHigh: bigint;
  feeBps: bigint;
  leastA: bigint;
  leastB: bigint;
  leastShares: bigint;
  /** The least an entry tips whoever settles it, in tokenA or in tokenB: see leastTipOf. */
  leastTipA: bigint;
  leastTipB: bigint;
}
/** A pool's reserves in base units, and its shares, which are also its liquidity. */
export interface Reserves {
  a: bigint;
  b: bigint;
  shares: bigint;
}
/** `num` base units of tokenB per `den` base units of tokenA. */
export interface Price {
  num: bigint;
  den: bigint;
}

export function isqrt(n: bigint): bigint {
  if (n < 0n) throw new Error("isqrt of a negative number");
  if (n < 2n) return n;
  let x = BigInt(Math.floor(Math.sqrt(Number(n))));
  for (;;) {
    const next = (x + n / x) >> 1n;
    if (next === x || next === x + 1n) break;
    x = next;
  }
  while (x * x > n) x--;
  while ((x + 1n) * (x + 1n) <= n) x++;
  return x;
}

const ceilDiv = (n: bigint, d: bigint) => (n + d - 1n) / d;
const min = (x: bigint, y: bigint) => (x < y ? x : y);

/** The range from price `low` to price `high`, widened to whole units so it covers both. */
export function rangeBetween(low: Price, high: Price): { sqrtLow: bigint; sqrtHigh: bigint } {
  const sqrtLow = isqrt((low.num * Q * Q) / low.den);
  const root = isqrt((high.num * Q * Q) / high.den);
  return { sqrtLow, sqrtHigh: root * root * high.den === high.num * Q * Q ? root : root + 1n };
}

/** The contract's rangeHolds: whether reserves x and y hold at s shares. */
export const rangeHolds = (
  t: Pick<Terms, "sqrtLow" | "sqrtHigh">,
  x: bigint,
  y: bigint,
  s: bigint,
) => (x * t.sqrtHigh + s * Q) * (y * Q + s * t.sqrtLow) >= s * s * t.sqrtHigh * Q;

/** The shares a pool is created with for x and y: the most its range holds at. */
export function liquidityOf(t: Pick<Terms, "sqrtLow" | "sqrtHigh">, x: bigint, y: bigint): bigint {
  let low = 0n;
  let high = 1n;
  while (rangeHolds(t, x, y, high)) high *= 2n;
  while (high - low > 1n) {
    const middle = (low + high) / 2n;
    if (rangeHolds(t, x, y, middle)) low = middle;
    else high = middle;
  }
  return low;
}

/** The pool's price now, in tokenB per tokenA. */
export function spotPrice(t: Terms, held: Reserves): Price {
  const xs = held.a * t.sqrtHigh + held.shares * Q;
  const ys = held.b * Q + held.shares * t.sqrtLow;
  return { num: ys * t.sqrtHigh, den: xs * Q };
}

function curve(
  t: Terms,
  shares: bigint,
  forward: boolean,
  reserveIn: bigint,
  reserveOut: bigint,
  amountIn: bigint,
) {
  const [x, y] = forward ? [reserveIn, reserveOut] : [reserveOut, reserveIn];
  const xs = x * t.sqrtHigh + shares * Q;
  const ys = y * Q + shares * t.sqrtLow;
  const [virtualIn, virtualOut, scaleIn, scaleOut] = forward
    ? [xs, ys, t.sqrtHigh, Q]
    : [ys, xs, Q, t.sqrtHigh];
  const added = amountIn * scaleIn * (BPS - t.feeBps);
  return { virtualIn, virtualOut, scaleIn, scaleOut, added };
}

/**
 * The most a pool pays for `amountIn` at these reserves: the largest `out` with
 * out * per <= due, as the contract's offerFor and offers check, and no more than it holds.
 */
export function amountOut(t: Terms, held: Reserves, forward: boolean, amountIn: bigint): bigint {
  const [reserveIn, reserveOut] = forward ? [held.a, held.b] : [held.b, held.a];
  const { virtualIn, virtualOut, scaleOut, added } = curve(
    t,
    held.shares,
    forward,
    reserveIn,
    reserveOut,
    amountIn,
  );
  const out = (added * virtualOut) / ((virtualIn * BPS + added) * scaleOut);
  return min(out, reserveOut);
}

/**
 * An order as settling it needs it: the contract's Order will do. Its price is leastOut / amountIn,
 * whatever is left of it.
 */
export interface OrderTerms {
  sells: Uint8Array;
  buys: Uint8Array;
  amountIn: bigint;
  tip: bigint;
  leastOut: bigint;
  waits: boolean;
}

/**
 * An order as it stands in a queue or rests: what's `left` of it to sell, what's left of its `tip`,
 * and its `origin`, 0 as placed. The queues and the resting set store entryId of these four.
 */
export interface OrderEntry<O extends OrderTerms = OrderTerms> {
  order: O;
  left: bigint;
  tip: bigint;
  origin: bigint;
}

/** An order as placed: all of it and all of its tip left, origin 0. */
export const placed = <O extends OrderTerms>(order: O): OrderEntry<O> => ({
  order,
  left: order.amountIn,
  tip: order.tip,
  origin: 0n,
});

/** Whether an order sells a pool's tokenA, or undefined if the pool doesn't trade its tokens. */
export function sellsA(
  t: Pick<Terms, "tokenA" | "tokenB">,
  order: Pick<OrderTerms, "sells" | "buys">,
) {
  const [a, b, sells, buys] = [t.tokenA, t.tokenB, order.sells, order.buys].map(toHex);
  return sells === a && buys === b ? true : sells === b && buys === a ? false : undefined;
}

const forwardOf = (t: Terms, order: OrderTerms) => {
  const forward = sellsA(t, order);
  if (forward === undefined) throw new Error("The pool doesn't trade the order's tokens");
  return forward;
};

/** The least a pool takes of a token, and the least tip, for an order selling its tokenA or not. */
export const leastOf = (t: Terms, forward: boolean) =>
  forward ? { least: t.leastA, leastTip: t.leastTipA } : { least: t.leastB, leastTip: t.leastTipB };

/** A pool's reserves on its curve, the input's first, as the contract's scaled computes them. */
export interface Scaled {
  virtualIn: bigint;
  virtualOut: bigint;
  scaleIn: bigint;
  scaleOut: bigint;
}

export function scaled(t: Terms, held: Reserves, forward: boolean): Scaled {
  const [reserveIn, reserveOut] = forward ? [held.a, held.b] : [held.b, held.a];
  const { virtualIn, virtualOut, scaleIn, scaleOut } = curve(
    t,
    held.shares,
    forward,
    reserveIn,
    reserveOut,
    0n,
  );
  return { virtualIn, virtualOut, scaleIn, scaleOut };
}

/**
 * The contract's accepts: whether the pool would sell `amount` of `order` at no worse than the
 * order's own price, before what it pays is rounded down. It holds from 0 up to a largest amount,
 * and for none above it.
 */
export function accepts(t: Terms, held: Reserves, order: OrderTerms, amount: bigint): boolean {
  const forward = forwardOf(t, order);
  const [reserveIn, reserveOut] = forward ? [held.a, held.b] : [held.b, held.a];
  const s = scaled(t, held, forward);
  const net = BPS - t.feeBps;
  return (
    reserveIn + amount <= MAX_U64 &&
    amount * order.leastOut <= reserveOut * order.amountIn &&
    order.leastOut * (s.virtualIn * BPS + amount * s.scaleIn * net) * s.scaleOut <=
      s.scaleIn * net * s.virtualOut * order.amountIn
  );
}

/** The largest amount up to `most` the pool accepts of `order`, by bisection, or 0 if none. */
export function largestAccepted(t: Terms, held: Reserves, order: OrderTerms, most: bigint): bigint {
  if (accepts(t, held, order, most)) return most;
  let [low, high] = [0n, most];
  while (high - low > 1n) {
    const middle = (low + high) / 2n;
    if (accepts(t, held, order, middle)) low = middle;
    else high = middle;
  }
  return low;
}

/**
 * Whether an entry may fill in part in a pool: only if its order waits, at least the pool's least
 * would be left, and every part the pool's least or more is worth at least a unit at its price.
 */
export function splits(t: Terms, entry: OrderEntry): boolean {
  const { least } = leastOf(t, forwardOf(t, entry.order));
  const { order, left } = entry;
  return order.waits && left >= 2n * least && least * order.leastOut >= order.amountIn;
}

/**
 * How much of an entry fills at its turn at these reserves: all that's left if the pool accepts
 * it, or else, if it may split, the largest part the pool accepts, at least the pool's least and
 * leaving at least that, or else nothing.
 */
export function partOf(t: Terms, held: Reserves, entry: OrderEntry): bigint {
  const { order, left } = entry;
  if (accepts(t, held, order, left)) return left;
  const { least } = leastOf(t, forwardOf(t, order));
  if (!splits(t, entry) || !accepts(t, held, order, least)) return 0n;
  const largest = largestAccepted(t, held, order, left);
  return largest < left - least ? largest : left - least;
}

/** An entry as a settle slot takes it: the part it sells, what that's paid and its tip's share. */
export type SlotOf<O extends OrderTerms = OrderTerms> = OrderEntry<O> & {
  part: bigint;
  amountOut: bigint;
  tipShare: bigint;
};

/** What an entry's turn does, as the contract allows only one way. */
export interface Turn<O extends OrderTerms = OrderTerms> {
  slot: SlotOf<O>;
  /** The reserves after it. */
  held: Reserves;
  /** What it tips whoever settles it, in the token it sells. */
  tipped: bigint;
  /**
   * The coin it pays `order.to`: `amountOut` of what it buys if anything filled, or a refund of
   * what's left of what it sells if it doesn't wait and can't be filled. None if it rests unfilled.
   */
  pays?: { sells: boolean; value: bigint };
  /**
   * What rests after it, if anything: what's left of the order and of its tip, and whether it has a
   * new origin, originOf the pool and the turn, or keeps the one it had.
   */
  rests?: { left: bigint; tip: bigint; renamed: boolean };
}

/**
 * The one way an entry can settle at its turn at these reserves. A fill pays exactly the pool's
 * offer for the part, or all of its reserve if that's less. The first turn of an order as placed
 * tips the pool's least tip for the token it sells, or all of its tip if that's less; then what's
 * left of the tip, the pot, pays pot * part / left, rounded down. An entry that leaves for good,
 * filled whole or refunded, tips all that's left of its tip.
 */
export function settleEntry<O extends OrderTerms>(
  t: Terms,
  held: Reserves,
  entry: OrderEntry<O>,
): Turn<O> {
  const { order, left, tip, origin } = entry;
  const forward = forwardOf(t, order);
  const { leastTip } = leastOf(t, forward);
  const part = partOf(t, held, entry);
  const out = part > 0n ? amountOut(t, held, forward, part) : 0n;
  const first = origin === 0n;
  const turnTip = first ? min(tip, leastTip) : 0n;
  const pot = tip - turnTip;
  const tipShare = (pot * part) / left;
  const slot: SlotOf<O> = { ...entry, part, amountOut: out, tipShare };
  const after = forward
    ? { a: held.a + part, b: held.b - out, shares: held.shares }
    : { a: held.a - out, b: held.b + part, shares: held.shares };
  const pays =
    part > 0n
      ? { pays: { sells: false, value: out } }
      : order.waits
        ? {}
        : { pays: { sells: true, value: left } };
  if (!order.waits || part === left) return { slot, held: after, tipped: tip, ...pays };
  const tipLeft = pot - tipShare;
  return {
    slot,
    held: after,
    tipped: tip - tipLeft,
    ...pays,
    rests: { left: left - part, tip: tipLeft, renamed: first || part > 0n },
  };
}

/** settleEntry for an order as placed: what it sells and is paid now, and the reserves after. */
export function settleOrder(t: Terms, held: Reserves, order: OrderTerms) {
  const turn = settleEntry(t, held, placed(order));
  return { part: turn.slot.part, amountOut: turn.slot.amountOut, held: turn.held, turn };
}

/** The most shares a deposit's amounts both cover. A reserve of 0 puts no bound on them. */
export function sharesCovered(held: Reserves, amountA: bigint, amountB: bigint): bigint {
  const bounds = [
    ...(held.a > 0n ? [(amountA * held.shares) / held.a] : []),
    ...(held.b > 0n ? [(amountB * held.shares) / held.b] : []),
  ];
  if (bounds.length === 0) throw new Error("A pool with both reserves at 0");
  return bounds.reduce(min);
}

/** How a deposit settles at these reserves: what the settler states, and what it pays back. */
export function settleDeposit(
  held: Reserves,
  d: { amountA: bigint; amountB: bigint; leastShares: bigint },
) {
  const shares = sharesCovered(held, d.amountA, d.amountB);
  const refund = {
    shares,
    takeA: 0n,
    takeB: 0n,
    mints: false,
    refundA: d.amountA,
    refundB: d.amountB,
    held,
  };
  if (shares < d.leastShares || held.shares + shares > MAX_U64) return refund;
  const takeA = ceilDiv(shares * held.a, held.shares);
  const takeB = ceilDiv(shares * held.b, held.shares);
  // The contract checks what the shares need whenever they're enough, even if a reserve overflows.
  if (held.a + takeA > MAX_U64 || held.b + takeB > MAX_U64) return { ...refund, takeA, takeB };
  const after = { a: held.a + takeA, b: held.b + takeB, shares: held.shares + shares };
  return {
    shares,
    takeA,
    takeB,
    mints: true,
    refundA: d.amountA - takeA,
    refundB: d.amountB - takeB,
    held: after,
  };
}

/**
 * A withdrawal's part of each reserve, rounded down, and the reserves it leaves. Its tips come out
 * of those parts as far as they go, and `to` is paid the rest, `toA` and `toB`.
 */
export function settleWithdrawal(
  held: Reserves,
  w: { shares: bigint; tipA?: bigint; tipB?: bigint },
) {
  const outA = (w.shares * held.a) / held.shares;
  const outB = (w.shares * held.b) / held.shares;
  const tipA = min(outA, w.tipA ?? 0n);
  const tipB = min(outB, w.tipB ?? 0n);
  return {
    outA,
    outB,
    tipA,
    tipB,
    toA: outA - tipA,
    toB: outB - tipB,
    held: { a: held.a - outA, b: held.b - outB, shares: held.shares - w.shares },
  };
}

/**
 * The tips a deposit states: those given, and 0 for a side not given. Given neither, the pool's
 * least tip on one side, which is all the contract asks of a deposit: the side whose least tip is
 * worth less at the pool's price now, or no tip at all if the pool asks for none on some side.
 */
export function liquidityTips(
  t: Terms,
  held: Reserves,
  chosen: { tipA?: bigint | undefined; tipB?: bigint | undefined } = {},
): { tipA: bigint; tipB: bigint } {
  if (chosen.tipA !== undefined || chosen.tipB !== undefined)
    return { tipA: chosen.tipA ?? 0n, tipB: chosen.tipB ?? 0n };
  if (t.leastTipA === 0n || t.leastTipB === 0n) return { tipA: 0n, tipB: 0n };
  // In tokenB: leastTipA is worth leastTipA * num / den.
  const spot = spotPrice(t, held);
  return t.leastTipA * spot.num <= t.leastTipB * spot.den
    ? { tipA: t.leastTipA, tipB: 0n }
    : { tipA: 0n, tipB: t.leastTipB };
}

/** Whether a deposit's tips meet its pool's least: either side is enough. */
export const tipsMeet = (t: Terms, tips: { tipA: bigint; tipB: bigint }) =>
  tips.tipA >= t.leastTipA || tips.tipB >= t.leastTipB;

/**
 * The tips a withdrawal states: those given, and the pool's least for a side not given. A
 * withdrawal must meet the least on both sides, as each is paid only out of what that side pays.
 */
export const withdrawalTips = (
  t: Terms,
  chosen: { tipA?: bigint | undefined; tipB?: bigint | undefined } = {},
) => ({ tipA: chosen.tipA ?? t.leastTipA, tipB: chosen.tipB ?? t.leastTipB });

/** Whether a withdrawal's tips meet its pool's least: on both sides. */
export const withdrawalTipsMeet = (t: Terms, tips: { tipA: bigint; tipB: bigint }) =>
  tips.tipA >= t.leastTipA && tips.tipB >= t.leastTipB;

/** What a swap of `amountIn` would get now, and the least to accept with `slippageBps`. */
export interface SwapQuote {
  amountOut: bigint;
  /** The least to accept: `amountOut` less the slippage, rounded up, and at least 1. */
  leastOut: bigint;
  /**
   * What the order tips whoever settles it, in the token sold, on top of `amountIn`: the pool's
   * least, `leastTip`, unless a larger one was asked for.
   */
  tip: bigint;
  leastTip: bigint;
  /** What placing it pays in all, in the token sold: `amountIn` and `tip`. */
  cost: bigint;
  /** The fee kept by the pool, in the input token. */
  fee: bigint;
  /** How much worse than the price now this trade is, in basis points, rounded up. */
  priceImpactBps: bigint;
  /** The average price the trade gets, in tokenB per tokenA. */
  price: Price;
  /** Whether a market order for this would be filled now: if not, `reason` says why. */
  fills: boolean;
  reason?: "too small" | "tip too small" | "nothing out" | "pool too full" | "empties the pool";
}

const checkTip = (tip: bigint) => {
  if (typeof tip !== "bigint" || tip < 0n || tip > MAX_U64)
    throw new RangeError("A tip is from 0 to 2^64 - 1");
};

/**
 * What selling `amountIn` in this pool pays now, as a market order: one that asks `leastOut` and
 * doesn't wait. It tips the pool's least for the token sold, or `tip` if that's given.
 */
export function quoteSwap(
  t: Terms,
  held: Reserves,
  forward: boolean,
  amountIn: bigint,
  slippageBps = 50n,
  tip?: bigint,
): SwapQuote {
  if (amountIn <= 0n || amountIn > MAX_U64) throw new RangeError("An amount is from 1 to 2^64 - 1");
  if (slippageBps < 0n || slippageBps >= BPS)
    throw new RangeError("Slippage is from 0 to 9,999 basis points");
  const { least, leastTip } = leastOf(t, forward);
  const tipped = tip ?? leastTip;
  checkTip(tipped);
  const out = amountOut(t, held, forward, amountIn);
  const reserveIn = forward ? held.a : held.b;
  const reserveOut = forward ? held.b : held.a;
  const leastOut = out === 0n ? 1n : ceilDiv(out * (BPS - slippageBps), BPS);
  const fee = ceilDiv(amountIn * t.feeBps, BPS);
  const spot = spotPrice(t, held);
  // Out per in, against the spot rate of the same direction.
  const [num, den] = forward
    ? [out * spot.den, amountIn * spot.num]
    : [out * spot.num, amountIn * spot.den];
  const priceImpactBps = den === 0n ? 0n : num >= den ? 0n : ceilDiv((den - num) * BPS, den);
  const price = forward
    ? { num: out, den: amountIn }
    : { num: amountIn, den: out === 0n ? 1n : out };
  const reason =
    amountIn < least
      ? "too small"
      : tipped < leastTip
        ? "tip too small"
        : out === 0n
          ? "nothing out"
          : reserveIn + amountIn > MAX_U64
            ? "pool too full"
            : out === reserveOut
              ? "empties the pool"
              : undefined;
  return {
    amountOut: out,
    leastOut,
    tip: tipped,
    leastTip,
    cost: amountIn + tipped,
    fee,
    priceImpactBps,
    price,
    fills: reason === undefined,
    ...(reason ? { reason } : {}),
  };
}

/**
 * The least out for a limit order selling `amountIn` at no worse than `limit`, in tokenB per
 * tokenA, rounded up so the order never sells below it. `fillsNow` says whether the pool would
 * fill all of it now, and `partNow` how much it would fill if it waits: the largest part the pool
 * pays the limit for, if the pool allows it to split, or else all or nothing. It tips the pool's
 * least for the token sold, or `tip` if that's given.
 */
export function limitOrder(
  t: Terms,
  held: Reserves,
  forward: boolean,
  amountIn: bigint,
  limit: Price,
  tip?: bigint,
) {
  if (amountIn <= 0n || amountIn > MAX_U64) throw new RangeError("An amount is from 1 to 2^64 - 1");
  if (limit.num <= 0n || limit.den <= 0n) throw new RangeError("A price is above 0");
  const leastOut = forward
    ? ceilDiv(amountIn * limit.num, limit.den)
    : ceilDiv(amountIn * limit.den, limit.num);
  if (leastOut > MAX_U64) throw new RangeError("That price asks for more than one coin can hold");
  const { leastTip } = leastOf(t, forward);
  const tipped = tip ?? leastTip;
  checkTip(tipped);
  const [sells, buys] = forward ? [t.tokenA, t.tokenB] : [t.tokenB, t.tokenA];
  const order = { sells, buys, amountIn, tip: tipped, leastOut, waits: true };
  const now = settleOrder(t, held, order);
  return {
    leastOut,
    amountOutNow: amountOut(t, held, forward, amountIn),
    fillsNow: now.part === amountIn,
    partNow: now.part,
    tip: tipped,
    leastTip,
    cost: amountIn + tipped,
  };
}

/** What depositing `amountA`, or `amountB`, would take of the other, and mint, now. */
export interface DepositQuote {
  amountA: bigint;
  amountB: bigint;
  /**
   * What it tips whoever settles it, in each token, on top of the amounts: see liquidityTips. A
   * deposit pays its tips whether it mints or not.
   */
  tipA: bigint;
  tipB: bigint;
  shares: bigint;
  /** The least shares to accept with the slippage given, and never under the pool's least. */
  leastShares: bigint;
  refundA: bigint;
  refundB: bigint;
  /** Whether the deposit would mint now: if not, `reason` says why. */
  mints: boolean;
  reason?: "too small" | "tip too small" | "pool too full";
}

/**
 * The deposit that matches `amount` of one token at the reserves now. Both amounts must be above 0,
 * so when a reserve is 0 the other side is 1 base unit, which is refunded. Its tips are `tips`, or
 * by default the pool's least on one side, as liquidityTips says.
 */
export function quoteDeposit(
  t: Terms,
  held: Reserves,
  side: "a" | "b",
  amount: bigint,
  slippageBps = 50n,
  tips: { tipA?: bigint; tipB?: bigint } = {},
): DepositQuote {
  if (amount <= 0n || amount > MAX_U64) throw new RangeError("An amount is from 1 to 2^64 - 1");
  if (slippageBps < 0n || slippageBps >= BPS)
    throw new RangeError("Slippage is from 0 to 9,999 basis points");
  const reserve = side === "a" ? held.a : held.b;
  const other = side === "a" ? held.b : held.a;
  const shares = reserve === 0n ? 0n : (amount * held.shares) / reserve;
  const matching = reserve === 0n ? 0n : ceilDiv(shares * other, held.shares);
  const needed = matching > 0n ? matching : 1n;
  const [amountA, amountB] = side === "a" ? [amount, needed] : [needed, amount];
  if (amountA > MAX_U64 || amountB > MAX_U64)
    throw new RangeError("The other side needs more than one coin can hold");
  const { tipA, tipB } = liquidityTips(t, held, tips);
  checkTip(tipA);
  checkTip(tipB);
  if (amountA + tipA > MAX_U64 || amountB + tipB > MAX_U64)
    throw new RangeError("A side and its tip need more than one coin can hold");
  const due = settleDeposit(held, { amountA, amountB, leastShares: 1n });
  const least = ceilDiv(due.shares * (BPS - slippageBps), BPS);
  const leastShares = least > t.leastShares ? least : t.leastShares;
  // The contract takes a deposit only if one side meets its pool's least order.
  const big = amountA >= t.leastA || amountB >= t.leastB;
  const reason =
    !big || due.shares < t.leastShares
      ? "too small"
      : !tipsMeet(t, { tipA, tipB })
        ? "tip too small"
        : !due.mints
          ? "pool too full"
          : undefined;
  return {
    amountA,
    amountB,
    tipA,
    tipB,
    shares: due.shares,
    leastShares,
    refundA: due.refundA,
    refundB: due.refundB,
    mints: reason === undefined,
    ...(reason ? { reason } : {}),
  };
}

/**
 * What handing in `shares` pays now, and why a withdrawal of them can't go ahead, if it can't.
 * `outA` and `outB` are their part of each reserve, and `toA` and `toB` what the provider is paid
 * of it, net of the tips `tipA` and `tipB` it states: `tips`, and the pool's least for a side not
 * given, as withdrawalTips says. Each tip comes out of its side's part, as far as it goes. Given
 * the shares the user `owns`, `strands` says the rest would be under the pool's least withdrawal,
 * so could never be withdrawn alone: an app can offer to withdraw all of them instead.
 */
export function quoteWithdrawal(
  t: Terms,
  held: Reserves,
  shares: bigint,
  owns?: bigint,
  tips: { tipA?: bigint; tipB?: bigint } = {},
) {
  if (shares <= 0n || shares > MAX_U64) throw new RangeError("Shares are from 1 to 2^64 - 1");
  const stated = withdrawalTips(t, tips);
  checkTip(stated.tipA);
  checkTip(stated.tipB);
  const { outA, outB, toA, toB } = settleWithdrawal(held, {
    shares: shares < held.shares ? shares : held.shares,
    ...stated,
  });
  const reason =
    shares < t.leastShares
      ? "too small"
      : shares > held.shares
        ? "more than the pool"
        : !withdrawalTipsMeet(t, stated)
          ? "tip too small"
          : toA === 0n && toB === 0n
            ? "pays nothing"
            : undefined;
  const rest = owns === undefined ? 0n : owns - shares;
  const strands = rest > 0n && rest < t.leastShares;
  return {
    outA,
    outB,
    tipA: stated.tipA,
    tipB: stated.tipB,
    toA,
    toB,
    ok: reason === undefined,
    strands,
    ...(reason ? { reason } : {}),
  };
}

/** What a holding of `shares` is worth now: its part of each reserve. */
export const shareValue = (held: Reserves, shares: bigint) => settleWithdrawal(held, { shares });
