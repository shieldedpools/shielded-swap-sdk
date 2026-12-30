// The decoder of published entries, held to the compiled contract and to the transcripts its calls
// make.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";

import * as R from "@midnightntwrk/compact-runtime-v1";
import * as L from "@midnightntwrk/ledger-v9";

import {
  assemble,
  leastBytesWritten,
  type Module,
  RESTING_HEADROOM,
  runCircuit,
  toLedgerState,
} from "../../src/assemble.ts";
import {
  cancelHash,
  entryId,
  exchangeModule,
  type Order,
  originOf,
  poolId,
  wrapperModule,
} from "../../src/contract.ts";
import { fromHex, toHex } from "../../src/hex.ts";
import { liquidityOf, type OrderEntry, placed, settleEntry, type Terms } from "../../src/math.ts";
import {
  checkedRest,
  entriesPublished,
  FIELD,
  type PublicCall,
  type PublishedRest,
  restsIn,
  settlesOfCalls,
  tipsPaid,
} from "../../src/published.ts";
import { BUILDS } from "../../testkit/deploy.ts";
import {
  call,
  EMPTY,
  EXCHANGE,
  KEY,
  ledgerOf,
  slots,
  TIPS_TO,
  toUser,
  UNUSED_LEG,
  WRAPPER,
  wrapped,
  wrapperState,
} from "../support/local.ts";

// Uint bounds pass 2^53, so they're read from the source text.
type Info = {
  ledger: {
    name: string;
    index: number;
    type?: { elements?: { name: string; type: { "type-name": string } }[] };
  }[];
};
const parse = JSON.parse as (
  text: string,
  reviver: (k: string, v: unknown, c: { source?: string }) => unknown,
) => unknown;
const info = parse(
  fs.readFileSync(path.join(BUILDS.exchange, "compiler/contract-info.json"), "utf8"),
  (_, v, c) => (typeof v === "number" && !Number.isSafeInteger(v) ? BigInt(c.source!) : v),
) as Info;
const field = (name: string) => info.ledger.find((f) => f.name === name)!;

describe("the decoder follows the compiled contract", () => {
  it("numbers the ledger's fields as the build does", () => {
    for (const [name, index] of Object.entries(FIELD)) assert.equal(field(name).index, index, name);
    assert.equal(field("pools").index, 1);
  });

  it("decodes entries with the fields the build declares, in order", () => {
    const names = (set: string) =>
      field(set).type!.elements!.map((e) => `${e.name}:${e.type["type-name"]}`);
    assert.deepEqual(names("publishedOrders"), [
      "sells:Bytes",
      "buys:Bytes",
      "amountIn:Uint",
      "tip:Uint",
      "leastOut:Uint",
      "waits:Boolean",
      "to:Struct",
      "cancelHash:Field",
    ]);
    assert.deepEqual(names("publishedDeposits"), [
      "amountA:Uint",
      "amountB:Uint",
      "tipA:Uint",
      "tipB:Uint",
      "leastShares:Uint",
      "to:Struct",
      "salt:Field",
    ]);
    assert.deepEqual(names("publishedWithdrawals"), [
      "shares:Uint",
      "tipA:Uint",
      "tipB:Uint",
      "to:Struct",
      "salt:Field",
    ]);
    assert.deepEqual(names("publishedRests"), [
      "id:Field",
      "left:Uint",
      "tip:Uint",
      "origin:Field",
    ]);
  });

  it("ships the exchange it was built from", () => {
    const repo = path.resolve(
      import.meta.dirname,
      "../..",
      process.env.SWAP_CONTRACT_DIR ?? "node_modules/@shieldedpools/swap",
    );
    const root = path.join(repo, "contract/managed/shielded-dex");
    for (const file of ["compiler/contract-info.json", "contract/index.js"]) {
      assert.ok(
        fs
          .readFileSync(path.join(root, file))
          .equals(fs.readFileSync(path.join(BUILDS.exchange, file))),
        `${file}: run npm run contract`,
      );
    }
  });
});

// ---- Entries read back from placeOrders, from the transcripts the circuit makes, and from those
// the SDK assembles them into, as they land.

const base: Terms = {
  tokenA: new Uint8Array(32).fill(1),
  tokenB: new Uint8Array(32).fill(2),
  sqrtLow: 65_536n,
  sqrtHigh: 262_144n,
  feeBps: 30n,
  leastA: 1n,
  leastB: 1n,
  leastShares: 1n,
  leastTipA: 2n,
  leastTipB: 2n,
};
let n = 0;
// An order selling base's tokenA for its tokenB, which every pool below but the third trades.
const order = (amountIn: bigint): Order => ({
  sells: base.tokenA,
  buys: base.tokenB,
  amountIn,
  tip: 2n + (amountIn % 7n),
  leastOut: 1n,
  waits: false,
  to: KEY,
  cancelHash: cancelHash(new Uint8Array(32).fill(++n)),
});
type Leg = { pool: Uint8Array; order: Order };
const cost = (legs: Leg[]) =>
  legs.reduce((sum, leg) => sum + leg.order.amountIn + leg.order.tip, 0n);

// Two pools of the same pair, one each way round, and a third of another token.
async function threePools() {
  let state = EMPTY;
  const ids: Uint8Array[] = [];
  const termsOf = [
    base,
    { ...base, tokenA: base.tokenB, tokenB: base.tokenA, feeBps: 5n },
    { ...base, tokenB: new Uint8Array(32).fill(3) },
  ];
  for (const t of termsOf) {
    const [a, b] = [10_000_000n, 40_000_000n];
    const coins = [wrapped(t.tokenA, a), wrapped(t.tokenB, b)];
    const s = liquidityOf(t, a, b);
    ({ state } = await call(state, "createPool", t, a, b, s, ...coins, new Uint8Array(32), toUser));
    ids.push(poolId(t));
  }
  return { state, ids };
}

const place = (state: R.ChargedState, legs: Leg[], token = base.tokenA) =>
  call(state, "placeOrders", legs, wrapped(token, cost(legs)));
const read = (calls: PublicCall[]) =>
  entriesPublished(calls, EXCHANGE).map((p) => {
    assert.equal(p.kind, "order");
    return { pool: p.pool, order: p.kind === "order" ? p.order : undefined };
  });
const expected = (legs: Leg[]) =>
  legs.filter((l) => l.order.amountIn > 0n).map((l) => ({ pool: toHex(l.pool), order: l.order }));

// What the SDK sends for a run: its calls' transcripts as assemble splits them and declares gas.
async function assembled(state: R.ChargedState, legs: Leg[]) {
  const holder = new R.ContractState();
  holder.data = state;
  const states = new Map([
    [EXCHANGE, toLedgerState(holder)],
    [WRAPPER, toLedgerState(wrapperState)],
  ]);
  const modules = new Map<string, Module>([
    [EXCHANGE, exchangeModule as unknown as Module],
    [WRAPPER, wrapperModule as unknown as Module],
  ]);
  const run = await runCircuit(
    modules,
    async (address) => states.get(address)!,
    EXCHANGE,
    toHex(new Uint8Array(32).fill(7)),
    "placeOrders",
    [legs, wrapped(base.tokenA, cost(legs))],
  );
  const tx = assemble(
    run,
    {
      network: "undeployed",
      params: L.LedgerParameters.initialParameters(),
      ttl: new Date(Date.now() + 600_000),
    },
    () => new L.ContractOperation(),
  );
  const calls: PublicCall[] = [];
  for (const intent of tx.intents?.values() ?? []) {
    for (const action of intent.actions) {
      if (!(action instanceof L.ContractCall)) continue;
      const transcripts = [action.guaranteedTranscript, action.fallibleTranscript];
      calls.push({
        address: action.address,
        entryPoint: String(action.entryPoint),
        transcripts: transcripts.filter((t) => t !== undefined),
      });
    }
  }
  return calls;
}

describe("the orders of a placeOrders call", () => {
  it("are each read with its own pool, in order, skipping unused legs", async () => {
    const { state, ids } = await threePools();
    const [p0, p1] = [ids[0]!, ids[1]!];
    const cases: Leg[][] = [
      [{ pool: p0, order: order(1_000n) }, UNUSED_LEG, UNUSED_LEG],
      [{ pool: p0, order: order(1_000n) }, { pool: p1, order: order(2_000n) }, UNUSED_LEG],
      // Leg 2 unused and leg 3 used.
      [{ pool: p1, order: order(1_000n) }, UNUSED_LEG, { pool: p0, order: order(3_000n) }],
      // One pool twice, between another.
      [
        { pool: p0, order: order(1_000n) },
        { pool: p1, order: order(2_000n) },
        { pool: p0, order: order(3_000n) },
      ],
    ];
    for (const legs of cases) {
      const done = await place(state, legs);
      assert.deepEqual(read(done.calls), expected(legs));
      // And as assembled to be sent, which is what lands.
      assert.deepEqual(read(await assembled(state, legs)), expected(legs));
      // Each is in its own pool's queue, as placed.
      for (const { pool, order: o } of expected(legs))
        assert.ok(
          ledgerOf(done.state)
            .queues.lookup(fromHex(pool))
            .member(entryId(o, o.amountIn, o.tip, 0n)),
        );
    }
  });

  it("declares more bytes written for each order placed", async () => {
    const { state, ids } = await threePools();
    const leg = (pool: Uint8Array, amount: bigint) => ({
      pool,
      order: order(amount),
    });
    const [p0, p1] = [ids[0]!, ids[1]!];
    const cases: [Leg[], bigint][] = [
      [[leg(p0, 1_000n), UNUSED_LEG, UNUSED_LEG], 4_096n],
      [[leg(p0, 1_000n), UNUSED_LEG, leg(p1, 1_000n)], 5_120n],
      [[leg(p0, 1_000n), leg(p1, 1_000n), leg(p0, 2_000n)], 5_632n],
    ];
    for (const [legs, least] of cases) {
      const calls = await assembled(state, legs);
      const exchange = calls.find((c) => c.entryPoint === "placeOrders")!;
      for (const t of exchange.transcripts) assert.equal(t.gas.bytesWritten, least);
      const wrapper = calls.filter((c) => c.address === WRAPPER);
      for (const c of wrapper)
        for (const t of c.transcripts) assert.ok(t.gas.bytesWritten <= 4_096n, c.entryPoint);
    }
  });

  it("declares room for the resting set to grow in calls that write it", () => {
    assert.equal(RESTING_HEADROOM, 1_108n);
    for (const circuit of ["settle", "settleDeposit", "settleWithdrawal", "requeue"]) {
      assert.equal(leastBytesWritten(circuit, [], 2_000n), 4_096n, circuit);
      assert.equal(leastBytesWritten(circuit, [], 3_500n), 4_608n, circuit);
      assert.equal(leastBytesWritten(circuit, [], 9_000n), 10_108n, circuit);
    }
    // Others keep a fixed least, below which nothing is declared.
    assert.equal(leastBytesWritten("createPool", [], 9_000n), 8_192n);
    for (const circuit of ["collect", "cancelOrder", "deposit", "withdraw"])
      assert.equal(leastBytesWritten(circuit, [], 3_500n), 4_096n, circuit);
  });

  it("never reads an order as another pool's", async () => {
    const { state, ids } = await threePools();
    const [p0, p1] = [ids[0]!, ids[1]!];
    const legs = [
      { pool: p0, order: order(1_000n) },
      { pool: p1, order: order(2_000n) },
      UNUSED_LEG,
    ];
    const { calls } = await place(state, legs);
    const exchange = calls.find((c) => c.entryPoint === "placeOrders")!;
    const program = exchange.transcripts[0]!.program;
    const with_ = (ops: typeof program): PublicCall[] => [
      ...calls.filter((c) => c !== exchange),
      { ...exchange, transcripts: [{ ...exchange.transcripts[0]!, program: ops }] },
    ];
    // Where the pools are tested, as cells.
    const at = program.flatMap((op, i) =>
      typeof op === "object" &&
      "push" in op &&
      op.push.value.tag === "cell" &&
      program[i + 1] === "member" &&
      toHex(op.push.value.content.value[0] ?? new Uint8Array()) === toHex(p0)
        ? [i]
        : [],
    );
    assert.ok(at.length > 0);
    // The first leg's pool test swapped for the other pool's: its insert disagrees, so it's dropped.
    const swapped = program.map((op, i) =>
      i === at[0] && typeof op === "object" && "push" in op && op.push.value.tag === "cell"
        ? {
            push: {
              ...op.push,
              value: { ...op.push.value, content: { ...op.push.value.content, value: [p1] } },
            },
          }
        : op,
    ) as typeof program;
    assert.deepEqual(read(with_(swapped)), expected(legs).slice(1));
    // Cut off before the second leg's insert: only the first is read.
    const lastPool = program.findLastIndex(
      (op, i) =>
        typeof op === "object" &&
        "push" in op &&
        op.push.value.tag === "cell" &&
        program[i + 1] === "member" &&
        toHex(op.push.value.content.value[0] ?? new Uint8Array()) === toHex(p1),
    );
    const published = program.findIndex(
      (op, i) =>
        i > lastPool &&
        program[i + 1] === "member" &&
        typeof op === "object" &&
        "push" in op &&
        op.push.value.tag === "cell" &&
        op.push.value.content.value.length === 8,
    );
    assert.ok(lastPool > 0 && published > lastPool);
    assert.deepEqual(read(with_(program.slice(0, published + 2))), expected(legs).slice(0, 1));
    // A call of another name, or at another address, publishes nothing.
    assert.deepEqual(read(calls.map((c) => ({ ...c, entryPoint: "placeOrder" }))), []);
    assert.deepEqual(entriesPublished(calls, WRAPPER), []);
  });
});

// ---- What a settlement says it left resting, read back from its transcript.

describe("the rests of a settle call", () => {
  // Orders selling base's tokenA in its pool, at 10,000,000 A to 40,000,000 B: one that fills
  // whole, one that fills in part, one that asks too much to fill at all, and one that doesn't
  // wait for its price.
  const kinds = () => ({
    whole: { ...order(1_000n), waits: true },
    part: { ...order(3_000_000n), leastOut: (3_000_000n * 37n) / 10n, waits: true, tip: 50n },
    none: { ...order(5_000n), leastOut: 500_000n, waits: true, tip: 9n },
    refund: { ...order(5_000n), leastOut: 500_000n },
  });
  const settleAll = async (entries: OrderEntry<Order>[]) => {
    const { state: created, ids } = await threePools();
    const pool = ids[0]!;
    let state = created;
    for (const e of entries.filter((e) => e.origin === 0n))
      ({ state } = await place(state, [{ pool, order: e.order }, UNUSED_LEG, UNUSED_LEG]));
    return { state, pool };
  };
  const held = (state: R.ChargedState, pool: Uint8Array) => {
    const m = ledgerOf(state).markets.lookup(pool);
    return { a: m.reserveA, b: m.reserveB, shares: m.shares };
  };
  const turnsOf = (state: R.ChargedState, pool: Uint8Array, entries: OrderEntry<Order>[]) => {
    let now = held(state, pool);
    return entries.map((e) => {
      const turn = settleEntry(base, now, e);
      now = turn.held;
      return turn;
    });
  };
  const restOf = (calls: PublicCall[]) => {
    const settle = calls.find((c) => c.entryPoint === "settle")!;
    return { settle, rests: restsIn(settle.transcripts[0]!) };
  };

  it("are read in slot order, each held to the id the settlement put in the resting set", async () => {
    const o = kinds();
    const entries = [o.whole, o.part, o.none, o.refund].map(placed);
    const { state, pool } = await settleAll(entries);
    const first = ledgerOf(state).markets.lookup(pool).next;
    const turns = turnsOf(state, pool, entries.slice(0, 3));
    assert.equal(turns[0]!.rests, undefined);
    assert.ok(turns[1]!.rests && turns[1]!.slot.part > 0n);
    assert.ok(turns[2]!.rests && turns[2]!.slot.part === 0n);
    const run = await call(state, "settle", pool, slots(...turns.map((t) => t.slot)), 1n, TIPS_TO);
    const { settle, rests } = restOf(run.calls);
    const want = [1, 2].map((i) => {
      const rest = turns[i]!.rests!;
      const origin = originOf(pool, first + BigInt(i));
      return {
        id: entryId(entries[i]!.order, entries[i]!.left, entries[i]!.tip, 0n),
        left: rest.left,
        tip: rest.tip,
        origin,
        inserted: entryId(entries[i]!.order, rest.left, rest.tip, origin),
      };
    });
    assert.deepEqual(rests, want);
    for (const [i, rest] of rests.entries()) {
      const entry = entries[i + 1]!;
      const next = checkedRest(entry, rest, pool, first + BigInt(i + 1));
      assert.deepEqual(next, {
        order: entry.order,
        left: rest.left,
        tip: rest.tip,
        origin: rest.origin,
      });
      assert.ok(ledgerOf(run.state).resting.member(rest.inserted));
    }
    // The settlement's pool, its turns by entry id, and its rests.
    const [read] = settlesOfCalls(run.calls, EXCHANGE);
    assert.equal(read!.pool, toHex(pool));
    assert.deepEqual(
      [...read!.turns.entries()].sort((p, q) => (p[1] < q[1] ? -1 : 1)),
      entries.slice(0, 3).map((e, i) => [entryId(e.order, e.left, e.tip, 0n), first + BigInt(i)]),
    );
    assert.deepEqual(read!.rests, want);
    // What it tipped, all in tokenA to the settler's address.
    const tipped = turns.reduce((sum, t) => sum + t.tipped, 0n);
    assert.deepEqual(tipsPaid(settle.transcripts[0]!), [
      { token: toHex(base.tokenA), to: toHex(TIPS_TO.bytes), value: tipped },
    ]);
    // A settle call of another exchange says nothing.
    assert.deepEqual(settlesOfCalls(run.calls, WRAPPER), []);
  });

  it("give back the same entry after a later turn that fills nothing", async () => {
    const o = kinds();
    const entry = placed(o.none);
    const { state: placedState, pool } = await settleAll([entry]);
    const [turn] = turnsOf(placedState, pool, [entry]);
    let { state } = await call(placedState, "settle", pool, slots(turn!.slot), 1n, TIPS_TO);
    const next = ledgerOf(state).markets.lookup(pool).next;
    const rest = {
      order: entry.order,
      left: turn!.rests!.left,
      tip: turn!.rests!.tip,
      origin: originOf(pool, next - 1n),
    };
    ({ state } = await call(state, "requeue", pool, rest.order, rest.left, rest.tip, rest.origin));
    const [again] = turnsOf(state, pool, [rest]);
    const run = await call(state, "settle", pool, slots(again!.slot), 2n, TIPS_TO);
    const id = entryId(rest.order, rest.left, rest.tip, rest.origin);
    const { rests } = restOf(run.calls);
    assert.deepEqual(rests, [
      { id, left: rest.left, tip: rest.tip, origin: rest.origin, inserted: id },
    ]);
    assert.deepEqual(checkedRest(rest, rests[0]!, pool, next), rest);
    // Nothing tipped.
    assert.deepEqual(tipsPaid(restOf(run.calls).settle.transcripts[0]!), []);
  });

  it("are refused when they don't fit the entry, its turn or the insert", async () => {
    const o = kinds();
    const entry = placed(o.part);
    const { state, pool } = await settleAll([entry]);
    const turn = ledgerOf(state).markets.lookup(pool).next;
    const [settled] = turnsOf(state, pool, [entry]);
    const run = await call(state, "settle", pool, slots(settled!.slot), 1n, TIPS_TO);
    const { settle, rests } = restOf(run.calls);
    const rest = rests[0]!;
    assert.ok(checkedRest(entry, rest, pool, turn));
    const wrong = (changes: Partial<PublishedRest>, e: OrderEntry<Order> = entry, at = turn) =>
      assert.equal(
        checkedRest(e, { ...rest, ...changes }, pool, at),
        undefined,
        JSON.stringify(Object.keys(changes)),
      );
    wrong({ left: rest.left + 1n });
    wrong({ left: rest.left - 1n });
    wrong({ tip: rest.tip + 1n });
    wrong({ origin: rest.origin + 1n });
    wrong({ id: rest.id + 1n });
    wrong({ inserted: rest.inserted + 1n });
    wrong({ left: entry.left + 1n });
    wrong({ left: 0n });
    wrong({ tip: entry.tip + 1n });
    // At another turn, of another pool, or of another entry.
    wrong({}, entry, turn + 1n);
    assert.equal(
      checkedRest(entry, rest, fromHex(toHex(poolId({ ...base, feeBps: 1n }))), turn),
      undefined,
    );
    wrong({}, { ...entry, tip: entry.tip - 1n });
    wrong({}, { ...entry, order: { ...entry.order, waits: false } });
    // An entry with an origin can't keep it while changing.
    const later = { ...entry, origin: rest.origin };
    const kept = (changes: Partial<OrderEntry<Order>>) => {
      const e = { ...later, ...changes };
      const id = entryId(e.order, e.left, e.tip, e.origin);
      return checkedRest(
        later,
        {
          id: entryId(later.order, later.left, later.tip, later.origin),
          left: e.left,
          tip: e.tip,
          origin: e.origin,
          inserted: id,
        },
        pool,
        turn + 5n,
      );
    };
    assert.deepEqual(kept({}), later);
    assert.equal(kept({ left: later.left - 1n }), undefined);
    assert.equal(kept({ tip: later.tip - 1n }), undefined);
    // A transcript whose Rest isn't followed by an insert into the resting set gives none.
    const program = settle.transcripts[0]!.program;
    const at = program.findIndex(
      (op) =>
        typeof op === "object" &&
        "idx" in op &&
        op.idx.pushPath &&
        !op.idx.cached &&
        op.idx.path.length === 1 &&
        op.idx.path[0]!.tag === "value" &&
        toHex(op.idx.path[0]!.value.value[0] ?? new Uint8Array()) ===
          toHex(new Uint8Array([FIELD.resting])),
    );
    assert.ok(at > 0);
    const cut = {
      ...settle.transcripts[0]!,
      program: [...program.slice(0, at), ...program.slice(at + 4)],
    };
    assert.deepEqual(restsIn(cut), []);
    // Nor one whose insert isn't of one field.
    const bent = {
      ...settle.transcripts[0]!,
      program: program.map((op, i) =>
        i === at + 2
          ? {
              push: {
                storage: true,
                value: { tag: "cell", content: { value: [], alignment: [] } },
              },
            }
          : op,
      ) as typeof program,
    };
    assert.deepEqual(restsIn(bent), []);
  });
});
