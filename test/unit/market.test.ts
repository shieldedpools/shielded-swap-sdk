import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { toHex } from "../../src/hex.ts";
import { type Price, rangeBetween, spotPrice, type Terms } from "../../src/math.ts";
import { candleHead, joinCandles, sliceCandles } from "../../src/history/historyWire.ts";
import {
  type Candle,
  candles,
  dayChange,
  dayRange,
  inPairOrder,
  type Interval,
  INTERVALS,
  invert,
  mergeHistories,
  MAX_CANDLES,
  pairCandles,
  pairHistory,
  ticketId,
  tradeRows,
  volumeSince,
} from "../../src/history/market.ts";
import {
  type ChainBlock,
  DAY,
  HOUR,
  PoolStats,
  PRICE_POINTS,
  type Trade,
  TRADE_CAP,
  WEEK,
} from "../../src/history/poolStats.ts";
import { bytes, Chain } from "../support/statsChain.ts";

const MIN = 60_000;
// A UTC day's start, so intervals line up.
const T0 = Date.UTC(2027, 0, 4);
const p = (num: bigint, den = 1n) => ({ num, den });

/** A fill at `time`, from price `before` to `after`, in base units of tokenB per tokenA. */
const fill = (time: number, before: bigint, after: bigint, o: Partial<Trade> = {}): Trade => ({
  time,
  height: Math.floor(time / 1000),
  id: BigInt(time),
  seq: time,
  forward: after < before,
  amountIn: 10n,
  amountOut: 10n,
  a: 100n,
  b: 4n,
  before: p(before, 100n),
  after: p(after, 100n),
  ...o,
});

// sNIGHT / sUSD, both 6 decimals, the pool's own way round, valued in sUSD.
const NIGHT_USD = { flipped: false, decimalsA: 6, decimalsB: 6, quoteSide: "b" as const };
const NIGHT = bytes(0);
const USD = bytes(0xac);
const MAIN = "01".repeat(32);
// The local stack's range, 0.01 to 0.16 sUSD per sNIGHT, and the same in sNIGHT per sUSD.
const RANGE = rangeBetween(p(1n, 100n), p(16n, 100n));
const REVERSED_RANGE = rangeBetween(p(100n, 16n), p(100n));
const termsOf = (tokenA: Uint8Array, tokenB: Uint8Array, range = RANGE): Terms => ({
  tokenA,
  tokenB,
  ...range,
  feeBps: 30n,
  leastA: 1n,
  leastB: 1n,
  leastShares: 1n,
  leastTipA: 0n,
  leastTipB: 0n,
});

// A price point at `time`: `num` hundredths of the second token per the first, in base units.
const at = (t: number, num: bigint) => ({ t, price: p(num, 100n) });

describe("candles", () => {
  it("open at the last close, close at the last point, and take every point's price", () => {
    const points = [at(T0, 4n), at(T0 + 10_000, 5n), at(T0 + 30_000, 3n), at(T0 + 2 * MIN + 1, 6n)];
    const volumes = [
      // Two in one block, opposite ways, which make one point, then one more in the minute.
      fill(T0 + 10_000, 4n, 6n, { b: 7n }),
      fill(T0 + 10_000, 6n, 5n, { b: 2n }),
      fill(T0 + 30_000, 5n, 3n, { b: 1n }),
      fill(T0 + 2 * MIN + 1, 3n, 6n, { b: 3n }),
    ];
    const c = candles(points, {
      ...NIGHT_USD,
      interval: "1m",
      start: T0,
      now: T0 + 3 * MIN + 5,
      price: p(6n, 100n),
      volumes,
    });
    assert.deepEqual(
      c.map((x) => [x.time - T0, x.open, x.high, x.low, x.close, x.volume, x.trades]),
      [
        [0, 0.04, 0.05, 0.03, 0.03, 10n, 3],
        // No points: flat at the close before, with no volume.
        [MIN, 0.03, 0.03, 0.03, 0.03, 0n, 0],
        [2 * MIN, 0.03, 0.06, 0.03, 0.06, 3n, 1],
        // The last runs to now.
        [3 * MIN, 0.06, 0.06, 0.06, 0.06, 0n, 0],
      ],
    );
  });

  it("put a point on an interval's first millisecond in it, and on its last in the one before", () => {
    const points = [at(T0, 4n), at(T0 + 5 * MIN - 1, 5n), at(T0 + 5 * MIN, 6n)];
    const c = candles(points, {
      ...NIGHT_USD,
      interval: "5m",
      start: T0,
      now: T0 + 6 * MIN,
      price: p(6n, 100n),
      volumes: [],
    });
    assert.deepEqual(
      c.map((x) => [x.time - T0, x.open, x.close]),
      [
        [0, 0.04, 0.05],
        [5 * MIN, 0.05, 0.06],
      ],
    );
  });

  it("are on UTC boundaries for a day, flat at the price now without points", () => {
    const c = candles([], {
      ...NIGHT_USD,
      interval: "1D",
      start: T0 + 5 * HOUR,
      now: T0 + DAY + HOUR,
      price: p(4n, 100n),
      volumes: [],
    });
    assert.deepEqual(
      c.map((x) => x.time),
      [T0, T0 + DAY],
    );
    assert.ok(c.every((x) => x.open === 0.04 && x.close === 0.04 && x.volume === 0n));
  });

  it("price sBTC in whole tokens, from its 8 decimals", () => {
    // 600 base units of sUSD per base unit of sBTC is 60,000 sUSD per sBTC.
    const c = candles(
      [
        { t: T0, price: p(600n) },
        { t: T0 + 1, price: p(610n) },
      ],
      {
        decimalsA: 8,
        decimalsB: 6,
        quoteSide: "b",
        interval: "1h",
        start: T0,
        now: T0 + 1,
        price: p(610n),
        volumes: [],
      },
    );
    assert.deepEqual(
      c.map((x) => [x.open, x.close]),
      [[60_000, 61_000]],
    );
  });

  it("open at the first point, or the last before the first candle", () => {
    const later = candles([at(T0 + 2 * MIN, 5n)], {
      ...NIGHT_USD,
      interval: "1m",
      start: T0 + 2 * MIN,
      now: T0 + 3 * MIN,
      price: p(9n, 100n),
      volumes: [],
    });
    assert.deepEqual(
      later.map((x) => [x.time - T0, x.open, x.close]),
      [
        [2 * MIN, 0.05, 0.05],
        [3 * MIN, 0.05, 0.05],
      ],
    );
    const earlier = candles([at(T0 - 2 * MIN, 5n), at(T0 - 1, 7n)], {
      ...NIGHT_USD,
      interval: "1m",
      start: T0,
      now: T0 + MIN,
      price: p(9n, 100n),
      volumes: [],
    });
    assert.deepEqual(
      earlier.map((x) => x.open),
      [0.07, 0.07],
    );
  });

  it("stop at a set number, the newest", () => {
    const c = candles([at(T0, 4n)], {
      ...NIGHT_USD,
      interval: "1m",
      start: T0,
      now: T0 + 7 * DAY,
      price: p(4n, 100n),
      volumes: [],
    });
    assert.equal(c.length, MAX_CANDLES);
    assert.equal(c.at(-1)!.time, T0 + 7 * DAY);
    assert.equal(INTERVALS["4h"], 4 * HOUR);
  });

  it("add up, over a day, to the pool's 24h volume exactly", () => {
    const NIGHT = bytes(0);
    const USD = bytes(0xac);
    const MAIN = "01".repeat(32);
    const terms: Terms = {
      tokenA: NIGHT,
      tokenB: USD,
      ...rangeBetween(p(1n, 100n), p(16n, 100n)),
      feeBps: 30n,
      leastA: 1n,
      leastB: 1n,
      leastShares: 1n,
      leastTipA: 0n,
      leastTipB: 0n,
    };
    const chain = new Chain();
    const stats = new PoolStats({ quote: toHex(USD), tokens: new Set([toHex(NIGHT)]) });
    chain.create(MAIN, terms, 125_000_000_000n, 5_000_000_000n);
    stats.add(chain.block(T0));
    let time = T0;
    for (let i = 0; i < 40; i++) {
      // Some blocks settle two orders, opposite ways.
      chain.order(MAIN, i % 3 !== 0, BigInt(1 + (i % 7)) * 1_000_000_000n);
      if (i % 4 === 0) chain.order(MAIN, true, 333_333_333n);
      chain.settle(MAIN);
      time += 47 * MIN + 13_000;
      stats.add(chain.block(time));
    }
    const now = time + 5 * MIN;
    const history = stats.tradeHistory(MAIN)!;
    assert.ok(history.trades.length > 40);
    const day = pairCandles(
      stats.pairPrices(toHex(NIGHT), toHex(USD)),
      stats.pairPriceNow(toHex(NIGHT), toHex(USD)),
      history,
      { ...NIGHT_USD, interval: "1m", now },
    )!;
    const volume = stats.stats(MAIN, now)!.volume!;
    assert.ok(volume.complete);
    // Minute candles start on the minute: those inside the last day, the fills of the partial
    // first minute counted by the same rule as PoolStats.
    const inDay = day.filter((c) => c.time > now - DAY).reduce((s, c) => s + c.volume, 0n);
    const first = day.find((c) => c.time <= now - DAY);
    const partial =
      first === undefined
        ? 0n
        : volumeSince(
            history.trades.filter((t) => t.time < first.time + MIN),
            "b",
            now - DAY,
            now,
          );
    assert.equal(inDay + partial, volume.amount);
    assert.equal(volumeSince(history.trades, "b", now - DAY, now), volume.amount);
    // Each fill's prices are exact, the after of one the before of the next in the same pool.
    for (let i = 1; i < history.trades.length; i++)
      assert.deepEqual(history.trades[i]!.before, history.trades[i - 1]!.after);
  });

  it("keep at most a set number of trades, and say when some were dropped", () => {
    const NIGHT = bytes(0);
    const USD = bytes(0xac);
    const MAIN = "01".repeat(32);
    const chain = new Chain();
    const stats = new PoolStats({ quote: toHex(USD), tokens: new Set([toHex(NIGHT)]) });
    chain.create(
      MAIN,
      {
        tokenA: NIGHT,
        tokenB: USD,
        ...rangeBetween(p(1n, 100n), p(16n, 100n)),
        feeBps: 30n,
        leastA: 1n,
        leastB: 1n,
        leastShares: 1n,
        leastTipA: 0n,
        leastTipB: 0n,
      },
      125_000_000_000n,
      5_000_000_000n,
    );
    stats.add(chain.block(T0));
    for (let i = 0; i < TRADE_CAP + 3; i++) chain.order(MAIN, i % 2 === 0, 1_000_000n);
    chain.settle(MAIN);
    stats.add(chain.block(T0 + MIN));
    const history = stats.tradeHistory(MAIN)!;
    assert.equal(history.trades.length, TRADE_CAP);
    assert.equal(history.cutBefore, T0 + MIN);
    assert.equal(history.from, T0);
  });
});

describe("trade rows", () => {
  const trades = [
    fill(T0, 4n, 3n, { forward: true, a: 1_000n, b: 30n, id: 0xabcn }),
    fill(T0 + 1, 3n, 4n, { forward: false, a: 900n, b: 36n, id: 7n }),
  ];

  it("are newest first, Buy or Sell of the first token, with the price got and the value", () => {
    const rows = tradeRows(trades, NIGHT_USD, new Set());
    assert.deepEqual(
      rows.map((r) => [r.side, r.first, r.second, r.price, r.value, r.mine]),
      [
        ["Buy", 900n, 36n, { num: 36n, den: 900n }, 36n, false],
        ["Sell", 1_000n, 30n, { num: 30n, den: 1_000n }, 30n, false],
      ],
    );
  });

  it("turn round for a pool shown the other way", () => {
    // sUSD is the pool's tokenA: paying it buys sNIGHT, the pair's first token.
    const rows = tradeRows(
      [fill(T0, 1n, 1n, { forward: true, a: 30n, b: 1_000n })],
      { flipped: true, quoteSide: "a" },
      new Set(),
    );
    assert.deepEqual(
      rows.map((r) => [r.side, r.first, r.second, r.value]),
      [["Buy", 1_000n, 30n, 30n]],
    );
  });

  it("mark the ones whose order id is a ticket saved here", () => {
    const rows = tradeRows(trades, NIGHT_USD, new Set([ticketId(0xabcn)]));
    assert.deepEqual(
      rows.map((r) => r.mine),
      [false, true],
    );
    assert.equal(ticketId(0xabcn), `${"0".repeat(61)}abc`);
    assert.notEqual(rows[0]!.key, rows[1]!.key);
  });
});

describe("the day's change", () => {
  const points = [
    { t: T0, price: p(4n, 100n) },
    { t: T0 + 2 * HOUR, price: p(5n, 100n) },
    { t: T0 + DAY + HOUR, price: p(6n, 100n) },
  ];

  it("is against the price a day ago", () => {
    const c = dayChange(points, p(6n, 100n), T0 + DAY + 3 * HOUR)!;
    assert.ok(Math.abs(c.change - 0.2) < 1e-9);
    assert.equal(c.day, true);
    assert.equal(c.from, T0 + 3 * HOUR);
  });

  it("is since the pair's price was first known when that's less than a day", () => {
    const c = dayChange(points.slice(0, 2), p(5n, 100n), T0 + 5 * HOUR)!;
    assert.ok(Math.abs(c.change - 0.25) < 1e-9);
    assert.equal(c.day, false);
    assert.equal(c.from, T0);
    assert.equal(dayChange([], p(1n), T0), undefined);
  });

  it("is in the order the pair's points are asked for", () => {
    const chain = new Chain();
    const stats = new PoolStats({ quote: toHex(USD), tokens: new Set([toHex(NIGHT)]) });
    chain.create(MAIN, termsOf(NIGHT, USD), 125_000_000_000n, 5_000_000_000n);
    stats.add(chain.block(T0));
    chain.order(MAIN, false, 400_000_000n);
    chain.settle(MAIN);
    stats.add(chain.block(T0 + HOUR));
    const [night, usd] = [toHex(NIGHT), toHex(USD)];
    const now = T0 + 2 * HOUR;
    const up = dayChange(stats.pairPrices(night, usd), stats.pairPriceNow(night, usd)!, now)!;
    const down = dayChange(stats.pairPrices(usd, night), stats.pairPriceNow(usd, night)!, now)!;
    assert.ok(up.change > 0.05 && up.change < 0.1);
    assert.ok(Math.abs((1 + up.change) * (1 + down.change) - 1) < 1e-9);
  });
});

describe("a pair's trades over all its pools", () => {
  const history = (
    trades: Trade[],
    o: { from?: number; failed?: number[]; cutBefore?: number } = {},
  ) => ({
    trades,
    failed: o.failed ?? [],
    cutBefore: o.cutBefore,
    from: o.from ?? T0,
  });

  it("turn a reversed pool's trade into the pair's order, exactly", () => {
    // sUSD as tokenA: paying 9 sUSD for 225 sNIGHT, from 25 to 20 sNIGHT per sUSD.
    const t = fill(T0, 2_500n, 2_000n, { forward: true, a: 9n, b: 225n });
    const shown = inPairOrder(t, true);
    assert.deepEqual(
      [shown.forward, shown.a, shown.b, shown.before, shown.after],
      [false, 225n, 9n, p(100n, 2_500n), p(100n, 2_000n)],
    );
    assert.equal(inPairOrder(t, false), t);
  });

  it("merge in the order they landed: by block, then as the block settled them", () => {
    const main = [
      fill(T0, 4n, 5n, { height: 10, seq: 0, id: 1n }),
      fill(T0 + 12_000, 5n, 6n, { height: 12, seq: 3, id: 4n }),
    ];
    const other = [
      fill(T0 + 6_000, 2_500n, 2_400n, { height: 11, seq: 2, id: 3n }),
      fill(T0, 2_500n, 2_400n, { height: 10, seq: 1, id: 2n }),
    ].sort((x, y) => x.seq - y.seq);
    const merged = mergeHistories([
      { history: history(main, { from: T0 + 5 }), flipped: false },
      { history: history(other, { failed: [T0 + 1], cutBefore: T0 - 1 }), flipped: true },
    ]);
    assert.deepEqual(
      merged.trades.map((t) => t.id),
      [1n, 2n, 3n, 4n],
    );
    // The reversed pool's are in the pair's order.
    assert.deepEqual(merged.trades[1]!.after, p(100n, 2_400n));
    assert.deepEqual([merged.from, merged.failed, merged.cutBefore], [T0, [T0 + 1], T0 - 1]);
  });

  it("make the candles' volume, while their prices are the pair's", () => {
    const points = [at(T0, 4n), at(T0 + 1, 5n), at(T0 + MIN + 1, 6n)];
    // Another pool's trade at a silly price in the first minute, and one alone in the third.
    const all = [
      fill(T0 + 1, 4n, 5n, { b: 7n }),
      fill(T0 + 2, 90n, 99n, { b: 100n }),
      fill(T0 + MIN + 1, 5n, 6n, { b: 1n }),
      fill(T0 + 2 * MIN + 1, 90n, 99n, { b: 5n }),
    ];
    const c = pairCandles(points, p(6n, 100n), history(all), {
      ...NIGHT_USD,
      interval: "1m",
      now: T0 + 2 * MIN + 5,
    })!;
    assert.deepEqual(
      c.map((x) => [x.open, x.high, x.low, x.close, x.volume, x.trades]),
      [
        [0.04, 0.05, 0.04, 0.05, 107n, 2],
        [0.05, 0.06, 0.05, 0.06, 1n, 1],
        // Only another pool traded, and the pair's price didn't move: flat, with its volume.
        [0.06, 0.06, 0.06, 0.06, 5n, 1],
      ],
    );
    // Flat at the price now from when the trades are known, without points; none without either.
    const flat = pairCandles([], p(7n, 100n), history([], { from: T0 + MIN }), {
      ...NIGHT_USD,
      interval: "1m",
      now: T0 + 2 * MIN,
    })!;
    assert.deepEqual(
      flat.map((x) => [x.time - T0, x.open, x.close]),
      [
        [MIN, 0.07, 0.07],
        [2 * MIN, 0.07, 0.07],
      ],
    );
    const options = { ...NIGHT_USD, interval: "1m" as const, now: T0 };
    assert.equal(pairCandles([], undefined, history([]), options), undefined);
    assert.equal(pairCandles(points, p(6n, 100n), undefined, options), undefined);
  });
});

describe("dayRange", () => {
  const now = T0 + 2 * DAY;
  const points = [
    at(T0, 900n),
    at(now - DAY - HOUR, 40n),
    at(now - 5 * HOUR, 55n),
    at(now - HOUR, 45n),
  ];

  it("runs from the price the day opened at to now, leaving older points out", () => {
    assert.deepEqual(dayRange(points, p(50n, 100n), now), {
      high: p(55n, 100n),
      low: p(40n, 100n),
      from: now - DAY,
    });
    // The price now counts too.
    assert.deepEqual(dayRange(points, p(30n, 100n), now)!.low, p(30n, 100n));
  });

  it("is the price then for a pair whose price hasn't moved, and none without points", () => {
    const day = dayRange([at(T0, 7n)], p(7n, 100n), now)!;
    assert.deepEqual([day.high, day.low, day.from], [p(7n, 100n), p(7n, 100n), now - DAY]);
    assert.equal(dayRange([], p(7n, 100n), now), undefined);
  });

  it("says when it's from less than a day", () => {
    const young = [at(now - 6 * HOUR, 40n), at(now - HOUR, 45n)];
    assert.deepEqual(dayRange(young, undefined, now), {
      high: p(45n, 100n),
      low: p(40n, 100n),
      from: now - 6 * HOUR,
    });
  });
});

describe("a pair's candles from its pools, sent a slice at a time", () => {
  const [night, usd] = [toHex(NIGHT), toHex(USD)];
  const REVERSED = "02".repeat(32);
  const pools = [
    { id: MAIN, flipped: false },
    { id: REVERSED, flipped: true },
  ];
  const travel = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

  // The candles a page would have after each block, asking for only what may have changed, as
  // MarketWatch does, checked against the whole answer. Returns how often all had to be asked.
  function follow(stats: PoolStats, blocks: Iterable<ChainBlock>, interval: Interval) {
    const step = INTERVALS[interval];
    let kept: { list: Candle[]; next: number } | undefined;
    let [asked, again] = [0, 0];
    for (const block of blocks) {
      stats.add(block);
      const now = block.time + 1_000;
      const points = stats.pairPrices(night, usd);
      const price = stats.pairPriceNow(night, usd);
      const history = pairHistory(stats, pools);
      const options = { ...NIGHT_USD, interval, now };
      const full = pairCandles(points, price, history, options)!;
      const head = candleHead(stats, pools, points, full);
      const slice = travel(sliceCandles(full, step, head, kept?.next));
      const joined = joinCandles(slice, kept?.list);
      if (kept !== undefined) {
        asked++;
        if (joined === undefined) again++;
        else assert.deepEqual(joined, full, `at ${block.time - T0}`);
      }
      // Each opens at the previous close, and the last runs to now.
      for (let i = 1; i < full.length; i++) assert.equal(full[i]!.open, full[i - 1]!.close);
      assert.equal(full.at(-1)!.time, Math.floor(now / step) * step);
      assert.ok(full.length <= MAX_CANDLES);
      kept = { list: full, next: Math.min(slice.last, stats.time) };
    }
    return { asked, again };
  }

  it("are the pair's price, and a page's slices add up to the whole as the week moves on", () => {
    const chain = new Chain();
    const stats = new PoolStats({ quote: usd, tokens: new Set([night]) });
    chain.create(MAIN, termsOf(NIGHT, USD), 125_000_000_000n, 5_000_000_000n);
    chain.create(REVERSED, termsOf(USD, NIGHT, REVERSED_RANGE), 1_000_000_000n, 25_000_000_000n);
    function* blocks() {
      yield chain.block(T0);
      let t = T0;
      for (let i = 0; i < 900; i++) {
        // A trade in one pool or the other, or both, and now and then a deposit.
        if (i % 3 !== 1) chain.order(MAIN, i % 5 < 2, i % 5 < 2 ? 900_000_000n : 30_000_000n);
        if (i % 3 !== 0) chain.order(REVERSED, i % 7 < 3, i % 7 < 3 ? 20_000_000n : 700_000_000n);
        if (i % 50 === 7) chain.deposit(REVERSED, 100_000_000n, 2_500_000_000n);
        chain.settle(MAIN);
        chain.settle(REVERSED);
        // Sometimes a quiet hour.
        yield chain.block((t += i % 11 === 0 ? HOUR + 17_000 : 13 * MIN + 29_000));
      }
    }
    const { asked, again } = follow(stats, blocks(), "1h");
    assert.ok(stats.time - T0 > 8 * DAY, "The week moved on");
    assert.ok(again < asked / 10, `all asked again ${again} times of ${asked}`);
    // The candles are the pair's combined price, between its pools' own.
    const points = stats.pairPrices(night, usd);
    assert.equal(points[0]!.t, stats.time - WEEK);
    const main = chain.pools.get(MAIN)!;
    const reversed = chain.pools.get(REVERSED)!;
    const own = [
      spotPrice(main.terms, main.held),
      invert(spotPrice(reversed.terms, reversed.held)),
    ];
    const now = stats.pairPriceNow(night, usd)!;
    assert.deepEqual(points.at(-1)!.price, now);
    const n = (x: Price) => Number(x.num) / Number(x.den);
    assert.ok(Math.min(...own.map(n)) <= n(now) && n(now) <= Math.max(...own.map(n)));
  });

  it("add up to the whole as the pair's points pass their cap", () => {
    const chain = new Chain();
    const stats = new PoolStats({ quote: usd, tokens: new Set([night]) });
    chain.create(MAIN, termsOf(NIGHT, USD), 125_000_000_000n, 5_000_000_000n);
    const blocks: ChainBlock[] = [chain.block(T0)];
    let t = T0;
    for (let i = 0; i < PRICE_POINTS + 150; i++) {
      chain.order(MAIN, i % 2 === 0, i % 2 === 0 ? 900_000_000n : 30_000_000n);
      chain.settle(MAIN);
      blocks.push(chain.block((t += 47_000)));
    }
    // Only the blocks around the cap are followed, one slice at a time.
    for (const b of blocks.slice(0, PRICE_POINTS - 100)) stats.add(b);
    const { asked, again } = follow(stats, blocks.slice(PRICE_POINTS - 100), "1h");
    const [pair] = stats.pairList();
    assert.ok(pair!.cutBefore !== undefined);
    assert.equal(stats.pairPrices(night, usd).length, PRICE_POINTS);
    assert.ok(stats.pairPrices(night, usd)[0]!.t > T0);
    assert.ok(again < asked / 10, `all asked again ${again} times of ${asked}`);
  });
});
