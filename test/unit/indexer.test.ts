// Reading the exchange's transactions over a connection that's cut off or goes silent.
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import { nullifierTransactions, subscribe } from "../../src/indexer.ts";
import { Tracker } from "../../src/payouts.ts";

const indexer = { http: "http://indexer.test", ws: "ws://indexer.test" };
const real = { WebSocket: globalThis.WebSocket, fetch: globalThis.fetch };
afterEach(() => void Object.assign(globalThis, real));

type Variables = { h: number; p: string[] };
type Sent = { type: string; payload?: { variables: Variables } };

/** Stands in for the browser's WebSocket: `serve` answers each subscription. */
function serve(
  answer: (
    asked: Variables,
    send: (data: unknown) => void,
    close: () => void,
    complete: () => void,
  ) => void,
) {
  globalThis.WebSocket = class {
    onopen?: () => void;
    onmessage?: (e: { data: string }) => void;
    onclose?: () => void;
    constructor() {
      setTimeout(() => this.onopen?.());
    }
    send(text: string) {
      const message = JSON.parse(text) as Sent;
      const reply = (m: object) => this.onmessage?.({ data: JSON.stringify(m) });
      if (message.type === "connection_init") setTimeout(() => reply({ type: "connection_ack" }));
      if (message.type === "subscribe")
        answer(
          message.payload!.variables,
          (data) => reply({ type: "next", payload: { data } }),
          () => this.onclose?.(),
          () => reply({ type: "complete" }),
        );
    }
    close() {}
  } as unknown as typeof WebSocket;
}

describe("subscriptions", () => {
  it("gives up on a connection that goes silent", async () => {
    serve((_, send) => send({ n: 1 }));
    const got: unknown[] = [];
    const read = subscribe(indexer, "", { h: 0 }, (d) => got.push(d) < 0, undefined, 30);
    await assert.rejects(read, /stopped answering/);
    assert.deepEqual(got, [{ n: 1 }]);
  });

  it("doesn't take slow handling for silence", async () => {
    serve((_, send) => send({ n: 1 }));
    const slow = () => new Promise<boolean>((done) => setTimeout(() => done(true), 120));
    await subscribe(indexer, "", { h: 0 }, slow, undefined, 30);
  });
});

describe("nullifierTransactions", () => {
  it("asks for no more than the ten prefixes the indexer takes at once, and finds them all", async () => {
    const batches: number[] = [];
    serve(({ p }, send, _, complete) => {
      batches.push(p.length);
      for (const x of p)
        send({ shieldedNullifierTransactions: { nullifier: x, transactionHash: `tx-${x}` } });
      complete();
    });
    const prefixes = Array.from({ length: 23 }, (_, i) => `p${i}`);
    const found = await nullifierTransactions(indexer, prefixes, 0, 1);
    assert.deepEqual(batches, [10, 10, 3]);
    assert.deepEqual(
      found.map((f) => f.nullifier),
      prefixes,
    );
    assert.deepEqual(await nullifierTransactions(indexer, [], 0, 1), []);
  });
});

describe("Tracker", () => {
  it("goes on from where a read was cut off", async () => {
    const heights = [10, 11, 12, 13];
    const tx = (height: number) => ({
      hash: `h${height}`,
      raw: "",
      block: { height },
      transactionResult: { status: "FAILURE", segments: null },
    });
    globalThis.fetch = (async () =>
      Response.json({ data: { contractAction: { transaction: tx(13) } } })) as typeof fetch;
    const asked: number[] = [];
    serve(({ h }, send, close) => {
      asked.push(h);
      const rest = heights.filter((x) => x >= h);
      // The first connection drops after two.
      for (const x of asked.length === 1 ? rest.slice(0, 2) : rest)
        send({ contractActions: { transaction: tx(x) } });
      if (asked.length === 1) setTimeout(close, 10);
    });
    const tracker = new Tracker({ indexer, networkId: "undeployed" } as never, "ab".repeat(32));
    const inside = tracker as unknown as { exchange: object; scan(from: number): Promise<unknown> };
    inside.exchange = { address: "ab".repeat(32), wrapper: "cd".repeat(32) };
    await assert.rejects(inside.scan(10), /closed the subscription/);
    await inside.scan(10);
    assert.deepEqual(asked, [10, 11]);
  });
});
