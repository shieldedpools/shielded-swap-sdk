// Reading the exchange with the contract's runtime alone (read.ts) against the ledger's way
// (openExchange, listPools, refreshPools): the same pools, colours and checks, over exchanges
// served as an indexer would, including those both must refuse. And what each asks, and when.
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import * as R from "@midnightntwrk/compact-runtime-v1";
import * as L from "@midnightntwrk/ledger-v9";

import { poolId } from "../../src/contract.ts";
import { toHex } from "../../src/hex.ts";
import type { Providers } from "../../src/index.ts";
import { liquidityOf } from "../../src/math.ts";
import { listPools, refreshPools } from "../../src/pools.ts";
import { openExchange } from "../../src/connector.ts";
import { openReader, readPools } from "../../src/read.ts";
import {
  call,
  EMPTY,
  EXCHANGE,
  exchangeContract,
  toUser,
  WRAPPER,
  wrapped,
  wrapperState,
} from "../support/local.ts";

const [TA, TB, TC] = [1, 2, 3].map((n) => new Uint8Array(32).fill(n)) as [
  Uint8Array,
  Uint8Array,
  Uint8Array,
];
const terms = (tokenA: Uint8Array, tokenB: Uint8Array, feeBps: bigint) => ({
  tokenA,
  tokenB,
  sqrtLow: 65_536n,
  sqrtHigh: 262_144n,
  feeBps,
  leastA: 1n,
  leastB: 1n,
  leastShares: 1n,
  leastTipA: 2n,
  leastTipB: 3n,
});

// Three pools: a pair both ways round, and another pair.
const { state: POOLS } = await (async () => {
  let state = EMPTY;
  for (const [t, a, b] of [
    [terms(TA, TB, 30n), 10_000_000n, 40_000_000n],
    [terms(TB, TA, 5n), 3_000_000n, 900_000n],
    [terms(TA, TC, 100n), 7_000_000n, 7_000_000n],
  ] as const) {
    const coins = [wrapped(t.tokenA, a), wrapped(t.tokenB, b)];
    ({ state } = await call(state, "createPool", t, a, b, liquidityOf(t, a, b), ...coins, new Uint8Array(32), toUser));
  }
  return { state };
})();

const OTHER = R.sampleContractAddress();
const changeable = (state: R.ContractState) => {
  const copy = R.ContractState.deserialize(state.serialize());
  copy.maintenanceAuthority = new R.ContractMaintenanceAuthority(
    [R.signatureVerifyingKey(R.sampleSigningKey())],
    1,
  );
  return copy;
};
const hex = (state: R.ContractState) => toHex(state.serialize());

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/**
 * Serves `states` by address as the indexer's contractAction, and the ledger's parameters, and
 * records what's asked, in order, with how many were in flight when each was asked.
 */
function serving(states: Record<string, string | undefined>) {
  const asked: { what: string; inFlight: number }[] = [];
  let inFlight = 0;
  const params = toHex(L.LedgerParameters.initialParameters().serialize());
  globalThis.fetch = (async (_: unknown, init?: RequestInit) => {
    const { query, variables } = JSON.parse(String(init?.body)) as {
      query: string;
      variables: { a?: string };
    };
    const what = query.includes("contractAction") ? `state ${variables.a}` : "parameters";
    inFlight += 1;
    asked.push({ what, inFlight });
    await new Promise((resolve) => setTimeout(resolve, 5));
    inFlight -= 1;
    const state = states[variables.a ?? ""];
    const data = query.includes("contractAction")
      ? { contractAction: state === undefined ? null : { state } }
      : { block: { ledgerParameters: params } };
    return new Response(JSON.stringify({ data }));
  }) as typeof fetch;
  return asked;
}

const providers = {
  indexer: { http: "http://indexer.invalid", ws: "ws://indexer.invalid" },
  networkId: "undeployed",
} as unknown as Providers;

const good = () => ({
  [EXCHANGE]: hex(exchangeContract(POOLS)),
  [WRAPPER]: hex(wrapperState),
  [OTHER]: hex(changeable(wrapperState)),
});

describe("reading the exchange without the ledger", () => {
  it("gives the same pools and colours as the ledger's way, from one read of each state", async () => {
    serving(good());
    const listed = await listPools(providers, EXCHANGE);
    const opened = await openExchange(providers, EXCHANGE);
    const refreshed = await refreshPools(providers, opened);
    const asked = serving(good());
    const { exchange, pools } = await openReader(providers, EXCHANGE);
    assert.equal(listed.length, 3);
    assert.deepEqual(pools, listed);
    assert.deepEqual(pools, refreshed);
    assert.deepEqual(await readPools(providers, exchange), listed);
    assert.deepEqual({ ...exchange }, { address: opened.address, wrapper: opened.wrapper });
    // The exchange's state once for both the check and the pools, then the wrapper's; no parameters.
    assert.deepEqual(
      asked.map((a) => a.what),
      [`state ${EXCHANGE}`, `state ${WRAPPER}`, `state ${EXCHANGE}`],
    );
    // The runtime's raw token types are the ledger's, for every pool's tokens and shares.
    for (const p of pools) {
      assert.equal(p.colours.a, L.rawTokenType(p.terms.tokenA, WRAPPER));
      assert.equal(p.colours.b, L.rawTokenType(p.terms.tokenB, WRAPPER));
      assert.equal(p.colours.shares, L.rawTokenType(poolId(p.terms), EXCHANGE));
      assert.equal(R.rawTokenType(p.terms.tokenA, WRAPPER), L.rawTokenType(p.terms.tokenA, WRAPPER));
    }
  });

  it("asks for the wrapper's state beside the exchange's when it's given as a hint", async () => {
    const asked = serving(good());
    const { pools } = await openReader(providers, EXCHANGE, { wrapper: WRAPPER.toUpperCase() });
    assert.equal(pools.length, 3);
    assert.deepEqual(
      asked.map((a) => a.what),
      [`state ${WRAPPER}`, `state ${EXCHANGE}`],
    );
    assert.equal(asked[1]!.inFlight, 2, "the two states weren't asked for at once");
  });

  it("ignores a hint that isn't the exchange's wrapper, even one that's changeable or missing", async () => {
    for (const hint of [OTHER, "ee".repeat(32), "not hex"]) {
      const asked = serving(good());
      const { exchange, pools } = await openReader(providers, EXCHANGE, { wrapper: hint });
      assert.equal(exchange.wrapper, WRAPPER);
      assert.equal(pools.length, 3);
      assert.ok(asked.some((a) => a.what === `state ${WRAPPER}`), hint);
      serving(good());
      const opened = await openExchange(providers, EXCHANGE, { wrapper: hint });
      assert.equal(opened.wrapper, WRAPPER);
    }
  });

  it("refuses whatever openExchange refuses, with the same message", async () => {
    const wrongKey = exchangeContract(POOLS);
    const circuit = String(wrongKey.operations()[0]);
    const op = wrongKey.operation(circuit)!;
    op.verifierKey = new Uint8Array(op.verifierKey).map((b, i) => (i === 40 ? b ^ 1 : b));
    wrongKey.setOperation(circuit, op);
    const cases: [string, Record<string, string | undefined>, string | undefined][] = [
      ["a changed circuit", { ...good(), [EXCHANGE]: hex(wrongKey) }, undefined],
      ["the wrapper as exchange", { ...good(), [EXCHANGE]: hex(wrapperState) }, undefined],
      ["a changeable exchange", { ...good(), [EXCHANGE]: hex(changeable(exchangeContract(POOLS))) }, undefined],
      ["a changeable wrapper", { ...good(), [WRAPPER]: hex(changeable(wrapperState)) }, undefined],
      ["a changeable wrapper, hinted", { ...good(), [WRAPPER]: hex(changeable(wrapperState)) }, WRAPPER],
      ["a changeable wrapper, hinted elsewhere", { ...good(), [WRAPPER]: hex(changeable(wrapperState)) }, OTHER],
      ["no exchange", { ...good(), [EXCHANGE]: undefined }, undefined],
      ["no wrapper", { ...good(), [WRAPPER]: undefined }, WRAPPER],
    ];
    for (const [name, states, hint] of cases) {
      serving(states);
      const options = hint === undefined ? {} : { wrapper: hint };
      const ledger = await openExchange(providers, EXCHANGE, options).then(
        () => "opened",
        (e: Error) => e.message,
      );
      serving(states);
      const runtime = await openReader(providers, EXCHANGE, options).then(
        () => "opened",
        (e: Error) => e.message,
      );
      assert.notEqual(ledger, "opened", name);
      assert.equal(runtime, ledger, name);
    }
    serving(good());
    await assert.rejects(openReader(providers, "12"), /64 hex characters/);
  });

  it("opens for sending with the wrapper's state and the parameters asked at once", async () => {
    const asked = serving(good());
    await openExchange(providers, EXCHANGE);
    assert.equal(asked[0]!.what, `state ${EXCHANGE}`);
    assert.deepEqual(
      asked.slice(1).map((a) => a.what).sort(),
      ["parameters", `state ${WRAPPER}`],
    );
    assert.equal(asked[2]!.inFlight, 2);
    const hinted = serving(good());
    await openExchange(providers, EXCHANGE, { wrapper: WRAPPER });
    assert.deepEqual(
      hinted.map((a) => a.what),
      [`state ${WRAPPER}`, `state ${EXCHANGE}`, "parameters"],
    );
    assert.equal(hinted[1]!.inFlight, 2);
  });

  it("asks nothing for the parameters when the exchange is refused", async () => {
    const asked = serving({ ...good(), [EXCHANGE]: hex(changeable(exchangeContract(POOLS))) });
    await assert.rejects(openExchange(providers, EXCHANGE));
    assert.deepEqual(asked.map((a) => a.what), [`state ${EXCHANGE}`]);
  });
});
