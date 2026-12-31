// Catching up on the exchange's calls from a height, against a fake indexer that serves a chain
// made up here: blocks, the transactions in each, and the calls of each on any contract. It can
// behave as Blockfrost's does, whose contractActions subscription sends nothing when asked from
// any height but the chain's start, and as a host that limits requests: answering 429 with a
// Retry-After, closing a subscription with 1008 once it's sent its share, or refusing one.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

import {
  catchUp,
  contractCalls,
  contractTransactions,
  type IndexedTransaction,
  type ListedCall,
  nullifierTransactions,
  query,
  retrying,
} from "../../src/indexer.ts";
import { Tracker } from "../../src/payouts.ts";

const indexer = { http: "http://chain.test/graphql", ws: "ws://chain.test/graphql/ws" };
// A host that carries its key as the first label of its address.
const KEY = "k3y0f4pr0j3ct";
const keyed = {
  http: `https://${KEY}.network.example/api/v4/graphql`,
  ws: `wss://${KEY}.network.example/api/v4/graphql/ws`,
};
const EXCHANGE = "ab".repeat(32);
const OTHER = "cd".repeat(32);

type Call = { address: string; entryPoint?: string; state: string };
type Tx = { hash: string; status: "SUCCESS" | "FAILURE"; calls: Call[] };

/** What the fake serves, which a test changes as it goes. */
const chain = {
  /** The transactions of each block, by height: every height up to the tip has a block. */
  blocks: new Map<number, Tx[]>(),
  tip: 0,
  /** Whether the subscription sends nothing when asked from a height above 1, as Blockfrost's. */
  blockfrost: false,
  /** Blocks from this height on aren't served by height yet, though their calls are. */
  unserved: Infinity,
  /** For each socket opened, in order, how many results it sends before it drops; or none. */
  dropAfter: [] as (number | undefined)[],
  /** Whether the subscription completes once it's sent the past, which a real one doesn't. */
  completes: false,
  /** Transactions left out of blocks and the subscription, though the latest call names one. */
  hidden: new Set<string>(),
  /** Transactions not served by hash. */
  unfetchable: new Set<string>(),
  /** The query asked for which, counted from 0, fails; or none. */
  failQuery: undefined as number | undefined,
  sockets: 0,
  /** Every request, in order: a query's text, or "subscribe" and the height asked from. */
  asked: [] as string[],
  /** The address it answers at. */
  at: indexer,
  /** How many requests from now on it answers 429, and the Retry-After it gives, if any. */
  tooMany: 0,
  retryAfter: undefined as string | undefined,
  /** For each socket opened, in order, how many results it sends before it's closed with 1008. */
  limitAfter: [] as (number | undefined)[],
  /** How many sockets from now on it refuses, and how many it opens and never acknowledges. */
  refused: 0,
  unacked: 0,
  /** When each socket was opened, and how many are open now. */
  openedAt: [] as number[],
  open: 0,
};

const time = (height: number) => 1_800_000_000_000 + height * 6_000;
const hashOf = (n: number) => n.toString(16).padStart(64, "0");
let made = 0;

/** Adds a block at `height`, raising the tip, with these transactions. */
function block(height: number, ...txs: Omit<Tx, "hash">[]): Tx[] {
  const added = txs.map((t) => ({ ...t, hash: hashOf(++made) }));
  chain.blocks.set(height, [...(chain.blocks.get(height) ?? []), ...added]);
  chain.tip = Math.max(chain.tip, height);
  return added;
}
/** A transaction with one call on the exchange, and maybe others. */
const calling = (entryPoint: string, ...more: Call[]): Omit<Tx, "hash"> => ({
  status: "SUCCESS",
  calls: [{ address: EXCHANGE, entryPoint, state: `state-${entryPoint}` }, ...more],
});
const elsewhere: Call = { address: OTHER, entryPoint: "mint", state: "other" };

// Every transaction, with its block's height, in the order it landed.
const landed = () =>
  [...chain.blocks.entries()]
    .sort(([x], [y]) => x - y)
    .flatMap(([height, txs]) => txs.map((tx) => ({ height, tx })));

// The transactions of a block as its block and the subscription show them.
const shown = (height: number) =>
  (chain.blocks.get(height) ?? []).filter((tx) => !chain.hidden.has(tx.hash));

const served = (height: number, tx: Tx) => ({
  hash: tx.hash,
  raw: `raw-${tx.hash}`,
  zswapStartIndex: 0,
  zswapEndIndex: 0,
  block: { height, timestamp: time(height) },
  transactionResult: { status: tx.status, segments: [] },
  zswapLedgerEvents: [],
  contractActions: tx.calls.map((c) => ({ address: c.address, state: c.state })),
});

const answer = (data: unknown) => Response.json({ data });

async function fakeFetch(url: unknown, init?: RequestInit): Promise<Response> {
  assert.equal(String(url), chain.at.http);
  if (chain.tooMany > 0) {
    chain.tooMany--;
    chain.asked.push("429");
    const headers =
      chain.retryAfter === undefined ? undefined : { "retry-after": chain.retryAfter };
    return new Response("Too many requests", { status: 429, ...(headers && { headers }) });
  }
  const { query, variables } = JSON.parse(String(init?.body)) as {
    query: string;
    variables: Record<string, string>;
  };
  if (chain.failQuery === chain.asked.filter((a) => !a.startsWith("subscribe")).length) {
    chain.asked.push(query);
    throw new TypeError("fetch failed");
  }
  chain.asked.push(query);
  if (query.includes("contractAction(address")) {
    const last = landed().findLast(({ tx }) => tx.calls.some((c) => c.address === variables.a));
    return answer({
      contractAction:
        last === undefined
          ? null
          : {
              transaction: {
                hash: last.tx.hash,
                block: { height: last.height },
                contractActions: last.tx.calls.map((c) => ({ address: c.address })),
              },
            },
    });
  }
  if (/:block\(offset/.test(query)) {
    const out: Record<string, unknown> = {};
    for (const [, key, h] of query.matchAll(/(\w+):block\(offset:\{height:(\d+)\}\)/g)) {
      const height = Number(h);
      out[key!] =
        height > chain.tip || height >= chain.unserved
          ? null
          : {
              height,
              timestamp: time(height),
              transactions: shown(height).map((tx) => ({
                hash: tx.hash,
                contractActions: tx.calls.map((c) => ({
                  address: c.address,
                  ...(c.entryPoint === undefined ? {} : { entryPoint: c.entryPoint }),
                })),
              })),
            };
    }
    return answer(out);
  }
  if (query.includes("transactions(offset")) {
    const out: Record<string, unknown> = {};
    for (const [k, hash] of Object.entries(variables)) {
      const found = landed().filter(
        ({ tx }) => tx.hash === hash && !chain.unfetchable.has(tx.hash),
      );
      out[`t${k.slice(1)}`] = found.map(({ height, tx }) => served(height, tx));
    }
    return answer(out);
  }
  throw new Error(`The fake indexer doesn't know ${query}`);
}

/** A graphql-transport-ws socket that serves a contract's calls from the height asked. */
class FakeSocket {
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  onerror?: () => void;
  onclose?: (event: { code: number }) => void;
  private closed = false;
  private readonly number = chain.sockets++;
  private readonly acks: boolean;

  constructor(url: string) {
    assert.equal(url, chain.at.ws);
    chain.openedAt.push(Date.now());
    chain.open++;
    if (chain.refused > 0) {
      chain.refused--;
      this.closed = true;
      chain.open--;
      setTimeout(() => {
        this.onerror?.();
        this.onclose?.({ code: 1006 });
      }, 0);
      this.acks = false;
      return;
    }
    this.acks = chain.unacked === 0;
    if (!this.acks) chain.unacked--;
    setTimeout(() => this.onopen?.(), 0);
  }

  send(text: string) {
    const message = JSON.parse(text) as {
      type: string;
      payload?: { variables: { a: string; h: number } };
    };
    if (message.type === "connection_init" && this.acks) this.emit({ type: "connection_ack" });
    if (message.type !== "subscribe") return;
    const { a, h } = message.payload!.variables;
    chain.asked.push(`subscribe ${h}`);
    // Blockfrost's acknowledges, and then says nothing at all.
    if (chain.blockfrost && h > 1) return;
    const sending = landed()
      .filter(({ height, tx }) => height >= h && !chain.hidden.has(tx.hash))
      .flatMap(({ height, tx }) =>
        tx.calls
          .filter((c) => c.address === a)
          .map((c) => ({
            state: c.state,
            ...(c.entryPoint === undefined ? {} : { entryPoint: c.entryPoint }),
            transaction: served(height, tx),
          })),
      );
    const drop = chain.dropAfter[this.number];
    const limit = chain.limitAfter[this.number];
    void (async () => {
      for (const [i, action] of sending.entries()) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (this.closed) return;
        if (drop !== undefined && i === drop) {
          this.shut();
          return this.onclose?.({ code: 1006 });
        }
        this.emit({ id: "1", type: "next", payload: { data: { contractActions: action } } });
        // Over its limit, it sends the result, then closes.
        if (limit !== undefined && i + 1 === limit) {
          this.shut();
          return this.onclose?.({ code: 1008 });
        }
      }
      // Then it stays open, as a real indexer's does.
      if (chain.completes) this.emit({ id: "1", type: "complete" });
    })();
  }

  close() {
    this.shut();
  }

  private shut() {
    if (!this.closed) chain.open--;
    this.closed = true;
  }

  private emit(message: unknown) {
    if (!this.closed) this.onmessage?.({ data: JSON.stringify(message) });
  }
}

const real = { fetch: globalThis.fetch, WebSocket: globalThis.WebSocket };
const catchUpAsSet = { ...catchUp };
const retryingAsSet = { ...retrying };
beforeEach(() => {
  Object.assign(chain, {
    blocks: new Map(),
    tip: 0,
    blockfrost: false,
    unserved: Infinity,
    dropAfter: [],
    completes: false,
    hidden: new Set(),
    unfetchable: new Set(),
    failQuery: undefined,
    sockets: 0,
    asked: [],
    at: indexer,
    tooMany: 0,
    retryAfter: undefined,
    limitAfter: [],
    refused: 0,
    unacked: 0,
    openedAt: [],
    open: 0,
  });
  Object.assign(catchUp, catchUpAsSet);
  // Waits short enough for tests, with their proportions kept.
  Object.assign(retrying, { firstWaitMs: 20, longestWaitMs: 200, ackMs: 50, retries: 4 });
  made = 0;
  globalThis.fetch = fakeFetch as typeof fetch;
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
});
afterEach(() => {
  Object.assign(globalThis, real);
  Object.assign(retrying, retryingAsSet);
});

/** The transactions contractTransactions reads from `from`, by hash, and where it goes on from. */
async function read(from: number, signal?: AbortSignal) {
  const got: IndexedTransaction[] = [];
  const next = await contractTransactions(
    indexer,
    EXCHANGE,
    from,
    (tx) => void got.push(tx),
    signal,
  );
  return { hashes: got.map((t) => t.hash), next, got };
}
// The hashes of the transactions that called the exchange from `from` on, in order.
const expected = (from: number) =>
  landed()
    .filter(({ height, tx }) => height >= from && tx.calls.some((c) => c.address === EXCHANGE))
    .map(({ tx }) => tx.hash);
const subscriptions = () => chain.asked.filter((a) => a.startsWith("subscribe"));
const blockQueries = () => chain.asked.filter((a) => a.includes(":block("));

/**
 * A busy stretch: a deployment long ago, then calls at 1,000 and from 5,000 on, one block with
 * several transactions on the exchange between others' and a failed one, and a transaction that
 * calls the exchange twice. The tip is a block past the latest call.
 */
function busy() {
  block(10, { status: "SUCCESS", calls: [{ address: EXCHANGE, state: "deployed" }] });
  block(1_000, calling("createPool"));
  block(5_000, calling("placeOrders"));
  block(
    5_003,
    { status: "SUCCESS", calls: [elsewhere] },
    calling("settle"),
    { status: "FAILURE", calls: [{ address: EXCHANGE, entryPoint: "settle", state: "failed" }] },
    calling("placeOrders", elsewhere),
    { status: "SUCCESS", calls: [elsewhere] },
  );
  const [twice] = block(5_004, {
    status: "SUCCESS",
    calls: [
      { address: EXCHANGE, entryPoint: "requeue", state: "s1" },
      elsewhere,
      { address: EXCHANGE, entryPoint: "settle", state: "s2" },
    ],
  });
  block(5_020, calling("cancelOrder"));
  block(5_021);
  return { twice: twice! };
}

for (const blockfrost of [false, true])
  describe(`contractTransactions against ${blockfrost ? "Blockfrost's indexer" : "an indexer"}`, () => {
    beforeEach(() => void (chain.blockfrost = blockfrost));

    it("finds the calls since a recent height", async () => {
      block(10, calling("createPool"));
      for (let h = 11; h < 4_000; h += 997) block(h, calling("placeOrders"));
      block(4_000, calling("settle"), { status: "SUCCESS", calls: [elsewhere] });
      block(4_001);
      assert.deepEqual((await read(3_990)).hashes, expected(3_990));
    });

    it("reads a short gap block by block, a few to a query, and asks for nothing from a height", async () => {
      busy();
      const { hashes, next, got } = await read(4_990);
      assert.deepEqual(hashes, expected(4_990));
      assert.equal(next, 5_021);
      // Each transaction once, a failed one too, as it landed.
      assert.equal(new Set(hashes).size, hashes.length);
      assert.deepEqual(
        got.map((t) => [t.height, t.status]),
        [
          [5_000, "SUCCESS"],
          [5_003, "SUCCESS"],
          [5_003, "FAILURE"],
          [5_003, "SUCCESS"],
          [5_004, "SUCCESS"],
          [5_020, "SUCCESS"],
        ],
      );
      assert.equal(got[0]!.raw, `raw-${got[0]!.hash}`);
      // The latest call, 31 blocks at 10 a query, and the transactions of the two queries that
      // found any.
      assert.deepEqual(subscriptions(), []);
      assert.equal(blockQueries().length, 4);
      assert.equal(chain.asked.length, 1 + 4 + 2);
    });

    it("reads a long gap through the subscription from the chain's start", async () => {
      busy();
      const { hashes, next } = await read(900);
      assert.deepEqual(hashes, expected(900));
      assert.equal(next, 5_021);
      assert.deepEqual(subscriptions(), ["subscribe 0"]);
      assert.deepEqual(blockQueries(), []);
    });

    it("reads the same either way, and the same as from the start", async () => {
      busy();
      const blocks = await read(4_990);
      catchUp.gapBlocks = 0;
      const streamed = await read(4_990);
      assert.deepEqual(streamed.got, blocks.got);
      assert.deepEqual(streamed.next, blocks.next);
      const all = await read(0);
      assert.deepEqual(
        all.got.filter((t) => t.height >= 4_990),
        blocks.got,
      );
      assert.deepEqual(all.hashes, expected(0));
    });

    it("reads a gap of exactly the limit block by block, and one block more through the subscription", async () => {
      busy();
      catchUp.gapBlocks = 21;
      // From 5,000 to the latest call at 5,020 is 21 blocks.
      assert.deepEqual((await read(5_000)).hashes, expected(5_000));
      assert.deepEqual(subscriptions(), []);
      assert.equal(blockQueries().length, 3);
      chain.asked = [];
      assert.deepEqual((await read(4_999)).hashes, expected(4_999));
      assert.deepEqual(subscriptions(), ["subscribe 0"]);
      assert.deepEqual(blockQueries(), []);
    });

    it("takes one request when nothing is new", async () => {
      busy();
      assert.deepEqual(await read(5_021), { hashes: [], next: 5_021, got: [] });
      assert.equal(chain.asked.length, 1);
      // Nor when the contract has no calls.
      assert.equal(await contractTransactions(indexer, "ef".repeat(32), 0, () => {}), 0);
      assert.equal(chain.asked.length, 2);
    });

    it("waits for both calls of a last transaction that called twice", async () => {
      const { twice } = busy();
      // The latest call is the one that called twice.
      chain.blocks.delete(5_020);
      for (const gap of [100, 0]) {
        catchUp.gapBlocks = gap;
        const { hashes, next } = await read(4_995);
        assert.deepEqual(hashes, expected(4_995));
        assert.equal(hashes.at(-1), twice.hash);
        assert.equal(next, 5_005);
      }
    });

    it("stops before a block the indexer doesn't serve yet, and reads it once it does", async () => {
      busy();
      chain.unserved = 5_004;
      const first = await read(4_990);
      assert.deepEqual(first.hashes, expected(4_990).slice(0, 4));
      assert.equal(first.next, 5_004);
      // Still not served: nothing is read, and it doesn't go on past it.
      assert.deepEqual(await read(first.next), { hashes: [], next: 5_004, got: [] });
      chain.unserved = Infinity;
      const rest = await read(first.next);
      assert.deepEqual([...first.hashes, ...rest.hashes], expected(4_990));
      assert.equal(rest.next, 5_021);
    });

    it("keeps what a read cut off by a failed query took, and goes on from there", async () => {
      busy();
      catchUp.blocksPerQuery = 4;
      // The latest call, blocks 4,990 to 5,001 and the transaction at 5,000, and then the query
      // of the blocks from 5,002 fails.
      chain.failQuery = 5;
      const got: IndexedTransaction[] = [];
      let next = 4_990;
      await assert.rejects(
        contractTransactions(indexer, EXCHANGE, next, (tx) => {
          got.push(tx);
          next = tx.height;
        }),
        /fetch failed/,
      );
      assert.deepEqual(
        got.map((t) => t.height),
        [5_000],
      );
      chain.failQuery = undefined;
      next = await contractTransactions(indexer, EXCHANGE, next, (tx) => void got.push(tx));
      // What's read twice is the block it went on from.
      assert.deepEqual([...new Set(got.map((t) => t.hash))], expected(4_990));
      assert.equal(next, 5_021);
    });

    it("keeps what a read cut off by a dropped socket took, and goes on from there", async () => {
      busy();
      catchUp.gapBlocks = 0;
      // From the start, with the whole of each transaction: after the deployment, the pool and
      // the first order, the socket drops.
      chain.dropAfter = [4];
      const got: IndexedTransaction[] = [];
      let next = 0;
      await assert.rejects(
        contractTransactions(indexer, EXCHANGE, next, (tx) => {
          got.push(tx);
          next = tx.height;
        }),
        /closed the subscription/,
      );
      // Each block is handed over once it's whole, as the next one starts.
      assert.deepEqual(
        got.map((t) => t.height),
        [10, 1_000, 5_000],
      );
      next = await contractTransactions(indexer, EXCHANGE, next, (tx) => void got.push(tx));
      assert.deepEqual([...new Set(got.map((t) => t.hash))], expected(0));
      assert.equal(next, 5_021);
    });

    it("stops when aborted", async () => {
      busy();
      const abort = new AbortController();
      abort.abort(new Error("Stopped"));
      await assert.rejects(read(4_990, abort.signal), /Stopped/);
      catchUp.gapBlocks = 0;
      await assert.rejects(read(4_990, abort.signal), /Stopped/);
    });
  });

describe("contractCalls", () => {
  it("lists each call, two of one transaction too, with its block's time and its circuit", async () => {
    const { twice } = busy();
    for (const gap of [100, 0]) {
      catchUp.gapBlocks = gap;
      const listed: ListedCall[] = [];
      assert.deepEqual(
        await contractCalls(indexer, EXCHANGE, 5_004, (calls) => void listed.push(...calls)),
        { next: 5_021, whole: true },
      );
      assert.deepEqual(listed, [
        { hash: twice.hash, height: 5_004, timestamp: time(5_004), entryPoint: "requeue" },
        { hash: twice.hash, height: 5_004, timestamp: time(5_004), entryPoint: "settle" },
        {
          hash: expected(5_020)[0],
          height: 5_020,
          timestamp: time(5_020),
          entryPoint: "cancelOrder",
        },
      ]);
    }
  });

  it("hands over whole blocks, and stops when told to", async () => {
    busy();
    for (const gap of [100, 0]) {
      catchUp.gapBlocks = gap;
      catchUp.blocksPerQuery = 4;
      const pages: number[][] = [];
      const { next } = await contractCalls(indexer, EXCHANGE, 4_990, (calls) => {
        pages.push(calls.map((c) => c.height));
        return calls.some((c) => c.height >= 5_003);
      });
      const heights = pages.flat();
      const all = [5_000, 5_003, 5_003, 5_003, 5_004, 5_004, 5_020];
      assert.deepEqual(heights, all.slice(0, heights.length));
      assert.ok(heights.includes(5_003));
      // It goes on after the last block handed over, and no block is split over two pages.
      assert.equal(next, heights.at(-1)! + 1);
      assert.notEqual(all[heights.length], heights.at(-1));
      for (const [i, page] of pages.entries())
        if (i > 0) assert.notEqual(page[0], pages[i - 1]!.at(-1));
    }
  });

  it("says when it stopped before a block the indexer doesn't serve yet", async () => {
    busy();
    chain.unserved = 5_004;
    const heights: number[] = [];
    const read = await contractCalls(indexer, EXCHANGE, 4_990, (calls) => {
      heights.push(...calls.map((c) => c.height));
    });
    assert.deepEqual(read, { next: 5_004, whole: false });
    assert.deepEqual(heights, [5_000, 5_003, 5_003, 5_003]);
  });

  it("brings each call's action along when read from the chain's start, fetching nothing more", async () => {
    busy();
    catchUp.gapBlocks = 0;
    const states: string[] = [];
    await contractCalls<{ state: string }>(
      indexer,
      EXCHANGE,
      0,
      (calls) => void states.push(...calls.map((c) => c.action!.state)),
      undefined,
      "state",
    );
    assert.deepEqual(states, [
      "deployed",
      "state-createPool",
      "state-placeOrders",
      "state-settle",
      "failed",
      "state-placeOrders",
      "s1",
      "s2",
      "state-cancelOrder",
    ]);
    assert.equal(chain.asked.length, 2);
  });

  it("fails if the latest call isn't in its block", async () => {
    busy();
    chain.hidden.add(expected(5_020)[0]!);
    await assert.rejects(read(4_990), /latest call .* isn't in block 5020/);
  });

  it("fails if the subscription ends before the latest call", async () => {
    busy();
    catchUp.gapBlocks = 0;
    chain.completes = true;
    chain.hidden.add(expected(5_020)[0]!);
    await assert.rejects(read(4_990), /ended before its latest/);
  });

  it("fails if a transaction it listed isn't served", async () => {
    busy();
    chain.unfetchable.add(expected(5_003)[1]!);
    await assert.rejects(read(4_990), /has no transaction/);
  });
});

describe("Tracker", () => {
  it("goes on from where a read was cut off", async () => {
    chain.blockfrost = true;
    catchUp.gapBlocks = 0;
    // Failed settlements, which settle nothing, so the tracker needn't decode them.
    for (const h of [10, 11, 12, 13]) block(h, { ...calling("settle"), status: "FAILURE" });
    block(14);
    // The first connection drops after three: the blocks at 10 and 11 are whole.
    chain.dropAfter = [3];
    const tracker = new Tracker({ indexer, networkId: "undeployed" } as never, EXCHANGE);
    const inside = tracker as unknown as {
      exchange: object;
      next: number;
      scan(from: number): Promise<unknown>;
    };
    inside.exchange = { address: EXCHANGE, wrapper: OTHER };
    await assert.rejects(inside.scan(10), /closed the subscription/);
    assert.equal(inside.next, 10);
    await inside.scan(10);
    assert.equal(inside.next, 14);
    assert.deepEqual(subscriptions(), ["subscribe 0", "subscribe 0"]);
  });
});

describe("A host that limits requests", () => {
  // Waits are timed by a clock of whole milliseconds, and a timer can fire up to one early, so
  // each is allowed to seem a few short: far less than any two waits here differ by.
  const SHORT_MS = 5;

  // The latest call, as the first request of any read.
  const latest = () =>
    query(chain.at, "query($a:HexEncoded!){contractAction(address:$a){transaction{hash}}}", {
      a: EXCHANGE,
    });

  it("tries a request it answered 429 again after the Retry-After it gives", async () => {
    busy();
    chain.tooMany = 2;
    chain.retryAfter = "0";
    assert.deepEqual((await read(4_990)).hashes, expected(4_990));
    assert.deepEqual(
      chain.asked.slice(0, 3).map((a) => a.slice(0, 5)),
      ["429", "429", "query"],
    );
  });

  it("waits no longer than the longest wait, whatever Retry-After says, as seconds or a date", async () => {
    busy();
    for (const after of ["3600", new Date(Date.now() + 3_600_000).toUTCString(), undefined]) {
      chain.tooMany = 1;
      chain.retryAfter = after;
      const started = Date.now();
      await latest();
      const waited = Date.now() - started;
      // A date to the second, given a few milliseconds ago, may round down.
      assert.ok(
        waited >= (after === undefined ? 20 : 150) - SHORT_MS,
        `waited ${waited} for ${after}`,
      );
      assert.ok(waited < 1_000, `waited ${waited} for ${after}`);
    }
  });

  it("gives up after a few 429s in a row, saying it's limited", async () => {
    busy();
    chain.tooMany = 100;
    chain.retryAfter = "0";
    await assert.rejects(read(4_990), /refused too many requests: it's limiting them/);
    assert.equal(chain.asked.length, 1 + retrying.retries);
  });

  it("stops waiting at once when aborted", async () => {
    busy();
    retrying.longestWaitMs = 60_000;
    chain.tooMany = 1;
    chain.retryAfter = "60";
    const abort = new AbortController();
    const started = Date.now();
    setTimeout(() => abort.abort(new Error("Stopped")), 30);
    await assert.rejects(read(4_990, abort.signal), /Stopped/);
    assert.ok(Date.now() - started < 1_000);
  });

  it("opens a subscription it closed with 1008 again after a wait, from what was handed over", async () => {
    busy();
    catchUp.gapBlocks = 0;
    // From the start, each transaction whole: after the deployment, the pool and the first
    // order, it's over its limit; then again after the first two of the next block.
    chain.limitAfter = [3, 2];
    const { hashes, next } = await read(0);
    assert.deepEqual(hashes, expected(0));
    assert.equal(next, 5_021);
    // The first asks from the start, and each one opened again from the block after the last
    // handed over: the one at 1,000 was once the order at 5,000 came, and that one once the
    // block at 5,003 started. A result came on each, so each waited the first wait again.
    assert.deepEqual(subscriptions(), ["subscribe 0", "subscribe 1001", "subscribe 5001"]);
    const [, second, third] = chain.openedAt.map((t) => t - chain.openedAt[0]!);
    assert.ok(
      second! >= 20 - SHORT_MS && third! - second! >= 20 - SHORT_MS,
      `opened at ${chain.openedAt}`,
    );
    assert.equal(chain.open, 0);
  });

  it("goes on from what was handed over when a long gap is read, not from the start", async () => {
    busy();
    catchUp.gapBlocks = 0;
    // Read from a height, light, a page is handed over only at the end: so it goes on from the
    // gap's start, not the chain's.
    chain.limitAfter = [4];
    assert.deepEqual((await read(4_990)).hashes, expected(4_990));
    assert.deepEqual(subscriptions(), ["subscribe 0", "subscribe 4990"]);
  });

  it("backs off from a subscription it refuses or never acknowledges, then reads it", async () => {
    busy();
    catchUp.gapBlocks = 0;
    chain.refused = 1;
    chain.unacked = 1;
    assert.deepEqual((await read(4_990)).hashes, expected(4_990));
    assert.equal(chain.sockets, 3);
    const [, second, third] = chain.openedAt.map((t) => t - chain.openedAt[0]!);
    // Refused at once, it waits 20 ms; unacknowledged for 50 ms, it waits 40 more.
    assert.ok(
      second! >= 20 - SHORT_MS && third! - second! >= 90 - SHORT_MS,
      `opened at ${chain.openedAt}`,
    );
    assert.equal(chain.open, 0);
  });

  it("gives up on a subscription it keeps refusing", async () => {
    busy();
    catchUp.gapBlocks = 0;
    chain.refused = 100;
    await assert.rejects(read(4_990), /kept refusing the subscription: it's limiting requests/);
    assert.equal(chain.sockets, 1 + retrying.retries);
  });

  it("stops backing off at once when aborted", async () => {
    busy();
    catchUp.gapBlocks = 0;
    retrying.firstWaitMs = 60_000;
    chain.refused = 1;
    const abort = new AbortController();
    const started = Date.now();
    setTimeout(() => abort.abort(new Error("Stopped")), 30);
    await assert.rejects(read(4_990, abort.signal), /Stopped/);
    assert.ok(Date.now() - started < 1_000);
    assert.equal(chain.sockets, 1);
  });

  it("asks for a batch of nullifiers again from its start, counting each once", async () => {
    let socket = 0;
    globalThis.WebSocket = class {
      onopen?: () => void;
      onmessage?: (e: { data: string }) => void;
      onclose?: (e: { code: number }) => void;
      private readonly number = socket++;
      constructor() {
        setTimeout(() => this.onopen?.());
      }
      send(text: string) {
        const message = JSON.parse(text) as { type: string };
        const reply = (m: object) => this.onmessage?.({ data: JSON.stringify(m) });
        if (message.type === "connection_init") reply({ type: "connection_ack" });
        if (message.type !== "subscribe") return;
        const item = (n: string) => ({
          id: "1",
          type: "next",
          payload: {
            data: { shieldedNullifierTransactions: { nullifier: n, transactionHash: n } },
          },
        });
        reply(item("a"));
        // The first time, it's over its limit after one.
        if (this.number === 0) return setTimeout(() => this.onclose?.({ code: 1008 }));
        reply(item("b"));
        reply({ id: "1", type: "complete" });
      }
      close() {}
    } as unknown as typeof WebSocket;
    const found = await nullifierTransactions(indexer, ["a", "b"], 0, 1);
    assert.deepEqual(
      found.map((f) => f.nullifier),
      ["a", "b"],
    );
  });

  it("leaves no socket open: following polls over HTTP, and a catch-up closes its own", async () => {
    busy();
    // Polled, a short gap and nothing new open none.
    await read(4_990);
    await read(5_021);
    assert.equal(chain.sockets, 0);
    // A long gap opens one, and closes it once read, or when the read fails.
    catchUp.gapBlocks = 0;
    await read(900);
    assert.equal([chain.sockets, chain.open].join(), "1,0");
    chain.unfetchable.add(expected(5_003)[0]!);
    await assert.rejects(read(900), /has no transaction/);
    assert.equal([chain.sockets, chain.open].join(), "2,0");
  });

  it("reads from an address that carries its key in the host, and never tells the address", async () => {
    busy();
    chain.at = keyed;
    for (const gap of [100, 0]) {
      catchUp.gapBlocks = gap;
      const got: string[] = [];
      await contractTransactions(keyed, EXCHANGE, 4_990, (tx) => void got.push(tx.hash));
      assert.deepEqual(got, expected(4_990));
    }
    // Errors that would name it: a fetch that fails saying where, an address the WebSocket
    // can't take, and an indexer that echoes it.
    const failures: [() => void, () => Promise<unknown>][] = [
      [
        () =>
          void (globalThis.fetch = (async (url: string) => {
            throw new TypeError(
              `fetch to ${url} failed: getaddrinfo ENOTFOUND ${new URL(url).host}`,
            );
          }) as typeof fetch),
        () => read(4_990),
      ],
      [
        () =>
          void (globalThis.WebSocket = class {
            constructor(url: string) {
              throw new SyntaxError(
                `Failed to construct 'WebSocket': The URL '${url}' is invalid.`,
              );
            }
          } as unknown as typeof WebSocket),
        () => nullifierTransactions(keyed, ["a"], 0, 1),
      ],
      [
        () =>
          void (globalThis.fetch = (async () =>
            Response.json({ errors: [{ message: `no route to ${keyed.http}` }] })) as typeof fetch),
        () => read(4_990),
      ],
    ];
    for (const [spoil, run] of failures) {
      spoil();
      const error = await run().then(
        () => assert.fail("It should fail"),
        (e: unknown) => e as Error,
      );
      assert.equal(error.name, "IndexerError");
      assert.ok(
        !JSON.stringify([error.message, String(error), error.stack]).includes(KEY),
        error.message,
      );
      assert.equal(error.cause, undefined);
    }
  });
});
