import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { toHex } from "../../src/hex.ts";
import { rangeBetween, type Terms } from "../../src/math.ts";
import {
  candles,
  dayChange,
  dayRange,
  inPairOrder,
  INTERVALS,
  mergeHistories,
  MAX_CANDLES,
  ticketId,
  tradeRows,
  volumeSince,
} from "../../src/history/market.ts";
import { DAY, HOUR, PoolStats, type Trade, TRADE_CAP } from "../../src/history/poolStats.ts";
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

describe("candles", () => {
  it("open at the last close, close at the last fill's price, and cover every fill", () => {
    const trades = [
      // Two in one block, opposite ways, then one more in the same minute.
      fill(T0 + 10_000, 4n, 5n, { b: 7n }),
      fill(T0 + 10_000, 5n, 3n, { b: 2n }),
      fill(T0 + 30_000, 3n, 4n, { b: 1n }),
      fill(T0 + 2 * MIN + 1, 4n, 6n, { b: 3n }),
    ];
    const c = candles(trades, {
      ...NIGHT_USD,
      interval: "1m",
      start: T0,
      now: T0 + 3 * MIN + 5,
      price: p(4n, 100n),
    });
    assert.deepEqual(
      c.map((x) => [x.time - T0, x.open, x.high, x.low, x.close, x.volume, x.trades]),
      [
        [0, 0.04, 0.05, 0.03, 0.04, 10n, 3],
        // No fills: flat at the close before, with no volume.
        [MIN, 0.04, 0.04, 0.04, 0.04, 0n, 0],
        [2 * MIN, 0.04, 0.06, 0.04, 0.06, 3n, 1],
        // The last runs to now.
        [3 * MIN, 0.06, 0.06, 0.06, 0.06, 0n, 0],
      ],
    );
  });

  it("put a fill on an interval's first millisecond in it, and on its last in the one before", () => {
    const trades = [fill(T0 + 5 * MIN - 1, 4n, 5n), fill(T0 + 5 * MIN, 5n, 6n)];
    const c = candles(trades, {
      ...NIGHT_USD,
      interval: "5m",
      start: T0,
      now: T0 + 6 * MIN,
      price: p(4n, 100n),
    });
    assert.deepEqual(
      c.map((x) => [x.time - T0, x.close, x.trades]),
      [
        [0, 0.05, 1],
        [5 * MIN, 0.06, 1],
      ],
    );
  });

  it("are on UTC boundaries for a day", () => {
    const c = candles([], {
      ...NIGHT_USD,
      interval: "1D",
      start: T0 + 5 * HOUR,
      now: T0 + DAY + HOUR,
      price: p(4n, 100n),
    });
    assert.deepEqual(
      c.map((x) => x.time),
      [T0, T0 + DAY],
    );
    assert.ok(c.every((x) => x.open === 0.04 && x.volume === 0n));
  });

  it("draw a pool shown the other way round in the pair's order", () => {
    // sUSD as tokenA: 25 sNIGHT per sUSD is 0.04 sUSD per sNIGHT. Volume is still the sUSD side.
    const trades = [fill(T0 + 1, 2_500n, 2_000n, { a: 9n, b: 225n })];
    const c = candles(trades, {
      flipped: true,
      decimalsA: 6,
      decimalsB: 6,
      quoteSide: "a",
      interval: "1m",
      start: T0,
      now: T0 + 1,
      price: p(2_500n, 100n),
    });
    assert.deepEqual(
      c.map((x) => [x.open, x.close, x.high, x.low, x.volume]),
      [[0.04, 0.05, 0.05, 0.04, 9n]],
    );
  });

  it("price sBTC in whole tokens, from its 8 decimals", () => {
    // 600 base units of sUSD per base unit of sBTC is 60,000 sUSD per sBTC.
    const trades = [fill(T0 + 1, 60_000n, 61_000n)];
    const c = candles(trades, {
      flipped: false,
      decimalsA: 8,
      decimalsB: 6,
      quoteSide: "b",
      interval: "1h",
      start: T0,
      now: T0 + 1,
      price: p(600n),
    });
    assert.deepEqual(
      c.map((x) => [x.open, x.close]),
      [[60_000, 61_000]],
    );
  });

  it("open at the price before the first fill, and at the last fill before the first candle", () => {
    const later = candles([fill(T0 + 2 * MIN, 5n, 6n)], {
      ...NIGHT_USD,
      interval: "1m",
      start: T0,
      now: T0 + 2 * MIN,
      price: p(9n, 100n),
    });
    assert.equal(later[0]!.open, 0.05);
    const earlier = candles([fill(T0 - 1, 5n, 7n)], {
      ...NIGHT_USD,
      interval: "1m",
      start: T0,
      now: T0 + MIN,
      price: p(9n, 100n),
    });
    assert.deepEqual(
      earlier.map((x) => x.open),
      [0.07, 0.07],
    );
  });

  it("stop at a set number, the newest", () => {
    const c = candles([], {
      ...NIGHT_USD,
      interval: "1m",
      start: T0,
      now: T0 + 7 * DAY,
      price: p(4n, 100n),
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
    const stats = new PoolStats({ quote: toHex(USD), references: new Map([[toHex(NIGHT), MAIN]]) });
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
    const day = candles(history.trades, {
      ...NIGHT_USD,
      interval: "1m",
      start: now - DAY + 1,
      now,
      price: history.trades[0]!.before,
    });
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
    const stats = new PoolStats({ quote: toHex(USD), references: new Map([[toHex(NIGHT), MAIN]]) });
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
    const c = dayChange(points, p(6n, 100n), T0 + DAY + 3 * HOUR, false)!;
    assert.ok(Math.abs(c.change - 0.2) < 1e-9);
    assert.equal(c.day, true);
    assert.equal(c.from, T0 + 3 * HOUR);
  });

  it("is since the pool was first known when that's less than a day", () => {
    const c = dayChange(points.slice(0, 2), p(5n, 100n), T0 + 5 * HOUR, false)!;
    assert.ok(Math.abs(c.change - 0.25) < 1e-9);
    assert.equal(c.day, false);
    assert.equal(c.from, T0);
  });

  it("is in the pair's order for a pool shown the other way round", () => {
    // 25 then 20 sNIGHT per sUSD: 0.04 then 0.05 sUSD per sNIGHT, up 25%.
    const c = dayChange([{ t: T0, price: p(25n) }], p(20n), T0 + HOUR, true)!;
    assert.ok(Math.abs(c.change - 0.25) < 1e-9);
    assert.equal(dayChange([], p(1n), T0, false), undefined);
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

  it("make the candles' volume, while their prices stay the price pool's", () => {
    const own = [fill(T0 + 1, 4n, 5n, { b: 7n }), fill(T0 + MIN + 1, 5n, 6n, { b: 1n })];
    // Another pool's trade at a silly price in the first minute, and one alone in the third.
    const others = [
      fill(T0 + 2, 90n, 99n, { b: 100n }),
      fill(T0 + 2 * MIN + 1, 90n, 99n, { b: 5n }),
    ];
    const all = [own[0]!, others[0]!, own[1]!, others[1]!];
    const c = candles(own, {
      ...NIGHT_USD,
      interval: "1m",
      start: T0,
      now: T0 + 2 * MIN + 5,
      price: p(4n, 100n),
      volumes: all,
    });
    assert.deepEqual(
      c.map((x) => [x.open, x.high, x.low, x.close, x.volume, x.trades]),
      [
        [0.04, 0.05, 0.04, 0.05, 107n, 2],
        [0.05, 0.06, 0.05, 0.06, 1n, 1],
        // Only another pool traded: flat at the price pool's close, with its volume.
        [0.06, 0.06, 0.06, 0.06, 5n, 1],
      ],
    );
  });
});

describe("dayRange", () => {
  const now = T0 + 2 * DAY;
  const source = (
    trades: Trade[],
    o: { from?: number; failed?: number[]; cutBefore?: number } = {},
  ) => ({
    tradeHistory: () => ({
      trades,
      failed: o.failed ?? [],
      cutBefore: o.cutBefore,
      from: o.from ?? T0,
    }),
  });
  const pool = (price: bigint, flipped = false) => ({ id: "01", flipped, price: p(price, 100n) });
  const old = fill(now - DAY - HOUR, 900n, 40n);
  const trades = [old, fill(now - 5 * HOUR, 40n, 55n), fill(now - HOUR, 55n, 45n)];

  it("runs from the price the day opened at to now, leaving older fills out", () => {
    assert.deepEqual(dayRange(source(trades), pool(45n), now), {
      high: p(55n, 100n),
      low: p(40n, 100n),
      from: now - DAY,
      complete: true,
    });
  });

  it("is in the pair's order, so a pool the other way round swaps them", () => {
    const day = dayRange(source(trades), { id: "01", flipped: true, price: p(100n, 45n) }, now)!;
    assert.deepEqual([day.high, day.low], [p(100n, 40n), p(100n, 55n)]);
  });

  it("is the price now for a pool that hasn't traded", () => {
    const day = dayRange(source([]), pool(7n), now)!;
    assert.deepEqual([day.high, day.low], [p(7n, 100n), p(7n, 100n)]);
  });

  it("says when it's from less than a day, or trades in it are missing", () => {
    assert.equal(
      dayRange(source(trades, { from: now - 6 * HOUR }), pool(45n), now)!.from,
      now - 6 * HOUR,
    );
    assert.equal(
      dayRange(source(trades, { cutBefore: now - 2 * HOUR }), pool(45n), now)!.from,
      now - 2 * HOUR,
    );
    assert.equal(
      dayRange(source(trades, { failed: [now - HOUR] }), pool(45n), now)!.complete,
      false,
    );
    assert.equal(
      dayRange(source(trades, { failed: [now - DAY - 1] }), pool(45n), now)!.complete,
      true,
    );
    assert.equal(dayRange(source(trades), undefined, now), undefined);
  });
});
