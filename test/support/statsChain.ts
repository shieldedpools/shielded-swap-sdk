// A chain of blocks for PoolStats' tests, settled with the SDK's own arithmetic, as the contract
// checks it. As in the contract, an order names its tokens, the entries resting are one set for the
// whole exchange, an order that waits and isn't filled whole at its turn rests as a new entry with
// what's left of it, which its settlement publishes, and a resting entry can be queued again in
// any pool of its tokens. Ids are the contract's own.
import { depositId, entryId, type Order, originOf, withdrawalId } from "../../src/contract.ts";
import { fromHex } from "../../src/hex.ts";
import {
  liquidityOf,
  type Reserves,
  settleDeposit,
  settleEntry,
  settleWithdrawal,
  type Terms,
} from "../../src/math.ts";
import type { PublishedRest } from "../../src/published.ts";
import { sellsA } from "../../src/settle.ts";
import {
  asPlaced,
  type ChainBlock,
  type Entry,
  type Joined,
  type Requeued,
  type Rested,
} from "../../src/history/poolStats.ts";

export const bytes = (fill: number) => new Uint8Array(32).fill(fill);

type Sim = {
  terms: Terms;
  held: Reserves;
  next: bigint;
  queue: Map<bigint, bigint>;
  counter: bigint;
};

/** One entry's turn: for an order, the part it sold and what that was paid. */
export interface Settled {
  id: bigint;
  part: bigint;
  amountOut: bigint;
  /** The id of what rests of it after, if anything. */
  rests?: bigint;
}

export class Chain {
  readonly pools = new Map<string, Sim>();
  /** Every entry by id: as placed, or as a settlement left it resting. */
  readonly entries = new Map<bigint, Entry>();
  /** The entries resting, which the whole exchange shares. */
  readonly resting = new Set<bigint>();
  /** The turns the last settle took. */
  turns: Settled[] = [];
  private joined: (Joined | Requeued | Rested)[] = [];
  private salt = 1n;
  height = 0;

  create(pool: string, terms: Terms, a: bigint, b: bigint) {
    const held = { a, b, shares: liquidityOf(terms, a, b) };
    this.pools.set(pool, {
      terms,
      held,
      next: 0n,
      queue: new Map(),
      counter: 0n,
    });
  }

  private join(joined: Joined) {
    const p = this.pools.get(joined.pool)!;
    p.queue.set(joined.id, p.counter++);
    this.entries.set(joined.id, asPlaced(joined));
    this.joined.push(joined);
    return joined.id;
  }

  /**
   * An order in `pool`, selling its tokenA when `forward`. Returns its id as placed, its ticket's.
   * Each has a cancel hash of its own unless told otherwise, so no two are identical.
   */
  order(pool: string, forward: boolean, amountIn: bigint, options: Partial<Order> = {}) {
    const { tokenA, tokenB } = this.pools.get(pool)!.terms;
    const order: Order = {
      sells: forward ? tokenA : tokenB,
      buys: forward ? tokenB : tokenA,
      amountIn,
      tip: 0n,
      leastOut: 1n,
      waits: false,
      to: { bytes: bytes(7) },
      cancelHash: this.salt++,
      ...options,
    };
    const id = entryId(order, order.amountIn, order.tip, 0n);
    return this.join({ kind: "order", pool, order, id });
  }

  /** An identical copy of the order placed as `ticket`, placed in `pool`: it has the same id. */
  copy(pool: string, ticket: bigint) {
    const e = this.entries.get(ticket)!;
    if (e.kind !== "order") throw new Error("Not an order");
    return this.join({ kind: "order", pool, order: e.order, id: ticket });
  }

  deposit(pool: string, amountA: bigint, amountB: bigint, tips = { tipA: 0n, tipB: 0n }) {
    const deposit = {
      amountA,
      amountB,
      ...tips,
      leastShares: 1n,
      to: { bytes: bytes(7) },
      salt: this.salt++,
    };
    return this.join({ kind: "deposit", pool, deposit, id: depositId(deposit) });
  }

  withdraw(pool: string, shares: bigint, tips = { tipA: 0n, tipB: 0n }) {
    const withdrawal = { shares, ...tips, to: { bytes: bytes(7) }, salt: this.salt++ };
    return this.join({ kind: "withdrawal", pool, withdrawal, id: withdrawalId(withdrawal) });
  }

  /** The id the order placed as `ticket` rests under now, if it rests. */
  restingOf(ticket: bigint): bigint | undefined {
    for (const id of this.resting) {
      const e = this.entries.get(id);
      if (e?.kind === "order" && e.ticket === ticket) return id;
    }
    return undefined;
  }

  /** Queues the resting entry of the order placed as `ticket` again, in any pool of its tokens. */
  requeue(pool: string, ticket: bigint) {
    const p = this.pools.get(pool)!;
    const id = this.restingOf(ticket);
    const e = id === undefined ? undefined : this.entries.get(id);
    if (id === undefined || e?.kind !== "order") throw new Error("Not resting");
    if (sellsA(p.terms, e.order) === undefined)
      throw new Error("Not an order of this pool's tokens");
    this.resting.delete(id);
    p.queue.set(id, p.counter++);
    this.joined.push({ kind: "requeue", pool, id });
  }

  /**
   * Settles the next `n` entries, or all queued, in one settlement. Returns what each order was
   * paid; `turns` has each turn.
   */
  settle(pool: string, n?: number) {
    const p = this.pools.get(pool)!;
    const count = n ?? p.queue.size;
    const turns = new Map<bigint, bigint>();
    const rests: PublishedRest[] = [];
    this.turns = [];
    const paid: bigint[] = [];
    for (let i = 0; i < count; i++) {
      const turn = p.next;
      const id = [...p.queue].find(([, t]) => t === turn)![0];
      const e = this.entries.get(id)!;
      p.queue.delete(id);
      turns.set(id, turn);
      if (e.kind === "order") {
        const settled = settleEntry(p.terms, p.held, e);
        p.held = settled.held;
        const { part, amountOut } = settled.slot;
        const done: Settled = { id, part, amountOut };
        if (settled.rests !== undefined) {
          const { left, tip, renamed } = settled.rests;
          const origin = renamed ? originOf(fromHex(pool), turn) : e.origin;
          const inserted = entryId(e.order, left, tip, origin);
          this.entries.set(inserted, { ...e, id: inserted, left, tip, origin });
          this.resting.add(inserted);
          rests.push({ id, left, tip, origin, inserted });
          done.rests = inserted;
        }
        this.turns.push(done);
        paid.push(amountOut);
      } else if (e.kind === "deposit") {
        p.held = settleDeposit(p.held, e.deposit).held;
        this.turns.push({ id, part: 0n, amountOut: 0n });
      } else {
        p.held = settleWithdrawal(p.held, e.withdrawal).held;
        this.turns.push({ id, part: 0n, amountOut: 0n });
      }
      p.next++;
    }
    this.joined.push({ kind: "rests", pool, turns, rests });
    return paid;
  }

  /** Changes what the last settlement published of what it left resting, as anyone may send. */
  tamper(change: (rest: PublishedRest) => PublishedRest) {
    const at = this.joined.findLastIndex((j) => j.kind === "rests");
    const last = this.joined[at];
    if (last?.kind === "rests") this.joined[at] = { ...last, rests: last.rests.map(change) };
  }

  block(time: number): ChainBlock {
    const pools = new Map(
      [...this.pools].map(([id, p]) => {
        const queue = [...p.queue];
        return [id, { terms: p.terms, held: { ...p.held }, next: p.next, queue: () => queue }];
      }),
    );
    const resting = [...this.resting];
    const joined = this.joined;
    this.joined = [];
    return { height: ++this.height, time, pools, resting: () => resting, joined };
  }
}
