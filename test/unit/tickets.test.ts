import assert from "node:assert/strict";
import { describe, it } from "node:test";

import * as L from "@midnightntwrk/ledger-v9";

import { cancelHash, depositId, entryId, withdrawalId } from "../../src/contract.ts";
import { randomBytes } from "../../src/hex.ts";
import { entryOf, newTicket, parseTicket, type Ticket } from "../../src/tickets.ts";

const TOKENS = { sells: "01".repeat(32), buys: "02".repeat(32) };
const where = {
  network: "undeployed",
  exchange: "ab".repeat(32),
  pool: "cd".repeat(32),
  height: 12,
};

describe("tickets", () => {
  it("round-trip through JSON, and rebuild the same order from the seed and secret", () => {
    const { ticket, entry } = newTicket(
      where,
      "order",
      { ...TOKENS, amountIn: 10n, tip: 3n, leastOut: 9n, waits: true },
      () => randomBytes(),
    );
    const back = parseTicket(JSON.parse(JSON.stringify(ticket)));
    assert.deepEqual(back, ticket);
    const rebuilt = entryOf(back);
    assert.deepEqual(rebuilt, entry);
    if (rebuilt.kind !== "order") throw new Error("not an order");
    assert.equal(rebuilt.order.cancelHash, cancelHash(Buffer.from(ticket.secret!, "hex")));
    const key = L.ZswapSecretKeys.fromSeed(Buffer.from(ticket.seed, "hex")).coinPublicKey;
    assert.deepEqual(rebuilt.order.to.bytes, L.encodeCoinPublicKey(key));
    // Its id is its entry's as placed: all of it and its tip left, origin 0.
    assert.equal(rebuilt.order.tip, 3n);
    assert.equal(ticket.id, entryId(rebuilt.order, 10n, 3n, 0n).toString(16).padStart(64, "0"));
    assert.deepEqual(rebuilt.order.sells, new Uint8Array(32).fill(1));
    assert.deepEqual(rebuilt.order.buys, new Uint8Array(32).fill(2));
    assert.equal(ticket.version, 3);
  });

  it("parse from a string too, for deposits and withdrawals", () => {
    const { ticket, entry } = newTicket(
      where,
      "deposit",
      { amountA: 5n, amountB: 6n, tipA: 1n, tipB: 0n, leastShares: 7n, salt: 99n },
      () => randomBytes(),
    );
    const back = parseTicket(JSON.stringify(ticket));
    if (entry.kind !== "deposit") throw new Error("not a deposit");
    assert.equal(back.id, depositId(entry.deposit).toString(16).padStart(64, "0"));
    assert.deepEqual([entry.deposit.tipA, entry.deposit.tipB], [1n, 0n]);
    const w = newTicket(where, "withdrawal", { shares: 5n, tipA: 2n, tipB: 3n, salt: 1n }, () =>
      randomBytes(),
    );
    assert.deepEqual(parseTicket(JSON.stringify(w.ticket)), w.ticket);
    if (w.entry.kind !== "withdrawal") throw new Error("not a withdrawal");
    assert.equal(w.ticket.id, withdrawalId(w.entry.withdrawal).toString(16).padStart(64, "0"));
  });

  it("refuse a ticket whose entry was changed, or that's malformed", () => {
    const { ticket } = newTicket(
      where,
      "order",
      { ...TOKENS, amountIn: 10n, tip: 0n, leastOut: 9n, waits: false },
      () => randomBytes(),
    );
    const changed: Ticket = { ...ticket, entry: { ...ticket.entry, leastOut: "1" } };
    assert.throws(() => parseTicket(changed), /id doesn't match/);
    assert.throws(() => parseTicket({ ...ticket, seed: "zz" }), /malformed/);
    assert.throws(() => parseTicket({ ...ticket, version: 4 as 3 }), /version/);
    assert.throws(() => parseTicket({ ...ticket, version: 1 as 3 }), /version 1.*can't use it/);
    assert.throws(
      () => parseTicket({ ...ticket, version: 2 as 3 }),
      /version 2.*tipped.*can't use it/,
    );
    assert.throws(
      () => parseTicket({ ...ticket, entry: { ...ticket.entry, tip: "4" } }),
      /id doesn't match/,
    );
    const { tip: _, ...untipped } = ticket.entry;
    assert.throws(() => parseTicket({ ...ticket, entry: untipped }), /tip isn't an amount/);
    assert.throws(
      () => parseTicket({ ...ticket, entry: { ...ticket.entry, sells: "zz" } }),
      /sells isn't a token/,
    );
    assert.throws(() => parseTicket({ ...ticket, secret: undefined }), /cancel secret/);
    assert.throws(
      () => parseTicket({ ...ticket, entry: { ...ticket.entry, amountIn: "-3" } }),
      /amount/,
    );
  });

  it("make a fresh seed and secret each time", () => {
    const a = newTicket(
      where,
      "order",
      { ...TOKENS, amountIn: 10n, tip: 0n, leastOut: 9n, waits: false },
      () => randomBytes(),
    ).ticket;
    const b = newTicket(
      where,
      "order",
      { ...TOKENS, amountIn: 10n, tip: 0n, leastOut: 9n, waits: false },
      () => randomBytes(),
    ).ticket;
    assert.notEqual(a.seed, b.seed);
    assert.notEqual(a.secret, b.secret);
    assert.notEqual(a.id, b.id);
  });
});
