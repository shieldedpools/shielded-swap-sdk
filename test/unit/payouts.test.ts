// Where a ticket's order stands, and the coins it was paid, from the contract run in-process: an
// order that rests can be queued again in any pool of its tokens, so it may fill in part over
// several turns in several pools, rest unfilled between them, be refunded from resting, or be paid
// more than once when someone places a copy. All of it is read from published data alone.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type * as R from "@midnightntwrk/compact-runtime-v1";
import * as L from "@midnightntwrk/ledger-v9";

import { entryId, type Order, originOf, poolId } from "../../src/contract.ts";
import { randomBytes, toHex } from "../../src/hex.ts";
import {
  liquidityOf,
  type OrderEntry,
  placed,
  rangeBetween,
  settleEntry,
  type Terms,
  type Turn,
} from "../../src/math.ts";
import { entryStatus, followOrder, readyOf } from "../../src/payouts.ts";
import type { Settlement } from "../../src/published.ts";
import { newTicket, parseTicket, type Ticket } from "../../src/tickets.ts";
import {
  call,
  EMPTY,
  EXCHANGE,
  ledgerOf,
  legs,
  settlementsOf,
  slots,
  TIPS_TO,
  toUser,
  WRAPPER,
  wrapped,
} from "../support/local.ts";

const [A, B] = [new Uint8Array(32).fill(1), new Uint8Array(32).fill(2)];
// P pays about 3.99 B an A, and Q, which holds them the other way round, about 4.46.
const P: Terms = {
  tokenA: A,
  tokenB: B,
  ...rangeBetween({ num: 1n, den: 1n }, { num: 16n, den: 1n }),
  feeBps: 30n,
  leastA: 100n,
  leastB: 100n,
  leastShares: 1n,
  leastTipA: 5n,
  leastTipB: 5n,
};
const Q: Terms = {
  ...P,
  tokenA: B,
  tokenB: A,
  ...rangeBetween({ num: 1n, den: 16n }, { num: 1n, den: 1n }),
  leastTipA: 8n,
  leastTipB: 3n,
};
const exchange = { address: EXCHANGE, wrapper: WRAPPER };
const [idP, idQ] = [poolId(P), poolId(Q)];
const termsOf = (pool: Uint8Array) => (pool === idP ? P : Q);
const colour = (token: Uint8Array) => L.rawTokenType(token, WRAPPER);

async function twoPools() {
  let state = EMPTY;
  for (const [t, a, b] of [
    [P, 10_000_000n, 40_000_000n],
    [Q, 50_000_000n, 10_000_000n],
  ] as const) {
    const coins = [wrapped(t.tokenA, a), wrapped(t.tokenB, b)];
    const s = liquidityOf(t, a, b);
    ({ state } = await call(state, "createPool", t, a, b, s, ...coins, new Uint8Array(32), toUser));
  }
  return state;
}

// A chain in-process, with what a tracker would have read of it.
class Chain {
  state: R.ChargedState;
  readonly settlements: Settlement[] = [];
  readonly outputs = new Map<string, Set<string>>();
  private nonce = 1n;

  constructor(state: R.ChargedState) {
    this.state = state;
  }

  async run(circuit: Parameters<typeof call>[1], ...args: unknown[]) {
    const done = await call(this.state, circuit, ...args);
    const { settlements, outputs } = settlementsOf(done);
    for (const s of settlements) {
      this.settlements.push(s);
      this.outputs.set(s.hash, outputs);
    }
    this.state = done.state;
    return done;
  }

  place(order: Order, pool: Uint8Array) {
    return this.run(
      "placeOrders",
      legs({ pool, order }),
      wrapped(order.sells, order.amountIn + order.tip),
    );
  }

  /**
   * Settles the head of a pool's queue, which must be this entry, as settleEntry says, and returns
   * its turn and what it left resting.
   */
  async settle(pool: Uint8Array, entry: OrderEntry<Order>) {
    const m = ledgerOf(this.state).markets.lookup(pool);
    const held = { a: m.reserveA, b: m.reserveB, shares: m.shares };
    const turn: Turn<Order> = settleEntry(termsOf(pool), held, entry);
    await this.run("settle", pool, slots(turn.slot), this.nonce++, TIPS_TO);
    const rest = turn.rests && {
      order: entry.order,
      left: turn.rests.left,
      tip: turn.rests.tip,
      origin: turn.rests.renamed ? originOf(pool, m.next) : entry.origin,
    };
    return { turn, rest };
  }

  requeue(pool: Uint8Array, e: OrderEntry<Order>) {
    return this.run("requeue", pool, e.order, e.left, e.tip, e.origin);
  }

  cancel(pool: Uint8Array, e: OrderEntry<Order>, secret: string) {
    const bytes = Buffer.from(secret, "hex");
    return this.run("cancelOrder", pool, e.order, e.left, e.tip, e.origin, bytes, this.nonce++);
  }

  status(ticket: Ticket, settlements = this.settlements) {
    return entryStatus(ticket, ledgerOf(this.state), exchange, settlements, (tx) =>
      this.outputs.get((tx as { hash: string }).hash)!,
    );
  }
}

const ticketFor = (
  amountIn: bigint,
  leastOut: bigint,
  { tip = 50n, waits = true, sells = A, buys = B } = {},
) => {
  const where = { network: "undeployed", exchange: EXCHANGE, pool: toHex(idP), height: 0 };
  const fields = { sells: toHex(sells), buys: toHex(buys), amountIn, tip, leastOut, waits };
  const { ticket, entry } = newTicket(where, "order", fields, () => randomBytes());
  if (entry.kind !== "order") throw new Error("unreachable");
  return { ticket, order: entry.order };
};
const idOfEntry = (e: OrderEntry<Order>) =>
  entryId(e.order, e.left, e.tip, e.origin).toString(16).padStart(64, "0");
const values = (coins: { value: bigint }[]) => coins.map((c) => c.value);

describe("a ticket's status, wherever its order went", () => {
  it("follows an order filled in part over turns in two pools, then cancelled", async () => {
    const chain = new Chain(await twoPools());
    // More than P pays, less than Q does for a little.
    const { ticket, order } = ticketFor(3_000_000n, (3_000_000n * 42n) / 10n);
    await chain.place(order, idP);
    let status = chain.status(ticket);
    assert.deepEqual([status.state, status.pool, status.place], ["queued", toHex(idP), 0]);
    assert.deepEqual(status.entries, [
      {
        id: ticket.id,
        left: order.amountIn,
        tip: 50n,
        origin: 0n,
        state: "queued",
        pool: toHex(idP),
        place: 0,
      },
    ]);

    // Unfilled in P: it tips P's least, and rests under a new origin.
    const first = await chain.settle(idP, placed(order));
    assert.equal(first.turn.slot.part, 0n);
    status = chain.status(ticket);
    assert.deepEqual([status.state, status.pool, status.coins.length], ["waiting", toHex(idP), 0]);
    assert.deepEqual(status.entries, [
      {
        id: idOfEntry(first.rest!),
        left: order.amountIn,
        tip: 45n,
        origin: first.rest!.origin,
        state: "resting",
      },
    ]);
    assert.deepEqual(status.progress, {
      sold: 0n,
      received: 0n,
      left: order.amountIn,
      refunded: 0n,
      tipped: 5n,
      tipLeft: 45n,
      turns: 1,
    });

    // Into Q, which fills part of it, paying a coin.
    await chain.requeue(idQ, first.rest!);
    status = chain.status(ticket);
    assert.deepEqual(
      [status.state, status.pool, status.entries![0]!.state],
      ["queued", toHex(idQ), "queued"],
    );
    const second = await chain.settle(idQ, first.rest!);
    const sold = second.turn.slot.part;
    assert.ok(sold > 0n && sold < order.amountIn, `${sold}`);
    status = chain.status(ticket);
    assert.equal(status.state, "waiting");
    assert.deepEqual(values(status.coins), [second.turn.slot.amountOut]);
    assert.equal(status.coins[0]!.colour, colour(B));
    assert.deepEqual(
      [status.progress!.sold, status.progress!.received, status.progress!.left],
      [sold, second.turn.slot.amountOut, order.amountIn - sold],
    );
    assert.equal(status.progress!.tipped + status.progress!.tipLeft, order.tip);
    // Its coin collected, it still waits, as more can come.
    for (const c of status.coins) c.collected = true;
    readyOf(status);
    assert.deepEqual([status.state, status.ready], ["waiting", []]);

    // Into Q again, where it now fills nothing: the same entry rests, and nothing's tipped.
    await chain.requeue(idQ, second.rest!);
    const third = await chain.settle(idQ, second.rest!);
    assert.equal(third.turn.slot.part, 0n);
    assert.equal(third.turn.tipped, 0n);
    assert.deepEqual(third.rest, second.rest);
    status = chain.status(ticket);
    assert.equal(status.state, "waiting");
    assert.equal(status.progress!.turns, 3);
    assert.equal(status.entries![0]!.id, idOfEntry(second.rest!));

    // Someone sells B into Q, so that it pays more for A, and it fills again.
    const { order: push } = ticketFor(5_000_000n, 1n, { waits: false, sells: B, buys: A, tip: 8n });
    await chain.place(push, idQ);
    await chain.settle(idQ, placed(push));
    await chain.requeue(idQ, third.rest!);
    const fourth = await chain.settle(idQ, third.rest!);
    assert.ok(fourth.turn.slot.part > 0n, "fills again");
    status = chain.status(ticket);
    const paid = [second.turn.slot.amountOut, fourth.turn.slot.amountOut];
    assert.deepEqual(values(status.coins), paid);
    assert.ok(fourth.rest, "still rests in part");

    // Cancelled while it rests: what's left and its tip come back in one coin.
    await chain.cancel(idP, fourth.rest, ticket.secret!);
    status = chain.status(ticket);
    assert.deepEqual(
      [status.state, status.pool, status.cancelled],
      ["cancelled", toHex(idP), false],
    );
    assert.deepEqual(values(status.coins), [...paid, fourth.rest.left + fourth.rest.tip]);
    assert.equal(status.coins.at(-1)!.colour, colour(A));
    assert.deepEqual(status.entries, []);
    const p = status.progress!;
    assert.equal(p.sold + fourth.rest.left, order.amountIn);
    assert.equal(p.tipped + fourth.rest.tip, order.tip);
    assert.equal(p.refunded, fourth.rest.left + fourth.rest.tip);

    // After a restart, the ticket alone finds all of it again.
    const again = chain.status(parseTicket(JSON.stringify(ticket)));
    assert.deepEqual(
      again.coins.map((c) => c.nonce),
      status.coins.map((c) => c.nonce),
    );
    assert.equal(again.state, "cancelled");
    // It's collected once every coin is, and not before.
    again.coins[0]!.collected = true;
    readyOf(again);
    assert.deepEqual([again.state, again.ready.length], ["cancelled", again.coins.length - 1]);
    for (const c of again.coins) c.collected = true;
    readyOf(again);
    assert.equal(again.state, "collected");
  });

  it("marks an order cancelled while queued, then refunds it from resting to anyone", async () => {
    const chain = new Chain(await twoPools());
    const { ticket, order } = ticketFor(20_000n, 1_000_000n);
    await chain.place(order, idP);
    await chain.cancel(idP, placed(order), ticket.secret!);
    let status = chain.status(ticket);
    assert.deepEqual([status.state, status.cancelled, status.coins.length], ["queued", true, 0]);
    const { rest } = await chain.settle(idP, placed(order));
    status = chain.status(ticket);
    assert.deepEqual([status.state, status.cancelled], ["waiting", true]);
    // Anyone can now have it refunded, naming another pool and with any secret.
    await chain.cancel(idQ, rest!, "00".repeat(32));
    status = chain.status(ticket);
    assert.deepEqual([status.state, status.pool], ["cancelled", toHex(idQ)]);
    assert.deepEqual(
      status.coins.map((c) => [c.colour, c.value]),
      [[colour(A), 20_000n + rest!.tip]],
    );
  });

  it("refunds an order that doesn't wait, its tip paid to the settler", async () => {
    const chain = new Chain(await twoPools());
    const { ticket, order } = ticketFor(20_000n, 1_000_000n, { waits: false });
    await chain.place(order, idP);
    const { turn } = await chain.settle(idP, placed(order));
    assert.equal(turn.tipped, order.tip);
    const status = chain.status(ticket);
    assert.equal(status.state, "refunded");
    assert.deepEqual(values(status.coins), [20_000n]);
    assert.deepEqual(
      [status.progress!.refunded, status.progress!.tipped, status.progress!.left],
      [20_000n, order.tip, 0n],
    );
  });

  it("counts every payout when someone places a copy of the order", async () => {
    const chain = new Chain(await twoPools());
    // One that both pools fill.
    const { ticket, order } = ticketFor(10_000n, 1n);
    await chain.place(order, idP);
    // A copy, paid for by someone else, in the other pool.
    await chain.place(order, idQ);
    assert.equal(chain.status(ticket).state, "queued");
    const outP = (await chain.settle(idP, placed(order))).turn.slot.amountOut;
    // Settled in P, but its copy is still queued in Q, and what P paid is ready meanwhile.
    let status = chain.status(ticket);
    assert.deepEqual([status.state, status.pool, status.coins.length], ["queued", toHex(idQ), 1]);
    const outQ = (await chain.settle(idQ, placed(order))).turn.slot.amountOut;
    status = chain.status(ticket);
    assert.equal(status.state, "filled");
    assert.deepEqual(values(status.coins).sort(), [outP, outQ].sort());
  });

  it("follows copies that both rest, as two entries", async () => {
    const chain = new Chain(await twoPools());
    // Neither pool fills it.
    const { ticket, order } = ticketFor(10_000n, 1_000_000n);
    await chain.place(order, idP);
    await chain.place(order, idQ);
    const inP = await chain.settle(idP, placed(order));
    assert.equal(chain.status(ticket).state, "queued", "the copy is still queued in Q");
    const inQ = await chain.settle(idQ, placed(order));
    const status = chain.status(ticket);
    assert.equal(status.state, "waiting");
    assert.deepEqual(
      new Set(status.entries!.map((e) => e.id)),
      new Set([idOfEntry(inP.rest!), idOfEntry(inQ.rest!)]),
    );
    assert.equal(status.progress!.left, 20_000n);
    assert.equal(status.coins.length, 0);
  });

  it("isn't found before its order is placed, or when its pool isn't there", async () => {
    const chain = new Chain(await twoPools());
    const { ticket } = ticketFor(10_000n, 1n);
    assert.equal(chain.status(ticket).state, "not found");
    assert.equal(chain.status({ ...ticket, pool: "ee".repeat(32) }).state, "not found");
  });
});

describe("following an order through hostile published data", () => {
  // An order that rests unfilled in P after its first turn.
  async function rested() {
    const chain = new Chain(await twoPools());
    const { ticket, order } = ticketFor(3_000_000n, (3_000_000n * 42n) / 10n);
    await chain.place(order, idP);
    const first = await chain.settle(idP, placed(order));
    return { chain, ticket, order, first };
  }
  const withRests = (s: Settlement, rests: Settlement["rests"]): Settlement => ({ ...s, rests });

  it("follows what the settlements published", async () => {
    const { chain, order, first } = await rested();
    const { steps, known } = followOrder(order, chain.settlements);
    assert.equal(steps.length, 1);
    assert.deepEqual(steps[0]!.rests?.entry, first.rest);
    assert.equal(known.size, 2);
  });

  it("believes no rest that doesn't fit what the settlement took", async () => {
    const { chain, ticket, order } = await rested();
    const s = chain.settlements.find((s) => s.entryPoint === "settle")!;
    const rest = s.rests[0]!;
    for (const changes of [
      { left: rest.left - 1n },
      { tip: rest.tip + 1n },
      { origin: originOf(idQ, 0n) },
      { inserted: rest.inserted + 1n },
      { id: rest.id + 1n },
    ]) {
      const { steps, known } = followOrder(order, [withRests(s, [{ ...rest, ...changes }])]);
      assert.equal(steps[0]!.rests, undefined, JSON.stringify(Object.keys(changes)));
      assert.equal(known.size, 1);
    }
    // A rest that names the entry, in a settlement that didn't take it.
    const untaken = { ...s, turns: new Map<bigint, bigint>(), rests: [rest] };
    assert.deepEqual(followOrder(order, [untaken]).steps, []);
    // With its true rest left out, the order is lost track of, and believed of nothing.
    const status = chain.status(ticket, [withRests(s, [])]);
    assert.deepEqual([status.state, status.coins.length, status.entries], ["not found", 0, []]);
  });

  it("ignores a rest that would lead it to another order's entry", async () => {
    const { chain, order, first } = await rested();
    const other = { ...order, to: { bytes: new Uint8Array(32).fill(5) } };
    const s = chain.settlements.find((s) => s.entryPoint === "settle")!;
    const rest = s.rests[0]!;
    // A rest inserted under the other order's id: entryId with this order isn't that.
    const inserted = entryId(other, first.rest!.left, first.rest!.tip, first.rest!.origin);
    const { known } = followOrder(order, [withRests(s, [{ ...rest, inserted }])]);
    assert.equal(known.size, 1);
  });
});
