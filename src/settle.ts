// What a settler needs: a book of every entry published, read from landed transactions alone, the
// one settlement each pool's queue allows next, which resting orders to queue again and where, and
// sending each. Nobody has to trust a settler: the contract checks that every amount is the only
// one the reserves allow. Whoever settles is paid the entries' tips, unshielded, to an address the
// proof fixes.
//
// The book holds nothing secret, so after a restart it is rebuilt by reading the exchange's
// transactions again from its deployment, with `follow`.
import { parseUnshieldedAddress } from "./address.ts";
import { assemble, runExchange, toRuntimeState } from "./assemble.ts";
import { type Exchange, openExchange, type Providers, readState } from "./connector.ts";
import {
  depositId,
  entryId,
  MAX_U64,
  orderId,
  readLedger,
  SLOTS,
  type Slot,
  withdrawalId,
} from "./contract.ts";
import type { Deposit, Order, Withdrawal } from "./contract.ts";
import { fromHex, isHex32, randomBytes, randomField, toHex } from "./hex.ts";
import { contractTransactions } from "./indexer.ts";
import {
  leastOf,
  type OrderEntry,
  type Reserves,
  sellsA,
  settleDeposit,
  settleEntry,
  settleWithdrawal,
  type Terms,
} from "./math.ts";
import {
  checkedRest,
  entriesPublished,
  publicCalls,
  type Published,
  settlesOfCalls,
} from "./published.ts";
import { type CallOptions, refuse, send } from "./transaction.ts";

export { type CallOptions, SwapError, type Step } from "./transaction.ts";
export { connectorProviders, type Providers } from "./connector.ts";
export { sellsA } from "./math.ts";

/**
 * An entry the book holds: a deposit or a withdrawal as it joined, or an order as it stands, as
 * placed or as a settlement left it resting, with the pool it joined or last rested in.
 */
export type Booked =
  Exclude<Published, { kind: "order" }> | ({ kind: "order"; pool: string } & OrderEntry<Order>);

/** Every entry anyone has queued on the exchange, by id, as landed transactions show them. */
export class Book {
  readonly exchange: string;
  private readonly entries = new Map<bigint, Booked>();
  private readonly ages = new Map<bigint, number>();
  /** The next block to read. */
  height = 0;

  constructor(exchange: string) {
    this.exchange = exchange.toLowerCase();
  }

  /**
   * Reads the entries a landed transaction published: those it queued, and those its settlements
   * left resting, each held to the hash the settlement stored.
   */
  read(calls: ReturnType<typeof publicCalls>) {
    for (const call of calls) {
      for (const p of entriesPublished([call], this.exchange)) {
        const booked: Booked =
          p.kind === "order"
            ? {
                kind: "order",
                pool: p.pool,
                order: p.order,
                left: p.order.amountIn,
                tip: p.order.tip,
                origin: 0n,
              }
            : p;
        this.add(idOfBooked(booked), booked);
      }
      for (const { pool, turns, rests } of settlesOfCalls([call], this.exchange)) {
        for (const rest of rests) {
          const was = this.entries.get(rest.id);
          const turn = turns.get(rest.id);
          if (was?.kind !== "order" || turn === undefined) continue;
          const next = checkedRest(was, rest, fromHex(pool), turn);
          if (next === undefined) continue;
          // What rests keeps the place of the order it came from.
          if (!this.ages.has(rest.inserted)) this.ages.set(rest.inserted, this.ages.get(rest.id)!);
          this.entries.set(rest.inserted, { kind: "order", pool, ...next });
        }
      }
    }
  }

  private add(id: bigint, booked: Booked) {
    // A copy of an entry keeps the first one's place.
    if (!this.ages.has(id)) this.ages.set(id, this.ages.size);
    this.entries.set(id, booked);
  }

  get(id: bigint): Booked | undefined {
    return this.entries.get(id);
  }

  /** Where an entry comes in the order the book read them, which is the order they were placed. */
  age(id: bigint): number | undefined {
    return this.ages.get(id);
  }

  get size() {
    return this.entries.size;
  }
}

const idOfBooked = (p: Booked) =>
  p.kind === "order"
    ? entryId(p.order, p.left, p.tip, p.origin)
    : p.kind === "deposit"
      ? depositId(p.deposit)
      : withdrawalId(p.withdrawal);

/** Reads every transaction that landed on the exchange since the book last read, into the book. */
export async function follow(
  providers: Pick<Providers, "indexer">,
  book: Book,
  signal?: AbortSignal,
): Promise<void> {
  book.height = await contractTransactions(
    providers.indexer,
    book.exchange,
    book.height,
    (tx) => book.read(publicCalls(tx)),
    signal,
  );
}

/** What a settlement tips whoever sends it, in base units of the pool's tokenA and tokenB. */
export interface Tips {
  a: bigint;
  b: bigint;
}

/** The one thing a pool's queue allows next, or a resting order to queue again or refund. */
export type Plan =
  | { kind: "settle"; slots: Slot[]; held: Reserves; tips: Tips }
  | {
      kind: "settleDeposit";
      deposit: Deposit;
      shares: bigint;
      takeA: bigint;
      takeB: bigint;
      held: Reserves;
      tips: Tips;
    }
  | {
      kind: "settleWithdrawal";
      withdrawal: Withdrawal;
      outA: bigint;
      outB: bigint;
      held: Reserves;
      tips: Tips;
    }
  /**
   * Queues a resting entry in `pool`, where at the reserves expected then it fills `part` of what's
   * left for `amountOut`. A requeue tips nothing: the settlement that fills it does.
   */
  | {
      kind: "requeue";
      id: bigint;
      entry: OrderEntry<Order>;
      pool: string;
      part: bigint;
      amountOut: bigint;
    }
  /** Refunds a resting entry of a cancelled order, naming a pool where it isn't queued. */
  | { kind: "refund"; id: bigint; entry: OrderEntry<Order>; pool: string }
  | { kind: "idle" };

/** A pool's terms, reserves and queue, as its public state has them. */
export interface PoolQueue {
  terms: Terms;
  held: Reserves;
  /** Ids in the order they'll settle. */
  queued: bigint[];
}

/**
 * Every pool's queue, the entries resting, and the marks of cancelled orders, by orderId, which
 * the whole exchange shares.
 */
export interface ExchangeQueues {
  /** By pool id, as 64 lowercase hex characters. */
  pools: Map<string, PoolQueue>;
  resting: bigint[];
  cancelled: Set<bigint>;
}

const NO_ORDER: Order = {
  sells: new Uint8Array(32),
  buys: new Uint8Array(32),
  amountIn: 0n,
  tip: 0n,
  leastOut: 0n,
  waits: false,
  to: { bytes: new Uint8Array(32) },
  cancelHash: 0n,
};
/** What an unused slot holds. */
export const UNUSED_SLOT: Slot = {
  order: NO_ORDER,
  left: 0n,
  tip: 0n,
  origin: 0n,
  part: 0n,
  amountOut: 0n,
  tipShare: 0n,
};

const entryIn = (book: Book) => (id: bigint) => {
  const found = book.get(id);
  if (found === undefined)
    throw new Error(`The book has no entry ${id}: follow the exchange first`);
  return found;
};

const sideOf = (terms: Terms, order: Order) => {
  const forward = sellsA(terms, order);
  if (forward === undefined) throw new Error("unreachable: an order queued in another pair's pool");
  return forward;
};

/**
 * The next settlement of a pool, from its queue and the book, or `idle` if nothing is queued. Up
 * to three orders settle at once, and fewer if one call would pay out more than 2^64 - 1 of a
 * token in all, tips included, which the ledger refuses. A deposit or a withdrawal settles alone.
 * Each says what it tips.
 */
export function planNext(queue: PoolQueue, book: Book): Plan {
  const { terms, held } = queue;
  const entry = entryIn(book);
  const [head] = queue.queued;
  if (head === undefined) return { kind: "idle" };
  const first = entry(head);
  if (first.kind === "deposit") {
    const { deposit } = first;
    const tips = { a: deposit.tipA, b: deposit.tipB };
    return { kind: "settleDeposit", deposit, ...settleDeposit(held, deposit), tips };
  }
  if (first.kind === "withdrawal") {
    const due = settleWithdrawal(held, first.withdrawal);
    const { outA, outB, held: after } = due;
    const tips = { a: due.tipA, b: due.tipB };
    return {
      kind: "settleWithdrawal",
      withdrawal: first.withdrawal,
      outA,
      outB,
      held: after,
      tips,
    };
  }
  const slots: Slot[] = [];
  const out = { a: 0n, b: 0n };
  const tips = { a: 0n, b: 0n };
  let now = held;
  for (const id of queue.queued.slice(0, SLOTS)) {
    const next = entry(id);
    if (next.kind !== "order") break;
    const forward = sideOf(terms, next.order);
    const turn = settleEntry(terms, now, next);
    // A fill pays the other token and a refund the same one, and the tip is in the one sold.
    const [sold, bought] = forward ? (["a", "b"] as const) : (["b", "a"] as const);
    const after = { ...out };
    if (turn.pays !== undefined) after[turn.pays.sells ? sold : bought] += turn.pays.value;
    after[sold] += turn.tipped;
    if (after.a > MAX_U64 || after.b > MAX_U64) break;
    Object.assign(out, after);
    tips[sold] += turn.tipped;
    const { order, left, tip, origin, part, amountOut, tipShare } = turn.slot;
    slots.push({ order, left, tip, origin, part, amountOut, tipShare });
    now = turn.held;
  }
  return { kind: "settle", slots, held: now, tips };
}

/** The reserves a pool will have once everything in its queue has settled. */
export function heldAfter(queue: PoolQueue, book: Book): Reserves {
  const entry = entryIn(book);
  let held = queue.held;
  for (const id of queue.queued) {
    const next = entry(id);
    if (next.kind === "deposit") held = settleDeposit(held, next.deposit).held;
    else if (next.kind === "withdrawal") held = settleWithdrawal(held, next.withdrawal).held;
    else {
      sideOf(queue.terms, next.order);
      held = settleEntry(queue.terms, held, next).held;
    }
  }
  return held;
}

export interface RestingOptions {
  /** The pools to queue orders in: every pool by default. A refund may name any pool. */
  pools?: Iterable<string>;
  /** Resting entries to leave alone this time. */
  skip?: Set<bigint>;
  /** A pool with more entries waiting than this is used only if no other fills the order: 30. */
  busy?: number;
}

/**
 * What to do with the entries that rest: each of a cancelled order is refunded, and each other one
 * is queued again in the pool that would pay it most once everything queued there has settled, if
 * that fills any of it. Oldest first, and each one queued counts against the pools it's queued
 * in, so an order isn't queued for a price an older one will use up. A pool with a long queue is
 * used only if no other fills the order.
 */
export function planResting(
  state: ExchangeQueues,
  book: Book,
  options: RestingOptions = {},
): Plan[] {
  const { skip = new Set(), busy = 30 } = options;
  const served = new Set([...(options.pools ?? state.pools.keys())].map((p) => p.toLowerCase()));
  const plans: Plan[] = [];
  // Each pool as it will stand, with the entries queued here counted in.
  const sims = new Map<string, { held: Reserves; waiting: number; queued: Set<bigint> }>();
  const sim = (pool: string) => {
    let found = sims.get(pool);
    if (found === undefined) {
      const queue = state.pools.get(pool)!;
      found = {
        held: heldAfter(queue, book),
        waiting: queue.queued.length,
        queued: new Set(queue.queued),
      };
      sims.set(pool, found);
    }
    return found;
  };
  const age = (id: bigint) => book.age(id) ?? Number.MAX_SAFE_INTEGER;
  const resting = [...state.resting].filter((id) => !skip.has(id)).sort((x, y) => age(x) - age(y));
  for (const id of resting) {
    const found = book.get(id);
    if (found?.kind !== "order") continue;
    const { kind: _, pool: rested, ...entry } = found;
    if (state.cancelled.has(orderId(entry.order))) {
      // The pool it rested in if it isn't queued there, or else any such pool.
      const free = (pool: string) =>
        state.pools.has(pool) && !state.pools.get(pool)!.queued.includes(id);
      const pool = free(rested) ? rested : [...state.pools.keys()].find(free);
      if (pool !== undefined) plans.push({ kind: "refund", id, entry, pool });
      continue;
    }
    let best:
      { pool: string; part: bigint; amountOut: bigint; held: Reserves; long: boolean } | undefined;
    for (const pool of served) {
      const queue = state.pools.get(pool);
      if (queue === undefined) continue;
      const forward = sellsA(queue.terms, entry.order);
      if (forward === undefined) continue;
      if (entry.left < leastOf(queue.terms, forward).least) continue;
      const s = sim(pool);
      if (s.queued.has(id)) continue;
      const turn = settleEntry(queue.terms, s.held, entry);
      if (turn.slot.part === 0n) continue;
      const { part, amountOut } = turn.slot;
      const long = s.waiting > busy;
      const better =
        best === undefined ||
        (best.long && !long) ||
        (best.long === long &&
          (amountOut > best.amountOut || (amountOut === best.amountOut && pool < best.pool)));
      if (better) best = { pool, part, amountOut, held: turn.held, long };
    }
    if (best === undefined) continue;
    const s = sim(best.pool);
    s.held = best.held;
    s.waiting++;
    s.queued.add(id);
    const { pool, part, amountOut } = best;
    plans.push({ kind: "requeue", id, entry, pool, part, amountOut });
  }
  return plans;
}

const queueOf = (ledger: ReturnType<typeof readLedger>, id: Uint8Array): PoolQueue => {
  const market = ledger.markets.lookup(id);
  return {
    terms: ledger.pools.lookup(id),
    held: { a: market.reserveA, b: market.reserveB, shares: market.shares },
    queued: [...ledger.queues.lookup(id)]
      .sort(([, x], [, y]) => (x < y ? -1 : 1))
      .map(([entry]) => entry),
  };
};

const ledgerAt = async (providers: Pick<Providers, "indexer">, exchange: string) =>
  readLedger(toRuntimeState(await readState(providers.indexer, exchange.toLowerCase())));

/** A pool's queue as its public state has it now. */
export async function poolQueue(
  providers: Pick<Providers, "indexer">,
  exchange: string,
  pool: string,
): Promise<PoolQueue> {
  if (!isHex32(pool)) throw new Error("A pool id is 64 hex characters");
  const ledger = await ledgerAt(providers, exchange);
  const id = fromHex(pool.toLowerCase());
  if (!ledger.pools.member(id)) throw new Error(`No pool ${pool}`);
  return queueOf(ledger, id);
}

/** Every pool's queue, and the resting and cancelled orders, as the public state has them now. */
export async function exchangeQueues(
  providers: Pick<Providers, "indexer">,
  exchange: string,
): Promise<ExchangeQueues> {
  const ledger = await ledgerAt(providers, exchange);
  const pools = new Map<string, PoolQueue>();
  for (const [id] of ledger.pools) pools.set(toHex(id), queueOf(ledger, id));
  return { pools, resting: [...ledger.resting], cancelled: new Set(ledger.cancelled) };
}

function argsOf(
  plan: Exclude<Plan, { kind: "idle" }>,
  pool: Uint8Array,
  tipsTo: { bytes: Uint8Array },
): [string, unknown[]] {
  const nonce = randomField();
  switch (plan.kind) {
    case "settle":
      return [
        "settle",
        [
          pool,
          [...plan.slots, ...Array(SLOTS - plan.slots.length).fill(UNUSED_SLOT)],
          nonce,
          tipsTo,
        ],
      ];
    case "settleDeposit":
      return [
        "settleDeposit",
        [pool, plan.deposit, plan.shares, plan.takeA, plan.takeB, nonce, tipsTo],
      ];
    case "settleWithdrawal":
      return ["settleWithdrawal", [pool, plan.withdrawal, plan.outA, plan.outB, nonce, tipsTo]];
    case "requeue": {
      const { order, left, tip, origin } = plan.entry;
      return ["requeue", [pool, order, left, tip, origin]];
    }
    case "refund": {
      // Anyone may refund a resting entry of a cancelled order, with any secret.
      const { order, left, tip, origin } = plan.entry;
      return ["cancelOrder", [pool, order, left, tip, origin, randomBytes(), nonce]];
    }
  }
}

export interface SettleOptions extends CallOptions {
  /**
   * Where a settlement's tips go: an unshielded address, in bech32m or as the 64 hex characters a
   * contract sees. The connected wallet's own unshielded address by default.
   */
  tipsTo?: string;
}

/** The 32 bytes of the user address tips go to, from `tipsTo` or the connected wallet. */
export async function tipsAddress(
  providers: Pick<Providers, "connected" | "networkId">,
  tipsTo?: string,
): Promise<Uint8Array> {
  const text = tipsTo ?? (await providers.connected.getUnshieldedAddress()).unshieldedAddress;
  try {
    const bytes = isHex32(text)
      ? fromHex(text.toLowerCase())
      : parseUnshieldedAddress(text, providers.networkId);
    if (bytes.every((byte) => byte === 0)) throw new Error("The zero address can't receive tokens");
    return bytes;
  } catch (error) {
    return refuse(
      `Tips can't be paid to ${text}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Sends a plan for `pool`, paid by the connected wallet: a settlement of that pool, whose tips go
 * to `tipsTo`, or a requeue or refund naming it. Resolves once it has landed.
 */
export async function sendPlan(
  providers: Providers,
  exchangeAddress: string,
  pool: string,
  plan: Exclude<Plan, { kind: "idle" }>,
  options: SettleOptions = {},
): Promise<{ txId: string }> {
  if (!isHex32(pool)) refuse("A pool id is 64 hex characters");
  if (plan.kind === "settle" && plan.slots.length === 0)
    refuse("unreachable: a settlement with no orders");
  const tipsTo = await tipsAddress(providers, options.tipsTo);
  const exchange: Exchange = await openExchange(providers, exchangeAddress);
  const [circuit, args] = argsOf(plan, fromHex(pool.toLowerCase()), { bytes: tipsTo });
  const build = async () => {
    const contracts = {
      exchange: exchange.address,
      wrapper: exchange.wrapper,
      state: exchange.state,
    };
    const run = await runExchange(contracts, providers.wallet.coinPublicKey, circuit, args);
    const ttl = new Date(Date.now() + 30 * 60 * 1000);
    // The tips are unshielded outputs to `tipsTo`, in the same section as the call.
    return assemble(
      run,
      { network: providers.networkId, params: exchange.params, ttl, tipsTo: toHex(tipsTo) },
      exchange.operation,
    );
  };
  const landed = await send(providers, exchange.prover, build, options);
  return { txId: landed.txId };
}

/**
 * Follows the exchange, works out the next settlement of `pool` and sends it, paid by the
 * connected wallet, its tips to `tipsTo`. Resolves to what it did, or `idle` if nothing is queued
 * there.
 */
export async function settleNext(
  providers: Providers,
  book: Book,
  pool: string,
  options: SettleOptions = {},
): Promise<{ plan: Plan; txId?: string }> {
  await follow(providers, book, options.signal);
  const plan = planNext(await poolQueue(providers, book.exchange, pool), book);
  if (plan.kind === "idle") return { plan };
  return { plan, ...(await sendPlan(providers, book.exchange, pool, plan, options)) };
}
