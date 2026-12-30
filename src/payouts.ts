// Where each ticket's entry stands, the coins it was paid, and collecting them into the wallet.
//
// A settler makes each payout coin, and can't encrypt it to a key it only knows the public half
// of, so no wallet finds it by scanning. Its nonce is payoutNonce of the settlement's nonce, the
// entry's id and its turn, all in the settlement's public transcript, and its value is what the
// settlement minted. So the coin is recomputed from the ticket and the transaction, and accepted
// only if its commitment is among the transaction's outputs.
//
// The queues and the resting set know an order only by the hash of its entry, which changes each
// time a turn fills part of it. Each settlement publishes what it leaves resting, so an order is
// followed from entry to entry with nothing but its ticket and landed transactions, each step held
// to the hash the settlement stored, and nothing replayed.
import * as L from "@midnightntwrk/ledger-v9";

import { toRuntimeState } from "./assemble.ts";
import {
  type Exchange,
  openExchange,
  plainProver,
  type Providers,
  readState,
} from "./connector.ts";
import { entryId, entryNonce, type Order, orderId, readLedger, RESTING_TURN } from "./contract.ts";
import { fromHex, toHex } from "./hex.ts";
import {
  collapsedUpdate,
  contractTransactions,
  type IndexedTransaction,
  nullifierTransactions,
  tip,
  transactionByHash,
} from "./indexer.ts";
import type { OrderEntry } from "./math.ts";
import { checkedRest, outputCommitments, type Settlement, settlementsIn } from "./published.ts";
import {
  type Entry,
  entryOf,
  idHex,
  idOf,
  oneTimeKeys,
  parseTicket,
  type Ticket,
} from "./tickets.ts";
import { type CallOptions, refuse, send, SwapError } from "./transaction.ts";

/**
 * Where an entry stands. An order is `queued` while an entry of it waits in a queue, `waiting`
 * while one rests, perhaps filled in part, and then `filled` once the last of it is, or `refunded`
 * or `cancelled`.
 */
export type State =
  | "queued"
  | "waiting"
  | "filled"
  | "refunded"
  | "cancelled"
  | "deposited"
  | "withdrawn"
  | "collected"
  | "not found";

/** A coin an entry was paid, which its ticket's one-time key can spend. */
export interface Payout {
  /** Which of the pool's coins: its tokenA or tokenB wrapped, or its shares. */
  token: "a" | "b" | "shares";
  colour: string;
  value: bigint;
  nonce: string;
  /** The transaction that paid it. */
  hash: string;
  height: number;
  collected: boolean;
}

/**
 * An entry of an order in a queue or resting now: what a cancel or a requeue names. `id` is its
 * hash, as 64 hex characters.
 */
export interface LiveEntry extends Omit<OrderEntry<Order>, "order"> {
  id: string;
  state: "queued" | "resting";
  /** For a queued one, the pool and how many entries are ahead of it there. */
  pool?: string;
  place?: number;
}

/**
 * What has become of an order over all its turns so far, on any pools, in base units: `sold` of
 * what it sells has filled, for `received` of what it buys, `left` is still to sell, `refunded`
 * was paid back, and `tipped` went to settlers, with `tipLeft` of its tip still to go.
 */
export interface OrderProgress {
  sold: bigint;
  received: bigint;
  left: bigint;
  refunded: bigint;
  tipped: bigint;
  tipLeft: bigint;
  /** How many turns it has had. */
  turns: number;
}

export interface TicketStatus {
  ticket: Ticket;
  state: State;
  /**
   * The pool it's queued in now, or rested in last, or was last paid by. An order that rests can
   * be queued again in any pool of its tokens, so this may not be the ticket's own pool.
   */
  pool?: string;
  /** For a queued entry, how many entries are ahead of it in that pool's queue. */
  place?: number;
  /**
   * For an order, whether it's been cancelled: then none of its entries can queue again, and one
   * that rests waits only for its refund, which anyone can send.
   */
  cancelled?: boolean;
  /** For an order, its entries queued or resting now, the one to name first. */
  entries?: LiveEntry[];
  /** For an order, what's become of it so far. */
  progress?: OrderProgress;
  /**
   * Every coin the entry was paid, and those not yet collected. Its `token` is as the ticket's own
   * pool has them. An order filled in part is paid a coin at each turn that fills some of it, and
   * an identical copy of an order, which anyone can place, pays the same key, so this can be more
   * than one payout.
   */
  coins: Payout[];
  ready: Payout[];
}

/**
 * Follows the exchange for a set of tickets. Each call to `status` reads only what's landed since
 * the last, so an app can poll it.
 */
export class Tracker {
  private readonly providers: Providers;
  private readonly address: string;
  private exchange?: Exchange;
  private from = Number.POSITIVE_INFINITY;
  private next = 0;
  // Every settlement and cancellation seen, in the order they landed, and by the ids of the
  // entries each touched.
  private readonly seen: Settlement[] = [];
  private readonly byId = new Map<bigint, Settlement[]>();
  private readonly outputs = new Map<string, Set<string>>();

  constructor(providers: Providers, contractAddress: string) {
    this.providers = providers;
    this.address = contractAddress.toLowerCase();
  }

  private async scan(from: number) {
    this.exchange ??= await openExchange(this.providers, this.address);
    const { address, wrapper } = this.exchange;
    // A ticket older than what's been read means reading again from its height.
    if (from < this.from) {
      this.from = from;
      this.next = from;
      this.seen.length = 0;
      this.byId.clear();
    }
    this.next = await contractTransactions(this.providers.indexer, address, this.next, (tx) => {
      // If the read is cut off, the next goes on from here. What it reads twice is kept once.
      this.next = tx.height;
      for (const settlement of settlementsIn(tx, address, wrapper)) {
        const again = this.seen.some(
          (s) => s.hash === settlement.hash && s.entryPoint === settlement.entryPoint,
        );
        if (again) continue;
        this.seen.push(settlement);
        for (const id of new Set([...settlement.turns.keys(), ...settlement.tested])) {
          const list = this.byId.get(id) ?? [];
          list.push(settlement);
          this.byId.set(id, list);
        }
      }
    });
    return this.exchange;
  }

  private outputsOf(tx: IndexedTransaction) {
    let found = this.outputs.get(tx.hash);
    if (found === undefined) {
      found = outputCommitments(tx);
      this.outputs.set(tx.hash, found);
    }
    return found;
  }

  /** Where each ticket stands now. A ticket that isn't for this exchange and network is refused. */
  async status(tickets: Ticket[]): Promise<TicketStatus[]> {
    const parsed = tickets.map((t) => parseTicket(t));
    for (const t of parsed) {
      if (t.network !== this.providers.networkId)
        refuse(`A ticket is for ${t.network}, not ${this.providers.networkId}`);
      if (t.exchange !== this.address) refuse("A ticket is for another exchange");
    }
    if (parsed.length === 0) return [];
    // The state first, then what landed up to now, so an entry that leaves the queue in between
    // is found settled.
    const exchange = (this.exchange ??= await openExchange(this.providers, this.address));
    const ledger = readLedger(
      toRuntimeState(await readState(this.providers.indexer, exchange.address)),
    );
    await this.scan(Math.min(...parsed.map((t) => t.height)));
    const statuses = parsed.map((ticket) => this.statusOf(ticket, ledger, exchange));
    await this.markCollected(statuses);
    for (const s of statuses) readyOf(s);
    return statuses;
  }

  private statusOf(
    ticket: Ticket,
    ledger: ReturnType<typeof readLedger>,
    exchange: Exchange,
  ): TicketStatus {
    return entryStatus(ticket, ledger, exchange, this.touching(entryOf(ticket)), (tx) =>
      this.outputsOf(tx),
    );
  }

  // The settlements that touched any entry of this one, in the order they landed: those of each
  // id it's found under, until no settlement adds another.
  private touching(entry: Entry): Settlement[] {
    const order = this.seen.map((s, i) => [s, i] as const);
    const rank = new Map(order);
    let ids = new Set([idOf(entry)]);
    for (;;) {
      const found = [...new Set([...ids].flatMap((id) => this.byId.get(id) ?? []))].sort(
        (x, y) => rank.get(x)! - rank.get(y)!,
      );
      if (entry.kind !== "order") return found;
      const next = new Set(followOrder(entry.order, found).known.keys());
      if (next.size === ids.size) return found;
      ids = next;
    }
  }

  // A coin is collected once a landed transaction spent it, which its nullifier shows. Only a
  // short prefix of each is asked about, so the indexer can't tell which coins are being watched.
  private async markCollected(statuses: TicketStatus[]) {
    const coins = statuses.flatMap((s) =>
      s.coins.map((coin) => ({ coin, nullifier: nullifierOf(s.ticket, coin) })),
    );
    if (coins.length === 0) return;
    const { height } = await tip(this.providers.indexer);
    const from = Math.min(...coins.map((c) => c.coin.height));
    const prefixes = [...new Set(coins.map((c) => c.nullifier.slice(0, 8)))];
    const spent = new Set(
      (await nullifierTransactions(this.providers.indexer, prefixes, from, height)).map(
        (n) => n.nullifier,
      ),
    );
    for (const { coin, nullifier } of coins) coin.collected = spent.has(nullifier);
  }
}

/**
 * Sets what's ready to collect once each coin is marked. A ticket is "collected" when every coin
 * is and no more can come: an order filled in part with the rest queued or resting isn't yet.
 */
export function readyOf(s: TicketStatus): void {
  s.ready = s.coins.filter((c) => !c.collected);
  if (s.coins.length > 0 && s.ready.length === 0 && !s.entries?.length) s.state = "collected";
}

/** One turn or refund of an order, as followOrder reads it from a settlement. */
export interface OrderStep {
  settlement: Settlement;
  /** The id of the entry it took, and the entry. */
  id: bigint;
  entry: OrderEntry<Order>;
  /** A turn in a queue, numbered `turn`, or the refund of a resting entry. */
  kind: "turn" | "refund";
  turn: bigint;
  /** For a turn, what it left resting, if anything, and that entry's id. */
  rests?: { id: bigint; entry: OrderEntry<Order> };
}

/**
 * Follows an order through these settlements, which must be in the order they landed: from its
 * entry as placed, to what each turn left resting, by what the settlement published. A published
 * Rest is believed only if the settlement took the entry it names from its queue, and its values
 * are what that turn could leave: what's left and of the tip no more than before, the origin the
 * contract gives, and with the order the hash the settlement put in the resting set. Returns each
 * turn and refund in order, and every entry the order was found under, by id.
 */
export function followOrder(
  order: Order,
  settlements: Settlement[],
): { steps: OrderStep[]; known: Map<bigint, OrderEntry<Order>> } {
  const first: OrderEntry<Order> = { order, left: order.amountIn, tip: order.tip, origin: 0n };
  const known = new Map([[entryId(order, first.left, first.tip, 0n), first]]);
  const steps: OrderStep[] = [];
  for (const s of settlements) {
    if (s.entryPoint === "cancelOrder") {
      // A cancel tests the entry it names: a refund if that rested, and a mark if it was queued.
      for (const id of new Set(s.tested)) {
        const entry = known.get(id);
        if (entry !== undefined)
          steps.push({ settlement: s, id, entry, kind: "refund", turn: RESTING_TURN });
      }
      continue;
    }
    if (s.entryPoint !== "settle") continue;
    for (const [id, turn] of s.turns) {
      const entry = known.get(id);
      if (entry === undefined) continue;
      const step: OrderStep = { settlement: s, id, entry, kind: "turn", turn };
      for (const rest of s.rests) {
        if (rest.id !== id) continue;
        const next = checkedRest(entry, rest, fromHex(s.pool), turn);
        if (next === undefined) continue;
        step.rests = { id: rest.inserted, entry: next };
        known.set(rest.inserted, next);
        break;
      }
      steps.push(step);
    }
  }
  return { steps, known };
}

/**
 * Where a ticket's entry stands in `ledger`, and every coin `settlements`, those that read or
 * tested any id it was found under, in the order they landed, paid it: each recomputed, and kept
 * only if it's among its transaction's outputs. Not yet marked collected.
 */
export function entryStatus(
  ticket: Ticket,
  ledger: ReturnType<typeof readLedger>,
  exchange: Pick<Exchange, "address" | "wrapper">,
  settlements: Settlement[],
  outputsOf: (tx: IndexedTransaction) => Set<string>,
): TicketStatus {
  const entry = entryOf(ticket);
  const placed = fromHex(ticket.pool);
  const status: TicketStatus = { ticket, state: "not found", coins: [], ready: [] };
  if (!ledger.pools.member(placed)) return status;
  const terms = ledger.pools.lookup(placed);
  const colours = {
    a: L.rawTokenType(terms.tokenA, exchange.wrapper),
    b: L.rawTokenType(terms.tokenB, exchange.wrapper),
    shares: L.rawTokenType(placed, exchange.address),
  };
  const key = oneTimeKeys(ticket.seed).coinPublicKey;
  const coinsOf = (s: Settlement, id: bigint, turn: bigint) => {
    const found = paid(s, id, turn, key, colours, outputsOf(s.tx));
    for (const coin of found)
      if (!status.coins.some((c) => c.nonce === coin.nonce)) status.coins.push(coin);
    return found;
  };
  if (entry.kind !== "order") {
    // A deposit or a withdrawal joins its own pool's queue once, and leaves at its turn.
    const id = idOf(entry);
    if (ledger.queues.lookup(placed).member(id)) {
      const turn = ledger.queues.lookup(placed).lookup(id);
      const place = Number(turn - ledger.markets.lookup(placed).next);
      return { ...status, state: "queued", pool: ticket.pool, place };
    }
    let settled = false;
    for (const s of settlements) {
      const turn = s.turns.get(id);
      if (turn === undefined || s.pool !== ticket.pool) continue;
      settled = true;
      coinsOf(s, id, turn);
    }
    if (!settled) return status;
    const state =
      entry.kind === "withdrawal"
        ? "withdrawn"
        : status.coins.some((c) => c.token === "shares")
          ? "deposited"
          : "refunded";
    return { ...status, state, pool: ticket.pool };
  }

  const { order } = entry;
  const { steps, known } = followOrder(order, settlements);
  const paidIn = L.rawTokenType(order.sells, exchange.wrapper);
  const progress: OrderProgress = {
    sold: 0n,
    received: 0n,
    left: 0n,
    refunded: 0n,
    tipped: 0n,
    tipLeft: 0n,
    turns: 0,
  };
  let last: { state: State; pool: string } | undefined;
  let rested: string | undefined;
  for (const step of steps) {
    const coins = coinsOf(step.settlement, step.id, step.turn);
    const back = coins.filter((c) => c.colour === paidIn).reduce((sum, c) => sum + c.value, 0n);
    const out = coins.filter((c) => c.colour !== paidIn).reduce((sum, c) => sum + c.value, 0n);
    progress.received += out;
    progress.refunded += back;
    const pool = step.settlement.pool;
    if (step.kind === "refund") {
      // A mark pays nothing, and leaves the entry where it was.
      if (coins.length > 0) last = { state: "cancelled", pool };
      continue;
    }
    progress.turns++;
    if (step.rests !== undefined) {
      progress.sold += step.entry.left - step.rests.entry.left;
      progress.tipped += step.entry.tip - step.rests.entry.tip;
      rested = pool;
      continue;
    }
    // Leaving for good, filled whole or refunded, as its coin shows: a turn that says it left
    // without paying a coin is believed of nothing.
    if (coins.length === 0) continue;
    progress.tipped += step.entry.tip;
    const filled = out > 0n;
    if (filled) progress.sold += step.entry.left;
    last = { state: filled ? "filled" : "refunded", pool };
  }
  status.cancelled = ledger.cancelled.member(orderId(order));
  // Where its entries are now: an order may be queued in any pool of its tokens.
  const entries: LiveEntry[] = [];
  const pools = [...ledger.pools].map(([p]) => p);
  for (const [id, e] of known) {
    const at = pools.find((p) => ledger.queues.lookup(p).member(id));
    const live = { id: idHex(id), left: e.left, tip: e.tip, origin: e.origin };
    if (at !== undefined) {
      const turn = ledger.queues.lookup(at).lookup(id);
      const place = Number(turn - ledger.markets.lookup(at).next);
      entries.push({ ...live, state: "queued", pool: toHex(at), place });
    } else if (ledger.resting.member(id)) entries.push({ ...live, state: "resting" });
  }
  // The latest first: queued before resting, and later entries before earlier ones.
  entries.reverse().sort((x, y) => (x.state === y.state ? 0 : x.state === "queued" ? -1 : 1));
  progress.left = entries.reduce((sum, e) => sum + e.left, 0n);
  progress.tipLeft = entries.reduce((sum, e) => sum + e.tip, 0n);
  status.entries = entries;
  status.progress = progress;
  const [now] = entries;
  if (now?.state === "queued")
    return { ...status, state: "queued", pool: now.pool!, place: now.place! };
  if (now?.state === "resting")
    return { ...status, state: "waiting", ...(rested ? { pool: rested } : {}) };
  if (last === undefined) return status;
  return { ...status, state: last.state, pool: last.pool };
}

// The coins a settlement paid entry `id` at turn `turn`, recomputed and checked against its
// outputs.
function paid(
  s: Settlement,
  id: bigint,
  turn: bigint,
  key: string,
  colours: Record<Payout["token"], string>,
  outputs: Set<string>,
): Payout[] {
  const found: Payout[] = [];
  for (const nonce of s.nonces) {
    for (const index of [0, 1, 2]) {
      const coinNonce = toHex(entryNonce(nonce, id, turn, index));
      for (const mint of s.mints) {
        const coin = { type: mint.type, nonce: coinNonce, value: mint.value };
        if (!outputs.has(L.coinCommitment(coin, key))) continue;
        const token = (Object.keys(colours) as Payout["token"][]).find(
          (t) => colours[t] === mint.type,
        );
        if (token === undefined || found.some((f) => f.nonce === coinNonce)) continue;
        found.push({
          token,
          colour: mint.type,
          value: mint.value,
          nonce: coinNonce,
          hash: s.hash,
          height: s.height,
          collected: false,
        });
      }
    }
  }
  return found;
}

const nullifierOf = (ticket: Ticket, coin: Payout) =>
  L.coinNullifier(
    { type: coin.colour, nonce: coin.nonce, value: coin.value },
    oneTimeKeys(ticket.seed).coinSecretKey,
  );

/** Where each ticket stands now: see Tracker, which an app that polls should keep. */
export const ticketStatus = (providers: Providers, contractAddress: string, tickets: Ticket[]) =>
  new Tracker(providers, contractAddress).status(tickets);

export interface CollectOptions extends CallOptions {
  /** A tracker to reuse, so the exchange isn't read again from each ticket's height. */
  tracker?: Tracker;
}

/**
 * Moves every coin these tickets were paid and haven't collected into the connected wallet, in one
 * transaction whose fee the wallet pays. The wallet then shows them as usual.
 */
export async function collect(
  providers: Providers,
  contractAddress: string,
  tickets: Ticket[],
  options: CollectOptions = {},
): Promise<{ txId: string; coins: Payout[] }> {
  const tracker = options.tracker ?? new Tracker(providers, contractAddress);
  const statuses = await tracker.status(tickets);
  const ready = statuses.filter((s) => s.ready.length > 0);
  if (ready.length === 0) refuse("None of these tickets has a coin ready to collect");
  const coins = ready.flatMap((s) => s.ready);
  const build = async () => {
    // Every coin's spend proves against the same tree, brought up to the tip.
    const end = (await tip(providers.indexer)).zswapEnd;
    const txs = new Map<string, IndexedTransaction>();
    let offer: L.UnprovenOffer | undefined;
    const add = (o: L.UnprovenOffer) => (offer = offer === undefined ? o : offer.merge(o));
    // An order filled over several turns is paid by a transaction at each, so the coins are found
    // by the transaction that paid them, each from its own place in the tree.
    const paidTogether = ready.flatMap(({ ticket, ready: coins }) =>
      [...new Set(coins.map((c) => c.hash))].map((hash) => ({
        ticket,
        mine: coins.filter((c) => c.hash === hash),
      })),
    );
    for (const { ticket, mine } of paidTogether) {
      const keys = oneTimeKeys(ticket.seed);
      const paidBy = await settlementTx(providers, mine[0]!.hash, txs);
      let local = new L.ZswapLocalState();
      if (paidBy.zswapStart > 0)
        local = local.applyCollapsedUpdate(await update(providers, 0, paidBy.zswapStart - 1));
      for (const coin of mine)
        local = local.watchFor(keys.coinPublicKey, {
          type: coin.colour,
          nonce: coin.nonce,
          value: coin.value,
        });
      local = local.replayEvents(
        keys,
        paidBy.zswapEvents.map((raw) => L.Event.deserialize(fromHex(raw))),
      );
      if (end > paidBy.zswapEnd)
        local = local.applyCollapsedUpdate(await update(providers, paidBy.zswapEnd, end - 1));
      for (const coin of mine) {
        const held = [...local.coins].find(
          (c) => c.nonce === coin.nonce && c.type === coin.colour && c.value === coin.value,
        );
        if (held === undefined)
          throw new Error(`The chain has no coin ${coin.nonce} for this ticket`);
        const [next, input] = local.spend(keys, held, 0);
        local = next;
        // One coin out for each coin in, so no output can pass what one coin holds.
        const mineOut = L.createShieldedCoinInfo(coin.colour, coin.value);
        const output = L.ZswapOutput.new(
          mineOut,
          0,
          providers.wallet.coinPublicKey,
          providers.wallet.encryptionPublicKey,
        );
        add(L.ZswapOffer.fromInput(input, coin.colour, coin.value));
        add(L.ZswapOffer.fromOutput(output, coin.colour, coin.value));
      }
    }
    return L.Transaction.fromParts(providers.networkId, offer);
  };
  const landed = await send(providers, () => plainProver(providers), build, options);
  return { txId: landed.txId, coins };
}

const update = async (providers: Providers, start: number, end: number) =>
  L.MerkleTreeCollapsedUpdate.deserialize(
    fromHex(await collapsedUpdate(providers.indexer, start, end)),
  );

async function settlementTx(
  providers: Providers,
  hash: string,
  cache: Map<string, IndexedTransaction>,
) {
  let found = cache.get(hash);
  if (found === undefined) {
    found = await transactionByHash(providers.indexer, hash);
    if (found === undefined)
      throw new SwapError(`The indexer no longer has transaction ${hash}`, "failed");
    cache.set(hash, found);
  }
  return found;
}
