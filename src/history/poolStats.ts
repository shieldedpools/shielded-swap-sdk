// Each pool's value locked, its volume over the last day, and the yield its fees paid over the
// last week, worked out from the exchange's state after each block and nothing else.
//
// The indexer serves one state per block, the one after its last call, so a block is the unit
// here. A settlement takes up to three orders, which can go opposite ways, so the reserves' change
// over a block is not its volume. Instead the entries whose turns the block used are replayed at
// the reserves before it, and their fills count only if that ends exactly at the reserves after.
// Otherwise the pool's volume is marked incomplete rather than guessed.
//
// An order names the tokens it sells and buys, not a pool, and one that waits and isn't filled
// whole at its turn rests in a set the whole exchange shares, from where it can be queued again in
// any pool of its tokens. What rests is a new entry, with what's left of the order and of its tip,
// under a new id, which the settlement publishes and is believed only through checkedRest. So the
// entries are kept by id for the whole exchange, followed from rest to rest, and an order placed
// in one pool can fill in part in several: each part is a trade of its own, at its turn, and its
// fill, volume and fees are that pool's. An order that rests unfilled is no trade.
//
// Yield is what fees add to a share's worth. A trade without a fee leaves XS * YS (math.ts) as it
// was, give or take the rounding the pool keeps, and a fee raises it. So each trade's growth of
// that product, as a part of what the pool's reserves are worth at the price then, is what its fee
// paid, whatever the price did. Deposits and withdrawals are skipped, so they add nothing.
//
// Each pair of tokens has one price, combined from all its pools (pairPrice.ts), and amounts are
// valued at it: the pair's price after each block that moved it is kept for the week, worked out
// once every pool has moved in the block, and only for the pairs whose pools moved.
//
// Lifetime figures, and each pool's value locked over time, run over everything read, which is
// the exchange's whole history unless the feed is told to read less. The windows above stay as
// they are however much is read.
//
// What each block's settlements paid out is kept too, for good, and small: a page that sees a
// wrapper's payout can ask which of it an order bought and which was refunded, however long ago.
import type { Order } from "../contract.ts";
import { checkedRest, type Published, type PublishedRest } from "../published.ts";
import { fromHex, toHex } from "../hex.ts";
import { checkShape, type Shape } from "./shape.ts";
import { combinedPrice } from "./pairPrice.ts";
import { sellsA } from "../settle.ts";
import {
  isqrt,
  type OrderEntry,
  type Price,
  RANGE_UNIT,
  type Reserves,
  settleDeposit,
  settleEntry,
  settleWithdrawal,
  spotPrice,
  type Terms,
} from "../math.ts";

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
const BPS = 10_000n;

/** A pool as a block left it. Its queue is read only when it's needed. */
export interface PoolState {
  terms: Terms;
  held: Reserves;
  /** The turn of the next entry to settle. */
  next: bigint;
  /** Each queued entry's id and turn. */
  queue(): Iterable<readonly [bigint, bigint]>;
}

/** An entry that joined a queue, as placed, with its id. */
export type Joined = Published & { id: bigint };

/**
 * A resting entry queued again, by its id, in `pool`: any pool of its order's tokens, not only
 * where it was placed.
 */
export type Requeued = { kind: "requeue"; pool: string; id: bigint };

/**
 * What a settlement of `pool` says it left resting of the entries it took, unchecked, and the turn
 * of each entry it took, by id, as settlesOfCalls reads them.
 */
export type Rested = {
  kind: "rests";
  pool: string;
  turns: ReadonlyMap<bigint, bigint>;
  rests: readonly PublishedRest[];
};

/**
 * An entry as the stats keep it, by `id`: a deposit or withdrawal as it joined, or an order as it
 * stands, with what's left of it and of its tip, and `ticket`, its id as placed, which is its
 * ticket's.
 */
export type Entry =
  | Exclude<Joined, { kind: "order" }>
  | (Extract<Joined, { kind: "order" }> & OrderEntry<Order> & { ticket: bigint });

/** An entry as it joined: an order with all of it and its tip left. */
export const asPlaced = (j: Joined): Entry =>
  j.kind === "order"
    ? { ...j, left: j.order.amountIn, tip: j.order.tip, origin: 0n, ticket: j.id }
    : j;

/**
 * The entry a settlement of `pool` says `entry` left resting, if `entry` is an order the
 * settlement took at `turn` and checkedRest believes what it says. It keeps the ticket, and is
 * kept under the id the settlement put in the resting set.
 */
export function restOf(
  entry: Entry | undefined,
  rest: PublishedRest,
  pool: string,
  turn: bigint | undefined,
): Entry | undefined {
  if (entry?.kind !== "order" || turn === undefined) return undefined;
  let next: OrderEntry<Order> | undefined;
  try {
    next = checkedRest(entry, rest, fromHex(pool), turn);
  } catch {
    return undefined;
  }
  return next === undefined ? undefined : { ...entry, ...next, id: rest.inserted };
}

/** The exchange after one block. */
export interface ChainBlock {
  height: number;
  /** The block's timestamp, in milliseconds. */
  time: number;
  /** Every pool, by its id in lower-case hex. */
  pools: ReadonlyMap<string, PoolState>;
  /** The ids of the orders resting, which the whole exchange shares. Read only when needed. */
  resting(): Iterable<bigint>;
  /**
   * The entries that joined a queue in the block, those queued again, and what settlements left
   * resting, in the order they did.
   */
  joined: readonly (Joined | Requeued | Rested)[];
}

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

interface Tracked {
  state: PoolState;
  /** When it was created, if that was in what was read. */
  createdAt: number | undefined;
  /** When it was first seen. */
  since: number;
  /** The sum of log(1 + growth) over every trade since then. */
  total: number;
  /** The total after each block that earned. */
  marks: { time: number; total: number }[];
  /**
   * What each filled order moved of tokenA and tokenB, and for a pool without the quote token, its
   * input's value at its pair's price after the block, if it had one then.
   */
  fills: {
    time: number;
    a: bigint;
    b: bigint;
    forward: boolean;
    value: bigint | undefined;
    /** The pool's fee, in the input token, and its value as `value` is, if there was one then. */
    fee: bigint;
    feeValue: bigint | undefined;
  }[];
  /** When a block's replay didn't match. */
  failed: number[];
  /** When a block's fees couldn't be told apart, so none were counted. */
  gaps: number[];
  /** Its value locked after each block that changed it, a point per bucket after the first. */
  tvl: { bucket: number; points: TvlPoint[] };
  /** Totals over everything read, never pruned. */
  life: {
    volume: bigint;
    fees: bigint;
    trades: number;
    /** Blocks whose replay didn't match, ever. */
    failed: number;
    /**
     * What of a fill couldn't be valued in its block, as its pair had no price then: its
     * input, for a pool without the quote token, and its fee, if not in the quote token. Valued
     * at the price now, as the day's volume does.
     */
    unpriced: { forward: boolean; amount: bigint; fee: bigint }[];
  };
  /** Every fill over the week, at most TRADE_CAP of them. */
  trades: Trade[];
  cutBefore: number | undefined;
}

/** A pair's price over the week, in the order of its tokens' raw types, the lower first. */
interface PairTracked {
  first: string;
  second: string;
  /**
   * Its price after each block that moved it, from its price at the week's start, or when it was
   * first known, at most PRICE_POINTS.
   */
  points: PricePoint[];
  /** The time of the newest point dropped to keep at most PRICE_POINTS, while that matters. */
  cutBefore: number | undefined;
  /** Its pools, each flipped if its tokenA is the pair's second. Worked out, not kept. */
  pools: { id: string; flipped: boolean }[];
  /** Its price after the last block, undefined while no pool of it holds anything. Worked out. */
  now: Price | undefined;
}

type Step = {
  entry: Entry;
  /** For an order, whether it sells the pool's tokenA. */
  forward: boolean;
  before: Reserves;
  after: Reserves;
  /** For an order, the part it sold at this turn, and what it was paid. */
  part: bigint;
  out: bigint;
};

const same = (x: Reserves, y: Reserves) => x.a === y.a && x.b === y.b && x.shares === y.shares;
const samePrice = (x: Price, y: Price) => x.num * y.den === y.num * x.den;
const inverted = (p: Price): Price => ({ num: p.den, den: p.num });
const ONE = 1n << 64n;

/**
 * What a trade's fee added to a pool's worth, as a part of it, at the price before. With
 * XS * YS = k, the curve's own liquidity grows as sqrt(k), and that growth is spread over what
 * its reserves would be worth with nothing left out of the range (2 * YS / Q at the price
 * YS * sqrtHigh / (XS * Q)), so it's scaled to what the pool really holds.
 */
export function feeGrowth(t: Terms, before: Reserves, after: Reserves): number {
  const xs = (h: Reserves) => h.a * t.sqrtHigh + h.shares * RANGE_UNIT;
  const ys = (h: Reserves) => h.b * RANGE_UNIT + h.shares * t.sqrtLow;
  const [xb, yb] = [xs(before), ys(before)];
  const kBefore = xb * yb;
  const kAfter = xs(after) * ys(after);
  if (kBefore === 0n || kAfter <= kBefore) return 0;
  // sqrt(kAfter / kBefore) - 1, to 2^-64.
  const root = isqrt((kAfter << 128n) / kBefore) - ONE;
  // The pool's worth over the curve's, both in units of tokenB times XS * Q.
  const worth = before.a * yb * t.sqrtHigh + before.b * xb * RANGE_UNIT;
  if (root <= 0n || worth === 0n) return 0;
  return (Number(root) / Number(ONE)) * (Number(2n * xb * yb) / Number(worth));
}

/**
 * Every pool's stats, kept up to date from blocks fed in chain order. Feeding a block reads each
 * pool's state once, and its queue only when an entry settled. What falls out of the windows is
 * dropped, but the last of it is kept as the window's starting point.
 */
export class PoolStats {
  private readonly quote: string;
  private readonly tokens: ReadonlySet<string>;
  private readonly pools = new Map<string, Tracked>();
  // Every pair of tokens with a pool, by pairKey.
  private readonly pairs = new Map<string, PairTracked>();
  // The entries that may still be queued or resting, in any pool, by id. One that settles stays
  // until a sweep finds it nowhere, as an identical copy, which anyone can place, may still be
  // queued under the same id.
  private readonly book = new Map<bigint, Entry>();
  // The orders resting after the last block.
  private resting: () => Iterable<bigint> = () => [];
  private sweepAt = 256;
  private started = false;
  private tradesSeen = 0;
  // What each fill paid out, by block, oldest first, for every block read that paid any: never
  // pruned, as a page may ask about a payout from long ago.
  private readonly paid: { height: number; bought: { token: string; amount: bigint }[] }[] = [];
  // The blocks with a pool whose replay failed, oldest first, never pruned: what they paid isn't
  // known.
  private readonly failedAt: number[] = [];
  // The first block whose settlements were replayed, once one has been fed.
  private knownFrom: number | undefined;
  /** The last block fed. */
  height = -1;
  time = 0;
  /** Blocks in which entries settled, and those whose replay didn't match. */
  readonly replays = { matched: 0, failed: 0 };

  constructor(valuation: Valuation) {
    this.quote = valuation.quote.toLowerCase();
    this.tokens = new Set([...valuation.tokens].map((t) => t.toLowerCase()));
  }

  /**
   * Starts from the state before the first block to be fed. Its pools are older than what's read,
   * so none of them is new. Without it, the first block fed is the start of the exchange.
   */
  begin(block: ChainBlock) {
    if (this.started) throw new Error("PoolStats has already started");
    this.started = true;
    // Its own settlements are before the state it gives, so aren't replayed.
    this.knownFrom = block.height + 1;
    this.take(block.joined);
    this.resting = block.resting;
    for (const [id, state] of block.pools) {
      this.pools.set(id, this.track(state, block.time));
      this.join(id, state.terms);
    }
    for (const pair of this.pairs.values()) this.reprice(pair, block.pools, block.time);
    for (const tracked of this.pools.values()) this.sample(tracked, block.time);
    this.height = block.height;
    this.time = block.time;
  }

  /**
   * Entries from before the first block, such as those queued or resting at its start, each as it
   * stands then, followed through any rests before it.
   */
  remember(entries: Iterable<Entry>) {
    for (const e of entries) this.book.set(e.id, e);
  }

  // Takes in a block's entries in the order they joined, and the entries its settlements left
  // resting, each believed only through restOf.
  private take(joined: readonly (Joined | Requeued | Rested)[]) {
    for (const j of joined) {
      if (j.kind === "requeue") continue;
      if (j.kind !== "rests") {
        this.book.set(j.id, asPlaced(j));
        continue;
      }
      for (const rest of j.rests) {
        const next = restOf(this.book.get(rest.id), rest, j.pool, j.turns.get(rest.id));
        if (next !== undefined) this.book.set(next.id, next);
      }
    }
  }

  /** The ids queued or resting at the last block that the book doesn't have. */
  missing(): Set<bigint> {
    const found = new Set<bigint>();
    for (const { state } of this.pools.values())
      for (const [id] of state.queue()) if (!this.book.has(id)) found.add(id);
    for (const id of this.resting()) if (!this.book.has(id)) found.add(id);
    return found;
  }

  /** Feeds the next block. One at or before the last fed is ignored, and false is returned. */
  add(block: ChainBlock): boolean {
    if (block.height <= this.height) return false;
    this.started = true;
    this.knownFrom ??= block.height;
    this.take(block.joined);
    this.resting = block.resting;
    // Each pair's price once all its pools have moved, first, so that what the block traded is
    // valued at the prices it left.
    const moved = new Set<PairTracked>();
    for (const [id, after] of block.pools) {
      const before = this.pools.get(id)?.state;
      if (before === undefined) moved.add(this.join(id, after.terms));
      else if (!same(before.held, after.held)) moved.add(this.pairOf(after.terms));
    }
    for (const pair of moved) this.reprice(pair, block.pools, block.time);
    for (const [id, after] of block.pools) {
      const tracked = this.pools.get(id);
      if (tracked === undefined) {
        const created = this.track(after, block.time, block.time);
        // A pool created and settled in the same block can't be replayed.
        if (after.next > 0n) {
          created.failed.push(block.time);
          created.life.failed++;
          this.failedIn(block.height);
        }
        this.pools.set(id, created);
      } else {
        this.step(id, tracked, after, block);
      }
    }
    // After every pool has moved, as a pool's value moves with its pairs' prices.
    for (const tracked of this.pools.values()) this.sample(tracked, block.time);
    this.height = block.height;
    this.time = block.time;
    this.prune(block.time);
    return true;
  }

  /** One pool's stats at `now`, in milliseconds, or undefined if it isn't known. */
  stats(pool: string, now: number): PoolStatsResult | undefined {
    const tracked = this.pools.get(pool.toLowerCase());
    if (tracked === undefined) return undefined;
    return {
      tvl: this.tvl(tracked.state.terms, tracked.state.held),
      volume: this.volume(tracked, now),
      yield: yieldOf(tracked, now),
    };
  }

  /** Every pool's stats at `now`, by id. */
  all(now: number): Map<string, PoolStatsResult> {
    return new Map([...this.pools.keys()].map((id) => [id, this.stats(id, now)!]));
  }

  /**
   * A pair's price, combined from all its pools, after each block that moved it over the last
   * week, from its price at the week's start or when it was first known, oldest first, at most
   * PRICE_POINTS: the second token per the first, in base units. None for a pair without pools.
   */
  pairPrices(first: string, second: string): readonly PricePoint[] {
    const pair = this.pairs.get(pairKey(first, second));
    if (pair === undefined) return [];
    if (pair.first === first.toLowerCase()) return pair.points;
    return pair.points.map((p) => ({ t: p.t, price: inverted(p.price) }));
  }

  /**
   * A pair's price after the last block, as pairPrices has it, or undefined if no pool of the pair
   * holds anything.
   */
  pairPriceNow(first: string, second: string): Price | undefined {
    const pair = this.pairs.get(pairKey(first, second));
    if (pair?.now === undefined) return undefined;
    return pair.first === first.toLowerCase() ? pair.now : inverted(pair.now);
  }

  /**
   * Every pair of tokens with a pool, each in the order of its raw types, the lower first, and the
   * time of the newest of its price points dropped to keep at most PRICE_POINTS, if that still
   * matters: its price from then until its first point isn't known.
   */
  pairList(): { first: string; second: string; cutBefore: number | undefined }[] {
    return [...this.pairs.values()].map(({ first, second, cutBefore }) => ({
      first,
      second,
      cutBefore,
    }));
  }

  /** A pool's trades over the week read, or undefined if it isn't known. */
  tradeHistory(pool: string): TradeHistory | undefined {
    const t = this.pools.get(pool.toLowerCase());
    if (t === undefined) return undefined;
    return {
      trades: t.trades,
      failed: t.failed,
      cutBefore: t.cutBefore,
      // Trades are kept for a week, however far back the history read goes.
      from: Math.max(t.createdAt ?? t.since, this.time - WEEK),
    };
  }

  /**
   * The pools' value locked summed, in base units of the quote token, oldest first: each point
   * holds until the next, and the last is at `now`. A pool counts as 0 before its first point, its
   * creation or when it was first seen. None if any pool isn't known or can't be valued now.
   */
  tvlHistory(pools: readonly string[], now: number): TvlPoint[] {
    const series: TvlPoint[][] = [];
    for (const pool of pools) {
      const t = this.pools.get(pool.toLowerCase());
      if (t === undefined || this.tvl(t.state.terms, t.state.held) === undefined) return [];
      series.push(t.tvl.points);
    }
    if (series.length === 0) return [];
    const times = [...new Set(series.flatMap((points) => points.map((p) => p.t)))].sort(
      (x, y) => x - y,
    );
    // Each pool's latest value at or before each time, by walking its points alongside.
    const at = series.map(() => -1);
    const out: TvlPoint[] = [];
    for (const time of times) {
      let value = 0n;
      for (const [i, points] of series.entries()) {
        while (at[i]! + 1 < points.length && points[at[i]! + 1]!.t <= time) at[i]!++;
        if (at[i]! >= 0) value += points[at[i]!]!.value;
      }
      if (out.at(-1)?.value !== value) out.push({ t: time, value });
    }
    const last = out.at(-1)!;
    return [...out, { t: Math.max(now, last.t), value: last.value }];
  }

  /**
   * How much of tvlHistory's points for the pools are settled: those before `settled` stay as they
   * are while `revision` does. Only each pool's last point is replaced while its bucket lasts, and
   * every point can move when a pool's are merged into wider buckets, which changes `revision`.
   */
  tvlSettled(pools: readonly string[]): { settled: number; revision: string } {
    let settled = Infinity;
    const buckets: number[] = [];
    for (const pool of pools) {
      const t = this.pools.get(pool.toLowerCase());
      buckets.push(t?.tvl.bucket ?? 0);
      settled = Math.min(settled, t?.tvl.points.at(-1)?.t ?? -Infinity);
    }
    return { settled, revision: buckets.join(",") };
  }

  /**
   * What the pools have done over everything read: fees and volume in base units of the quote
   * token, each fill valued in its own block. Undefined if any pool isn't known or has a token
   * the app can't value.
   */
  lifetime(pools: readonly string[]): Lifetime | undefined {
    let [fees, volume, trades] = [0n, 0n, 0];
    let from = Infinity;
    let sinceCreation = true;
    let complete = true;
    for (const pool of pools) {
      const t = this.pools.get(pool.toLowerCase());
      if (t === undefined) return undefined;
      const { terms } = t.state;
      if (this.known(terms) === undefined) return undefined;
      fees += t.life.fees;
      volume += t.life.volume;
      trades += t.life.trades;
      for (const u of t.life.unpriced) {
        // Without a pair's price then, the one now, as the day's volume does.
        const input = toHex(u.forward ? terms.tokenA : terms.tokenB);
        const now = (amount: bigint) => (amount === 0n ? 0n : this.value(input, amount));
        const [value, fee] = [now(u.amount), now(u.fee)];
        if (value === undefined || fee === undefined) complete = false;
        else [volume, fees] = [volume + value, fees + fee];
      }
      if (t.life.failed > 0) complete = false;
      from = Math.min(from, t.createdAt ?? t.since);
      if (t.createdAt === undefined) sinceCreation = false;
    }
    return {
      fees,
      volume,
      trades,
      from: pools.length === 0 ? this.time : from,
      sinceCreation,
      complete,
    };
  }

  /**
   * The pools' fees over the last day, valued as their volume is, and complete as it is. Undefined
   * if any pool isn't known or a fee can't be valued.
   */
  dayFees(
    pools: readonly string[],
    now: number,
  ): { amount: bigint; complete: boolean } | undefined {
    let amount = 0n;
    let complete = true;
    for (const pool of pools) {
      const t = this.pools.get(pool.toLowerCase());
      if (t === undefined) return undefined;
      const { terms } = t.state;
      const volume = this.volume(t, now);
      if (volume === undefined) return undefined;
      complete &&= volume.complete;
      for (const f of t.fills) {
        if (f.time <= now - DAY || f.time > now) continue;
        const input = toHex(f.forward ? terms.tokenA : terms.tokenB);
        const value = f.feeValue ?? this.value(input, f.fee);
        if (value === undefined) return undefined;
        amount += value;
      }
    }
    return { amount, complete };
  }

  /** When a pool was created, if that was in what was read. */
  createdAt(pool: string): number | undefined {
    return this.pools.get(pool.toLowerCase())?.createdAt;
  }

  /** A pool as the last block left it. */
  state(pool: string): PoolState | undefined {
    return this.pools.get(pool.toLowerCase())?.state;
  }

  /**
   * What the settlements in each block of `heights` paid out, in the order asked. A block above
   * the last one fed isn't known yet: that's the last that called the exchange, and one after it
   * may yet.
   */
  settlements(heights: readonly number[]): Settlement[] {
    return heights.map((height) => {
      const known =
        this.knownFrom !== undefined &&
        height >= this.knownFrom &&
        height <= this.height &&
        find(this.failedAt, height, (h) => h) < 0;
      const at = known ? find(this.paid, height, (p) => p.height) : -1;
      const bought = at < 0 ? [] : this.paid[at]!.bought.map((b) => ({ ...b }));
      return { height, known, bought };
    });
  }

  /**
   * Everything worked out so far, as plain data, but for what the ledger state of the last block
   * gives: each pool's state, and the orders resting. It shares what it holds with these stats,
   * so it's to be written out before another block is fed.
   */
  snapshot(): StatsSnapshot {
    return {
      pools: [...this.pools].map(([id, { state: _, ...tracked }]) => ({ id, tracked })),
      pairs: [...this.pairs.values()].map(({ first, second, points, cutBefore }) => ({
        first,
        second,
        points,
        cutBefore,
      })),
      book: [...this.book.values()],
      sweepAt: this.sweepAt,
      started: this.started,
      tradesSeen: this.tradesSeen,
      height: this.height,
      time: this.time,
      replays: { ...this.replays },
      paid: this.paid,
      failedAt: this.failedAt,
      knownFrom: this.knownFrom,
    };
  }

  /**
   * Stats as `snapshot` left them, with the ledger state of the block they were last fed, which
   * gives each pool's state and the orders resting. Throws unless the snapshot has the shape this
   * version writes, and holds the ledger's pools and no others.
   */
  static restore(
    valuation: Valuation,
    snapshot: unknown,
    ledger: Pick<ChainBlock, "pools" | "resting">,
  ): PoolStats {
    checkShape(STATS_SHAPE, snapshot, "the stats");
    const s = snapshot as StatsSnapshot;
    const stats = new PoolStats(valuation);
    if (s.pools.length !== ledger.pools.size)
      throw new Error("The stats and the ledger hold different pools");
    for (const { id, tracked } of s.pools) {
      const state = ledger.pools.get(id);
      if (state === undefined) throw new Error(`The ledger has no pool ${id}`);
      stats.pools.set(id, { ...tracked, state });
      stats.join(id, state.terms);
    }
    if (s.pairs.length !== stats.pairs.size)
      throw new Error("The stats and the ledger hold different pairs");
    for (const { first, second, points, cutBefore } of s.pairs) {
      const pair = stats.pairs.get(pairKey(first, second));
      if (pair === undefined || pair.first !== first)
        throw new Error(`The ledger has no pool of ${first} and ${second}`);
      Object.assign(pair, { points, cutBefore });
      pair.now = stats.priceOf(pair, ledger.pools);
    }
    for (const entry of s.book) stats.book.set(entry.id, entry);
    stats.resting = ledger.resting;
    stats.sweepAt = s.sweepAt;
    stats.started = s.started;
    stats.tradesSeen = s.tradesSeen;
    stats.height = s.height;
    stats.time = s.time;
    Object.assign(stats.replays, s.replays);
    // One at a time: these are never pruned, and a call can't take an argument for each of many.
    for (const p of s.paid) stats.paid.push(p);
    for (const h of s.failedAt) stats.failedAt.push(h);
    stats.knownFrom = s.knownFrom;
    return stats;
  }

  private track(state: PoolState, since: number, createdAt?: number): Tracked {
    return {
      state,
      createdAt,
      since,
      total: 0,
      marks: [],
      fills: [],
      failed: [],
      gaps: [],
      tvl: { bucket: TVL_BUCKET, points: [] },
      life: { volume: 0n, fees: 0n, trades: 0, failed: 0, unpriced: [] },
      trades: [],
      cutBefore: undefined,
    };
  }

  // The pair of a pool's tokens, made if it's the first pool of them.
  private pairOf(terms: Terms): PairTracked {
    const [a, b] = [toHex(terms.tokenA), toHex(terms.tokenB)];
    const key = pairKey(a, b);
    let pair = this.pairs.get(key);
    if (pair === undefined) {
      const [first, second] = a < b ? [a, b] : [b, a];
      pair = { first, second, points: [], cutBefore: undefined, pools: [], now: undefined };
      this.pairs.set(key, pair);
    }
    return pair;
  }

  // Adds a pool to its pair's.
  private join(id: string, terms: Terms): PairTracked {
    const pair = this.pairOf(terms);
    pair.pools.push({ id, flipped: toHex(terms.tokenA) !== pair.first });
    return pair;
  }

  private priceOf(pair: PairTracked, pools: ReadonlyMap<string, PoolState>): Price | undefined {
    return combinedPrice(
      pair.pools.map(({ id, flipped }) => {
        const { terms, held } = pools.get(id)!;
        return { terms, reserves: held, flipped };
      }),
    );
  }

  // Works out a pair's price as `pools` leave it, with a point at `time` if it moved.
  private reprice(pair: PairTracked, pools: ReadonlyMap<string, PoolState>, time: number) {
    const price = this.priceOf(pair, pools);
    pair.now = price;
    const last = pair.points.at(-1);
    if (price === undefined || (last !== undefined && samePrice(last.price, price))) return;
    pair.points.push({ t: time, price });
    if (pair.points.length > PRICE_POINTS) pair.cutBefore = pair.points.shift()!.t;
  }

  private step(id: string, tracked: Tracked, after: PoolState, block: ChainBlock) {
    const before = tracked.state;
    tracked.state = after;
    if (after.next === before.next) {
      // Only a settlement moves the reserves, and every settlement takes a turn.
      if (!same(before.held, after.held)) this.fail(tracked, before, after, block);
      return;
    }
    const steps = this.replay(id, before, after, block.joined);
    if (steps === undefined) return this.fail(tracked, before, after, block);
    this.replays.matched++;
    let earned = 0;
    for (const s of steps) {
      // Each turn that fills some of an order is a trade of the part it sold.
      if (s.entry.kind === "order" && s.part > 0n) {
        const { forward, part } = s;
        const input = toHex(forward ? after.terms.tokenA : after.terms.tokenB);
        // What the contract keeps of the input, rounded up as it does.
        const fee = (part * after.terms.feeBps + BPS - 1n) / BPS;
        // Valued at the prices after the block, which the pairs have already.
        const fill = {
          time: block.time,
          a: forward ? part : s.out,
          b: forward ? s.out : part,
          forward,
          value: this.value(input, part),
          fee,
          feeValue: this.value(input, fee),
        };
        tracked.fills.push(fill);
        this.live(tracked, fill);
        earned += Math.log1p(feeGrowth(after.terms, s.before, s.after));
        this.trade(tracked, block, s);
        // What it was paid, in the token it buys: an order that's paid nothing bought nothing.
        const output = toHex(forward ? after.terms.tokenB : after.terms.tokenA);
        if (s.out > 0n) this.pay(block.height, output, s.out);
      }
    }
    this.earn(tracked, earned, block.time);
  }

  // The entries settled from `before` to `after`, replayed: undefined unless they end at `after`.
  private replay(
    id: string,
    before: PoolState,
    after: PoolState,
    joined: readonly (Joined | Requeued | Rested)[],
  ): Step[] | undefined {
    const byTurn = new Map<bigint, bigint>();
    for (const [entry, turn] of before.queue()) byTurn.set(turn, entry);
    // Entries number on from those queued, in the order they joined.
    let turn = before.next + BigInt(byTurn.size);
    // An order queued again takes the next turn as one placed does.
    for (const j of joined)
      if (j.kind !== "rests" && j.pool.toLowerCase() === id) byTurn.set(turn++, j.id);
    const steps: Step[] = [];
    let held = before.held;
    for (let t = before.next; t < after.next; t++) {
      const entryId = byTurn.get(t);
      const entry = entryId === undefined ? undefined : this.book.get(entryId);
      if (entry === undefined) return undefined;
      let next: Reserves;
      let [part, out] = [0n, 0n];
      let forward = false;
      try {
        if (entry.kind === "order") {
          // An order queued in a pool that doesn't trade its tokens can't be: the replay is wrong.
          const sells = sellsA(before.terms, entry.order);
          if (sells === undefined) return undefined;
          forward = sells;
          const turn = settleEntry(before.terms, held, entry);
          [next, part, out] = [turn.held, turn.slot.part, turn.slot.amountOut];
        } else if (entry.kind === "deposit") {
          next = settleDeposit(held, entry.deposit).held;
        } else {
          next = settleWithdrawal(held, entry.withdrawal).held;
        }
      } catch {
        return undefined;
      }
      // What's left of an order that waits rests, as an entry the settlement publishes, and may
      // come back in any pool; one that doesn't wait and isn't filled is refunded, and the
      // reserves don't move.
      steps.push({ entry, forward, before: held, after: next, part, out });
      held = next;
    }
    return same(held, after.held) ? steps : undefined;
  }

  // A block that couldn't be replayed. If its shares didn't change, only trades moved it, and its
  // fees are the whole block's growth; otherwise a deposit or withdrawal hides them.
  private fail(tracked: Tracked, before: PoolState, after: PoolState, block: ChainBlock) {
    const { time } = block;
    this.replays.failed++;
    this.failedIn(block.height);
    tracked.failed.push(time);
    tracked.life.failed++;
    if (before.held.shares === after.held.shares)
      this.earn(tracked, Math.log1p(feeGrowth(after.terms, before.held, after.held)), time);
    else tracked.gaps.push(time);
  }

  // Keeps what a fill paid out, under its block's height, which is never below the last kept.
  private pay(height: number, token: string, amount: bigint) {
    const last = this.paid.at(-1);
    if (last?.height === height) last.bought.push({ token, amount });
    else this.paid.push({ height, bought: [{ token, amount }] });
  }

  // Keeps a block's height as one with a replay that failed, once however many pools failed in it.
  private failedIn(height: number) {
    if (this.failedAt.at(-1) !== height) this.failedAt.push(height);
  }

  // Keeps a fill for the trade history, dropping the oldest past the cap.
  private trade(tracked: Tracked, block: ChainBlock, s: Step) {
    if (s.entry.kind !== "order") return;
    const { forward, part } = s;
    const { terms } = tracked.state;
    tracked.trades.push({
      time: block.time,
      height: block.height,
      id: s.entry.ticket,
      seq: this.tradesSeen++,
      forward,
      amountIn: part,
      amountOut: s.out,
      a: forward ? part : s.out,
      b: forward ? s.out : part,
      before: spotPrice(terms, s.before),
      after: spotPrice(terms, s.after),
    });
    if (tracked.trades.length > TRADE_CAP) tracked.cutBefore = tracked.trades.shift()!.time;
  }

  // Adds a fill to the lifetime totals: its volume as the day's volume counts it.
  private live(tracked: Tracked, fill: Tracked["fills"][number]) {
    const { life } = tracked;
    life.trades++;
    const known = this.known(tracked.state.terms);
    if (known === undefined) return;
    const volume = known.quoteSide === undefined ? fill.value : fill[known.quoteSide];
    if (volume !== undefined) life.volume += volume;
    if (fill.feeValue !== undefined) life.fees += fill.feeValue;
    // What was valued then is counted already, so only the rest is left to value later.
    if (volume === undefined || fill.feeValue === undefined)
      life.unpriced.push({
        forward: fill.forward,
        amount: volume === undefined ? (fill.forward ? fill.a : fill.b) : 0n,
        fee: fill.feeValue === undefined ? fill.fee : 0n,
      });
  }

  // Records the pool's value locked at `time` if it changed: in the last point if that's in the
  // same bucket, as only the last value in each is kept. The first point, its start, stays.
  private sample(tracked: Tracked, time: number) {
    const value = this.tvl(tracked.state.terms, tracked.state.held);
    if (value === undefined) return;
    const series = tracked.tvl;
    const { points } = series;
    const last = points.at(-1);
    if (last?.value === value) return;
    const bucketOf = (t: number) => Math.floor(t / series.bucket);
    if (points.length > 1 && bucketOf(last!.t) === bucketOf(time))
      points[points.length - 1] = { t: time, value };
    else points.push({ t: time, value });
    while (points.length > TVL_POINTS) {
      series.bucket *= 2;
      const merged = [points[0]!];
      for (const p of points.slice(1)) {
        const end = merged.at(-1)!;
        if (merged.length > 1 && bucketOf(end.t) === bucketOf(p.t)) merged[merged.length - 1] = p;
        else merged.push(p);
      }
      points.splice(0, points.length, ...merged);
    }
  }

  private earn(tracked: Tracked, earned: number, time: number) {
    if (earned <= 0) return;
    tracked.total += earned;
    tracked.marks.push({ time, total: tracked.total });
  }

  private prune(now: number) {
    for (const t of this.pools.values()) {
      dropWhile(t.fills, (f) => f.time <= now - DAY);
      dropWhile(t.trades, (f) => f.time <= now - WEEK);
      if (t.cutBefore !== undefined && t.cutBefore <= now - WEEK) t.cutBefore = undefined;
      dropWhile(t.failed, (f) => f <= now - WEEK);
      dropWhile(t.gaps, (g) => g <= now - WEEK);
      // The last mark before the window is where it starts from.
      dropWhile(
        t.marks,
        (_, i) => t.marks[i + 1] !== undefined && t.marks[i + 1]!.time <= now - WEEK,
      );
    }
    for (const pair of this.pairs.values()) {
      // A pair's prices run over the week too, from the price at its start.
      const { points } = pair;
      if (points.length === 0) continue;
      dropWhile(points, (_, i) => points[i + 1] !== undefined && points[i + 1]!.t <= now - WEEK);
      if (points[0]!.t < now - WEEK) points[0] = { t: now - WEEK, price: points[0]!.price };
      // Once the week starts at its first point, nothing before it is missing.
      if (points[0]!.t <= now - WEEK) pair.cutBefore = undefined;
    }
    if (this.book.size > this.sweepAt) {
      // Entries settled, or refunded while resting, are swept now and then: those queued nowhere
      // and not resting.
      const live = new Set<bigint>(this.resting());
      for (const { state } of this.pools.values()) for (const [id] of state.queue()) live.add(id);
      for (const id of this.book.keys()) if (!live.has(id)) this.book.delete(id);
      this.sweepAt = 2 * this.book.size + 256;
    }
  }

  /** `amount` of `token` in base units of the quote token, at its pair's price with it now. */
  private value(token: string, amount: bigint): bigint | undefined {
    if (token === this.quote) return amount;
    if (!this.tokens.has(token)) return undefined;
    const pair = this.pairs.get(pairKey(token, this.quote));
    const price = pair?.now;
    if (price === undefined || price.num <= 0n || price.den <= 0n) return undefined;
    // Its price is the second token per the first, and the quote token may be either.
    return pair!.first === token
      ? (amount * price.num) / price.den
      : (amount * price.den) / price.num;
  }

  // Whether the app can value both of a pool's tokens, and if so which side is the quote token.
  private known(terms: Terms): { quoteSide: "a" | "b" | undefined } | undefined {
    const [a, b] = [toHex(terms.tokenA), toHex(terms.tokenB)];
    const knows = (t: string) => t === this.quote || this.tokens.has(t);
    if (!knows(a) || !knows(b)) return undefined;
    return {
      quoteSide: a === this.quote ? "a" : b === this.quote ? "b" : undefined,
    };
  }

  private tvl(terms: Terms, held: Reserves): bigint | undefined {
    if (this.known(terms) === undefined) return undefined;
    const a = this.value(toHex(terms.tokenA), held.a);
    const b = this.value(toHex(terms.tokenB), held.b);
    return a === undefined || b === undefined ? undefined : a + b;
  }

  private volume(tracked: Tracked, now: number) {
    const { terms } = tracked.state;
    const known = this.known(terms);
    if (known === undefined) return undefined;
    let amount = 0n;
    for (const f of tracked.fills) {
      if (f.time <= now - DAY || f.time > now) continue;
      if (known.quoteSide !== undefined) {
        amount += f[known.quoteSide];
        continue;
      }
      // Without a pair's price then, the one now.
      const input = toHex(f.forward ? terms.tokenA : terms.tokenB);
      const value = f.value ?? this.value(input, f.forward ? f.a : f.b);
      if (value === undefined) return undefined;
      amount += value;
    }
    const covered = tracked.createdAt !== undefined || tracked.since <= now - DAY;
    const complete = covered && !tracked.failed.some((f) => f > now - DAY);
    return { amount, complete };
  }
}

/**
 * The version of what PoolStats.snapshot and PoolFeed.snapshot write. Raise it whenever either
 * changes, in its shape or in what it means: a field added, removed or retyped, or the statistics
 * worked out otherwise from the same blocks, so that a file saved before is read again from the
 * chain rather than taken for what these stats would have. The shapes are pinned by a test.
 */
export const SNAPSHOT_VERSION = 4;

/** PoolStats' state as plain data: see PoolStats.snapshot. */
export interface StatsSnapshot {
  pools: { id: string; tracked: Omit<Tracked, "state"> }[];
  pairs: Omit<PairTracked, "pools" | "now">[];
  book: Entry[];
  sweepAt: number;
  started: boolean;
  tradesSeen: number;
  height: number;
  time: number;
  replays: { matched: number; failed: number };
  paid: { height: number; bought: { token: string; amount: bigint }[] }[];
  failedAt: number[];
  knownFrom: number | undefined;
}

const PRICE_SHAPE: Shape = { fields: { num: "bigint", den: "bigint" } };
const TO_SHAPE: Shape = { fields: { bytes: "bytes" } };
const TRACKED_SHAPE: Shape = {
  fields: {
    createdAt: { optional: "number" },
    since: "number",
    total: "number",
    marks: { list: { fields: { time: "number", total: "number" } } },
    fills: {
      list: {
        fields: {
          time: "number",
          a: "bigint",
          b: "bigint",
          forward: "boolean",
          value: { optional: "bigint" },
          fee: "bigint",
          feeValue: { optional: "bigint" },
        },
      },
    },
    failed: { list: "number" },
    gaps: { list: "number" },
    tvl: {
      fields: {
        bucket: "number",
        points: { list: { fields: { t: "number", value: "bigint" } } },
      },
    },
    life: {
      fields: {
        volume: "bigint",
        fees: "bigint",
        trades: "integer",
        failed: "integer",
        unpriced: {
          list: { fields: { forward: "boolean", amount: "bigint", fee: "bigint" } },
        },
      },
    },
    trades: {
      list: {
        fields: {
          time: "number",
          height: "integer",
          id: "bigint",
          seq: "integer",
          forward: "boolean",
          amountIn: "bigint",
          amountOut: "bigint",
          a: "bigint",
          b: "bigint",
          before: PRICE_SHAPE,
          after: PRICE_SHAPE,
        },
      },
    },
    cutBefore: { optional: "number" },
  },
};
const ENTRY_SHAPE: Shape = {
  by: "kind",
  variants: {
    order: {
      pool: "string",
      id: "bigint",
      order: {
        fields: {
          sells: "bytes",
          buys: "bytes",
          amountIn: "bigint",
          tip: "bigint",
          leastOut: "bigint",
          waits: "boolean",
          to: TO_SHAPE,
          cancelHash: "bigint",
        },
      },
      left: "bigint",
      tip: "bigint",
      origin: "bigint",
      ticket: "bigint",
    },
    deposit: {
      pool: "string",
      id: "bigint",
      deposit: {
        fields: {
          amountA: "bigint",
          amountB: "bigint",
          tipA: "bigint",
          tipB: "bigint",
          leastShares: "bigint",
          to: TO_SHAPE,
          salt: "bigint",
        },
      },
    },
    withdrawal: {
      pool: "string",
      id: "bigint",
      withdrawal: {
        fields: { shares: "bigint", tipA: "bigint", tipB: "bigint", to: TO_SHAPE, salt: "bigint" },
      },
    },
  },
};
export const STATS_SHAPE: Shape = {
  fields: {
    pools: { list: { fields: { id: "string", tracked: TRACKED_SHAPE } } },
    pairs: {
      list: {
        fields: {
          first: "string",
          second: "string",
          points: { list: { fields: { t: "number", price: PRICE_SHAPE } } },
          cutBefore: { optional: "number" },
        },
      },
    },
    book: { list: ENTRY_SHAPE },
    sweepAt: "number",
    started: "boolean",
    tradesSeen: "integer",
    height: "integer",
    time: "number",
    replays: { fields: { matched: "integer", failed: "integer" } },
    paid: {
      list: {
        fields: {
          height: "integer",
          bought: { list: { fields: { token: "string", amount: "bigint" } } },
        },
      },
    },
    failedAt: { list: "integer" },
    knownFrom: { optional: "integer" },
  },
};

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

function yieldOf(tracked: Tracked, now: number): PoolYield {
  const start = Math.max(now - WEEK, tracked.createdAt ?? tracked.since);
  if (now - start < HOUR) return { kind: "too new", history: Math.max(0, now - start) };
  let then = 0;
  let current = 0;
  for (const m of tracked.marks) {
    if (m.time <= start) then = m.total;
    if (m.time <= now) current = m.total;
  }
  const window = now - start;
  return {
    kind: "annual",
    rate: (Math.expm1(current - then) * YEAR) / window,
    window,
    complete: !tracked.gaps.some((g) => g > start && g <= now),
  };
}

// The index of the item of `sorted`, ascending by `key`, whose key is `k`, or -1 if none is.
function find<T>(sorted: readonly T[], k: number, key: (item: T) => number): number {
  let [low, high] = [0, sorted.length - 1];
  while (low <= high) {
    const mid = (low + high) >> 1;
    const at = key(sorted[mid]!);
    if (at === k) return mid;
    if (at < k) low = mid + 1;
    else high = mid - 1;
  }
  return -1;
}

function dropWhile<T>(items: T[], drop: (item: T, index: number) => boolean) {
  let n = 0;
  while (n < items.length && drop(items[n]!, n)) n++;
  if (n > 0) items.splice(0, n);
}
