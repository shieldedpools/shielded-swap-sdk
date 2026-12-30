// Everything a trader or a provider sends: creating a pool, placing orders, adding and removing
// liquidity, cancelling and requeueing an order. Each checks its arguments first, so a mistake is
// refused before anything reaches the network.
import * as L from "@midnightntwrk/ledger-v9";

import { assemble, type Recipient, runExchange, toRuntimeState } from "./assemble.ts";
import { type Exchange, openExchange, type Providers, readState } from "./connector.ts";
import {
  entryId,
  type ExchangeLedger,
  LOCKED_SHARES,
  type Order,
  MAX_ORDERS,
  MAX_U64,
  orderId,
  poolId,
  readLedger,
} from "./contract.ts";
import { fromHex, isHex32, randomBytes, randomField, toHex } from "./hex.ts";
import { tip } from "./indexer.ts";
import {
  leastOf,
  liquidityOf,
  liquidityTips,
  type OrderEntry,
  quoteWithdrawal,
  sellsA,
  type Terms,
  tipsMeet,
  withdrawalTips,
  withdrawalTipsMeet,
} from "./math.ts";
import { type LiveEntry, Tracker } from "./payouts.ts";
import { type PoolInfo, poolInfo } from "./pools.ts";
import { entryOf, newTicket, type Ticket, type TicketKind } from "./tickets.ts";
import { type CallOptions, type Landed, refuse, send, SwapError } from "./transaction.ts";

const TTL_MS = 30 * 60 * 1000;
const ZEROS = { bytes: new Uint8Array(32) };
const toPerson = (coinPublicKey: string) => ({
  is_left: true,
  left: { bytes: fromHex(coinPublicKey) },
  right: ZEROS,
});

export interface TicketOptions extends CallOptions {
  /**
   * Saves the ticket somewhere it will survive, before anything is sent. If it throws, nothing is
   * sent. The ticket is secret: whoever has it can take the payout, and without it the payout is
   * lost.
   */
  saveTicket: (ticket: Ticket) => Promise<void>;
}

const checkAmount = (name: string, value: unknown, least = 1n) => {
  if (typeof value !== "bigint" || value < least || value > MAX_U64)
    refuse(`${name} has to be a bigint from ${least} to 2^64 - 1`);
};

/** Opens the exchange and runs `circuit`, turning a failure to read or run into a refusal. */
async function prepare(providers: Providers, contractAddress: string) {
  try {
    return await openExchange(providers, contractAddress);
  } catch (error) {
    throw new SwapError(error instanceof Error ? error.message : String(error), "failed", {
      cause: error,
    });
  }
}

async function poolOf(exchange: Exchange, pool: string): Promise<PoolInfo> {
  if (!isHex32(pool)) refuse("A pool id is 64 hex characters");
  const ledger = readLedger(toRuntimeState(await exchange.state(exchange.address)));
  if (!ledger.pools.member(fromHex(pool))) refuse(`No pool ${pool} on this exchange`);
  return poolInfo(ledger, exchange.address, exchange.wrapper, fromHex(pool));
}

function call(
  providers: Providers,
  exchange: Exchange,
  circuit: string,
  args: unknown[],
  options: CallOptions,
  save?: () => Promise<void>,
  known?: Recipient,
  proved?: () => Promise<void>,
): Promise<Landed> {
  const build = async () => {
    const contracts = {
      exchange: exchange.address,
      wrapper: exchange.wrapper,
      state: exchange.state,
    };
    const run = await runExchange(contracts, providers.wallet.coinPublicKey, circuit, args);
    const ttl = new Date(Date.now() + TTL_MS);
    return assemble(
      run,
      { network: providers.networkId, params: exchange.params, ttl, ...(known ? { known } : {}) },
      exchange.operation,
    );
  };
  return send(providers, exchange.prover, build, options, save, proved);
}

// A coin a circuit takes in: a description of what's paid, which the wallet covers from whatever
// coins it holds, keeping the change.
const payment = (colour: string, value: bigint) => ({
  nonce: randomBytes(),
  color: fromHex(colour),
  value,
});

async function saving(ticket: Ticket, save: TicketOptions["saveTicket"]) {
  try {
    await save(ticket);
  } catch (error) {
    throw new SwapError("The ticket couldn't be saved, so nothing was sent", "failed", {
      cause: error,
    });
  }
}

async function withTicket(
  providers: Providers,
  exchange: Exchange,
  pool: string,
  kind: TicketKind,
  fields: Record<string, bigint | boolean>,
  circuit: string,
  args: (entry: unknown) => unknown[],
  options: TicketOptions,
): Promise<{ ticket: Ticket; txId: string }> {
  if (typeof options?.saveTicket !== "function")
    refuse("A saveTicket callback is needed, or the payout would be lost");
  const { height } = await tip(providers.indexer);
  const where = { network: providers.networkId, exchange: exchange.address, pool, height };
  const { ticket, entry } = newTicket(where, kind, fields, () => randomBytes());
  const value =
    entry.kind === "order"
      ? entry.order
      : entry.kind === "deposit"
        ? entry.deposit
        : entry.withdrawal;
  const landed = await call(providers, exchange, circuit, args(value), options, () =>
    saving(ticket, options.saveTicket),
  );
  return { ticket, txId: landed.txId };
}

export interface NewPool {
  /** Raw unshielded token types, as 64 hex characters. */
  tokenA: string;
  tokenB: string;
  /** The range's bounds: square roots of prices, in units of 1 / RANGE_UNIT. See rangeBetween. */
  sqrtLow: bigint;
  sqrtHigh: bigint;
  feeBps: bigint;
  /** The least an order sells of each token, and a deposit or withdrawal moves of shares. */
  leastA?: bigint;
  leastB?: bigint;
  leastShares?: bigint;
  /**
   * The least an entry tips whoever settles it: an order in the token it sells, and a deposit or
   * a withdrawal in either. 0 by default. They're part of the pool's terms, so of its id.
   */
  leastTipA?: bigint;
  leastTipB?: bigint;
  /** The first deposit, which sets the price. */
  amountA: bigint;
  amountB: bigint;
}

/**
 * Creates a pool with its first deposit, whose shares, less the 1,000 locked for good, are minted
 * straight to the connected wallet.
 */
export async function createPool(
  providers: Providers,
  contractAddress: string,
  pool: NewPool,
  options: CallOptions = {},
): Promise<{ pool: string; shares: bigint; txId: string }> {
  if (!isHex32(pool.tokenA) || !isHex32(pool.tokenB))
    refuse("A token is its raw type, as 64 hex characters");
  if (pool.tokenA.toLowerCase() === pool.tokenB.toLowerCase())
    refuse("A pool trades two different tokens");
  checkAmount("amountA", pool.amountA);
  checkAmount("amountB", pool.amountB);
  if (typeof pool.feeBps !== "bigint" || pool.feeBps < 0n || pool.feeBps >= 10_000n)
    refuse("The fee is from 0 to 9,999 basis points");
  if (
    typeof pool.sqrtLow !== "bigint" ||
    pool.sqrtLow <= 0n ||
    pool.sqrtHigh <= pool.sqrtLow ||
    pool.sqrtHigh >= 1n << 32n
  ) {
    refuse("The range needs 0 < sqrtLow < sqrtHigh < 2^32");
  }
  const terms: Terms = {
    tokenA: fromHex(pool.tokenA),
    tokenB: fromHex(pool.tokenB),
    sqrtLow: pool.sqrtLow,
    sqrtHigh: pool.sqrtHigh,
    feeBps: pool.feeBps,
    leastA: pool.leastA ?? 1n,
    leastB: pool.leastB ?? 1n,
    leastShares: pool.leastShares ?? 1n,
    leastTipA: pool.leastTipA ?? 0n,
    leastTipB: pool.leastTipB ?? 0n,
  };
  for (const [name, value] of Object.entries({
    leastA: terms.leastA,
    leastB: terms.leastB,
    leastShares: terms.leastShares,
    leastTipA: terms.leastTipA,
    leastTipB: terms.leastTipB,
  })) {
    checkAmount(name, value, 0n);
  }
  const shares = liquidityOf(terms, pool.amountA, pool.amountB);
  if (shares <= LOCKED_SHARES)
    refuse(`That deposit makes ${shares} shares, and a pool needs more than ${LOCKED_SHARES}`);
  if (shares - LOCKED_SHARES < terms.leastShares)
    refuse(`That deposit leaves the creator ${shares - LOCKED_SHARES} shares, under leastShares`);
  if (shares > MAX_U64) refuse("That deposit makes more shares than a coin can hold");
  const exchange = await prepare(providers, contractAddress);
  const id = poolId(terms);
  const ledger = readLedger(toRuntimeState(await exchange.state(exchange.address)));
  if (ledger.pools.member(id))
    refuse("A pool on these terms exists already: there is one for each set of terms");
  const colour = (token: Uint8Array) => L.rawTokenType(token, exchange.wrapper);
  const args = [
    terms,
    pool.amountA,
    pool.amountB,
    shares,
    payment(colour(terms.tokenA), pool.amountA),
    payment(colour(terms.tokenB), pool.amountB),
    randomBytes(),
    toPerson(providers.wallet.coinPublicKey),
  ];
  const landed = await call(
    providers,
    exchange,
    "createPool",
    args,
    options,
    undefined,
    providers.wallet,
  );
  return { pool: toHex(id), shares: shares - LOCKED_SHARES, txId: landed.txId };
}

export interface NewOrder {
  /** The pool it's placed in. */
  pool: string;
  /** Selling tokenA for tokenB when true, and tokenB for tokenA otherwise. */
  forward: boolean;
  amountIn: bigint;
  /** The least to accept: see quoteSwap, limitOrder and bestRoute. */
  leastOut: bigint;
  /**
   * At a turn that can't fill it whole, fill what part the pool pays its price for and rest the
   * rest, until it's requeued or cancelled, instead of a refund.
   */
  waits: boolean;
  /**
   * What it tips whoever settles it, in the token it sells, paid on top of `amountIn`: the pool's
   * least tip for that token by default, which quoteSwap and bestRoute give. Its first turn tips
   * the pool's least, and the rest goes as it fills, so a cancel refunds what's left of it.
   */
  tip?: bigint;
}

export interface OrderOptions extends CallOptions {
  /**
   * Saves the tickets, one for each order, somewhere they will survive, before anything is sent.
   * If it throws, nothing is sent. Tickets are secret: whoever has one can take its payout, and
   * without it the payout is lost.
   */
  saveTickets: (tickets: Ticket[]) => Promise<void> | void;
}

// What an unused leg of placeOrders holds.
const UNUSED_LEG = {
  pool: new Uint8Array(32),
  order: {
    sells: new Uint8Array(32),
    buys: new Uint8Array(32),
    amountIn: 0n,
    tip: 0n,
    leastOut: 0n,
    waits: false,
    to: { bytes: new Uint8Array(32) },
    cancelHash: 0n,
  },
};

/** Checks orders to place together, before anything is read: what they sell in all. */
export function checkOrders(orders: readonly NewOrder[]): bigint {
  if (!Array.isArray(orders) || orders.length === 0) refuse("No orders to place");
  if (orders.length > MAX_ORDERS)
    refuse(`At most ${MAX_ORDERS} orders are placed together, not ${orders.length}`);
  let total = 0n;
  for (const order of orders) {
    if (typeof order?.forward !== "boolean" || typeof order.waits !== "boolean")
      refuse("forward and waits are true or false");
    if (!isHex32(order.pool)) refuse("A pool id is 64 hex characters");
    checkAmount("amountIn", order.amountIn);
    checkAmount("leastOut", order.leastOut);
    if (order.tip !== undefined) checkAmount("tip", order.tip, 0n);
    total += order.amountIn + (order.tip ?? 0n);
  }
  // One coin pays for all of them.
  if (total > MAX_U64)
    refuse("The orders and their tips come to more than 2^64 - 1 in all, more than a coin holds");
  return total;
}

/**
 * The pools of checked orders, the coin colour they sell, each one's tip, the pool's least tip
 * for the token it sells unless it states one, and what they cost in all, tips included, held to
 * the exchange's ledger.
 */
export function poolsOfOrders(
  ledger: ExchangeLedger,
  exchange: string,
  wrapper: string,
  orders: readonly NewOrder[],
): { pools: PoolInfo[]; colour: string; tips: bigint[]; total: bigint } {
  const tips: bigint[] = [];
  const pools = orders.map((order) => {
    if (!ledger.pools.member(fromHex(order.pool))) refuse(`No pool ${order.pool} on this exchange`);
    const info = poolInfo(ledger, exchange, wrapper, fromHex(order.pool));
    const { least, leastTip } = leastOf(info.terms, order.forward);
    if (order.amountIn < least) refuse(`Pool ${info.id} takes orders of at least ${least}`);
    const tipped = order.tip ?? leastTip;
    if (tipped < leastTip)
      refuse(`Pool ${info.id} takes orders that tip at least ${leastTip} of the token sold`);
    tips.push(tipped);
    return info;
  });
  const sold = orders.map((order, i) => (order.forward ? pools[i]!.tokenA : pools[i]!.tokenB));
  if (sold.some((token) => token !== sold[0]))
    refuse("Orders placed together must sell the same token");
  const total = orders.reduce((sum, order, i) => sum + order.amountIn + tips[i]!, 0n);
  if (total > MAX_U64)
    refuse("The orders and their tips come to more than 2^64 - 1 in all, more than a coin holds");
  const [first] = orders;
  return { pools, colour: first!.forward ? pools[0]!.colours.a : pools[0]!.colours.b, tips, total };
}

/**
 * Places one to three orders, each in its own pool or not, paid together from the wallet's
 * wrapped coins with one coin, worth what they sell and their tips. They must sell the same token.
 * All are queued or none are, and each then settles in its own pool's turn, whatever becomes of
 * the others. Each order's payouts come through its own ticket, in the order the orders are given.
 */
export async function placeOrders(
  providers: Providers,
  contractAddress: string,
  orders: readonly NewOrder[],
  options: OrderOptions,
): Promise<{ tickets: Ticket[]; txId: string }> {
  if (typeof options?.saveTickets !== "function")
    refuse("A saveTickets callback is needed, or the payouts would be lost");
  checkOrders(orders);
  const exchange = await prepare(providers, contractAddress);
  const ledger = readLedger(toRuntimeState(await exchange.state(exchange.address)));
  const { pools, colour, tips, total } = poolsOfOrders(
    ledger,
    exchange.address,
    exchange.wrapper,
    orders,
  );
  const { height } = await tip(providers.indexer);
  const made = orders.map(({ forward, amountIn, leastOut, waits }, i) => {
    const { id, tokenA, tokenB } = pools[i]!;
    const [sells, buys] = forward ? [tokenA, tokenB] : [tokenB, tokenA];
    return newTicket(
      { network: providers.networkId, exchange: exchange.address, pool: id, height },
      "order",
      { sells, buys, amountIn, tip: tips[i]!, leastOut, waits },
      () => randomBytes(),
    );
  });
  const legs = made.map(({ entry }, i) => {
    if (entry.kind !== "order") throw new Error("unreachable");
    return { pool: fromHex(pools[i]!.id), order: entry.order };
  });
  while (legs.length < MAX_ORDERS) legs.push(UNUSED_LEG);
  const tickets = made.map(({ ticket }) => ticket);
  const save = async () => {
    try {
      await options.saveTickets(tickets);
    } catch (error) {
      throw new SwapError("The tickets couldn't be saved, so nothing was sent", "failed", {
        cause: error,
      });
    }
  };
  const args = [legs, payment(colour, total)];
  const landed = await call(providers, exchange, "placeOrders", args, options, save);
  return { tickets, txId: landed.txId };
}

export interface NewDeposit {
  amountA: bigint;
  amountB: bigint;
  /** The least shares to accept: see quoteDeposit. */
  leastShares: bigint;
  /**
   * What it tips whoever settles it, in each token, paid on top of the amounts whether it mints or
   * not. It must meet the pool's least on one side. Given neither, the pool's least on one side, as
   * liquidityTips says; given one, the other is 0. quoteDeposit gives them.
   */
  tipA?: bigint;
  tipB?: bigint;
}

/** Checks a deposit's or a withdrawal's tips against its pool: the tips it states. */
function tipsFor(
  info: PoolInfo,
  chosen: { tipA?: bigint | undefined; tipB?: bigint | undefined },
  kind: "deposit" | "withdrawal",
) {
  for (const [name, value] of Object.entries(chosen))
    if (value !== undefined) checkAmount(name, value, 0n);
  const { leastTipA, leastTipB } = info.terms;
  if (kind === "deposit") {
    const tips = liquidityTips(info.terms, info.reserves, chosen);
    if (!tipsMeet(info.terms, tips))
      refuse(
        `This pool takes deposits that tip at least ${leastTipA} of token A or ${leastTipB} of token B`,
      );
    return tips;
  }
  const tips = withdrawalTips(info.terms, chosen);
  if (!withdrawalTipsMeet(info.terms, tips))
    refuse(
      `This pool takes withdrawals that tip at least ${leastTipA} of token A and ${leastTipB} of token B`,
    );
  return tips;
}

/**
 * Queues a deposit, paid from the wallet's wrapped coins: its amounts and its tips. Its shares
 * come through the ticket.
 */
export async function addLiquidity(
  providers: Providers,
  contractAddress: string,
  pool: string,
  deposit: NewDeposit,
  options: TicketOptions,
): Promise<{ ticket: Ticket; txId: string }> {
  // The contract wants both above 0, even when a reserve is 0 and one side is all refunded.
  checkAmount("amountA", deposit?.amountA);
  checkAmount("amountB", deposit.amountB);
  checkAmount("leastShares", deposit.leastShares);
  const exchange = await prepare(providers, contractAddress);
  const info = await poolOf(exchange, pool);
  const { leastA, leastB, leastShares } = info.terms;
  if (deposit.leastShares < leastShares)
    refuse(`This pool takes deposits of at least ${leastShares} shares`);
  if (deposit.amountA < leastA && deposit.amountB < leastB)
    refuse(`This pool takes deposits of at least ${leastA} of token A or ${leastB} of token B`);
  const { tipA, tipB } = tipsFor(info, { tipA: deposit.tipA, tipB: deposit.tipB }, "deposit");
  if (deposit.amountA + tipA > MAX_U64 || deposit.amountB + tipB > MAX_U64)
    refuse("A side and its tip come to more than a coin holds");
  const { amountA, amountB } = deposit;
  const fields = {
    amountA,
    amountB,
    tipA,
    tipB,
    leastShares: deposit.leastShares,
    salt: randomField(),
  };
  return withTicket(
    providers,
    exchange,
    info.id,
    "deposit",
    fields,
    "addLiquidity",
    (entry) => [
      fromHex(info.id),
      entry,
      payment(info.colours.a, amountA + tipA),
      payment(info.colours.b, amountB + tipB),
    ],
    options,
  );
}

export interface WithdrawalOptions extends TicketOptions {
  /**
   * What it tips whoever settles it, in each token, taken out of what that side pays, as far as it
   * goes. Both must meet the pool's least, which is what a side not given tips.
   */
  tipA?: bigint;
  tipB?: bigint;
}

/**
 * Queues a withdrawal, handing in share coins from the wallet. Its tokens, less its tips, come by
 * the ticket.
 */
export async function removeLiquidity(
  providers: Providers,
  contractAddress: string,
  pool: string,
  shares: bigint,
  options: WithdrawalOptions,
): Promise<{ ticket: Ticket; txId: string }> {
  checkAmount("shares", shares);
  const exchange = await prepare(providers, contractAddress);
  const info = await poolOf(exchange, pool);
  const { tipA, tipB } = tipsFor(info, { tipA: options?.tipA, tipB: options?.tipB }, "withdrawal");
  const net = quoteWithdrawal(info.terms, info.reserves, shares, undefined, { tipA, tipB });
  if (net.reason === "too small")
    refuse(`This pool takes withdrawals of at least ${info.terms.leastShares} shares`);
  if (net.reason === "pays nothing")
    refuse("That few shares pay nothing of either token once the tips are taken out");
  if (!net.ok) refuse(`That withdrawal can't go ahead: ${net.reason}`);
  const held = (await providers.connected.getShieldedBalances())[info.colours.shares] ?? 0n;
  if (held < shares)
    refuse(`The wallet holds ${held} of this pool's shares, not ${shares}: collect any first`);
  return withTicket(
    providers,
    exchange,
    info.id,
    "withdrawal",
    { shares, tipA, tipB, salt: randomField() },
    "removeLiquidity",
    (entry) => [fromHex(info.id), entry, payment(info.colours.shares, shares)],
    options,
  );
}

function orderTicket(providers: Providers, ticket: Ticket) {
  if (ticket?.kind !== "order") refuse("Only an order can be cancelled or requeued");
  if (ticket.network !== providers.networkId)
    refuse(`This ticket is for ${ticket.network}, not ${providers.networkId}`);
  const entry = entryOf(ticket);
  if (entry.kind !== "order") throw new Error("unreachable");
  return entry.order;
}

export interface EntryOptions extends CallOptions {
  /** A tracker to reuse, so the exchange isn't read again from the ticket's height. */
  tracker?: Tracker;
}

/** An entry of an order, with its id. */
type Named = { id: bigint; entry: OrderEntry<Order> };
const named = (order: Order, live: Pick<LiveEntry, "left" | "tip" | "origin">): Named => ({
  id: entryId(order, live.left, live.tip, live.origin),
  entry: { order, left: live.left, tip: live.tip, origin: live.origin },
});

// Every pool whose queue holds entry `id`.
const queuedIn = (ledger: ExchangeLedger, id: bigint) =>
  [...ledger.pools]
    .map(([pool]) => toHex(pool))
    .filter((pool) => ledger.queues.lookup(fromHex(pool)).member(id));

/**
 * What to name when cancelling an order whose entries, as a tracker found them, are `entries`, and
 * whether it's a refund. A resting entry is refunded in a pool where it isn't queued, the one the
 * order was placed in if it can be; a queued one is marked cancelled in the pool whose queue holds
 * it. Refuses if none is either, or if only queued ones are and the order is cancelled already.
 */
export function cancelTarget(
  ledger: ExchangeLedger,
  order: Order,
  entries: readonly Pick<LiveEntry, "left" | "tip" | "origin">[],
  placedIn: string,
): Named & { pool: string; refunds: boolean } {
  const all = entries.map((e) => named(order, e));
  const resting = all.find(({ id }) => ledger.resting.member(id));
  if (resting !== undefined) {
    const queued = queuedIn(ledger, resting.id);
    const free = (pool: string) => ledger.pools.member(fromHex(pool)) && !queued.includes(pool);
    const pool = free(placedIn) ? placedIn : [...ledger.pools].map(([p]) => toHex(p)).find(free);
    return {
      ...resting,
      pool: pool ?? refuse("unreachable: the entry is queued in every pool"),
      refunds: true,
    };
  }
  const queued = all.find(({ id }) => queuedIn(ledger, id).length > 0);
  if (queued === undefined)
    refuse("The order isn't queued or resting: it's been filled, refunded or not placed yet");
  if (ledger.cancelled.member(orderId(order)))
    refuse("The order is cancelled already, and still has its turn: cancel again once it rests");
  return { ...queued!, pool: queuedIn(ledger, queued!.id)[0]!, refunds: false };
}

/** The refusal a cancel or requeue gives when the entry it named has moved on. */
const changed = (what: string) =>
  new SwapError(
    `The order's entry changed before the ${what} landed, so nothing was done: try again`,
    "failed",
    { code: "entry changed" },
  );

/**
 * Sends a call naming an entry of an order, and fails with code `entry changed` if the entry is no
 * longer where `still` expects, checked against the state the call is built on, once it's proved,
 * and if the network rejects it.
 */
async function namingEntry(
  providers: Providers,
  exchange: Exchange,
  circuit: string,
  args: unknown[],
  options: CallOptions,
  still: (ledger: ExchangeLedger) => boolean,
  what: string,
): Promise<Landed> {
  const now = async () =>
    readLedger(toRuntimeState(await readState(providers.indexer, exchange.address)));
  if (!still(readLedger(toRuntimeState(await exchange.state(exchange.address)))))
    throw changed(what);
  const check = async () => {
    if (!still(await now())) throw changed(what);
  };
  try {
    return await call(providers, exchange, circuit, args, options, undefined, undefined, check);
  } catch (error) {
    // Rejected when it landed: if the entry has moved on since, that's why.
    const rejected = error instanceof SwapError && error.outcome === "failed" && !error.code;
    const moved =
      rejected &&
      (await now().then(
        (l) => !still(l),
        () => false,
      ));
    throw moved ? changed(what) : error;
  }
}

/**
 * Cancels an order, wherever its entry is: found from the ticket and the chain. A resting entry
 * is refunded what's left of it and of its tip, in one coin, to the ticket's key, to collect as
 * usual. A queued one still has its turn, and if it isn't filled whole then, what's left rests and
 * can be refunded by calling this again. The cancel is for good: no entry of the order can queue
 * again. If the entry moves on before the cancel lands, it fails with code `entry changed`, and
 * can be tried again.
 */
export async function cancelOrder(
  providers: Providers,
  ticket: Ticket,
  options: EntryOptions = {},
): Promise<{ txId: string; pool: string; refunds: boolean }> {
  const order = orderTicket(providers, ticket);
  const tracker = options.tracker ?? new Tracker(providers, ticket.exchange);
  const [status] = await tracker.status([ticket]);
  const exchange = await prepare(providers, ticket.exchange);
  const ledger = readLedger(toRuntimeState(await exchange.state(exchange.address)));
  const target = cancelTarget(ledger, order, status!.entries ?? [], ticket.pool);
  const { id, pool, refunds, entry } = target;
  const args = [
    fromHex(pool),
    order,
    entry.left,
    entry.tip,
    entry.origin,
    fromHex(ticket.secret!),
    randomField(),
  ];
  const still = (l: ExchangeLedger) =>
    refunds
      ? l.resting.member(id) && !l.queues.lookup(fromHex(pool)).member(id)
      : l.queues.lookup(fromHex(pool)).member(id);
  const landed = await namingEntry(
    providers,
    exchange,
    "cancelOrder",
    args,
    options,
    still,
    "cancel",
  );
  return { txId: landed.txId, pool, refunds };
}

/** Checks that a resting entry of an order can be queued again in `pool`: a refusal if not. */
export function checkRequeue(ledger: ExchangeLedger, entry: OrderEntry<Order>, pool: string) {
  if (!isHex32(pool)) refuse("A pool id is 64 hex characters");
  const at = fromHex(pool.toLowerCase());
  if (!ledger.pools.member(at)) refuse(`No pool ${pool} on this exchange`);
  const terms = ledger.pools.lookup(at);
  const forward = sellsA(terms, entry.order);
  if (forward === undefined) refuse("That pool doesn't trade the order's tokens");
  const { least } = leastOf(terms, forward!);
  if (entry.left < least)
    refuse(`That pool takes orders of at least ${least}, and ${entry.left} is left of this one`);
  const id = entryId(entry.order, entry.left, entry.tip, entry.origin);
  if (ledger.cancelled.member(orderId(entry.order)))
    refuse("The order is cancelled, so it can only be refunded");
  if (ledger.queues.lookup(at).member(id)) refuse("The order is queued in that pool already");
  if (!ledger.resting.member(id)) refuse("The order isn't resting");
}

/**
 * Queues what rests of an order again in `pool`, any pool of its tokens whose least order what's
 * left meets: worth doing once that pool would fill some of it. The entry is found from the ticket
 * and the chain. If it moves on before the requeue lands, it fails with code `entry changed`.
 */
export async function requeue(
  providers: Providers,
  ticket: Ticket,
  pool: string,
  options: EntryOptions = {},
): Promise<{ txId: string }> {
  const order = orderTicket(providers, ticket);
  if (!isHex32(pool)) refuse("A pool id is 64 hex characters");
  const tracker = options.tracker ?? new Tracker(providers, ticket.exchange);
  const [status] = await tracker.status([ticket]);
  const exchange = await prepare(providers, ticket.exchange);
  const ledger = readLedger(toRuntimeState(await exchange.state(exchange.address)));
  const resting = (status!.entries ?? [])
    .map((e) => named(order, e))
    .find(({ id }) => ledger.resting.member(id));
  if (resting === undefined) refuse("The order isn't resting");
  const { id, entry } = resting!;
  checkRequeue(ledger, entry, pool);
  const at = fromHex(pool.toLowerCase());
  const args = [at, order, entry.left, entry.tip, entry.origin];
  const still = (l: ExchangeLedger) => l.resting.member(id) && !l.queues.lookup(at).member(id);
  const landed = await namingEntry(providers, exchange, "requeue", args, options, still, "requeue");
  return { txId: landed.txId };
}
