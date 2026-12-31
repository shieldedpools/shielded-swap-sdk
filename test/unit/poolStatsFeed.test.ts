// PoolFeed against a fake indexer (fakeIndexer.ts) that serves a few blocks of the exchange run
// in-process (feedChain.ts): its deployment, two pools of a pair, a swap split over both in one
// placeOrders call and its settlement in each, then an order and a deposit and theirs, and a limit
// order that rests in one pool, is queued again and filled in part in the other, and has the rest
// queued again and filled in the first. Transactions are served as the SDK assembles them,
// unproven. The fake can drop its socket part way, replay blocks already
// read, or say the last transaction called the exchange twice.
//
// Each test runs against an indexer that serves the exchange's calls from any height, and against
// one that, as Blockfrost's, serves them only from the chain's start: read block by block, as a
// short gap is, and through the subscription from the start, as a long one is.
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";

import { toHex } from "../../src/hex.ts";
import { catchUp, type IndexedTransaction, retrying } from "../../src/indexer.ts";
import { entriesPublished } from "../../src/published.ts";
import { WEEK } from "../../src/history/poolStats.ts";
import { HISTORY, PoolFeed, requeuedIn } from "../../src/history/poolStatsFeed.ts";
import { type Action, unprovenCalls } from "../support/feedChain.ts";
import { BLOCKS, indexer, NOW, recorded, served, useFakeIndexer } from "../support/fakeIndexer.ts";

useFakeIndexer();

const newFeed = (history?: number) =>
  new PoolFeed({
    indexer,
    exchange: recorded.exchange,
    valuation: { quote: recorded.quote, references: new Map([[recorded.other, recorded.first]]) },
    calls: unprovenCalls,
    ...(history === undefined ? {} : { history }),
  });

// The stats, with bigints written out, to compare one feed's with another's.
const snapshot = (feed: PoolFeed) =>
  JSON.stringify([...feed.stats.all(NOW)], (_, v) => (typeof v === "bigint" ? `${v}n` : v));

/** A feed that read the whole history at once, cleanly. */
async function clean() {
  const feed = newFeed();
  assert.equal(await feed.read(), BLOCKS);
  return feed;
}

const placed = recorded.actions.filter((a) => a.entryPoint === "placeOrders");
// A transaction as the feed fetches it.
const fetchedTx = (action: Action) =>
  ({
    ...(recorded.transactions[action.transaction.hash]![0] as object),
    status: "SUCCESS",
    segments: [{ id: 1, success: true }],
  }) as unknown as IndexedTransaction;

// How each suite's indexer behaves, and how the feed reads it.
const ways = [
  { name: "an indexer that serves calls from any height", blockfrost: false, stream: false },
  { name: "Blockfrost's, reading block by block", blockfrost: true, stream: false },
  { name: "Blockfrost's, reading from the chain's start", blockfrost: true, stream: true },
];

for (const way of ways)
  describe(`PoolFeed against a fake indexer: ${way.name}`, () => {
    beforeEach(() => {
      served.blockfrost = way.blockfrost;
      // A gap of no blocks at all is read through the subscription.
      if (way.stream) catchUp.gapBlocks = 0;
    });

    it("asks for calls from no height but the chain's start", async () => {
      await clean();
      assert.ok(served.subscribed!.every((h) => h === 0));
      assert.equal(served.subscribed!.length > 0, way.stream);
      assert.equal(
        served.queries.some((q) => q.includes("k0:block(")),
        !way.stream,
        "It read block by block",
      );
    });

    it("takes one request when nothing is new", async () => {
      const feed = await clean();
      served.queries = [];
      served.subscribed = [];
      assert.equal(await feed.read(), 0);
      assert.equal(served.queries.length, 1);
      assert.deepEqual(served.subscribed, []);
    });

    it("stops before a block the indexer doesn't serve yet, and reads it once it does", async () => {
      const expected = snapshot(await clean());
      // The settlements of the split swap are in a block it keeps back, with all after it.
      const settled = recorded.actions[recorded.actions.indexOf(placed[0]!) + 1]!;
      const held = settled.transaction.block.height;
      served.unserved = held;
      const feed = newFeed();
      const first = await feed.read();
      if (way.stream) {
        // Read from the start, every block comes with its calls.
        assert.equal(first, BLOCKS);
      } else {
        assert.equal(feed.stats.height, held - 1);
        assert.equal(
          first,
          BLOCKS -
            new Set(
              recorded.actions
                .filter((a) => a.transaction.block.height >= held)
                .map((a) => a.transaction.block.height),
            ).size,
        );
        // Still not served: nothing more, and no block after it is taken as read.
        assert.equal(await feed.read(), 0);
        assert.equal(feed.stats.height, held - 1);
      }
      served.unserved = Infinity;
      await feed.read();
      assert.equal(snapshot(feed), expected);
    });

    it("reads each block once, and counts each pool's trades' volume", async () => {
      const feed = await clean();
      const height = recorded.actions.at(-1)!.transaction.block.height;
      assert.equal(feed.stats.height, height);
      for (const pool of [recorded.first, recorded.second]) {
        const stats = feed.stats.stats(pool, NOW)!;
        assert.ok(stats.volume?.complete, "Its trades were replayed");
        assert.ok(stats.volume!.amount > 0n);
        assert.ok(stats.tvl! > 0n);
      }
      assert.equal(feed.stats.replays.failed, 0);
      // Read again, nothing is new.
      assert.equal(await feed.read(), 0);
      assert.equal(snapshot(feed), snapshot(await clean()));
    });

    it("reads each order of one placeOrders call into its own pool", async () => {
      const feed = await clean();
      const swap = placed[0]!.transaction.block.height;
      const [first, second] = [recorded.first, recorded.second].map(
        (pool) => feed.stats.tradeHistory(pool)!.trades,
      );
      // The split swap filled once in each pool, settled in one block, then one more order in each,
      // and in each a part of the limit order that rested in the first, after one more in the first.
      assert.deepEqual([first!.length, second!.length], [4, 3]);
      assert.equal(first![0]!.height, second![0]!.height);
      assert.ok(first![0]!.height > swap);
      // Both sold the same token: the first pool's tokenA, and the second's tokenB.
      assert.equal(first![0]!.forward, true);
      assert.equal(second![0]!.forward, false);
      assert.deepEqual([first![0]!.amountIn, second![0]!.amountIn], [300_000n, 200_000n]);
      // Numbered as they were read: a block's before the next block's.
      assert.notEqual(first![0]!.seq, second![0]!.seq);
      assert.ok(Math.max(first![0]!.seq, second![0]!.seq) < first![1]!.seq);
    });

    it("decodes orders by the tokens they sell and buy, from transactions as the SDK sends them", () => {
      const calls = unprovenCalls(fetchedTx(placed[0]!));
      const orders = entriesPublished(calls, recorded.exchange).map((p) => {
        assert.equal(p.kind, "order");
        return p.kind === "order"
          ? [p.pool, toHex(p.order.sells), toHex(p.order.buys), p.order.amountIn]
          : [];
      });
      // Both sell the same token, whichever way round each pool holds the pair.
      assert.deepEqual(orders, [
        [recorded.first, recorded.other, recorded.quote, 300_000n],
        [recorded.second, recorded.other, recorded.quote, 200_000n],
      ]);
      // Each requeue names the entry queued again, which isn't the order's id as placed.
      const requeues = recorded.actions.filter((a) => a.entryPoint === "requeue");
      assert.deepEqual(
        requeues.flatMap((a) => requeuedIn(unprovenCalls(fetchedTx(a)), recorded.exchange)),
        recorded.requeues,
      );
      assert.equal(new Set([recorded.movedOrder, ...recorded.requeues.map((r) => r.id)]).size, 3);
      assert.deepEqual(requeuedIn(calls, recorded.exchange), []);
    });

    it("follows an order through its rests, a trade of each part where and when it filled", async () => {
      const feed = await clean();
      assert.equal(feed.stats.replays.failed, 0);
      const moved = (pool: string) =>
        feed.stats.tradeHistory(pool)!.trades.filter((t) => t.id === recorded.movedOrder);
      const [inFirst, inSecond] = [moved(recorded.first), moved(recorded.second)];
      assert.equal(inFirst.length, 1);
      assert.equal(inSecond.length, 1);
      // It sold the second pool's tokenB, as placed in the first it sold its tokenA.
      assert.equal(inSecond[0]!.forward, false);
      assert.equal(inFirst[0]!.forward, true);
      // A part in the second, and the rest in the first, each at the block it was queued again in.
      assert.equal(inSecond[0]!.amountIn, recorded.movedPart);
      assert.ok(recorded.movedPart > 0n && recorded.movedPart < 100_000n);
      assert.equal(inFirst[0]!.amountIn + inSecond[0]!.amountIn, 100_000n);
      const [toSecond, toFirst] = recorded.actions.filter((a) => a.entryPoint === "requeue");
      assert.equal(inSecond[0]!.height, toSecond!.transaction.block.height);
      assert.equal(inFirst[0]!.height, toFirst!.transaction.block.height);
      // Its first turn, in the first pool the block after it was placed, rested unfilled: no trade.
      const unfilled = placed[2]!.transaction.block.height + 1;
      const first = feed.stats.tradeHistory(recorded.first)!.trades;
      assert.ok(first.every((t) => t.height !== unfilled));
    });

    it("takes the network fee from the latest placeOrders, and not from a call after it", async () => {
      // Every call that doesn't place orders pays something else.
      const order = placed.at(-1)!;
      for (const a of recorded.actions) served.fees.set(a.transaction.hash, "7");
      served.fees.set(placed[0]!.transaction.hash, "1000");
      served.fees.set(order.transaction.hash, "2415468671809737");
      // A deposit lands after an order, in the same block, and a requeue after the last order.
      const deposit = recorded.actions.findIndex((a) => a.entryPoint === "addLiquidity");
      assert.ok(deposit > recorded.actions.indexOf(placed[1]!));
      const requeue = recorded.actions.findLastIndex((a) => a.entryPoint === "requeue");
      assert.ok(requeue > recorded.actions.indexOf(order));
      const feed = newFeed();
      assert.equal(feed.orderFee, undefined);
      await feed.read();
      assert.equal(feed.orderFee, 2_415_468_671_809_737n);
    });

    it(
      "tries again after a socket drops part way, and counts nothing twice",
      { skip: !way.stream },
      async () => {
        const expected = snapshot(await clean());
        served.sockets = 0;
        const feed = newFeed();
        let changes = 0;
        feed.onChange(() => changes++);
        // A first read up to the split swap, before its settlements.
        const swap = recorded.actions.indexOf(placed[0]!);
        served.actions = recorded.actions.slice(0, swap + 1);
        assert.equal(await feed.read(), swap + 1);
        assert.equal(changes, 1);
        // Then the settlements' block, from the start, on a socket that drops after the block's first
        // call of two: the block came, but the read didn't end.
        served.actions = recorded.actions;
        served.lastCalls = 2;
        served.dropAfter = [undefined, swap + 2];
        await assert.rejects(feed.read(), /closed the subscription/);
        assert.equal(changes, 1);
        // The next read is whole: the settlements' block and those after it.
        const after = new Set(
          recorded.actions.slice(swap + 1).map((a) => a.transaction.block.height),
        ).size;
        assert.equal(await feed.read(), after);
        assert.equal(changes, 2);
        assert.equal(snapshot(feed), expected);
      },
    );

    it("tries again after a request fails part way, and counts nothing twice", async () => {
      const expected = snapshot(await clean());
      catchUp.blocksPerQuery = 4;
      const feed = newFeed();
      // A request part way fails: one of the blocks, or the states or transactions to fetch. Read
      // from the start, the first after the latest call fetches transactions.
      const failing = way.stream ? 2 : 4;
      const fakeFetch = globalThis.fetch;
      let n = 0;
      globalThis.fetch = ((url: string, init?: RequestInit) =>
        ++n === failing
          ? Promise.reject(new TypeError("fetch failed"))
          : fakeFetch(url, init)) as typeof fetch;
      try {
        await assert.rejects(feed.read(), /fetch failed/);
      } finally {
        globalThis.fetch = fakeFetch;
      }
      await feed.read();
      assert.equal(snapshot(feed), expected);
    });

    it("reads on through a host that limits it, and counts nothing twice", async () => {
      const expected = snapshot(await clean());
      retrying.firstWaitMs = 5;
      // A host that limits requests serves the subscription from any height, which one opened
      // again asks from. (Blockfrost's doesn't, but nor does it close one for its limit.)
      served.blockfrost = false;
      served.sockets = 0;
      // Two requests are refused, and read from the start, the socket is over its limit after
      // the split swap's settlements, then after one more call.
      served.tooMany = 2;
      served.limitAfter = [recorded.actions.indexOf(placed[0]!) + 3, 1];
      const feed = newFeed();
      assert.equal(await feed.read(), BLOCKS);
      assert.equal(snapshot(feed), expected);
      if (way.stream) assert.ok(served.subscribed!.length >= 2, "It opened the socket again");
    });

    it("waits for both calls of a last transaction that called the exchange twice", async () => {
      const expected = snapshot(await clean());
      served.sockets = 0;
      served.lastCalls = 2;
      served.sent = 0;
      const feed = newFeed();
      // It ends once the second call comes, having decoded the block once.
      assert.equal(await feed.read(), BLOCKS);
      if (way.stream)
        assert.equal(served.sent, recorded.actions.length + 1, "It waited for the second call");
      assert.equal(snapshot(feed), expected);
    });

    it("reads from the deployment by default, without searching for a height", async () => {
      assert.equal(HISTORY, Infinity);
      const feed = await clean();
      // The exchange was deployed well after block 0, and its first call is the first read.
      assert.ok(recorded.actions[0]!.transaction.block.height > 0);
      // Neither the tip, nor a block's time by height, nor the state before the history.
      const searched = served.queries.filter(
        (q) => q.startsWith("{block") || q.includes("b0:block(") || q.includes("contract(address"),
      );
      assert.deepEqual(searched, []);
      const pools = [recorded.first, recorded.second];
      const life = feed.stats.lifetime(pools)!;
      assert.equal(life.sinceCreation, true);
      assert.equal(life.complete, true);
      assert.equal(life.trades, 7);
      // The pools are under a day old, so their lifetime volume is their day's.
      const day = pools.reduce((sum, p) => sum + feed.stats.stats(p, NOW)!.volume!.amount, 0n);
      assert.equal(life.volume, day);
    });

    it("reads the same from a week back, which reaches before the deployment here", async () => {
      const expected = snapshot(await clean());
      served.queries = [];
      const feed = newFeed(WEEK);
      assert.equal(await feed.read(), BLOCKS);
      assert.ok(served.queries.some((q) => q.includes("b0:block(")));
      assert.equal(snapshot(feed), expected);
    });

    it("starts a shorter history once the indexer serves the blocks before it", async () => {
      const [toSecond] = recorded.actions.filter((a) => a.entryPoint === "requeue");
      const history = NOW - recorded.times[toSecond!.transaction.block.height + 1]!;
      const whole = newFeed(history);
      await whole.read();
      // A block well before where it starts isn't served yet.
      served.unserved = placed[1]!.transaction.block.height;
      const feed = newFeed(history);
      if (way.stream) await feed.read();
      else {
        await assert.rejects(feed.read(), /doesn't serve block \d+ yet/);
        served.unserved = Infinity;
        await feed.read();
      }
      assert.equal(snapshot(feed), snapshot(whole));
    });

    it("reads from while an order filled in part rests, finding it through the rests before", async () => {
      // From just after the part filled in the second pool: the state before has the rest resting,
      // under an id only its settlements give, two rests after the order was placed.
      const [toSecond, toFirst] = recorded.actions.filter((a) => a.entryPoint === "requeue");
      const from = toSecond!.transaction.block.height + 1;
      const feed = newFeed(NOW - recorded.times[from]!);
      await feed.read();
      assert.equal(feed.stats.replays.failed, 0);
      const trades = feed.stats.tradeHistory(recorded.first)!.trades;
      const rest = trades.filter((t) => t.id === recorded.movedOrder);
      assert.deepEqual(
        rest.map((t) => [t.height, t.amountIn]),
        [[toFirst!.transaction.block.height, 100_000n - recorded.movedPart]],
      );
      assert.ok(feed.stats.lifetime([recorded.first])!.complete);
    });
  });
