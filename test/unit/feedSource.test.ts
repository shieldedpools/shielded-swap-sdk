// FeedSource falling back to the chain, against the fake indexer (fakeIndexer.ts): what it reads
// there is what PoolFeed reads, although it loads PoolFeed only then.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { FeedSource } from "../../src/history/feedSource.ts";
import { PoolFeed } from "../../src/history/poolStatsFeed.ts";
import { unprovenCalls } from "../support/feedChain.ts";
import { indexer, NOW, recorded, useFakeIndexer } from "../support/fakeIndexer.ts";

useFakeIndexer();

const valuation = { quote: recorded.quote, tokens: new Set([recorded.other]) };
const snapshot = (stats: PoolFeed["stats"]) =>
  JSON.stringify([...stats.all(NOW)], (_, v) => (typeof v === "bigint" ? `${v}n` : v));

describe("FeedSource without a service", () => {
  it("reads the chain as PoolFeed does, and reads on from there", async () => {
    const source = new FeedSource({
      exchange: recorded.exchange.toUpperCase(),
      valuation,
      history: undefined,
      indexer,
      calls: unprovenCalls,
    });
    const first = await source.read();
    assert.ok(first !== undefined && first.chain !== undefined);
    assert.equal(first.service, undefined);
    assert.equal(first.failing, false);
    assert.equal(first.stats, first.chain);
    const feed = new PoolFeed({ indexer, exchange: recorded.exchange, valuation, calls: unprovenCalls });
    await feed.read();
    assert.equal(snapshot(first.chain), snapshot(feed.stats));
    // The same feed on the next read, not a new one from the start.
    const next = await source.read();
    assert.equal(next!.chain, first.chain);
  });

  it("shares one feed between first reads that overlap", async () => {
    const source = new FeedSource({
      exchange: recorded.exchange,
      valuation,
      history: undefined,
      indexer,
      calls: unprovenCalls,
    });
    const [one, two] = await Promise.all([source.read(), source.read()]);
    assert.ok(one?.chain !== undefined);
    assert.equal(two?.chain, one.chain);
  });

  it("gives nothing without an indexer or a service", async () => {
    const source = new FeedSource({ exchange: recorded.exchange, valuation, history: undefined, indexer: undefined });
    assert.equal(await source.read(), undefined);
  });
});
