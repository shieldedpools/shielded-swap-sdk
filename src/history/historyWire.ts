// The history service's answers as they travel, written by the service and read back by the
// page, both from this file so that what one writes the other reads back exactly. Amounts are
// decimal strings, as JSON has no bigints, and prices drawn on a chart are numbers, or a string for
// one JSON can't hold, such as the Infinity of an empty pool's inverted price.
//
// Candles and value locked over time are long and change mostly at their newest end, so a page that
// has them already asks for what may have changed since, and keeps the rest.
import { toHex } from "../hex.ts";
import type { Price, Terms } from "../math.ts";

import type { Candle, DayRange, PairPool, TradeSource } from "./market.ts";
import {
  DAY,
  type Lifetime,
  type PoolStatsResult,
  type PricePoint,
  type Settlement,
  type Trade,
  type TvlPoint,
} from "./poolStats.ts";

/** A number of base units, exactly, in decimal. */
export type Amount = string;
/** A number, or "Infinity", "-Infinity" or "NaN". */
export type Real = number | string;

export const real = (n: number): Real => (Number.isFinite(n) ? n : String(n));
export const readReal = (r: Real): number => (typeof r === "number" ? r : Number(r));

export interface WirePrice {
  num: Amount;
  den: Amount;
}
export const wirePrice = (p: Price): WirePrice => ({
  num: p.num.toString(),
  den: p.den.toString(),
});
export const readPrice = (p: WirePrice): Price => ({ num: BigInt(p.num), den: BigInt(p.den) });

export type WireDayRange = Omit<DayRange, "high" | "low"> & { high: WirePrice; low: WirePrice };
export const wireDayRange = (d: DayRange): WireDayRange => ({
  ...d,
  high: wirePrice(d.high),
  low: wirePrice(d.low),
});
export const readDayRange = (w: WireDayRange): DayRange => ({
  high: readPrice(w.high),
  low: readPrice(w.low),
  from: w.from,
});

export interface WirePoint {
  t: number;
  price: WirePrice;
}

/**
 * Of a pair's price points, only those dayChange reads at `now`: the first, and the last a day or
 * more before `now`. It gives the same change from them as from all of them.
 */
export function dayPrices(points: readonly PricePoint[], now: number): PricePoint[] {
  if (points.length === 0) return [];
  let then = points[0]!;
  for (const p of points) if (p.t <= now - DAY) then = p;
  return then === points[0] ? [then] : [points[0]!, then];
}

export interface WireStats {
  pool: string;
  /** The pool's tokens, by raw type in lower-case hex, in its own order. */
  tokenA: string;
  tokenB: string;
  tvl: Amount | null;
  volume: { amount: Amount; complete: boolean } | null;
  yield: {
    kind: string;
    history: number | null;
    rate: Real | null;
    window: number | null;
    complete: boolean | null;
  };
}

/** A pool's figures for sending, with its tokens from its terms. */
export function wireStats(
  pool: string,
  terms: Pick<Terms, "tokenA" | "tokenB">,
  s: PoolStatsResult,
): WireStats {
  const y = s.yield;
  return {
    pool,
    tokenA: toHex(terms.tokenA),
    tokenB: toHex(terms.tokenB),
    tvl: s.tvl?.toString() ?? null,
    volume:
      s.volume === undefined
        ? null
        : { amount: s.volume.amount.toString(), complete: s.volume.complete },
    yield:
      y.kind === "too new"
        ? { kind: y.kind, history: y.history, rate: null, window: null, complete: null }
        : {
            kind: y.kind,
            history: null,
            rate: real(y.rate),
            window: y.window,
            complete: y.complete,
          },
  };
}

export function readStats(w: WireStats): PoolStatsResult {
  const y = w.yield;
  return {
    tvl: w.tvl === null ? undefined : BigInt(w.tvl),
    volume:
      w.volume === null
        ? undefined
        : { amount: BigInt(w.volume.amount), complete: w.volume.complete },
    yield:
      y.kind === "too new"
        ? { kind: "too new", history: y.history! }
        : { kind: "annual", rate: readReal(y.rate!), window: y.window!, complete: y.complete! },
  };
}

/** A pair's price points as sent, in its order, the first and second tokens by raw type. */
export interface WirePair {
  first: string;
  second: string;
  /** dayPrices of the pair's price points. */
  dayPrices: WirePoint[];
}

/** A pair's price points, as PoolStats' pairPrices gives them in the order asked, for sending. */
export const wirePair = (
  first: string,
  second: string,
  points: readonly PricePoint[],
): WirePair => ({
  first,
  second,
  dayPrices: points.map((p) => ({ t: p.t, price: wirePrice(p.price) })),
});

export const readPair = (w: WirePair): { first: string; second: string; points: PricePoint[] } => ({
  first: w.first,
  second: w.second,
  points: w.dayPrices.map((p) => ({ t: p.t, price: readPrice(p.price) })),
});

export interface WireTrade {
  time: number;
  height: number;
  /** The order's id, as a ticket's: 64 hex digits. */
  id: string;
  seq: number;
  forward: boolean;
  amountIn: Amount;
  amountOut: Amount;
  a: Amount;
  b: Amount;
  before: WirePrice;
  after: WirePrice;
}

export const wireTrade = (t: Trade): WireTrade => ({
  time: t.time,
  height: t.height,
  id: t.id.toString(16).padStart(64, "0"),
  seq: t.seq,
  forward: t.forward,
  amountIn: t.amountIn.toString(),
  amountOut: t.amountOut.toString(),
  a: t.a.toString(),
  b: t.b.toString(),
  before: wirePrice(t.before),
  after: wirePrice(t.after),
});

export const readTrade = (w: WireTrade): Trade => ({
  time: w.time,
  height: w.height,
  id: BigInt(`0x${w.id}`),
  seq: w.seq,
  forward: w.forward,
  amountIn: BigInt(w.amountIn),
  amountOut: BigInt(w.amountOut),
  a: BigInt(w.a),
  b: BigInt(w.b),
  before: readPrice(w.before),
  after: readPrice(w.after),
});

export interface WireLifetime {
  fees: Amount;
  volume: Amount;
  trades: number;
  from: number;
  sinceCreation: boolean;
  complete: boolean;
}

export const wireLifetime = (l: Lifetime): WireLifetime => ({
  ...l,
  fees: l.fees.toString(),
  volume: l.volume.toString(),
});
export const readLifetime = (w: WireLifetime): Lifetime => ({
  ...w,
  fees: BigInt(w.fees),
  volume: BigInt(w.volume),
});

export interface WireSettlement {
  height: number;
  known: boolean;
  bought: { token: string; amount: Amount }[];
}

export const wireSettlement = (s: Settlement): WireSettlement => ({
  height: s.height,
  known: s.known,
  bought: s.bought.map((b) => ({ token: b.token, amount: b.amount.toString() })),
});

export const readSettlement = (w: WireSettlement): Settlement => ({
  height: w.height,
  known: w.known,
  bought: w.bought.map((b) => ({ token: b.token, amount: BigInt(b.amount) })),
});

/** A candle as sent: it opens where the one before closed, so that isn't sent. */
export interface WireBar {
  time: number;
  high: Real;
  low: Real;
  close: Real;
  volume: Amount;
  trades: number;
}

/**
 * Candles from `first` to `last`, a candle every `step`, of which only those that aren't flat are
 * sent: a flat one opens, closes and stays at the close before it, without trades. Those from
 * `first` to `head` are sent, and those from `from` on; between, the page has them already.
 */
export interface CandleSlice {
  step: number;
  first: number;
  last: number;
  /** Where the first candle opens. */
  open: Real;
  /**
   * The last candle that points or trades leaving the week can change: up to the pair's first
   * price point after its first, or a pool's oldest trade if more than its cap were made.
   */
  head: number;
  /** Undefined if every candle is sent. */
  from: number | null;
  bars: WireBar[];
}

/**
 * The time of the last candle that may change other than at the newest end, as the pair's price
 * points leave the week or its cap and trades leave a pool's: the pair's first point is its price
 * at the week's start, which changes as the next leaves the week, and sets every candle's price up
 * to the next point from `first` on; and a pool past its cap drops its oldest trades, wherever
 * they are, from the volume. A point or trade older than the week is before or in the first candle.
 */
export function candleHead(
  stats: TradeSource,
  pools: readonly PairPool[],
  points: readonly PricePoint[],
  candles: readonly Candle[],
): number {
  const [first, last] = [candles[0]!.time, candles.at(-1)!.time];
  let head = points.find((p, i) => i > 0 && p.t >= first)?.t ?? last;
  for (const p of pools) {
    const h = stats.tradeHistory(p.id);
    if (h?.cutBefore !== undefined && h.trades.length > 0) head = Math.max(head, h.trades[0]!.time);
  }
  return Math.max(first, head);
}

const flat = (c: Candle) =>
  Object.is(c.high, c.open) &&
  Object.is(c.low, c.open) &&
  Object.is(c.close, c.open) &&
  c.volume === 0n &&
  c.trades === 0;

/**
 * `candles`, every `step`, for a page that has those before `since` but on or after `head`, or
 * all of them without `since`.
 */
export function sliceCandles(
  candles: readonly Candle[],
  step: number,
  head: number,
  since: number | undefined,
): CandleSlice {
  const first = candles[0]!.time;
  const last = candles.at(-1)!.time;
  const start = Math.max(first, Math.floor(head / step) * step);
  // The newest candles always, including the one `since` falls in, which may have grown since.
  const from =
    since === undefined || Math.floor(since / step) * step <= start + step
      ? null
      : Math.floor(since / step) * step;
  return {
    step,
    first,
    last,
    open: real(candles[0]!.open),
    head: start,
    from,
    bars: candles
      .filter((c) => (from === null || c.time <= start || c.time >= from) && !flat(c))
      .map((c) => ({
        time: c.time,
        high: real(c.high),
        low: real(c.low),
        close: real(c.close),
        volume: c.volume.toString(),
        trades: c.trades,
      })),
  };
}

/**
 * The candles a slice stands for, with those it leaves out from `previous`. Undefined if
 * `previous` doesn't have one of those, or has it opening somewhere else: then all are wanted.
 */
export function joinCandles(
  slice: CandleSlice,
  previous: readonly Candle[] | undefined,
): Candle[] | undefined {
  const sent = new Map(slice.bars.map((b) => [b.time, b]));
  const had = new Map((previous ?? []).map((c) => [c.time, c]));
  const out: Candle[] = [];
  let close = readReal(slice.open);
  for (let time = slice.first; time <= slice.last; time += slice.step) {
    if (slice.from !== null && time > slice.head && time < slice.from) {
      const kept = had.get(time);
      if (kept === undefined || !Object.is(kept.open, close)) return undefined;
      out.push(kept);
      close = kept.close;
      continue;
    }
    const b = sent.get(time);
    const candle: Candle =
      b === undefined
        ? { time, open: close, high: close, low: close, close, volume: 0n, trades: 0 }
        : {
            time,
            open: close,
            high: readReal(b.high),
            low: readReal(b.low),
            close: readReal(b.close),
            volume: BigInt(b.volume),
            trades: b.trades,
          };
    out.push(candle);
    close = candle.close;
  }
  return out;
}

export interface WireTvlPoint {
  t: number;
  value: Amount;
}

/**
 * A pair's value locked over time, or the points of it from `from` on for a page that has the
 * rest. Those before `settled` stay as they are while `revision` does.
 */
export interface TvlSlice {
  revision: string;
  settled: Real;
  from: number | null;
  points: WireTvlPoint[];
}

/** `points`, or for a page that has them before `since` at `revision`, those from `since` on. */
export function sliceTvl(
  points: readonly TvlPoint[],
  at: { settled: number; revision: string },
  since: { t: number; revision: string } | undefined,
): TvlSlice {
  const from = since !== undefined && since.revision === at.revision ? since.t : null;
  return {
    revision: at.revision,
    settled: real(at.settled),
    from,
    points: points
      .filter((p) => from === null || p.t >= from)
      .map((p) => ({ t: p.t, value: p.value.toString() })),
  };
}

/** The points a slice stands for, with those before its `from` from `previous`. */
export function joinTvl(slice: TvlSlice, previous: readonly TvlPoint[]): TvlPoint[] {
  const sent = slice.points.map((p) => ({ t: p.t, value: BigInt(p.value) }));
  return slice.from === null ? sent : [...previous.filter((p) => p.t < slice.from!), ...sent];
}
