// Reads the exchange's history from the indexer once, block by block, into PoolStats, which both
// the pools' stats and the pairs' price charts read. It starts at the exchange's deployment, or if told
// to read less, at the state just before the time asked for. The indexer can find a height by its
// time only through block timestamps, so that's searched for then, and the state then is the one
// after the exchange's last call before it. Calls are listed as indexer.ts's contractCalls lists
// them, which works on an indexer that serves them only from the chain's start.
//
// The indexer gives every call in a block the state after the block's last call, so each block is
// decoded once. Entries are read from the transactions that published them, fetched by hash in
// batches, as the state keeps only their hashes: a placeOrders call publishes one to three orders,
// each in its own pool, and an addLiquidity or removeLiquidity call one entry. A settlement
// publishes what each order it leaves resting has left, under a new id, and a requeue call puts a
// resting entry back in a queue, in any pool of its tokens, by that id, so those are read too: the
// order itself is the one published when it was placed.
import * as R from "@midnightntwrk/compact-runtime-v1";

import { depositId, entryId, readLedger, withdrawalId } from "../contract.ts";
import { fromHex, toHex } from "../hex.ts";
import {
  contractCalls,
  type IndexedTransaction,
  type Indexer,
  IndexerError,
  type ListedCall,
  query,
} from "../indexer.ts";
import {
  entriesPublished,
  FIELD,
  membersTested,
  type PublicCall,
  publicCalls,
  type Published,
  settlesOfCalls,
} from "../published.ts";
import {
  asPlaced,
  type ChainBlock,
  type Entry,
  type Joined,
  type PoolState,
  PoolStats,
  type Requeued,
  type Rested,
  restOf,
  STATS_SHAPE,
  type StatsSnapshot,
  type Valuation,
} from "./poolStats.ts";
import { checkShape, type Shape } from "./shape.ts";

// The calls whose transactions are read: those that put an entry in a queue, and settlements, for
// what they leave resting.
const JOINS = new Set(["placeOrders", "addLiquidity", "removeLiquidity", "requeue", "settle"]);
// Transactions fetched in one query, and blocks held before their transactions are fetched. The
// local indexer refuses 25 in one query as too complex, and takes 20.
const BATCH = 16;
const HELD_BLOCKS = 200;

/**
 * How far back a feed reads unless told otherwise, in milliseconds: all of it, from the exchange's
 * deployment, for the pools' lifetime figures. A first read's cost grows with the chain's length,
 * as every block that called the exchange is read and replayed, so a page with a history service
 * asks it instead, and reads the chain itself only while it can't. This can be made shorter, such
 * as WEEK, and the lifetime figures then say they run from the start of what was read.
 */
export const HISTORY = Infinity;

type Action = {
  entryPoint?: string;
  state: string;
  transaction: { hash: string; block: { height: number; timestamp: number } };
};

/**
 * Every pool in a serialized state of the exchange, decoded once, and the orders resting, which
 * the whole exchange shares.
 */
export function exchangeIn(state: string): Pick<ChainBlock, "pools" | "resting"> {
  const ledger = readLedger(R.ContractState.deserialize(fromHex(state)));
  const pools = new Map<string, PoolState>();
  for (const [id, terms] of ledger.pools) {
    const market = ledger.markets.lookup(id);
    pools.set(toHex(id), {
      terms,
      held: { a: market.reserveA, b: market.reserveB, shares: market.shares },
      next: market.next,
      queue: () => ledger.queues.lookup(id),
    });
  }
  return { pools, resting: () => ledger.resting };
}

const B32 = new R.CompactTypeBytes(32);

/**
 * The resting entries a transaction's calls queued again, each by its id, with its pool. requeue
 * tests its pool for membership of `pools`, then takes the entry's id out of `resting`, testing it
 * there first, and the call fails unless it then queues it in that pool.
 */
export function requeuedIn(calls: PublicCall[], exchange: string): Requeued[] {
  const found: Requeued[] = [];
  for (const call of calls) {
    if (call.address !== exchange || call.entryPoint !== "requeue") continue;
    const ops = {
      program: call.transcripts.flatMap((t) => t.program),
    } as PublicCall["transcripts"][number];
    const [pool] = membersTested(ops, FIELD.pools);
    const [id] = membersTested(ops, FIELD.resting);
    if (pool === undefined || id === undefined) continue;
    found.push({
      kind: "requeue",
      pool: toHex(B32.fromValue([...pool])),
      id: R.CompactTypeField.fromValue([...id]),
    });
  }
  return found;
}

const idOf = (p: Published) =>
  p.kind === "order"
    ? entryId(p.order, p.order.amountIn, p.order.tip, 0n)
    : p.kind === "deposit"
      ? depositId(p.deposit)
      : withdrawalId(p.withdrawal);

type RawTransaction = {
  hash: string;
  raw?: string;
  /** What it paid the network, in specks. */
  fee?: string;
  block: { height: number };
  transactionResult?: {
    status: IndexedTransaction["status"];
    segments: { id: number; success: boolean }[] | null;
  };
};

type FeedTransaction = IndexedTransaction & { fee?: bigint };

/** The transactions with these hashes, as far as the indexer has them. */
async function transactionsByHash(
  indexer: Indexer,
  hashes: string[],
  signal?: AbortSignal,
): Promise<Map<string, FeedTransaction>> {
  const found = new Map<string, FeedTransaction>();
  for (let start = 0; start < hashes.length; start += BATCH) {
    const batch = hashes.slice(start, start + BATCH);
    const data = await query<Record<string, RawTransaction[]>>(
      indexer,
      `query(${batch.map((_, i) => `$h${i}:HexEncoded!`).join(",")}){${batch
        .map(
          (_, i) =>
            `t${i}:transactions(offset:{hash:$h${i}}){... on RegularTransaction{` +
            "hash raw fee block{height} transactionResult{status segments{id success}}}}",
        )
        .join(" ")}}`,
      Object.fromEntries(batch.map((h, i) => [`h${i}`, h])),
      signal,
    );
    for (const [i, hash] of batch.entries()) {
      const tx = (data[`t${i}`] ?? []).find((t) => t.raw !== undefined && t.transactionResult);
      if (tx === undefined) continue;
      found.set(hash, {
        hash,
        raw: tx.raw!,
        status: tx.transactionResult!.status,
        segments: tx.transactionResult!.segments ?? [],
        height: tx.block.height,
        zswapStart: 0,
        zswapEnd: 0,
        zswapEvents: [],
        ...(tx.fee === undefined ? {} : { fee: BigInt(tx.fee) }),
      });
    }
  }
  return found;
}

/**
 * The exchange's state after each of these blocks, by height, from the transaction of the last of
 * `calls` in each: the indexer gives every call in a block the state after the block's last.
 */
async function statesAfter(
  indexer: Indexer,
  exchange: string,
  calls: ListedCall[],
  signal?: AbortSignal,
): Promise<Map<number, string>> {
  const lasts = [...new Map(calls.map((c) => [c.height, c])).values()];
  const states = new Map<number, string>();
  type Listed = {
    block?: { height: number };
    contractActions?: { address: string; state: string }[];
  };
  for (let start = 0; start < lasts.length; start += BATCH) {
    const batch = lasts.slice(start, start + BATCH);
    const data = await query<Record<string, Listed[]>>(
      indexer,
      `query(${batch.map((_, i) => `$h${i}:HexEncoded!`).join(",")}){${batch
        .map(
          (_, i) =>
            `t${i}:transactions(offset:{hash:$h${i}}){block{height} contractActions{address state}}`,
        )
        .join(" ")}}`,
      Object.fromEntries(batch.map((c, i) => [`h${i}`, c.hash])),
      signal,
    );
    for (const [i, call] of batch.entries()) {
      const tx = (data[`t${i}`] ?? []).find((t) => t.block?.height === call.height);
      const state = tx?.contractActions
        ?.filter((a) => a.address.toLowerCase() === exchange)
        .at(-1)?.state;
      if (state === undefined)
        throw new IndexerError(
          `The indexer has no state of the exchange after block ${call.height}`,
        );
      states.set(call.height, state);
    }
  }
  return states;
}

/**
 * Every call on `exchange` from block `from` up to its latest call when this starts, in order,
 * each passed to `onAction` until it returns true, with the state after its block.
 */
async function readActions(
  indexer: Indexer,
  exchange: string,
  from: number,
  onAction: (action: Action) => boolean | Promise<boolean>,
  signal?: AbortSignal,
): Promise<void> {
  await contractCalls<{ state: string }>(
    indexer,
    exchange,
    from,
    async (calls) => {
      // Read from the chain's start, the state comes with each call.
      const needed = calls.filter((c) => c.action === undefined);
      const states = await statesAfter(indexer, exchange, needed, signal);
      for (const call of calls) {
        const action: Action = {
          ...(call.entryPoint === undefined ? {} : { entryPoint: call.entryPoint }),
          state: call.action?.state ?? states.get(call.height)!,
          transaction: {
            hash: call.hash,
            block: { height: call.height, timestamp: call.timestamp },
          },
        };
        if (await onAction(action)) return true;
      }
      return false;
    },
    signal,
    "state",
  );
}

/** The first block at or after `time`, and the one before it, found by their timestamps. */
async function blockAt(
  indexer: Indexer,
  time: number,
  tip: { height: number; timestamp: number },
): Promise<{ height: number; before?: { height: number; timestamp: number } }> {
  type B = { height: number; timestamp: number } | null;
  const times = new Map<number, number>([[tip.height, tip.timestamp]]);
  const probe = async (heights: number[]) => {
    const data = await query<Record<string, B>>(
      indexer,
      `{${heights.map((h, i) => `b${i}:block(offset:{height:${h}}){height timestamp}`).join(" ")}}`,
    );
    for (const b of Object.values(data)) if (b != null) times.set(b.height, b.timestamp);
  };
  if (tip.timestamp < time) return { height: tip.height + 1, before: tip };
  // The answer stays in [lo, hi]. Each query probes 32 heights, so a few find it.
  let [lo, hi] = [0, tip.height];
  while (lo < hi) {
    const heights = [
      ...new Set(Array.from({ length: 32 }, (_, i) => lo + Math.floor((i * (hi - lo)) / 32))),
    ];
    await probe(heights);
    const [nextLo, nextHi] = [lo, hi];
    for (const h of heights) {
      const t = times.get(h);
      if (t === undefined) continue;
      if (t < time) lo = Math.max(lo, h + 1);
      else hi = Math.min(hi, h);
    }
    if (lo === nextLo && hi === nextHi) break;
  }
  if (lo === 0) return { height: 0 };
  if (!times.has(lo - 1)) await probe([lo - 1]);
  const t = times.get(lo - 1);
  return { height: lo, ...(t === undefined ? {} : { before: { height: lo - 1, timestamp: t } }) };
}

export interface FeedOptions {
  indexer: Indexer;
  exchange: string;
  /** How amounts are valued: the quote token, and the other tokens valued through their pairs. */
  valuation: Valuation;
  /** How far back to read, in milliseconds: HISTORY unless shorter, such as for a test. */
  history?: number;
  /**
   * The exchange's calls in a landed transaction: the SDK's publicCalls, which decodes its proven
   * bytes, unless a test serves transcripts run in-process instead.
   */
  calls?: (tx: IndexedTransaction) => PublicCall[];
}

/**
 * The exchange's history, read once into `stats`. Each `read` takes in what's new since the last,
 * and reads never overlap. A block already read is never counted again, so a read that fails
 * part way can just be tried again.
 */
export class PoolFeed {
  readonly stats: PoolStats;
  private readonly options: FeedOptions;
  private readonly exchange: string;
  private reading: Promise<number> = Promise.resolve(0);
  private started = false;
  // The first block to read.
  private from = 0;
  private readonly listeners = new Set<() => void>();
  /** How many entries' transactions have been fetched, for reporting. */
  fetched = 0;
  /**
   * The network fee of the latest placeOrders call, by anyone, in specks: about what the next
   * pays, whether it places one order or several, as more orders add only a little to it.
   */
  orderFee: bigint | undefined;
  // The serialized state of the exchange after the last block fed, which a snapshot keeps for
  // what of the stats comes from it.
  private state: string | undefined;

  constructor(options: FeedOptions, stats?: PoolStats) {
    this.options = options;
    this.exchange = options.exchange.toLowerCase();
    this.stats = stats ?? new PoolStats(options.valuation);
  }

  /**
   * The feed as plain data, for a history service to save and read on from later, or undefined
   * before a block has been read. Taken between reads, as it shares what it holds with the feed.
   */
  snapshot(): FeedSnapshot | undefined {
    if (this.state === undefined || !this.started) return undefined;
    return {
      from: this.from,
      fetched: this.fetched,
      orderFee: this.orderFee,
      state: this.state,
      stats: this.stats.snapshot(),
    };
  }

  /**
   * A feed as `snapshot` left it, which reads on from there. Throws unless the snapshot has the
   * shape this version writes.
   */
  static restore(options: FeedOptions, snapshot: unknown): PoolFeed {
    checkShape(FEED_SHAPE, snapshot, "the feed");
    const s = snapshot as FeedSnapshot;
    const ledger = exchangeIn(s.state);
    const feed = new PoolFeed(options, PoolStats.restore(options.valuation, s.stats, ledger));
    feed.from = s.from;
    feed.fetched = s.fetched;
    feed.orderFee = s.orderFee;
    feed.state = s.state;
    feed.started = true;
    return feed;
  }

  private callsOf(tx: IndexedTransaction): PublicCall[] {
    return (this.options.calls ?? publicCalls)(tx);
  }

  /** Calls `listener` after each read that took in a block. Returns how to stop. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  /** Reads what's new. Resolves to the number of blocks taken in. */
  read(signal?: AbortSignal): Promise<number> {
    const next = this.reading.catch(() => 0).then(() => this.readOnce(signal));
    this.reading = next;
    return next;
  }

  private async readOnce(signal?: AbortSignal): Promise<number> {
    if (!this.started) await this.start(signal);
    let taken = 0;
    let block: Action[] = [];
    let held: Action[][] = [];
    const flush = async () => {
      taken += await this.take(held, signal);
      held = [];
    };
    await readActions(
      this.options.indexer,
      this.exchange,
      Math.max(this.from, this.stats.height + 1),
      async (action) => {
        const height = action.transaction.block.height;
        if (height <= this.stats.height) return false;
        // A block is whole once a later one starts.
        if (block.length > 0 && block[0]!.transaction.block.height !== height) {
          held.push(block);
          block = [];
          const joins = held.flat().filter((a) => JOINS.has(a.entryPoint ?? "")).length;
          if (joins >= BATCH || held.length >= HELD_BLOCKS) await flush();
        }
        block.push(action);
        return false;
      },
      signal,
    );
    // The read ended at the end of a block: the exchange's latest call's, or one before a block
    // the indexer doesn't serve yet. So the last block is whole too.
    if (block.length > 0) held.push(block);
    await flush();
    if (taken > 0) for (const listener of this.listeners) listener();
    return taken;
  }

  // Decodes held blocks, with the entries their transactions published, and feeds them in order.
  private async take(blocks: Action[][], signal?: AbortSignal): Promise<number> {
    const hashes = [
      ...new Set(
        blocks
          .flat()
          .filter((a) => JOINS.has(a.entryPoint ?? ""))
          .map((a) => a.transaction.hash),
      ),
    ];
    const txs = await transactionsByHash(this.options.indexer, hashes, signal);
    this.fetched += txs.size;
    let taken = 0;
    for (const actions of blocks) {
      const joined: (Joined | Requeued | Rested)[] = [];
      const read = new Set<string>();
      for (const a of actions) {
        const tx = txs.get(a.transaction.hash);
        if (tx === undefined || read.has(tx.hash)) continue;
        read.add(tx.hash);
        // Call by call, as each takes its turns in the order it ran.
        for (const call of this.callsOf(tx)) {
          for (const p of entriesPublished([call], this.exchange)) {
            joined.push({ ...p, id: idOf(p) });
            if (p.kind === "order" && tx.fee !== undefined) this.orderFee = tx.fee;
          }
          joined.push(...requeuedIn([call], this.exchange));
          for (const settled of settlesOfCalls([call], this.exchange))
            joined.push({ kind: "rests", ...settled });
        }
      }
      const last = actions.at(-1)!;
      const added = this.stats.add({
        height: last.transaction.block.height,
        time: last.transaction.block.timestamp,
        ...exchangeIn(last.state),
        joined,
      } satisfies ChainBlock);
      if (added) {
        taken++;
        this.state = last.state;
      }
    }
    return taken;
  }

  // Finds the first block of the history wanted, starts from the state before it, and reads the
  // entries still queued or resting then from before it.
  private async start(signal?: AbortSignal) {
    const { indexer } = this.options;
    const history = this.options.history ?? HISTORY;
    if (history === Infinity) {
      // From the exchange's first call, wherever it is: nothing is queued before it, and no
      // height has to be searched for.
      this.from = 0;
      this.started = true;
      return;
    }
    const { block: tip } = await query<{ block: { height: number; timestamp: number } }>(
      indexer,
      "{block{height timestamp}}",
    );
    const { height, before } = await blockAt(indexer, tip.timestamp - history, tip);
    if (before !== undefined) {
      // The exchange's calls up to then, listed from the chain's start: the state then is the one
      // after the last of them, and the entries queued or resting then were published in those
      // before. It isn't asked for as of a height, which Blockfrost's indexer may not serve.
      const calls: ListedCall[] = [];
      const { next, whole } = await contractCalls(
        indexer,
        this.exchange,
        0,
        (page) => {
          for (const call of page) {
            if (call.height > before.height) return true;
            calls.push(call);
          }
          return false;
        },
        signal,
      );
      if (!whole && next <= before.height)
        throw new IndexerError(`The indexer doesn't serve block ${next} yet`);
      const last = calls.at(-1);
      // None, if not yet deployed then, so the history read starts with its deployment.
      if (last !== undefined) {
        const state = (await statesAfter(indexer, this.exchange, [last], signal)).get(last.height)!;
        this.state = state;
        this.stats.begin({
          height: before.height,
          time: before.timestamp,
          ...exchangeIn(state),
          joined: [],
        });
        await this.findEntries(calls, before.height + 1);
      }
    }
    this.from = height;
    this.started = true;
  }

  // Reads back from `end` through `calls`, the exchange's calls before it, in ever longer stretches
  // until every entry queued or resting at the start has been found, or the exchange's deployment
  // is reached. An entry that rests is found by following its order from where it was placed
  // through what each settlement left of it, which may be in stretches read before or after its
  // placement's, so each stretch's entries and rests are kept until the end.
  private async findEntries(calls: ListedCall[], end: number) {
    const missing = this.stats.missing();
    const known = new Map<bigint, Entry>();
    const rests: Rested[] = [];
    let [hi, span] = [end, 1_000];
    while (missing.size > 0 && hi > 0) {
      const lo = Math.max(0, hi - span);
      const hashes = calls
        .filter((c) => c.height >= lo && c.height < hi && JOINS.has(c.entryPoint ?? ""))
        .map((c) => c.hash);
      const txs = await transactionsByHash(this.options.indexer, [...new Set(hashes)]);
      this.fetched += txs.size;
      for (const tx of txs.values()) {
        const txCalls = this.callsOf(tx);
        for (const p of entriesPublished(txCalls, this.exchange))
          known.set(idOf(p), asPlaced({ ...p, id: idOf(p) }));
        for (const settled of settlesOfCalls(txCalls, this.exchange))
          rests.push({ kind: "rests", ...settled });
      }
      // Each pass follows every entry one rest further, until none moves on.
      for (let moved = true; moved;) {
        moved = false;
        for (const { pool, turns, rests: published } of rests) {
          for (const rest of published) {
            if (known.has(rest.inserted)) continue;
            const next = restOf(known.get(rest.id), rest, pool, turns.get(rest.id));
            if (next === undefined) continue;
            known.set(next.id, next);
            moved = true;
          }
        }
      }
      const found: Entry[] = [];
      for (const id of missing) {
        const entry = known.get(id);
        if (entry === undefined) continue;
        missing.delete(id);
        found.push(entry);
      }
      this.stats.remember(found);
      [hi, span] = [lo, span * 2];
    }
  }
}

/** PoolFeed's state as plain data: see PoolFeed.snapshot and SNAPSHOT_VERSION. */
export interface FeedSnapshot {
  from: number;
  fetched: number;
  orderFee: bigint | undefined;
  /** The exchange's serialized state after the last block read. */
  state: string;
  stats: StatsSnapshot;
}

export const FEED_SHAPE: Shape = {
  fields: {
    from: "integer",
    fetched: "integer",
    orderFee: { optional: "bigint" },
    state: "string",
    stats: STATS_SHAPE,
  },
};
