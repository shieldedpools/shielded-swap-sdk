// A ticket is everything needed to find, cancel and collect what an entry is paid: the seed of the
// one-time key it pays, the secret that cancels an order, and the entry itself. It is secret, and
// it is the only copy: whoever holds it can take the payout, and losing it loses the payout.
import * as L from "@midnightntwrk/ledger-v9";

import {
  cancelHash,
  type Deposit,
  depositId,
  entryId,
  type Order,
  type Withdrawal,
  withdrawalId,
} from "./contract.ts";
import { fromHex, isHex32, toHex } from "./hex.ts";

export type TicketKind = "order" | "deposit" | "withdrawal";

/** A ticket as JSON. Every amount is a decimal string, and every key and id 64 hex characters. */
export interface Ticket {
  version: 3;
  kind: TicketKind;
  /** The network and exchange it's for. */
  network: string;
  exchange: string;
  /**
   * The pool it was placed in. An order that rests can be queued again in any pool of its tokens,
   * so it may be settled in another: see TicketStatus's `pool`.
   */
  pool: string;
  /** The seed of the one-time key the entry pays. Secret. */
  seed: string;
  /** For an order, the secret that cancels it. Secret. */
  secret?: string;
  /**
   * The entry's amounts and flags, without what's derived from `seed` and `secret`. An order's
   * `sells` and `buys` are raw token types, as 64 hex characters.
   */
  entry: Record<string, string | boolean>;
  /**
   * The entry's id in its pool's queue as it joined, which `entryOf` recomputes and checks. An
   * order that rests and fills in part is stored under other ids after that, which a tracker
   * finds from the chain: see TicketStatus's `entries`.
   */
  id: string;
  /** The chain's height just before the entry was sent: its outcome is later. */
  height: number;
  createdAt: string;
}

export type Entry =
  | { kind: "order"; order: Order }
  | { kind: "deposit"; deposit: Deposit }
  | { kind: "withdrawal"; withdrawal: Withdrawal };

/** The one-time key a ticket's seed makes. */
export const oneTimeKeys = (seed: string) => L.ZswapSecretKeys.fromSeed(fromHex(seed));
const keyOf = (seed: string) => ({ bytes: L.encodeCoinPublicKey(oneTimeKeys(seed).coinPublicKey) });

const big = (entry: Ticket["entry"], name: string): bigint => {
  const value = entry[name];
  if (typeof value !== "string" || !/^\d+$/.test(value))
    throw new Error(`A ticket's ${name} isn't an amount`);
  return BigInt(value);
};
const token = (entry: Ticket["entry"], name: string): Uint8Array => {
  const value = entry[name];
  if (!isHex32(value)) throw new Error(`A ticket's ${name} isn't a token`);
  return fromHex(value);
};
const flag = (entry: Ticket["entry"], name: string): boolean => {
  const value = entry[name];
  if (typeof value !== "boolean") throw new Error(`A ticket's ${name} isn't true or false`);
  return value;
};

/** The entry a ticket stands for, rebuilt from its seed and secret, so nothing else is trusted. */
export function entryOf(ticket: Ticket): Entry {
  const { entry, id } = rebuild(ticket);
  if (idHex(id) !== ticket.id) throw new Error("A ticket's id doesn't match its entry");
  return entry;
}

function rebuild(ticket: Ticket): { entry: Entry; id: bigint } {
  const to = keyOf(ticket.seed);
  const entry = ticket.entry;
  if (entry === null || typeof entry !== "object") throw new Error("A ticket with no entry");
  let rebuilt: Entry;
  let id: bigint;
  if (ticket.kind === "order") {
    if (!isHex32(ticket.secret)) throw new Error("An order's ticket has no cancel secret");
    const order: Order = {
      sells: token(entry, "sells"),
      buys: token(entry, "buys"),
      amountIn: big(entry, "amountIn"),
      tip: big(entry, "tip"),
      leastOut: big(entry, "leastOut"),
      waits: flag(entry, "waits"),
      to,
      cancelHash: cancelHash(fromHex(ticket.secret)),
    };
    rebuilt = { kind: "order", order };
    id = entryId(order, order.amountIn, order.tip, 0n);
  } else if (ticket.kind === "deposit") {
    const deposit: Deposit = {
      amountA: big(entry, "amountA"),
      amountB: big(entry, "amountB"),
      tipA: big(entry, "tipA"),
      tipB: big(entry, "tipB"),
      leastShares: big(entry, "leastShares"),
      to,
      salt: big(entry, "salt"),
    };
    rebuilt = { kind: "deposit", deposit };
    id = depositId(deposit);
  } else {
    const withdrawal: Withdrawal = {
      shares: big(entry, "shares"),
      tipA: big(entry, "tipA"),
      tipB: big(entry, "tipB"),
      to,
      salt: big(entry, "salt"),
    };
    rebuilt = { kind: "withdrawal", withdrawal };
    id = withdrawalId(withdrawal);
  }
  return { entry: rebuilt, id };
}

export const idHex = (id: bigint) => id.toString(16).padStart(64, "0");
/** An entry's id in its queue as it joined: for an order, its entry as placed. */
export const idOf = (entry: Entry): bigint =>
  entry.kind === "order"
    ? entryId(entry.order, entry.order.amountIn, entry.order.tip, 0n)
    : entry.kind === "deposit"
      ? depositId(entry.deposit)
      : withdrawalId(entry.withdrawal);

/** Makes a ticket for a new entry, with a fresh seed, and a fresh secret for an order. */
export function newTicket(
  where: { network: string; exchange: string; pool: string; height: number },
  kind: TicketKind,
  fields: Record<string, bigint | boolean | string>,
  random: () => Uint8Array,
): { ticket: Ticket; entry: Entry } {
  const entry = Object.fromEntries(
    Object.entries(fields).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v]),
  );
  const draft: Ticket = {
    version: 3,
    kind,
    ...where,
    seed: toHex(random()),
    ...(kind === "order" ? { secret: toHex(random()) } : {}),
    entry,
    id: "",
    createdAt: new Date().toISOString(),
  };
  const { entry: rebuilt, id } = rebuild(draft);
  return { ticket: { ...draft, id: idHex(id) }, entry: rebuilt };
}

/** Checks that something read back from storage is a ticket, and returns it. */
export function parseTicket(value: unknown): Ticket {
  const t = (typeof value === "string" ? JSON.parse(value) : value) as Ticket;
  if (t === null || typeof t !== "object") throw new Error("Not a ticket");
  if ((t.version as number) === 1)
    throw new Error(
      "A ticket of version 1, from an exchange before orders named their tokens: this SDK can't use it",
    );
  if ((t.version as number) === 2)
    throw new Error(
      "A ticket of version 2, from an exchange before entries tipped their settlers: this SDK can't use it",
    );
  if (t.version !== 3) throw new Error("Not a ticket of this version");
  if (!["order", "deposit", "withdrawal"].includes(t.kind))
    throw new Error("A ticket of an unknown kind");
  if (
    typeof t.network !== "string" ||
    !isHex32(t.exchange) ||
    !isHex32(t.pool) ||
    !isHex32(t.seed) ||
    !isHex32(t.id)
  ) {
    throw new Error("A ticket with a malformed network, address, pool, seed or id");
  }
  if (!Number.isSafeInteger(t.height) || t.height < 0)
    throw new Error("A ticket with a malformed height");
  entryOf(t);
  return t;
}
