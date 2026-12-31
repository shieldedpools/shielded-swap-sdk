// A fake indexer that serves a few blocks of the exchange run in-process (feedChain.ts), as the
// real one would answer the queries poolStatsFeed.ts makes. Its answers are worked out from that
// history, so a test can make it drop its socket part way, replay blocks already read, say the
// last transaction called the exchange twice, keep its latest blocks back, or behave as
// Blockfrost's does, whose subscription sends nothing when asked from a height, or limit requests
// as a host does, answering 429 or closing a socket with 1008. Every block that
// called the exchange holds a transaction that called another contract first. Requests to any
// other address go out as usual.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterEach, beforeEach } from "node:test";

import { catchUp, retrying } from "../../src/indexer.ts";
import { type Action, feedHistory } from "./feedChain.ts";

export const recorded = await feedHistory();
// The blocks that called the exchange.
export const BLOCKS = new Set(recorded.actions.map((a) => a.transaction.block.height)).size;

export const indexer = { http: "http://indexer.test/graphql", ws: "ws://indexer.test/graphql/ws" };
export const NOW = recorded.tip.timestamp;

/** What the fake indexer serves, which a test changes as it goes. */
export interface Served {
  /** The exchange's calls so far, in order. */
  actions: Action[];
  /** How many times the last transaction called the exchange. */
  lastCalls: number;
  /** For each socket opened, in order, how many results it sends before it drops; or none. */
  dropAfter: (number | undefined)[];
  /** Whether the socket sends every call from the start, whatever height it's asked from. */
  sloppy: boolean;
  /**
   * Whether the socket, as Blockfrost's does, sends nothing at all when asked from a height above 1,
   * though it sends every call when asked from the start.
   */
  blockfrost?: boolean;
  /** Blocks from this height on aren't served by height yet, though the calls in them are. */
  unserved?: number;
  sockets: number;
  /** The network fee each transaction is said to have paid, by its hash. */
  fees: Map<string, string>;
  /** Results sent, over every socket. */
  sent: number;
  /** Every query asked, in order. */
  queries: string[];
  /** Every subscription asked for, in order, by the height it was asked from. */
  subscribed?: number[];
  /** How many requests from now on it answers 429, asking to wait no time. */
  tooMany?: number;
  /** For each socket opened, in order, how many results it sends before it's closed with 1008. */
  limitAfter?: (number | undefined)[];
  /** The latest block the indexer has, which a test lowers to have it behind. */
  tip: number;
  /** Which chain it is, which each block's hash is of: a test changes it for another chain. */
  chain: string;
}
/** What the fake serves now: reset before each test. */
export const served = {} as Served;

const answer = (data: unknown) =>
  new Response(JSON.stringify({ data }), { headers: { "content-type": "application/json" } });

async function fakeFetch(url: unknown, init?: RequestInit): Promise<Response> {
  if (String(url) !== indexer.http) return realFetch(url as string, init);
  const { query, variables } = JSON.parse(String(init?.body)) as {
    query: string;
    variables: Record<string, string | number>;
  };
  if ((served.tooMany ?? 0) > 0) {
    served.tooMany!--;
    return new Response("Too many requests", { status: 429, headers: { "retry-after": "0" } });
  }
  served.queries.push(query);
  if (/k\d+:block\(/.test(query)) {
    const out: Record<string, unknown> = {};
    for (const [, key, h] of query.matchAll(/(k\d+):block\(offset:\{height:(\d+)\}\)/g)) {
      const height = Number(h);
      const t = recorded.times[h!];
      out[key!] =
        t === undefined || height >= (served.unserved ?? Infinity)
          ? null
          : { height, timestamp: t, hash: blockHash(height), transactions: transactionsIn(height) };
    }
    return answer(out);
  }
  if (query === "{block{height timestamp}}")
    return answer({ block: { height: served.tip, timestamp: recorded.times[served.tip] } });
  if (query.includes("b0:block(")) {
    const out: Record<string, unknown> = {};
    for (const [, key, h] of query.matchAll(/(b\d+):block\(offset:\{height:(\d+)\}\)/g)) {
      const t = recorded.times[h!];
      out[key!] =
        t === undefined || Number(h) > served.tip
          ? null
          : { height: Number(h), timestamp: t, hash: blockHash(Number(h)) };
    }
    return answer(out);
  }
  if (query.includes("contract(address")) {
    // The state after the last block at or before the height, none before the deployment.
    const height = Number(variables.h);
    const last = recorded.actions.findLast((a) => a.transaction.block.height <= height);
    return answer({ contract: last === undefined ? null : { state: last.state } });
  }
  if (query.includes("contractAction(address")) {
    const last = served.actions.at(-1)!.transaction;
    return answer({
      contractAction: {
        transaction: {
          hash: last.hash,
          block: { height: last.block.height },
          contractActions: Array.from({ length: served.lastCalls }, () => ({
            address: recorded.exchange,
          })),
        },
      },
    });
  }
  if (query.includes("transactions(offset")) {
    const out: Record<string, unknown> = {};
    for (const [k, hash] of Object.entries(variables))
      out[`t${k.slice(1)}`] = (recorded.transactions[String(hash)] ?? []).map((t) => ({
        ...(t as object),
        fee: served.fees.get(String(hash)),
        contractActions: callsOf(String(hash)).map((a) => ({
          address: recorded.exchange,
          state: a.state,
        })),
      }));
    return answer(out);
  }
  throw new Error(`The fake indexer doesn't know ${query}`);
}

// The exchange's calls in the transaction with this hash, as served now.
function callsOf(hash: string): Action[] {
  const calls = served.actions.filter((a) => a.transaction.hash === hash);
  const last = served.actions.at(-1)!;
  return served.lastCalls === 2 && hash === last.transaction.hash ? [...calls, last] : calls;
}

// The transactions of the block at `height` as served now, with their calls on any contract.
function transactionsIn(height: number) {
  const hashes = [
    ...new Set(
      served.actions
        .filter((a) => a.transaction.block.height === height)
        .map((a) => a.transaction.hash),
    ),
  ];
  if (hashes.length === 0) return [];
  const other = { address: "ee".repeat(32), entryPoint: "mint" };
  return [
    {
      hash: createHash("sha256").update(`other:${height}`).digest("hex"),
      contractActions: [other],
    },
    ...hashes.map((hash) => ({
      hash,
      contractActions: callsOf(hash).map((a) => ({
        address: recorded.exchange,
        ...(a.entryPoint === undefined ? {} : { entryPoint: a.entryPoint }),
      })),
    })),
  ];
}

/** A graphql-transport-ws socket that serves the exchange's calls from the height asked. */
class FakeSocket {
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  onerror?: () => void;
  onclose?: (event: { code: number }) => void;
  private closed = false;
  private readonly number: number;

  constructor(url: string) {
    assert.equal(url, indexer.ws);
    this.number = served.sockets++;
    setTimeout(() => this.onopen?.(), 0);
  }

  send(text: string) {
    const message = JSON.parse(text) as {
      type: string;
      payload?: { variables: { h: number } };
    };
    if (message.type === "connection_init") this.emit({ type: "connection_ack" });
    if (message.type !== "subscribe") return;
    const asked = message.payload!.variables.h;
    served.subscribed?.push(asked);
    // Blockfrost's acknowledges, and then says nothing.
    if (served.blockfrost && asked > 1) return;
    const from = served.sloppy ? 0 : asked;
    const sending = served.actions.filter((a) => a.transaction.block.height >= from);
    // A second call in the last transaction is a second result for it.
    if (served.lastCalls === 2) sending.push(sending.at(-1)!);
    const drop = served.dropAfter[this.number];
    const limit = served.limitAfter?.[this.number];
    void (async () => {
      for (const [i, action] of sending.entries()) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (this.closed) return;
        if (drop !== undefined && i === drop) {
          this.closed = true;
          return this.onclose?.({ code: 1006 });
        }
        served.sent++;
        this.emit({ id: "1", type: "next", payload: { data: { contractActions: action } } });
        // Over its limit, it sends the result, then closes.
        if (limit !== undefined && i + 1 === limit) {
          this.closed = true;
          return this.onclose?.({ code: 1008 });
        }
      }
    })();
  }

  close() {
    this.closed = true;
  }

  private emit(message: unknown) {
    if (!this.closed) this.onmessage?.({ data: JSON.stringify(message) });
  }
}

/** The hash of the block at `height` on the chain the fake serves now: every chain's first is alike. */
export const blockHash = (height: number) =>
  createHash("sha256")
    .update(height === 0 ? "genesis" : `${served.chain}:${height}`)
    .digest("hex");

const realFetch = globalThis.fetch;
const RealSocket = globalThis.WebSocket;
const catchUpAsSet = { ...catchUp };
const retryingAsSet = { ...retrying };
/** Serves the fake for every test of the file that calls this, from the start each time. */
export function useFakeIndexer() {
  beforeEach(() => {
    Object.assign(served, {
      actions: recorded.actions,
      lastCalls: 1,
      dropAfter: [],
      sloppy: false,
      blockfrost: false,
      unserved: Infinity,
      sockets: 0,
      fees: new Map(),
      sent: 0,
      queries: [],
      subscribed: [],
      tooMany: 0,
      limitAfter: [],
      tip: recorded.tip.height,
      chain: "recorded",
    } satisfies Served);
    Object.assign(catchUp, catchUpAsSet);
    Object.assign(retrying, retryingAsSet);
    globalThis.fetch = fakeFetch as typeof fetch;
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    globalThis.WebSocket = RealSocket;
  });
}
