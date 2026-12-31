// Subscriptions over a connection that goes silent, and nullifiers asked for a few at a time.
// Reading the exchange's calls is tested in contractCalls.test.ts.
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import { nullifierTransactions, subscribe } from "../../src/indexer.ts";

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
