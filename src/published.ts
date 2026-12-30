// What anyone can learn about the exchange from landed transactions alone, with nobody's secret:
// the entries placed, each settlement's nonce, the turns it read, what it left resting and the
// coins it minted. From these and a ticket, payouts.ts follows an order from entry to entry and
// recomputes the coins it was paid.
//
// placeOrders, addLiquidity and removeLiquidity look their entries up in a set that is always
// empty, settlements look their nonce up the same way, and each entry a settlement leaves resting
// is looked up as a Rest, so each is in the call's public transcript as a cell pushed just before
// a `member`, under the set's field.
import * as R from "@midnightntwrk/compact-runtime-v1";
import * as L from "@midnightntwrk/ledger-v9";

import {
  type Deposit,
  depositId,
  entryId,
  type Order,
  originOf,
  type Withdrawal,
  withdrawalId,
} from "./contract.ts";
import { fromHex, toHex } from "./hex.ts";
import type { IndexedTransaction } from "./indexer.ts";
import type { OrderEntry } from "./math.ts";

// The exchange's ledger fields, as contract-info.json numbers them. A unit test checks these.
export const FIELD = {
  pools: 1,
  queues: 3,
  publishedOrders: 4,
  publishedNonces: 5,
  publishedRests: 6,
  resting: 7,
  cancelled: 8,
  publishedDeposits: 9,
  publishedWithdrawals: 10,
};

type Transcript = L.Transcript<L.AlignedValue>;
type Op = L.Op<L.AlignedValue>;
/** A contract call in a landed transaction, with the transcripts of it that applied. */
export type PublicCall = { address: string; entryPoint: string; transcripts: Transcript[] };

/** The contract calls of a landed transaction that applied, in order. */
export function publicCalls(tx: IndexedTransaction): PublicCall[] {
  if (tx.status === "FAILURE") return [];
  const failed = new Set(tx.segments.filter((s) => !s.success).map((s) => s.id));
  const parsed = L.Transaction.deserialize("signature", "proof", "binding", fromHex(tx.raw));
  const calls: PublicCall[] = [];
  for (const [segment, intent] of parsed.intents ?? []) {
    for (const action of intent.actions) {
      if (!(action instanceof L.ContractCall)) continue;
      const transcripts = [
        action.guaranteedTranscript,
        failed.has(segment) ? undefined : action.fallibleTranscript,
      ];
      calls.push({
        address: action.address,
        entryPoint: String(action.entryPoint),
        transcripts: transcripts.filter((t) => t !== undefined),
      });
    }
  }
  return calls;
}

/** The commitments of every shielded coin a landed transaction created. */
export function outputCommitments(tx: IndexedTransaction): Set<string> {
  const failed = new Set(tx.segments.filter((s) => !s.success).map((s) => s.id));
  const parsed = L.Transaction.deserialize("signature", "proof", "binding", fromHex(tx.raw));
  const offers = [
    parsed.guaranteedOffer,
    ...[...(parsed.fallibleOffer ?? [])].filter(([s]) => !failed.has(s)).map(([, o]) => o),
  ];
  return new Set(
    offers.flatMap((o) =>
      o === undefined
        ? []
        : [...o.outputs.map((x) => x.commitment), ...o.transients.map((x) => x.commitment)],
    ),
  );
}

const isObject = (op: Op): op is Exclude<Op, string> => typeof op === "object";
const topField = (key: L.Key, field: number) =>
  key.tag === "value" &&
  key.value.value.length === 1 &&
  (key.value.value[0]!.length === 0 ? 0 : key.value.value[0]![0]!) === field;

/** The cells a transcript tests for membership of the top-level set `field`, in order. */
export function membersTested(transcript: Transcript, field: number): Uint8Array[][] {
  return membersAt(transcript.program, field).map(({ cell }) => cell);
}

// Each cell tested for membership of `field`, with the place in `ops` of its `member`.
function membersAt(ops: Op[], field: number): { at: number; cell: Uint8Array[] }[] {
  const found: { at: number; cell: Uint8Array[] }[] = [];
  for (let i = 0; i + 3 < ops.length; i++) {
    const [dup, idx, push, member] = ops.slice(i, i + 4) as [Op, Op, Op, Op];
    if (!isObject(dup) || !("dup" in dup) || dup.dup.n !== 0) continue;
    if (
      !isObject(idx) ||
      !("idx" in idx) ||
      idx.idx.pushPath ||
      idx.idx.path.length !== 1 ||
      !topField(idx.idx.path[0]!, field)
    )
      continue;
    if (
      !isObject(push) ||
      !("push" in push) ||
      push.push.value.tag !== "cell" ||
      member !== "member"
    )
      continue;
    found.push({ at: i + 3, cell: [...push.push.value.content.value] });
  }
  return found;
}

/**
 * Whether `ops`, after place `from`, insert `id` into the queue of `pool`: the next path pushed
 * into `queues[pool]`, and the first field pushed after it.
 */
function queuedAfter(ops: Op[], from: number, pool: Uint8Array, id: bigint): boolean {
  for (let i = from + 1; i < ops.length; i++) {
    const op = ops[i]!;
    if (!isObject(op) || !("idx" in op) || !op.idx.pushPath) continue;
    const [top, key] = op.idx.path;
    if (op.idx.path.length !== 2 || !topField(top!, FIELD.queues) || key?.tag !== "value") continue;
    const keyed = decode((v) => take(B32, v), [...key.value.value]);
    if (keyed === undefined || toHex(keyed) !== toHex(pool)) return false;
    for (let j = i + 1; j < ops.length; j++) {
      const push = ops[j]!;
      if (!isObject(push) || !("push" in push) || push.push.value.tag !== "cell") continue;
      const { value, alignment } = push.push.value.content;
      if (alignment.length !== 1 || alignment[0]!.tag !== "atom") return false;
      if (alignment[0]!.value.tag !== "field") return false;
      return R.CompactTypeField.fromValue([...value]) === id;
    }
    return false;
  }
  return false;
}

/** The field elements a transcript tests for membership of any set, such as resting orders. */
export function fieldsTested(transcript: Transcript): bigint[] {
  const found: bigint[] = [];
  const ops = transcript.program;
  for (let i = 0; i + 1 < ops.length; i++) {
    const [push, member] = [ops[i]!, ops[i + 1]!];
    if (
      !isObject(push) ||
      !("push" in push) ||
      push.push.value.tag !== "cell" ||
      member !== "member"
    )
      continue;
    const { value, alignment } = push.push.value.content;
    if (
      alignment.length === 1 &&
      alignment[0]!.tag === "atom" &&
      alignment[0]!.value.tag === "field"
    ) {
      found.push(R.CompactTypeField.fromValue([...value]));
    }
  }
  return found;
}

const U64 = new R.CompactTypeUnsignedInteger((1n << 64n) - 1n, 8);

/**
 * The numbers a transcript read from a queue, by the id of the entry: `queues[pool][id]`, its
 * turn, which a settlement checks against the market's next.
 */
export function turnsRead(transcript: Transcript): Map<bigint, bigint> {
  const found = new Map<bigint, bigint>();
  const ops = transcript.program;
  for (let i = 0; i + 1 < ops.length; i++) {
    const [idx, popeq] = [ops[i]!, ops[i + 1]!];
    if (
      !isObject(idx) ||
      !("idx" in idx) ||
      !isObject(popeq) ||
      !("popeq" in popeq) ||
      popeq.popeq.result === null
    )
      continue;
    const key = idx.idx.path.at(-1);
    if (key?.tag !== "value" || key.value.alignment.length !== 1) continue;
    const atom = key.value.alignment[0]!;
    if (atom.tag !== "atom" || atom.value.tag !== "field") continue;
    found.set(
      R.CompactTypeField.fromValue([...key.value.value]),
      U64.fromValue([...popeq.popeq.result.value]),
    );
  }
  return found;
}

// The entry types, field by field as Types.compact declares them, for decoding published cells.
const B32 = new R.CompactTypeBytes(32);
const take = <T>(type: { fromValue(v: Uint8Array[]): T }, v: Uint8Array[]) => type.fromValue(v);
const key = (v: Uint8Array[]) => ({ bytes: take(B32, v) });
const decoders = {
  order: (v: Uint8Array[]): Order => ({
    sells: take(B32, v),
    buys: take(B32, v),
    amountIn: take(U64, v),
    tip: take(U64, v),
    leastOut: take(U64, v),
    waits: take(R.CompactTypeBoolean, v),
    to: key(v),
    cancelHash: take(R.CompactTypeField, v),
  }),
  deposit: (v: Uint8Array[]): Deposit => ({
    amountA: take(U64, v),
    amountB: take(U64, v),
    tipA: take(U64, v),
    tipB: take(U64, v),
    leastShares: take(U64, v),
    to: key(v),
    salt: take(R.CompactTypeField, v),
  }),
  withdrawal: (v: Uint8Array[]): Withdrawal => ({
    shares: take(U64, v),
    tipA: take(U64, v),
    tipB: take(U64, v),
    to: key(v),
    salt: take(R.CompactTypeField, v),
  }),
};
const decode = <T>(decoder: (v: Uint8Array[]) => T, cell: Uint8Array[]): T | undefined => {
  const v = [...cell];
  try {
    const value = decoder(v);
    return v.length === 0 ? value : undefined;
  } catch {
    return undefined;
  }
};

/** An entry as it joined a queue. */
export type Published =
  | { kind: "order"; pool: string; order: Order }
  | { kind: "deposit"; pool: string; deposit: Deposit }
  | { kind: "withdrawal"; pool: string; withdrawal: Withdrawal };

/**
 * The entries a transaction put in the exchange's queues, as they joined: an order with all of it
 * and its tip left. A call tests its pool for membership of
 * `pools`, then its entry for membership of the published set, for each entry it places: once for
 * addLiquidity and removeLiquidity, and once for each order placeOrders places, as an unused leg
 * does neither. So the n-th pool goes with the n-th entry. Each pair is then held to the call's
 * insert of the entry's id into that pool's queue, so that an entry is never read as another
 * pool's.
 */
export function entriesPublished(calls: PublicCall[], exchange: string): Published[] {
  const found: Published[] = [];
  const kinds = {
    placeOrders: "order",
    addLiquidity: "deposit",
    removeLiquidity: "withdrawal",
  } as const;
  const fields = {
    order: FIELD.publishedOrders,
    deposit: FIELD.publishedDeposits,
    withdrawal: FIELD.publishedWithdrawals,
  };
  for (const call of calls) {
    const kind = kinds[call.entryPoint as keyof typeof kinds];
    if (call.address !== exchange || kind === undefined) continue;
    // A call's ops, from whichever of its transcripts applied, in the order they ran.
    const ops = call.transcripts.flatMap((t) => t.program);
    const pools = membersAt(ops, FIELD.pools);
    for (const [n, { at, cell }] of membersAt(ops, fields[kind]).entries()) {
      // Its pool is tested before it, and the next entry's after it.
      const [tested, next] = [pools[n], pools[n + 1]];
      if (tested === undefined || tested.at > at || (next !== undefined && next.at < at)) break;
      const pool = decode((v) => take(B32, v), tested.cell);
      if (pool === undefined) break;
      const entry =
        kind === "order"
          ? mapped(decode(decoders.order, cell), (order) => ({
              kind,
              order,
              id: entryId(order, order.amountIn, order.tip, 0n),
            }))
          : kind === "deposit"
            ? mapped(decode(decoders.deposit, cell), (deposit) => ({
                kind,
                deposit,
                id: depositId(deposit),
              }))
            : mapped(decode(decoders.withdrawal, cell), (withdrawal) => ({
                kind,
                withdrawal,
                id: withdrawalId(withdrawal),
              }));
      if (entry === undefined || !queuedAfter(ops, at, pool, entry.id)) continue;
      const { id: _, ...published } = entry;
      found.push({ ...published, pool: toHex(pool) } as Published);
    }
  }
  return found;
}
const mapped = <T, U>(value: T | undefined, f: (value: T) => U) =>
  value === undefined ? undefined : f(value);

/**
 * What a settlement says it left resting of entry `id`: the entry with `left` of it, `tip` of its
 * tip and `origin`, and the id it put in the resting set, `inserted`. Nothing here is checked:
 * with the entry's order, entryId(order, left, tip, origin) must be `inserted`, and the
 * settlement must have taken `id` from its queue, before it can be believed.
 */
export interface PublishedRest {
  id: bigint;
  left: bigint;
  tip: bigint;
  origin: bigint;
  inserted: bigint;
}

/**
 * The entry a published Rest says `entry` left resting at its turn number `turn` in `pool`, if
 * that's an entry the turn could leave: the order waits, what's left of it and of its tip is no
 * more than before and some is left, the origin is the turn's or, with nothing filled or tipped,
 * the one it had, and entryId of it is the id the settlement put in the resting set. Undefined
 * otherwise. The caller must know that the settlement took `entry` from its queue at that turn.
 */
export function checkedRest<O extends Order>(
  entry: OrderEntry<O>,
  rest: PublishedRest,
  pool: Uint8Array,
  turn: bigint,
): OrderEntry<O> | undefined {
  const { order } = entry;
  if (!order.waits || rest.left <= 0n || rest.left > entry.left || rest.tip > entry.tip)
    return undefined;
  const renamed = rest.origin === originOf(pool, turn);
  const kept =
    entry.origin !== 0n &&
    rest.origin === entry.origin &&
    rest.left === entry.left &&
    rest.tip === entry.tip;
  if (!renamed && !kept) return undefined;
  if (entryId(order, rest.left, rest.tip, rest.origin) !== rest.inserted) return undefined;
  if (rest.id !== entryId(order, entry.left, entry.tip, entry.origin)) return undefined;
  return { order, left: rest.left, tip: rest.tip, origin: rest.origin };
}

/**
 * For each settle call of the exchange among `calls`, the pool it settled, the turn of each entry
 * it took by id, and what it says it left resting, unchecked.
 */
export function settlesOfCalls(
  calls: PublicCall[],
  exchange: string,
): { pool: string; turns: Map<bigint, bigint>; rests: PublishedRest[] }[] {
  const found: { pool: string; turns: Map<bigint, bigint>; rests: PublishedRest[] }[] = [];
  for (const call of calls) {
    if (call.address !== exchange || call.entryPoint !== "settle") continue;
    for (const transcript of call.transcripts) {
      const [pool] = membersTested(transcript, FIELD.pools);
      const decoded = pool && decode((v) => take(B32, v), pool);
      if (decoded === undefined) continue;
      found.push({
        pool: toHex(decoded),
        turns: turnsRead(transcript),
        rests: restsIn(transcript),
      });
    }
  }
  return found;
}

const restDecoder = (v: Uint8Array[]) => ({
  id: take(R.CompactTypeField, v),
  left: take(U64, v),
  tip: take(U64, v),
  origin: take(R.CompactTypeField, v),
});

// The field element `ops` insert into the top-level set `field` first after place `from` and
// before place `until`: a path pushed to the set, its key as one field, a null value, and `ins`.
function insertedBetween(ops: Op[], from: number, until: number, field: number) {
  for (let i = from + 1; i + 3 < until; i++) {
    const [idx, key, value, ins] = ops.slice(i, i + 4) as [Op, Op, Op, Op];
    if (!isObject(idx) || !("idx" in idx) || !idx.idx.pushPath || idx.idx.cached) continue;
    if (idx.idx.path.length !== 1 || !topField(idx.idx.path[0]!, field)) continue;
    if (!isObject(key) || !("push" in key) || key.push.value.tag !== "cell") return undefined;
    const { value: atoms, alignment } = key.push.value.content;
    if (alignment.length !== 1 || alignment[0]!.tag !== "atom") return undefined;
    if (alignment[0]!.value.tag !== "field") return undefined;
    if (!isObject(value) || !("push" in value) || value.push.value.tag !== "null") return undefined;
    if (!isObject(ins) || !("ins" in ins)) return undefined;
    return decode((v) => take(R.CompactTypeField, v), [...atoms]);
  }
  return undefined;
}

/**
 * What a settlement's transcript says it left resting, in the order its slots ran: each lookup of
 * a Rest in the always-empty publishedRests, with the id the resting set's insert after it, and
 * before the next, put there. One that's malformed, or has no such insert, is left out.
 */
export function restsIn(transcript: Transcript): PublishedRest[] {
  const ops = transcript.program;
  const lookups = membersAt(ops, FIELD.publishedRests);
  const found: PublishedRest[] = [];
  for (const [n, { at, cell }] of lookups.entries()) {
    const rest = decode(restDecoder, cell);
    if (rest === undefined) continue;
    const until = lookups[n + 1]?.at ?? ops.length;
    const inserted = insertedBetween(ops, at, until, FIELD.resting);
    if (inserted !== undefined) found.push({ ...rest, inserted });
  }
  return found;
}

/** A coin a transaction minted, before anyone knows whose: its colour and value. */
export type Mint = { type: string; value: bigint };

/** What a transaction minted: the wrapper's coins, and the exchange's share coins. */
export function mints(calls: PublicCall[], exchange: string, wrapper: string): Mint[] {
  const found: Mint[] = [];
  for (const call of calls) {
    for (const { effects } of call.transcripts) {
      if (call.address === wrapper && call.entryPoint === "shield") {
        for (const [type, value] of effects.unshieldedInputs) {
          if (type.tag === "unshielded")
            found.push({ type: L.rawTokenType(fromHex(type.raw), wrapper), value });
        }
      } else if (call.address === exchange) {
        for (const [domain, value] of effects.shieldedMints)
          found.push({ type: L.rawTokenType(fromHex(domain), exchange), value });
      }
    }
  }
  return found;
}

/** A settlement or a cancellation, as anyone can read it from a landed transaction. */
export interface Settlement {
  hash: string;
  height: number;
  entryPoint: string;
  /** The pool it named: for a settlement, the one whose queue it settled. */
  pool: string;
  nonces: bigint[];
  /** The turn of each entry it settled, by id. */
  turns: Map<bigint, bigint>;
  /** The ids it tested for membership: for a cancellation, the entry's and its order's mark. */
  tested: bigint[];
  /** What it says each entry it settled left resting, unchecked: see PublishedRest. */
  rests: PublishedRest[];
  /** The tips it paid, by raw token type, and the user address each went to. */
  tips: { token: string; to: string; value: bigint }[];
  mints: Mint[];
  tx: IndexedTransaction;
}

const SETTLING = new Set(["settle", "settleDeposit", "settleWithdrawal", "cancelOrder"]);

/** The tips a transcript pays: the unshielded tokens it claims to send to users. */
export function tipsPaid(transcript: Transcript): { token: string; to: string; value: bigint }[] {
  const found: { token: string; to: string; value: bigint }[] = [];
  for (const [[type, to], value] of transcript.effects.claimedUnshieldedSpends) {
    if (type.tag === "unshielded" && to.tag === "user")
      found.push({ token: type.raw, to: to.address, value });
  }
  return found;
}

/** The settlements and cancellations in a landed transaction. */
export function settlementsIn(
  tx: IndexedTransaction,
  exchange: string,
  wrapper: string,
): Settlement[] {
  if (tx.status === "FAILURE") return [];
  return settlementsOfCalls(publicCalls(tx), exchange, wrapper, tx);
}

/** The settlements and cancellations among a landed transaction's calls. */
export function settlementsOfCalls(
  calls: PublicCall[],
  exchange: string,
  wrapper: string,
  tx: IndexedTransaction,
): Settlement[] {
  const found: Settlement[] = [];
  const minted = mints(calls, exchange, wrapper);
  for (const call of calls) {
    if (call.address !== exchange || !SETTLING.has(call.entryPoint)) continue;
    for (const transcript of call.transcripts) {
      const nonces = membersTested(transcript, FIELD.publishedNonces).map((cell) =>
        R.CompactTypeField.fromValue([...cell]),
      );
      const [pool] = membersTested(transcript, FIELD.pools);
      if (nonces.length === 0 || pool === undefined) continue;
      found.push({
        hash: tx.hash,
        height: tx.height,
        entryPoint: call.entryPoint,
        pool: toHex(B32.fromValue([...pool])),
        nonces,
        turns: turnsRead(transcript),
        tested: fieldsTested(transcript),
        rests: restsIn(transcript),
        tips: tipsPaid(transcript),
        mints: minted,
        tx,
      });
    }
  }
  return found;
}
