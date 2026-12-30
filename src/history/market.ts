// A pair's market as the swap page shows it: candles and trade rows, and the price's change over a
// day. The price, and the candles' open, high, low and close, are its price pool's alone, so a
// pool made at a silly price can't draw on the chart; volume and the trades listed are every pool
// of the pair's, as swaps trade on all of them. Everything is in the pair's order, which may be a
// pool's own the other way round, and from fills only: deposits and withdrawals make no trades.
import type { Price } from "../math.ts";

import { DAY, type PricePoint, type Trade, type TradeHistory } from "./poolStats.ts";

/** A price as a number, for drawing only: never for amounts. */
export const priceNumber = (price: Price, decimalsA: number, decimalsB: number) =>
  (Number(price.num) / Number(price.den)) * 10 ** (decimalsA - decimalsB);

/** One over a price, exactly: tokenA per tokenB from tokenB per tokenA. */
export const invert = (p: Price): Price => ({ num: p.den, den: p.num });

export const INTERVALS = {
  "1m": 60_000,
  "5m": 5 * 60_000,
  "15m": 15 * 60_000,
  "1h": 3_600_000,
  "4h": 4 * 3_600_000,
  "1D": DAY,
} as const;
export type Interval = keyof typeof INTERVALS;
/** The most candles drawn: older time is left off rather than drawn flat for ever. */
export const MAX_CANDLES = 2_000;

/** How a pool is shown: which way round, and its own tokens' decimals and quote side. */
export interface Shown {
  /** Whether the pair's first token is the pool's tokenB. */
  flipped: boolean;
  /** The pool's own tokenA's and tokenB's decimal places. */
  decimalsA: number;
  decimalsB: number;
  /** Which of the pool's own sides is the quote token, whose amounts are the volume. */
  quoteSide: "a" | "b";
}

export interface Candle {
  /** The start of its interval, in milliseconds, on UTC boundaries. */
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  /** The quote token traded, in base units, exactly. */
  volume: bigint;
  trades: number;
}

/** A price in the pair's order, exactly: the second token per the first, in base units. */
export const shownPrice = (price: Price, flipped: boolean): Price =>
  flipped ? invert(price) : price;

/** A pool's price as a number of whole second tokens per first, for drawing only. */
export function drawn(price: Price, shown: Shown): number {
  const own = priceNumber(price, shown.decimalsA, shown.decimalsB);
  return shown.flipped ? 1 / own : own;
}

/** A trade as its pool would show it holding the pair's first token as its tokenA: exact. */
export function inPairOrder(t: Trade, flipped: boolean): Trade {
  if (!flipped) return t;
  return {
    ...t,
    forward: !t.forward,
    a: t.b,
    b: t.a,
    before: invert(t.before),
    after: invert(t.after),
  };
}

/**
 * Several pools' trades, each in the pair's order, as one history in the order they landed: by
 * block, then in the order the block settled them. Trades may be missing if any pool's are, and
 * are known from the earliest any pool's are.
 */
export function mergeHistories(
  histories: readonly { history: TradeHistory; flipped: boolean }[],
): TradeHistory {
  const trades = histories
    .flatMap(({ history, flipped }) => history.trades.map((t) => inPairOrder(t, flipped)))
    .sort((x, y) => x.height - y.height || x.seq - y.seq);
  const cuts = histories.flatMap(({ history: h }) =>
    h.cutBefore === undefined ? [] : [h.cutBefore],
  );
  return {
    trades,
    failed: histories.flatMap(({ history: h }) => h.failed).sort((x, y) => x - y),
    cutBefore: cuts.length === 0 ? undefined : Math.max(...cuts),
    from: Math.min(...histories.map(({ history: h }) => h.from)),
  };
}

/** One of a pair's pools, and whether the pair shows it the other way round from its own order. */
export interface PairPool {
  id: string;
  flipped: boolean;
}

/** What a pair's market is read from: PoolStats, in the page or in a history service. */
export type TradeSource = { tradeHistory(pool: string): TradeHistory | undefined };

/**
 * Every pool of a pair's trades over the week, in the pair's order, merged as they landed, or
 * undefined if none of the pools is known.
 */
export function pairHistory(
  stats: TradeSource,
  pools: readonly PairPool[],
): TradeHistory | undefined {
  const histories = pools.flatMap((p) => {
    const h = stats.tradeHistory(p.id);
    return h === undefined ? [] : [{ history: h, flipped: p.flipped }];
  });
  return histories.length === 0 ? undefined : mergeHistories(histories);
}

/**
 * The swap page's candles: the price pool's prices, from when its trades are known, with the
 * volume of every pool of the pair, `history`. `pricePool.price` is its price now, in the pair's
 * order, which the candles are flat at if it hasn't traded. Undefined if either isn't known.
 */
export function pairCandles(
  stats: TradeSource,
  history: TradeHistory | undefined,
  pricePool: (PairPool & { price: Price }) | undefined,
  options: Shown & { interval: Interval; now: number },
): Candle[] | undefined {
  const own = pricePool && stats.tradeHistory(pricePool.id);
  if (own === undefined || history === undefined) return undefined;
  const trades = own.trades.map((t) => inPairOrder(t, pricePool!.flipped));
  return candles(trades, {
    ...options,
    start: own.from,
    price: trades[0]?.before ?? pricePool!.price,
    volumes: history.trades,
  });
}

/** The price pool's highest and lowest price over the last day, in the pair's order, exactly. */
export interface DayRange {
  high: Price;
  low: Price;
  /** When it's from: a day ago, or since the pool's trades are known if that's shorter. */
  from: number;
  /** False if some of its trades since then couldn't be read. */
  complete: boolean;
}

/**
 * The price pool's range over the day before `now`, from the price the day opened at, after every
 * fill, and now, `pricePool.price`. As the candles, it's from that pool alone. Undefined if the
 * pool isn't known.
 */
export function dayRange(
  stats: TradeSource,
  pricePool: (PairPool & { price: Price }) | undefined,
  now: number,
): DayRange | undefined {
  const own = pricePool && stats.tradeHistory(pricePool.id);
  if (own === undefined) return undefined;
  const from = Math.max(now - DAY, own.from, own.cutBefore ?? 0);
  let [high, low] = [pricePool!.price, pricePool!.price];
  const see = (p: Price) => {
    if (p.num * high.den > high.num * p.den) high = p;
    if (p.num * low.den < low.num * p.den) low = p;
  };
  for (const t of own.trades) {
    if (t.time < from) continue;
    // What each opened at too, so the first gives the price the day began with.
    see(shownPrice(t.before, pricePool!.flipped));
    see(shownPrice(t.after, pricePool!.flipped));
  }
  return { high, low, from, complete: !own.failed.some((t) => t >= from) };
}

/** Trades to a page of the swap page's list. */
export const TRADE_PAGE = 10;

/** `limit` trades, oldest first, from `offset` back from the newest of `trades`, oldest first. */
export function tradesBack(trades: readonly Trade[], offset: number, limit: number): Trade[] {
  const end = Math.max(0, trades.length - offset);
  return trades.slice(Math.max(0, end - limit), end);
}

/**
 * Candles from `start` to `now`, every interval drawn so time runs on, oldest first: each opens at
 * the one before's close and closes at the price after its last fill, with every fill's price in
 * its high and low, those settled together in one block too. An interval without fills is flat,
 * with no volume, and the last runs to now. `price` is the pool's price before the first fill, or
 * now if there are none. At most MAX_CANDLES, the newest. Volume and the count of trades are of
 * `volumes` if given, such as every pool of the pair's, in the same order as `trades`, and
 * otherwise of `trades`.
 */
export function candles(
  trades: readonly Trade[],
  options: Shown & {
    interval: Interval;
    start: number;
    now: number;
    price: Price;
    volumes?: readonly Trade[];
  },
): Candle[] {
  const volumes = options.volumes ?? trades;
  const step = INTERVALS[options.interval];
  const last = Math.floor(options.now / step) * step;
  let first = Math.floor(Math.min(options.start, options.now) / step) * step;
  if ((last - first) / step + 1 > MAX_CANDLES) first = last - (MAX_CANDLES - 1) * step;
  let close = drawn(options.price, options);
  let i = 0;
  let j = 0;
  while (j < volumes.length && volumes[j]!.time < first) j++;
  // Fills before the first candle only set where it opens.
  for (; i < trades.length && trades[i]!.time < first; i++)
    close = drawn(trades[i]!.after, options);
  if (i === 0 && trades.length > 0 && trades[0]!.time >= first)
    close = drawn(trades[0]!.before, options);
  const out: Candle[] = [];
  for (let time = first; time <= last; time += step) {
    const candle: Candle = {
      time,
      open: close,
      high: close,
      low: close,
      close,
      volume: 0n,
      trades: 0,
    };
    for (; i < trades.length && trades[i]!.time < time + step; i++) {
      const t = trades[i]!;
      const p = drawn(t.after, options);
      candle.high = Math.max(candle.high, p);
      candle.low = Math.min(candle.low, p);
      candle.close = p;
    }
    for (; j < volumes.length && volumes[j]!.time < time + step; j++) {
      candle.volume += volumes[j]![options.quoteSide];
      candle.trades++;
    }
    close = candle.close;
    out.push(candle);
  }
  return out;
}

/** The quote token traded by fills from `from` on, exclusive, to `now`: as PoolStats counts it. */
export const volumeSince = (
  trades: readonly Trade[],
  quoteSide: "a" | "b",
  from: number,
  now: number,
) =>
  trades.filter((t) => t.time > from && t.time <= now).reduce((sum, t) => sum + t[quoteSide], 0n);

/** One trade as the history lists it, in the pair's order. */
export interface TradeRow {
  key: string;
  time: number;
  /** Whether it sold the pair's first token, or bought it. */
  side: "Buy" | "Sell";
  /** What it moved of the first token and of the second, in base units. */
  first: bigint;
  second: bigint;
  /** The price it got, all in: second per first, in base units, exact. */
  price: Price;
  /** Its value in the quote token's base units. */
  value: bigint;
  /** Whether it's one of the tickets saved in this browser. */
  mine: boolean;
}

/** A ticket's id for an order's: the same number, as 64 hex digits. */
export const ticketId = (id: bigint) => id.toString(16).padStart(64, "0");

/**
 * The trades newest first, each marked if its order's id is one of `mine`: the ids of the tickets
 * saved in this browser, which never leave it.
 */
export function tradeRows(
  trades: readonly Trade[],
  shown: Pick<Shown, "flipped" | "quoteSide">,
  mine: ReadonlySet<string>,
): TradeRow[] {
  return [...trades].reverse().map((t) => {
    const [first, second] = shown.flipped ? [t.b, t.a] : [t.a, t.b];
    const id = ticketId(t.id);
    return {
      // Two parts of an order can fill in one block, in two pools.
      key: `${t.height}:${id}:${t.seq}`,
      time: t.time,
      // Paying tokenA sells it; when it's shown second, that buys the first.
      side: t.forward !== shown.flipped ? "Sell" : "Buy",
      first,
      second,
      price: { num: second, den: first },
      value: t[shown.quoteSide],
      mine: mine.has(id),
    };
  });
}

/** The price's change over a day, or since the pool was first known if that's shorter. */
export interface Change {
  /** The price now over the price then, less one. */
  change: number;
  /** When "then" is. */
  from: number;
  /** Whether that's a whole day ago, rather than when the pool was created or first seen. */
  day: boolean;
}

/**
 * The change from the price a day before `now` to `price`, from the pool's price points, which
 * start with its price when it was first known: both in the pool's own order, and the change in
 * the pair's, `flipped` or not. Undefined if there are no points.
 */
export function dayChange(
  points: readonly PricePoint[],
  price: Price,
  now: number,
  flipped: boolean,
): Change | undefined {
  if (points.length === 0) return undefined;
  const since = now - DAY;
  let then = points[0]!;
  const day = then.t <= since;
  for (const p of points) if (p.t <= since) then = p;
  // now / then - 1, worked out in bigints so 60,000 and 0.04 are as exact as each other.
  const [now_, then_] = flipped ? [invert(price), invert(then.price)] : [price, then.price];
  const num = now_.num * then_.den;
  const den = now_.den * then_.num;
  if (den === 0n) return undefined;
  const scale = 10n ** 12n;
  const ratio = Number((num * scale) / den) / Number(scale);
  return { change: ratio - 1, from: day ? since : then.t, day };
}
