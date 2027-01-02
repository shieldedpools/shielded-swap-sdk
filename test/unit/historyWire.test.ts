import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  dayPrices,
  joinCandles,
  joinTvl,
  readDayRange,
  readLifetime,
  readPair,
  readReal,
  readSettlement,
  readStats,
  readTrade,
  real,
  sliceCandles,
  sliceTvl,
  wireDayRange,
  wireLifetime,
  wirePair,
  wireSettlement,
  wireStats,
  wireTrade,
} from "../../src/history/historyWire.ts";
import {
  askFigures,
  askSettlements,
  DAY_FEES_CHUNK,
  dayFeesQuery,
  DayFeesWatch,
  FIGURES_QUERY,
  HistoryClient,
  MARKET_QUERY,
  sameDayFees,
  type ServiceStatus,
  SETTLEMENT_HEIGHTS,
  SETTLEMENTS_QUERY,
  whyUnusable,
  ServedFigures,
} from "../../src/history/historyClient.ts";
import { type Candle, dayChange } from "../../src/history/market.ts";
import {
  DAY,
  HOUR,
  type PoolStatsResult,
  type PricePoint,
  type Settlement,
  type Trade,
} from "../../src/history/poolStats.ts";

// Past what a float holds exactly, and past 64 bits.
const BIG = 2n ** 70n + 12_345n;
// As it travels: JSON, which has no bigints.
const travel = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

describe("the history service's answers as they travel", () => {
  it("bring amounts back exactly, however large", () => {
    const stats: PoolStatsResult = {
      tvl: BIG,
      volume: { amount: BIG * 3n, complete: false },
      yield: { kind: "annual", rate: 0.123456789012345, window: 7 * DAY, complete: true },
    };
    const terms = { tokenA: new Uint8Array(32).fill(0xab), tokenB: new Uint8Array(32).fill(1) };
    const figures = travel(wireStats("ab", terms, stats));
    // Each pool says its tokens, so a page can name the pools it doesn't know of.
    assert.deepEqual([figures.tokenA, figures.tokenB], ["ab".repeat(32), "01".repeat(32)]);
    assert.deepEqual(readStats(figures), stats);
    const young: PoolStatsResult = {
      tvl: undefined,
      volume: undefined,
      yield: { kind: "too new", history: 1_234 },
    };
    assert.deepEqual(readStats(travel(wireStats("ab", terms, young))), young);
    const points: PricePoint[] = [
      { t: 5, price: { num: BIG, den: BIG + 1n } },
      { t: 6.5, price: { num: 3n, den: BIG * BIG } },
    ];
    assert.deepEqual(readPair(travel(wirePair("aa", "bb", points))), {
      first: "aa",
      second: "bb",
      points,
    });
    const day = { high: { num: BIG, den: 3n }, low: { num: 1n, den: BIG }, from: 77 };
    assert.deepEqual(readDayRange(travel(wireDayRange(day))), day);
    const trade: Trade = {
      time: 1_800_000_000_123,
      height: 77,
      id: 2n ** 250n + 99n,
      seq: 4,
      forward: false,
      amountIn: BIG,
      amountOut: BIG - 1n,
      a: BIG - 1n,
      b: BIG,
      before: { num: 3n, den: BIG },
      after: { num: BIG, den: 7n },
    };
    const sent = travel(wireTrade(trade));
    // The id as a ticket's: 64 hex digits.
    assert.match(sent.id, /^[0-9a-f]{64}$/);
    assert.deepEqual(readTrade(sent), trade);
    const life = {
      fees: BIG,
      volume: BIG * 2n,
      trades: 9,
      from: 1,
      sinceCreation: true,
      complete: false,
    };
    assert.deepEqual(readLifetime(travel(wireLifetime(life))), life);
  });

  it("bring back the numbers JSON can't hold", () => {
    for (const n of [Infinity, -Infinity, 0.1 + 0.2, 1e-300, 60_000.5])
      assert.equal(readReal(travel(real(n))), n);
    assert.ok(Number.isNaN(readReal(travel(real(NaN)))));
  });

  it("keep of the price points only those the day's change reads, which give the same change", () => {
    const t0 = 1_800_000_000_000;
    const points: PricePoint[] = Array.from({ length: 60 }, (_, i) => ({
      t: t0 + i * HOUR,
      price: { num: BigInt(100 + ((i * 37) % 23)), den: 100n },
    }));
    const now = { num: 111n, den: 100n };
    for (const at of [t0 + 3 * HOUR, t0 + DAY, t0 + 30 * HOUR + 5, t0 + 59 * HOUR]) {
      const kept = dayPrices(points, at);
      assert.ok(kept.length <= 2);
      assert.deepEqual(dayChange(kept, now, at), dayChange(points, now, at));
    }
    assert.deepEqual(dayPrices([], t0), []);
  });
});

const STEP = 60_000;
const candle = (time: number, open: number, close: number, volume = 0n): Candle => ({
  time,
  open,
  high: Math.max(open, close),
  low: Math.min(open, close),
  close,
  volume,
  trades: volume > 0n ? 1 : 0,
});

// A run of candles, flat but for a move now and then.
function run(from: number, count: number, moves: Map<number, number>): Candle[] {
  const out: Candle[] = [];
  let close = 10;
  for (let i = 0; i < count; i++) {
    const next = moves.get(i) ?? close;
    out.push(candle(from + i * STEP, close, next, next === close ? 0n : BigInt(i) * BIG));
    close = next;
  }
  return out;
}

describe("candles as they travel", () => {
  const T = 1_800_000_000_000;
  const all = run(
    T,
    100,
    new Map([
      [3, 11],
      [40, 9.5],
      [41, 12],
      [97, 1e-9],
      [99, Infinity],
    ]),
  );

  it("leave out the flat ones and draw them again", () => {
    const slice = travel(sliceCandles(all, STEP, T, undefined));
    assert.equal(slice.from, null);
    assert.equal(slice.bars.length, 5);
    assert.deepEqual(joinCandles(slice, undefined), all);
  });

  it("send only the head and the newest to a page that has the rest", () => {
    const slice = travel(sliceCandles(all, STEP, T + 5 * STEP, T + 95 * STEP));
    assert.deepEqual(
      slice.bars.map((b) => (b.time - T) / STEP),
      [3, 97, 99],
    );
    assert.deepEqual(joinCandles(slice, all), all);
    // Without the ones it leaves out, it can't stand for them.
    assert.equal(joinCandles(slice, all.slice(0, 30)), undefined);
    assert.equal(joinCandles(slice, undefined), undefined);
    // Nor with ones that open somewhere else.
    const moved = all.map((c) => (c.time === T + 50 * STEP ? { ...c, open: 3 } : c));
    assert.equal(joinCandles(slice, moved), undefined);
  });

  it("send all of them when what's had and what's new meet", () => {
    assert.equal(sliceCandles(all, STEP, T + 50 * STEP, T + 51 * STEP).from, null);
    assert.equal(sliceCandles(all, STEP, T + 50 * STEP, T + 20 * STEP).from, null);
  });
});

describe("value locked over time as it travels", () => {
  const points = Array.from({ length: 50 }, (_, i) => ({ t: 1_000 * i, value: BIG + BigInt(i) }));

  it("sends it all, or from where a page has it at the same revision", () => {
    const at = { settled: 40_000, revision: "300000,600000" };
    const full = travel(sliceTvl(points, at, undefined));
    assert.deepEqual(joinTvl(full, []), points);
    assert.equal(full.settled, 40_000);
    const since = travel(sliceTvl(points, at, { t: 30_000, revision: at.revision }));
    assert.equal(since.points.length, 20);
    assert.deepEqual(joinTvl(since, points.slice(0, 31)), points);
    // A revision since means every point may have moved.
    const merged = travel(sliceTvl(points, at, { t: 30_000, revision: "300000,300000" }));
    assert.equal(merged.from, null);
    assert.deepEqual(joinTvl(merged, []), points);
    assert.equal(
      readReal(travel(sliceTvl([], { settled: Infinity, revision: "" }, undefined)).settled),
      Infinity,
    );
  });
});

describe("each pool's day's fees, asked of the service", () => {
  const ids = Array.from({ length: 17 }, (_, i) => (i + 1).toString(16).padStart(64, "0"));
  // A service that answers each pool's fees as its number, after the requests have all been made.
  const serve = (answer: (id: string) => unknown, ready = true) => {
    const asked: { query: string; variables: Record<string, string[]> }[] = [];
    let open = 0;
    let most = 0;
    const fetch = async (_url: unknown, init: { body: string }) => {
      const body = JSON.parse(init.body) as (typeof asked)[number];
      asked.push(body);
      most = Math.max(most, ++open);
      await new Promise((resolve) => setTimeout(resolve, 5));
      open--;
      const data: Record<string, unknown> = { status: { ready } };
      for (const [alias, pools] of Object.entries(body.variables)) data[alias] = answer(pools[0]!);
      return new Response(JSON.stringify({ data }));
    };
    return { asked, most: () => most, fetch };
  };
  const using = async <T>(service: ReturnType<typeof serve>, work: () => Promise<T>) => {
    const real = globalThis.fetch;
    globalThis.fetch = service.fetch as unknown as typeof fetch;
    try {
      return await work();
    } finally {
      globalThis.fetch = real;
    }
  };
  const client = new HistoryClient("http://service.test/graphql");
  const fees = (id: string) => ({
    dayFees: { amount: String(BigInt(`0x${id}`) * 10n ** 20n), complete: true },
  });

  it("asks a few pools to a request, all at once, by variables", async () => {
    const service = serve(fees);
    const upper = ids.map((id, i) => (i === 3 ? id.toUpperCase() : id));
    const got = await using(service, () => new DayFeesWatch(client, upper).read());
    assert.equal(service.asked.length, 3);
    assert.equal(service.most(), 3);
    assert.deepEqual(
      service.asked.map((a) => Object.keys(a.variables).length),
      [DAY_FEES_CHUNK, DAY_FEES_CHUNK, 1],
    );
    for (const a of service.asked) {
      assert.equal(a.query, dayFeesQuery(Object.keys(a.variables).length));
      // The ids travel as variables, never in the query.
      for (const id of ids) assert.ok(!a.query.includes(id));
    }
    assert.deepEqual([...got.keys()], ids);
    assert.deepEqual(got.get(ids[16]!), { amount: 17n * 10n ** 20n, complete: true });
    assert.equal(
      dayFeesQuery(2),
      "query DayFees($p0:[String!]!,$p1:[String!]!){status{ready} " +
        "p0:pair(pools:$p0){dayFees{amount complete}} " +
        "p1:pair(pools:$p1){dayFees{amount complete}}}",
    );
  });

  it("gives the same map while nothing changed", async () => {
    let more = 0n;
    const service = serve((id) =>
      id === ids[0]
        ? { dayFees: { amount: String(5n + more), complete: false } }
        : { dayFees: null },
    );
    const watch = new DayFeesWatch(client, ids.slice(0, 2));
    const first = await using(service, () => watch.read());
    assert.deepEqual(
      [...first],
      [
        [ids[0], { amount: 5n, complete: false }],
        [ids[1], undefined],
      ],
    );
    assert.equal(await using(service, () => watch.read()), first);
    more = 1n;
    const changed = await using(service, () => watch.read());
    assert.notEqual(changed, first);
    assert.equal(changed.get(ids[0]!)?.amount, 6n);
    assert.ok(sameDayFees(new Map(first), first));
    assert.ok(!sameDayFees(changed, first));
    assert.ok(!sameDayFees(first, undefined));
    assert.ok(sameDayFees(undefined, undefined));
  });

  it("fails while the service isn't ready", async () => {
    await assert.rejects(using(serve(fees, false), () => new DayFeesWatch(client, ids).read()));
    await assert.rejects(
      using(
        serve(() => null),
        () => new DayFeesWatch(client, ids).read(),
      ),
    );
  });

  it("asks nothing for no pools", async () => {
    const service = serve(fees);
    assert.equal((await using(service, () => new DayFeesWatch(client, []).read())).size, 0);
    assert.equal(service.asked.length, 0);
  });
});

describe("what settlements paid out, asked of the service", () => {
  const token = "ab".repeat(32);
  // Each height's settlement as the service would send it: a payout of the height, twice.
  const settlement = (height: number): Settlement => ({
    height,
    known: height % 2 === 0,
    bought:
      height % 2 === 0
        ? [
            { token, amount: BIG + BigInt(height) },
            { token, amount: BIG + BigInt(height) },
          ]
        : [],
  });
  const serve = (ready = true) => {
    const asked: { query: string; variables: { heights: number[] } }[] = [];
    const fetch = async (_url: unknown, init: { body: string }) => {
      const body = JSON.parse(init.body) as (typeof asked)[number];
      asked.push(body);
      // Each request answers sooner than the one before, so the answers come back out of order.
      await new Promise((resolve) => setTimeout(resolve, 5 * (3 - asked.length)));
      const settlements = ready
        ? body.variables.heights.map((h) => wireSettlement(settlement(h)))
        : null;
      return new Response(JSON.stringify({ data: { status: { ready }, settlements } }));
    };
    return { asked, fetch };
  };
  const using = async <T>(service: ReturnType<typeof serve>, work: () => Promise<T>) => {
    const real = globalThis.fetch;
    globalThis.fetch = service.fetch as unknown as typeof fetch;
    try {
      return await work();
    } finally {
      globalThis.fetch = real;
    }
  };
  const client = new HistoryClient("http://service.test/graphql");

  it("bring amounts back exactly", () => {
    const s = settlement(4);
    assert.deepEqual(readSettlement(travel(wireSettlement(s))), s);
    assert.deepEqual(readSettlement(travel(wireSettlement(settlement(3)))), settlement(3));
  });

  it("asks at most so many heights to a request, all at once, and answers in the order asked", async () => {
    const service = serve();
    const heights = Array.from({ length: 2 * SETTLEMENT_HEIGHTS + 7 }, (_, i) => 1_000 - i);
    const got = await using(service, () => askSettlements(client, heights));
    assert.deepEqual(
      service.asked.map((a) => a.variables.heights.length),
      [SETTLEMENT_HEIGHTS, SETTLEMENT_HEIGHTS, 7],
    );
    for (const a of service.asked) assert.equal(a.query, SETTLEMENTS_QUERY);
    assert.deepEqual(got, heights.map(settlement));
  });

  it("fails while the service isn't ready, and asks nothing for no heights", async () => {
    await assert.rejects(
      using(serve(false), () => askSettlements(client, [1, 2])),
      /isn't ready/,
    );
    const service = serve();
    assert.deepEqual(await using(service, () => askSettlements(client, [])), []);
    assert.equal(service.asked.length, 0);
  });
});

describe("the pools' figures, asked of the service", () => {
  const [night, usd, btc] = ["00".repeat(32), "ac".repeat(32), "b7".repeat(32)];
  const status = (valuation: ServiceStatus["valuation"]): ServiceStatus => ({
    ready: true,
    error: null,
    exchange: "ee".repeat(32),
    valuation,
    height: 10,
    time: 1_000,
    at: 1_500,
    age: 100,
    orderFee: null,
  });
  const page = {
    exchange: "ee".repeat(32),
    valuation: { quote: usd, tokens: new Set([night, btc]) },
  };

  it("are usable only from a service that values the same tokens, in whatever order", () => {
    assert.equal(whyUnusable(status({ quote: usd, tokens: [btc, night] }), page, 10), undefined);
    for (const valuation of [
      { quote: usd, tokens: [night] },
      { quote: usd, tokens: [night, btc, "cc".repeat(32)] },
      { quote: usd, tokens: [night, night] },
      { quote: night, tokens: [usd, btc] },
    ])
      assert.deepEqual(whyUnusable(status(valuation), page, 10), {
        why: "it values amounts otherwise",
        lasting: true,
      });
  });

  it("bring each pair's price points, in whichever order they're asked for", async () => {
    const points: PricePoint[] = [
      { t: 100, price: { num: 4n, den: 100n } },
      { t: 900, price: { num: BIG, den: 3n } },
    ];
    const asked: string[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init: { body: string }) => {
      asked.push((JSON.parse(init.body) as { query: string }).query);
      const data = {
        status: status({ quote: usd, tokens: [night] }),
        pools: [
          wireStats(
            "01".repeat(32),
            { tokenA: new Uint8Array(32), tokenB: new Uint8Array(32) },
            {
              tvl: 5n,
              volume: undefined,
              yield: { kind: "too new", history: 1 },
            },
          ),
        ],
        pairs: [wirePair(night, usd, points)],
      };
      return new Response(JSON.stringify({ data }));
    }) as unknown as typeof fetch;
    try {
      const { figures } = await askFigures(new HistoryClient("http://service.test/graphql"));
      assert.deepEqual(asked, [FIGURES_QUERY]);
      assert.equal(figures!.stats("01".repeat(32).toUpperCase())!.tvl, 5n);
      assert.deepEqual(figures!.pairPrices(night, usd), points);
      assert.deepEqual(
        figures!.pairPrices(usd.toUpperCase(), night),
        points.map((p) => ({ t: p.t, price: { num: p.price.den, den: p.price.num } })),
      );
      assert.deepEqual(figures!.pairPrices(night, btc), []);
      // The pools of a pair, either way round, as the service listed them, before the page reads any.
      assert.deepEqual(figures!.pairPools(night, usd), []);
      assert.deepEqual(figures!.pairPools("00".repeat(32), "00".repeat(32)), ["01".repeat(32)]);
    } finally {
      globalThis.fetch = real;
    }
    // No pool names a pair's price any more.
    assert.ok(!MARKET_QUERY.includes("pricePool"));
    assert.match(FIGURES_QUERY, /pairs\{first second dayPrices\{t price\{num den\}\}\}/);
  });

  it("list each pair's pools from the figures alone, either way round", () => {
    const stats = (pool: string, tokenA: string, tokenB: string) => ({
      ...wireStats(pool, { tokenA: new Uint8Array(32), tokenB: new Uint8Array(32) }, {
        tvl: 1n,
        volume: { amount: 2n, complete: true },
        yield: { kind: "too new", history: 1 },
      }),
      tokenA,
      tokenB,
    });
    const figures = new ServedFigures(
      [
        stats("01".repeat(32), night, usd),
        stats("02".repeat(32), usd, night),
        stats("03".repeat(32), btc, usd),
      ],
      [],
    );
    assert.deepEqual(figures.pairPools(night, usd), ["01".repeat(32), "02".repeat(32)]);
    assert.deepEqual(figures.pairPools(usd.toUpperCase(), night), ["01".repeat(32), "02".repeat(32)]);
    assert.deepEqual(figures.pairPools(usd, btc), ["03".repeat(32)]);
    assert.deepEqual(figures.pairPools(night, btc), []);
  });
});
