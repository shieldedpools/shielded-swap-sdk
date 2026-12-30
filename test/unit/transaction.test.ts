// How a call fails, and what it says about whether anything was sent, with a stand-in wallet and
// indexer.
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import type { ConnectedAPI } from "@midnightntwrk/dapp-connector-api";
import * as L from "@midnightntwrk/ledger-v9";

import type { Providers } from "../../src/connector.ts";
import { toHex } from "../../src/hex.ts";
import { send, type Step, SwapError } from "../../src/transaction.ts";

const prover: L.ProvingProvider = {
  check: async () => [],
  prove: async () => new Uint8Array(),
  lookupKey: async () => undefined,
};
const build = async () =>
  L.Transaction.fromParts(
    "undeployed",
    undefined,
    undefined,
    L.Intent.new(new Date(Date.now() + 600_000)),
  );
const sealed = async () =>
  toHex((await (await build()).prove(prover, L.CostModel.initialCostModel())).bind().serialize());
const refusal = (code: string) =>
  Object.assign(new Error(code), { type: "DAppConnectorAPIError", code });

type Calls = { balanced: number; submitted: number };
function providers(wallet: Partial<ConnectedAPI>): { providers: Providers; calls: Calls } {
  const calls = { balanced: 0, submitted: 0 };
  const connected = {
    balanceUnsealedTransaction: async (tx: string) => {
      calls.balanced++;
      return wallet.balanceUnsealedTransaction
        ? wallet.balanceUnsealedTransaction(tx)
        : { tx: await sealed() };
    },
    submitTransaction: async (tx: string) => {
      calls.submitted++;
      return wallet.submitTransaction?.(tx);
    },
  } as unknown as ConnectedAPI;
  const p = {
    connected,
    networkId: "undeployed",
    indexer: { http: "http://indexer.invalid", ws: "ws://indexer.invalid" },
  } as Providers;
  return { providers: p, calls };
}

// The indexer reports the transaction with this status.
const realFetch = globalThis.fetch;
const indexerSays = (status: string | undefined) => {
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        data: {
          t0:
            status === undefined
              ? []
              : [
                  {
                    hash: "aa",
                    raw: "00",
                    block: { height: 1 },
                    transactionResult: { status, segments: [] },
                  },
                ],
        },
      }),
    )) as typeof fetch;
};
afterEach(() => {
  globalThis.fetch = realFetch;
});

const outcome = async (
  promise: Promise<unknown>,
  expected: "failed" | "unknown",
  pattern?: RegExp,
) =>
  assert.rejects(promise, (error) => {
    assert.ok(error instanceof SwapError, String(error));
    assert.equal(error.outcome, expected);
    if (pattern) assert.match(error.message, pattern);
    return true;
  });

describe("sending a transaction", () => {
  it("reports each step, and resolves once it has landed", async () => {
    indexerSays("SUCCESS");
    const { providers: p, calls } = providers({});
    const steps: Step[] = [];
    const landed = await send(p, async () => prover, build, { onStep: (s) => steps.push(s) });
    assert.deepEqual(steps, ["proving", "balancing", "submitting", "submitted"]);
    assert.deepEqual(calls, { balanced: 1, submitted: 1 });
    assert.equal(landed.tx.status, "SUCCESS");
  });

  it("sends nothing when saving the ticket fails", async () => {
    const { providers: p, calls } = providers({});
    let proved = false;
    const watching = async () => ({
      ...prover,
      prove: async () => ((proved = true), new Uint8Array()),
    });
    const failing = async () => {
      throw new Error("disk full");
    };
    await outcome(send(p, watching, build, {}, failing), "failed", /disk full|before it was sent/);
    assert.deepEqual(calls, { balanced: 0, submitted: 0 });
    assert.equal(proved, false);
  });

  it("is failed when stopped before the wallet sees it", async () => {
    const { providers: p, calls } = providers({});
    const stop = new AbortController();
    stop.abort();
    await outcome(
      send(p, async () => prover, build, { signal: stop.signal }),
      "failed",
      /Stopped/,
    );
    assert.deepEqual(calls, { balanced: 0, submitted: 0 });
  });

  it("is failed when the wallet won't balance or send it", async () => {
    const declines = providers({
      balanceUnsealedTransaction: async () => Promise.reject(refusal("Rejected")),
    });
    await outcome(
      send(declines.providers, async () => prover, build),
      "failed",
    );
    assert.equal(declines.calls.submitted, 0);
    const refuses = providers({
      submitTransaction: async () => Promise.reject(refusal("Rejected")),
    });
    await outcome(
      send(refuses.providers, async () => prover, build),
      "failed",
      /refused/,
    );
  });

  it("is unknown when sending broke in a way that doesn't say", async () => {
    const lost = providers({
      submitTransaction: async () => Promise.reject(new Error("socket hang up")),
    });
    await outcome(
      send(lost.providers, async () => prover, build),
      "unknown",
    );
  });

  it("is failed when rejected, unknown when part applied or it never lands", async () => {
    indexerSays("FAILURE");
    await outcome(
      send(providers({}).providers, async () => prover, build),
      "failed",
      /rejected/,
    );
    indexerSays("PARTIAL_SUCCESS");
    await outcome(
      send(providers({}).providers, async () => prover, build),
      "unknown",
      /part/,
    );
    indexerSays(undefined);
    await outcome(
      send(providers({}).providers, async () => prover, build, { timeoutMs: 100 }),
      "unknown",
      /hasn't landed/,
    );
  });

  it("is failed when it can't even be built", async () => {
    const broken = async (): Promise<L.UnprovenTransaction> => {
      throw new Error("shielded-dex: order too small");
    };
    await outcome(
      send(providers({}).providers, async () => prover, broken),
      "failed",
      /order too small/,
    );
  });
});
