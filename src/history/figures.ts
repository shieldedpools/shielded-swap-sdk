// The figures a page shows of the pools and pairs, as PoolStats works them out in the page or a
// history service serves them, and what they're over: apart from PoolStats, which replays the
// exchange's settlements, so a page that only shows them needs none of that.
import type { Price } from "../math.ts";

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
export const WEEK = 7 * DAY;
export const YEAR = 365 * DAY;
/** The most trades kept for each pool, over the week read. */
export const TRADE_CAP = 5_000;
/** The most price points kept for each pair, over the week read: as many as a pool's trades. */
export const PRICE_POINTS = TRADE_CAP;
/**
 * Each pool's value locked over time keeps the last value in each bucket of time, starting at
 * this, and doubles the bucket whenever it has more than TVL_POINTS, so a long history stays small.
 */
export const TVL_BUCKET = 5 * 60_000;
export const TVL_POINTS = 1_000;

export type PoolYield =
  /** Under an hour of history. */
  | { kind: "too new"; history: number }
  | {
      kind: "annual";
      /** Fees over the window, as a part of the pool's worth, times the windows in a year. */
      rate: number;
      /** The window's length in milliseconds: a week, or since the pool was created. */
      window: number;
      /** False if a block's fees in the window couldn't be told apart from a deposit's. */
      complete: boolean;
    };

/**
 * How amounts are valued: in base units of one quote token, with each other token the app values
 * at its pair's price with the quote token, combined from all the pair's pools. Never at one
 * pool's own price, as anyone can create a pool at any price. Base units throughout, so decimals
 * don't enter into it.
 */
export interface Valuation {
  /** The quote token's raw type, in hex. */
  quote: string;
  /** The other tokens valued, by raw type, each through its pair with the quote token. */
  tokens: ReadonlySet<string>;
}

export interface PoolStatsResult {
  /**
   * What the pool holds, in base units of the quote token, each side at its pair's price with the
   * quote token. Undefined for a pool with a token that isn't valued, or whose pair has no price.
   */
  tvl: bigint | undefined;
  /**
   * What every order filled in the last day traded, in base units of the quote token: the quote
   * token paid in or out, or for a pool without it, the input at its pair's price then. Undefined
   * for a pool with a token that isn't valued.
   */
  volume: { amount: bigint; complete: boolean } | undefined;
  yield: PoolYield;
}

export interface PricePoint {
  t: number;
  price: Price;
}

/** A pair's or pool's value locked at a time: from then until the next point, it held this. */
export interface TvlPoint {
  t: number;
  /** In base units of the quote token. */
  value: bigint;
}

/** What a set of pools has done over all the history read. */
export interface Lifetime {
  /** Fees and volume, in base units of the quote token, each fill valued in its own block. */
  fees: bigint;
  volume: bigint;
  trades: number;
  /** In milliseconds: the earliest creation among the pools, or when one was first seen. */
  from: number;
  /** Whether every pool's creation was read. */
  sinceCreation: boolean;
  /** False if a block failed to replay, or a fill couldn't be valued. */
  complete: boolean;
}

/** One turn that filled an order, whole or in part, as the block's replay settled it. */
export interface Trade {
  /** The block's time, in milliseconds, and height. */
  time: number;
  height: number;
  /**
   * The order's id as placed, which is its ticket's, in hex: the same for every part of it, filled
   * in whichever pool, after resting under other ids.
   */
  id: bigint;
  /**
   * Its place among every pool's trades read, counting up: within a block, the order its pool
   * settled it in, and pools in the order the block lists them.
   */
  seq: number;
  /** Whether it paid this pool's tokenA for its tokenB. */
  forward: boolean;
  /** What it sold at this turn, all of the order or a part, and what that was paid. */
  amountIn: bigint;
  amountOut: bigint;
  /** What it moved of tokenA and of tokenB. */
  a: bigint;
  b: bigint;
  /** The pool's price, tokenB per tokenA in base units, just before and just after it: exact. */
  before: Price;
  after: Price;
}

/** What the settlements in one block paid out for the orders they filled. */
export interface Settlement {
  height: number;
  /**
   * False if the block's settlements aren't known: it's before the first block read or after the
   * last, or a pool's replay in it failed. Then `bought` is empty.
   */
  known: boolean;
  /**
   * The token, by raw type in lower-case hex, and the amount each fill paid out, whole or in part,
   * in the order they settled, pools in the order the block lists them. The same twice is listed
   * twice. A refund, or an order that rested unfilled, isn't here.
   */
  bought: { token: string; amount: bigint }[];
}

/** A pool's trades over the week read, oldest first, and what may be missing from them. */
export interface TradeHistory {
  trades: readonly Trade[];
  /** When blocks of the pool couldn't be replayed: their trades aren't known, so aren't here. */
  failed: readonly number[];
  /** The time of the newest trade dropped to keep at most TRADE_CAP, if any was. */
  cutBefore: number | undefined;
  /** From when trades are known: the pool's creation, or when it was first seen. */
  from: number;
}

/** A key for a pool's pair of tokens, the same whichever way round they are. */
export const pairKey = (tokenA: string, tokenB: string) =>
  [tokenA.toLowerCase(), tokenB.toLowerCase()].sort().join(":");

/**
 * The total value locked and volume of a set of pools, such as a pair's. Each is undefined if any
 * pool's is, or for volume, if any pool's is incomplete, rather than a total that's too low.
 */
export function pairTotals(stats: Iterable<PoolStatsResult | undefined>): {
  tvl: bigint | undefined;
  volume: bigint | undefined;
} {
  let tvl: bigint | undefined = 0n;
  let volume: bigint | undefined = 0n;
  for (const s of stats) {
    tvl = s?.tvl === undefined || tvl === undefined ? undefined : tvl + s.tvl;
    volume =
      s?.volume === undefined || !s.volume.complete || volume === undefined
        ? undefined
        : volume + s.volume.amount;
  }
  return { tvl, volume };
}
