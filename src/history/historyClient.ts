// Asks a history service for what the pages show, in place of reading the exchange's
// whole history from the indexer. What it's asked names only public things: pools, a pair, an
// interval, a page of trades. Never a ticket, an order or a wallet: the page's own trades are
// marked here, from its tickets, among trades sent alike for everyone.
//
// Its answers are used only while it says it has read the history, values amounts as the page
// does, read the chain within the last half minute, and isn't behind the page's own indexer.
import type { Indexer } from "../indexer.ts";
import { query as indexerQuery } from "../indexer.ts";
import {
  readDayRange,
  type CandleSlice,
  joinCandles,
  joinTvl,
  readLifetime,
  readPair,
  readReal,
  readSettlement,
  readStats,
  readTrade,
  type TvlSlice,
  type WireLifetime,
  type WireDayRange,
  type WirePair,
  type WireSettlement,
  type WireStats,
  type WireTrade,
} from "./historyWire.ts";
import { type Candle, type DayRange, type Interval, TRADE_PAGE } from "./market.ts";
import {
  type Lifetime,
  pairKey,
  type PoolStatsResult,
  type PricePoint,
  type Settlement,
  type Trade,
  type TvlPoint,
  type Valuation,
} from "./figures.ts";

/** How long since the service last read the chain before its answers are too old to show. */
export const STALE_MS = 30_000;

export interface ServiceStatus {
  ready: boolean;
  error: string | null;
  exchange: string;
  /** The quote token, and the other tokens valued, each through its pair with it. */
  valuation: { quote: string; tokens: string[] };
  height: number;
  time: number;
  at: number;
  age: number | null;
  orderFee: string | null;
}

const STATUS =
  "status{ready error exchange valuation{quote tokens} " + "height time at age orderFee}";
const PRICE = "{num den}";
const POOL =
  "pool tokenA tokenB tvl volume{amount complete} yield{kind history rate window complete}";
const PAIR = `first second dayPrices{t price${PRICE}}`;
const TRADE = `time height id seq forward amountIn amountOut a b before${PRICE} after${PRICE}`;

/** Everything the pools list asks: every pool's figures, and every pair's price for its change. */
export const FIGURES_QUERY = `query Figures{${STATUS} pools{${POOL}} pairs{${PAIR}}}`;

export const MARKET_QUERY =
  "query Market($first:String!,$second:String!,$interval:String!," +
  "$decimalsA:Int!,$decimalsB:Int!,$quoteSide:String!,$offset:Int!,$limit:Int!,$since:Float){" +
  `${STATUS} market(first:$first,second:$second,interval:$interval,` +
  "decimalsA:$decimalsA,decimalsB:$decimalsB,quoteSide:$quoteSide){count failed cutBefore from " +
  `day{high${PRICE} low${PRICE} from} ` +
  `trades(offset:$offset,limit:$limit){${TRADE}} ` +
  "candles(since:$since){step first last open head from bars{time high low close volume trades}}}}";

export const PAIR_QUERY =
  "query Pair($pools:[String!]!,$since:Float,$revision:String){" +
  `${STATUS} pair(pools:$pools){lifetime{fees volume trades from sinceCreation complete} ` +
  "dayFees{amount complete} " +
  "tvl(since:$since,revision:$revision){revision settled from points{t value}}}}";

/** How long an answer may take: one that's slower is given up on, and the page reads the chain. */
export const ANSWER_MS = 5_000;

/** A history service, at its GraphQL address. */
export class HistoryClient {
  readonly url: string;
  private readonly answerMs: number;

  constructor(url: string, answerMs = ANSWER_MS) {
    this.url = url;
    this.answerMs = answerMs;
  }

  /** The answer's data. Throws if the service can't be reached or says the query failed. */
  async ask<T>(
    query: string,
    variables: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<T> {
    const late = AbortSignal.timeout(this.answerMs);
    const response = await fetch(this.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query, variables }),
      signal: signal === undefined ? late : AbortSignal.any([signal, late]),
    });
    let body: { data?: T; errors?: { message: string }[] } | undefined;
    try {
      body = (await response.json()) as typeof body;
    } catch {
      body = undefined;
    }
    if (body?.errors?.length)
      throw new Error(`The history service said: ${body.errors[0]!.message}`);
    if (!response.ok || body?.data === undefined)
      throw new Error(`The history service answered ${response.status}`);
    return body.data;
  }
}

/**
 * Why the service's answers can't be shown, if they can't. `lasting` if waiting won't change it,
 * as for a service of another exchange, rather than one that's still reading or behind.
 */
export interface Unusable {
  why: string;
  lasting: boolean;
}

/**
 * Why the service's answers can't be shown, or undefined if they can. `seen` is the height of the
 * exchange's latest call on the page's own indexer a read ago: a service that hasn't read it
 * since is behind.
 */
export function whyUnusable(
  status: ServiceStatus,
  page: { exchange: string; valuation: Valuation },
  seen: number | undefined,
): Unusable | undefined {
  const passing = (why: string) => ({ why, lasting: false });
  if (!status.ready) return passing("it's still reading the history");
  if (status.exchange !== page.exchange)
    return { why: "it follows another exchange", lasting: true };
  // The same tokens, whatever order they're listed in.
  const tokens = new Set(status.valuation.tokens);
  const same =
    status.valuation.quote === page.valuation.quote &&
    tokens.size === page.valuation.tokens.size &&
    [...page.valuation.tokens].every((token) => tokens.has(token));
  if (!same) return { why: "it values amounts otherwise", lasting: true };
  if (status.age === null || status.age > STALE_MS)
    return passing("it hasn't read the chain lately");
  if (seen !== undefined && status.height < seen) return passing("it's behind the chain");
  return undefined;
}

/** As whyUnusable, but only why. */
export const unusable = (
  status: ServiceStatus,
  page: { exchange: string; valuation: Valuation },
  seen: number | undefined,
): string | undefined => whyUnusable(status, page, seen)?.why;

/** The height of the exchange's latest call, as an indexer has it. */
export async function latestCall(indexer: Indexer, exchange: string): Promise<number | undefined> {
  const { contractAction } = await indexerQuery<{
    contractAction: { transaction: { block: { height: number } } } | null;
  }>(indexer, "query($a:HexEncoded!){contractAction(address:$a){transaction{block{height}}}}", {
    a: exchange,
  });
  return contractAction?.transaction.block.height;
}

/** What every page reads of the pools' figures: PoolStats in the page, or a service's answer. */
export interface FiguresReader {
  stats(pool: string, now: number): PoolStatsResult | undefined;
  /** A pair's price points, in the order asked, as PoolStats' pairPrices. */
  pairPrices(first: string, second: string): readonly PricePoint[];
}

/**
 * The pools' figures as a service worked them out at its `at`, which the page shows as its now:
 * `stats` is asked at that, so its `now` is that already, and `pairPrices` has the points the
 * day's change is worked out from at that.
 */
export class ServedFigures implements FiguresReader {
  private readonly pools: Map<string, PoolStatsResult>;
  private readonly pairs: Map<string, { first: string; points: PricePoint[] }>;
  private readonly tokens: Map<string, string>;

  constructor(pools: readonly WireStats[], pairs: readonly WirePair[]) {
    this.pools = new Map(pools.map((p) => [p.pool, readStats(p)]));
    this.tokens = new Map(pools.map((p) => [p.pool.toLowerCase(), pairKey(p.tokenA, p.tokenB)]));
    this.pairs = new Map(
      pairs.map((w) => {
        const p = readPair(w);
        return [pairKey(p.first, p.second), { first: p.first.toLowerCase(), points: p.points }];
      }),
    );
  }

  stats(pool: string): PoolStatsResult | undefined {
    return this.pools.get(pool.toLowerCase());
  }

  pairPrices(first: string, second: string): readonly PricePoint[] {
    const pair = this.pairs.get(pairKey(first, second));
    if (pair === undefined) return [];
    if (pair.first === first.toLowerCase()) return pair.points;
    return pair.points.map((p) => ({ t: p.t, price: { num: p.price.den, den: p.price.num } }));
  }

  /**
   * The pools of the pair of `first` and `second`, either way round, by id in lower case, in the
   * order the service listed them: so a page can total a pair's figures before it has read the
   * pools itself.
   */
  pairPools(first: string, second: string): string[] {
    const key = pairKey(first, second);
    return [...this.tokens].filter(([, k]) => k === key).map(([pool]) => pool);
  }
}

/** Asks for every pool's figures. */
export async function askFigures(
  client: HistoryClient,
  signal?: AbortSignal,
): Promise<{ status: ServiceStatus; figures: ServedFigures | undefined }> {
  const data = await client.ask<{
    status: ServiceStatus;
    pools: WireStats[] | null;
    pairs: WirePair[] | null;
  }>(FIGURES_QUERY, {}, signal);
  return {
    status: data.status,
    figures:
      data.pools === null || data.pairs === null
        ? undefined
        : new ServedFigures(data.pools, data.pairs),
  };
}

/** What a pair's market is asked for: all public, and the same for whoever asks. */
export interface MarketSpec {
  /** The pair's tokens, by raw type, in its order. */
  first: string;
  second: string;
  interval: Interval;
  decimalsA: number;
  decimalsB: number;
  quoteSide: "a" | "b";
}

/** A pair's market as the swap page shows it. */
export interface MarketView {
  /** Trades over the week, and what may be missing from them. */
  count: number;
  failed: number;
  cutBefore: number | undefined;
  from: number;
  /** The price's highest and lowest over the last day. */
  day: DayRange | undefined;
  candles: Candle[] | undefined;
  /** The page of trades shown, counting from 0 at the newest: the one asked for, or if trades
   * leaving the week took that away, the last. */
  shown: number;
  /** Its trades, oldest first. */
  page: readonly Trade[];
  /** What it's as of. */
  at: number;
}

type MarketData = {
  status: ServiceStatus;
  market: {
    count: number;
    failed: number;
    cutBefore: number | null;
    from: number;
    day: WireDayRange | null;
    trades: WireTrade[];
    candles: CandleSlice | null;
  } | null;
};

/**
 * A pair's market, asked of a service again and again: after the first answer, only the candles
 * that may have changed are asked for, and those that can't are kept.
 */
export class MarketWatch {
  private readonly client: HistoryClient;
  private readonly spec: MarketSpec;
  private candles: { list: Candle[]; next: number } | undefined;

  constructor(client: HistoryClient, spec: MarketSpec) {
    this.client = client;
    this.spec = spec;
  }

  /**
   * The market with page `page` of trades, newest first, or null if the service knows no pool of
   * the pair. Throws if the service can't be asked or isn't ready.
   */
  async read(page: number, signal?: AbortSignal): Promise<MarketView | null> {
    const ask = (shown: number, since: number | undefined) =>
      this.client.ask<MarketData>(
        MARKET_QUERY,
        { ...this.spec, offset: shown * TRADE_PAGE, limit: TRADE_PAGE, since: since ?? null },
        signal,
      );
    let shown = page;
    let data = await ask(shown, this.candles?.next);
    let joined = data.market?.candles && joinCandles(data.market.candles, this.candles?.list);
    const count = data.market?.count ?? 0;
    const last = Math.max(0, Math.ceil(count / TRADE_PAGE) - 1);
    if ((data.market?.candles && joined === undefined) || shown > last) {
      // What was kept doesn't fit, so all of them; or the page asked for has gone.
      shown = Math.min(shown, last);
      data = await ask(shown, undefined);
      joined = data.market?.candles && joinCandles(data.market.candles, undefined);
    }
    if (!data.status.ready) throw new Error("The history service isn't ready");
    const m = data.market;
    if (m === null) return null;
    const list = joined ?? undefined;
    this.candles =
      list === undefined || m.candles === null
        ? undefined
        : {
            list,
            // Newer blocks can only add to the candle the last block's time is in, or later.
            next: Math.min(m.candles.last, data.status.time),
          };
    return {
      count: m.count,
      failed: m.failed,
      cutBefore: m.cutBefore ?? undefined,
      from: m.from,
      day: m.day === null ? undefined : readDayRange(m.day),
      candles: list,
      shown,
      page: m.trades.map(readTrade).reverse(),
      at: data.status.at,
    };
  }
}

/** A pair's history as its page shows it. */
export interface PairView {
  lifetime: Lifetime | undefined;
  dayFees: { amount: bigint; complete: boolean } | undefined;
  tvl: TvlPoint[];
  at: number;
}

type PairData = {
  status: ServiceStatus;
  pair: {
    lifetime: WireLifetime | null;
    dayFees: { amount: string; complete: boolean } | null;
    tvl: TvlSlice;
  } | null;
};

/** A pair's history, asked again and again: after the first, only what's new of its TVL. */
export class PairWatch {
  private readonly client: HistoryClient;
  private readonly pools: readonly string[];
  private tvl: { points: TvlPoint[]; since: number; revision: string } | undefined;

  constructor(client: HistoryClient, pools: readonly string[]) {
    this.client = client;
    this.pools = pools;
  }

  /** The pair's history. Throws if the service can't be asked or isn't ready. */
  async read(signal?: AbortSignal): Promise<PairView> {
    const data = await this.client.ask<PairData>(
      PAIR_QUERY,
      {
        pools: this.pools,
        since: this.tvl?.since ?? null,
        revision: this.tvl?.revision ?? null,
      },
      signal,
    );
    if (!data.status.ready || data.pair === null)
      throw new Error("The history service isn't ready");
    const { lifetime, dayFees, tvl } = data.pair;
    const points = joinTvl(tvl, this.tvl?.points ?? []);
    const settled = readReal(tvl.settled);
    // A point can be replaced only from the settled time on: that's asked for next time.
    this.tvl = Number.isFinite(settled)
      ? { points, since: settled, revision: tvl.revision }
      : undefined;
    return {
      lifetime: lifetime === null ? undefined : readLifetime(lifetime),
      dayFees:
        dayFees === null
          ? undefined
          : { amount: BigInt(dayFees.amount), complete: dayFees.complete },
      tvl: points,
      at: data.status.at,
    };
  }
}

/** A pool's fees over the last day, valued as its volume is, or undefined if they can't be. */
export type DayFees = { amount: bigint; complete: boolean } | undefined;

/**
 * The most pools asked in one request: a pair costs 20 and a point for each field, three here, and
 * a request at most 200, with the status's two.
 */
export const DAY_FEES_CHUNK = 8;

/** A query for the day's fees of `count` pools, each its own pair, asked by alias. */
export function dayFeesQuery(count: number): string {
  const names = Array.from({ length: count }, (_, i) => `p${i}`);
  return (
    `query DayFees(${names.map((n) => `$${n}:[String!]!`).join(",")}){status{ready} ` +
    `${names.map((n) => `${n}:pair(pools:$${n}){dayFees{amount complete}}`).join(" ")}}`
  );
}

/** Whether two maps of the pools' day's fees say the same. */
export function sameDayFees(
  x: ReadonlyMap<string, DayFees> | undefined,
  y: ReadonlyMap<string, DayFees> | undefined,
): boolean {
  if (x === undefined || y === undefined) return x === y;
  if (x.size !== y.size) return false;
  for (const [id, f] of x) {
    if (!y.has(id)) return false;
    const g = y.get(id);
    const differs =
      f === undefined || g === undefined
        ? f !== g
        : f.amount !== g.amount || f.complete !== g.complete;
    if (differs) return false;
  }
  return true;
}

type DayFeesData = { status: { ready: boolean } } & {
  [alias: `p${number}`]: { dayFees: { amount: string; complete: boolean } | null } | null;
};

/**
 * Each pool's fees over the last day, asked again and again: a few pools to a request, the
 * requests at once. An answer that says the same as the last is the last, so it isn't drawn again.
 */
export class DayFeesWatch {
  private readonly client: HistoryClient;
  private readonly pools: readonly string[];
  private last: ReadonlyMap<string, DayFees> | undefined;

  constructor(client: HistoryClient, pools: readonly string[]) {
    this.client = client;
    this.pools = pools.map((p) => p.toLowerCase());
  }

  /**
   * Every pool's day's fees, by its id in lower case. Throws if the service can't be asked or
   * isn't ready.
   */
  async read(signal?: AbortSignal): Promise<ReadonlyMap<string, DayFees>> {
    const chunks: string[][] = [];
    for (let i = 0; i < this.pools.length; i += DAY_FEES_CHUNK)
      chunks.push(this.pools.slice(i, i + DAY_FEES_CHUNK));
    const answers = await Promise.all(
      chunks.map(async (chunk) => {
        const variables = Object.fromEntries(chunk.map((id, i) => [`p${i}`, [id]]));
        const data = await this.client.ask<DayFeesData>(
          dayFeesQuery(chunk.length),
          variables,
          signal,
        );
        if (!data.status.ready) throw new Error("The history service isn't ready");
        return chunk.map((id, i): [string, DayFees] => {
          const pair = data[`p${i}`];
          if (pair == null) throw new Error("The history service isn't ready");
          const f = pair.dayFees;
          return [id, f === null ? undefined : { amount: BigInt(f.amount), complete: f.complete }];
        });
      }),
    );
    const next = new Map(answers.flat());
    if (!sameDayFees(next, this.last)) this.last = next;
    return this.last!;
  }
}

/**
 * The most heights asked in one request, as the service allows. Asking for settlements costs a
 * request more than half of what it may, so aliases can't ask for more.
 */
export const SETTLEMENT_HEIGHTS = 50;

export const SETTLEMENTS_QUERY =
  "query Settlements($heights:[Int!]!){status{ready} " +
  "settlements(heights:$heights){height known bought{token amount}}}";

/**
 * What the settlements in each block of `heights` paid out, in the order asked: at most
 * SETTLEMENT_HEIGHTS to a request, the requests at once. Throws if the service can't be asked or
 * isn't ready.
 */
export async function askSettlements(
  client: HistoryClient,
  heights: readonly number[],
  signal?: AbortSignal,
): Promise<Settlement[]> {
  const chunks: number[][] = [];
  for (let i = 0; i < heights.length; i += SETTLEMENT_HEIGHTS)
    chunks.push(heights.slice(i, i + SETTLEMENT_HEIGHTS));
  const answers = await Promise.all(
    chunks.map(async (chunk) => {
      const data = await client.ask<{
        status: { ready: boolean };
        settlements: WireSettlement[] | null;
      }>(SETTLEMENTS_QUERY, { heights: chunk }, signal);
      if (!data.status.ready || data.settlements === null)
        throw new Error("The history service isn't ready");
      if (data.settlements.length !== chunk.length)
        throw new Error("The history service answered for other heights");
      return data.settlements.map(readSettlement);
    }),
  );
  return answers.flat();
}
