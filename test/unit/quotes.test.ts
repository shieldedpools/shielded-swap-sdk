// The SDK's quotes against the compiled contract, run in-process on random pools and entries: the
// contract must accept exactly what the SDK works out, and refuse one more or one less.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  depositId,
  entryId,
  MAX_U64,
  type Order,
  originOf,
  poolId,
  withdrawalId,
} from "../../src/contract.ts";
import { toHex } from "../../src/hex.ts";
import {
  amountOut,
  leastOf,
  liquidityOf,
  limitOrder,
  liquidityTips,
  type OrderEntry,
  placed,
  quoteDeposit,
  quoteSwap,
  quoteWithdrawal,
  type Reserves,
  settleDeposit,
  settleEntry,
  settleOrder,
  settleWithdrawal,
  type Terms,
  tipsMeet,
  withdrawalTips,
  withdrawalTipsMeet,
} from "../../src/math.ts";
import { tipsPaid } from "../../src/published.ts";
import {
  call,
  EMPTY,
  KEY,
  ledgerOf,
  legs,
  Rng,
  shareCoin,
  slots,
  TIPS_TO,
  tokensOf,
  toUser,
  wrapped,
} from "../support/local.ts";

const SEEDS = Number(process.env.QUOTE_SEEDS ?? 40);
const STEPS = Number(process.env.QUOTE_STEPS ?? 16);
const held = (state: Parameters<typeof ledgerOf>[0], id: Uint8Array): Reserves => {
  const m = ledgerOf(state).markets.lookup(id);
  return { a: m.reserveA, b: m.reserveB, shares: m.shares };
};
const fails = (p: Promise<unknown>, pattern: RegExp) => assert.rejects(p, pattern);
/** What a call tipped, by token. */
const tipsOfCall = (run: Awaited<ReturnType<typeof call>>) => {
  const tips = new Map<string, bigint>();
  for (const c of run.calls)
    for (const t of c.transcripts)
      for (const tip of tipsPaid(t)) {
        assert.equal(tip.to, toHex(TIPS_TO.bytes));
        tips.set(tip.token, (tips.get(tip.token) ?? 0n) + tip.value);
      }
  return tips;
};
const tipsAre = (run: Awaited<ReturnType<typeof call>>, want: [Uint8Array, bigint][]) =>
  assert.deepEqual(
    tipsOfCall(run),
    new Map(want.filter(([, v]) => v > 0n).map(([token, v]) => [toHex(token), v])),
  );

describe("quotes match the contract", () => {
  // What the random pools tried, so a change that stops them trying it shows.
  const tried = { parts: 0, laterTurns: 0, unfilledLater: 0 };
  for (let seed = 1; seed <= SEEDS; seed++) {
    it(`on random pool ${seed}`, async () => {
      const rng = new Rng(seed * 7919);
      const sqrtLow = rng.big(1n, 300_000n);
      const terms: Terms = {
        tokenA: new Uint8Array(32).fill(1),
        tokenB: new Uint8Array(32).fill(2),
        sqrtLow,
        sqrtHigh: sqrtLow + rng.big(1n, 1_000_000n),
        feeBps: rng.big(0n, 500n),
        leastA: rng.big(1n, 10_000n),
        leastB: rng.big(1n, 10_000n),
        leastShares: rng.big(1n, 10_000n),
        leastTipA: rng.chance(0.2) ? 0n : rng.big(1n, 5_000n),
        leastTipB: rng.chance(0.2) ? 0n : rng.big(1n, 5_000n),
      };
      let a = rng.big(1_000n, 1n << 50n);
      let b = rng.big(1_000n, 1n << 50n);
      let shares = liquidityOf(terms, a, b);
      // The creator needs leastShares above the locked shares, and no more than one coin holds.
      while (shares < 1_000n + terms.leastShares || shares > MAX_U64) {
        a = rng.big(1_000n, 1n << 50n);
        b = rng.big(1_000n, 1n << 50n);
        shares = liquidityOf(terms, a, b);
      }
      const id = poolId(terms);
      const create = (s: bigint) =>
        call(
          EMPTY,
          "createPool",
          terms,
          a,
          b,
          s,
          wrapped(terms.tokenA, a),
          wrapped(terms.tokenB, b),
          new Uint8Array(32),
          toUser,
        );
      await fails(create(shares + 1n), /not the range's shares/);
      let { state } = await create(shares);
      const resting: OrderEntry<Order>[] = [];

      // Settles the entry at the head of the queue as settleEntry says, after trying the one part
      // more and less, and one more or less paid or tipped.
      const settleHead = async (entry: OrderEntry<Order>, nonce: bigint) => {
        const now = held(state, id);
        const turn = settleEntry(terms, now, entry);
        const number = ledgerOf(state).markets.lookup(id).next;
        const settle = (slot: object) => call(state, "settle", id, slots(slot), nonce, TIPS_TO);
        const { order, left, tip, origin } = entry;
        const forward = order.sells === terms.tokenA;
        const pot =
          tip -
          (origin === 0n
            ? tip < leastOf(terms, forward).leastTip
              ? tip
              : leastOf(terms, forward).leastTip
            : 0n);
        for (const part of [turn.slot.part - 1n, turn.slot.part + 1n]) {
          if (part < 0n || part > left) continue;
          const out = part > 0n ? amountOut(terms, now, forward, part) : 0n;
          await fails(
            settle({ ...turn.slot, part, amountOut: out, tipShare: (pot * part) / left }),
            /shielded-dex: /,
          );
        }
        for (const d of [-1n, 1n]) {
          if (turn.slot.amountOut + d >= 0n)
            await fails(
              settle({ ...turn.slot, amountOut: turn.slot.amountOut + d }),
              /too much out|too little out|subtraction/,
            );
          if (turn.slot.tipShare + d >= 0n)
            await fails(
              settle({ ...turn.slot, tipShare: turn.slot.tipShare + d }),
              /not the tip's share|subtraction/,
            );
        }
        const run = await settle(turn.slot);
        ({ state } = run);
        if (turn.slot.part > 0n && turn.slot.part < left) tried.parts++;
        if (origin !== 0n) tried.laterTurns++;
        if (origin !== 0n && turn.slot.part === 0n) tried.unfilledLater++;
        assert.deepEqual(held(state, id), turn.held, `reserves after entry of ${order.cancelHash}`);
        tipsAre(run, [[order.sells, turn.tipped]]);
        if (turn.rests) {
          const rest = {
            order,
            left: turn.rests.left,
            tip: turn.rests.tip,
            origin: turn.rests.renamed ? originOf(id, number) : origin,
          };
          assert.ok(
            ledgerOf(state).resting.member(entryId(rest.order, rest.left, rest.tip, rest.origin)),
          );
          assert.equal(rest.left + (left - rest.left), left);
          resting.push(rest);
        } else {
          assert.equal(turn.tipped, tip, "an entry leaving for good tips all its tip");
        }
        return turn;
      };

      let salt = 0n;
      for (let step = 0; step < STEPS; step++) {
        const now = held(state, id);
        const kind = rng.next();
        const nonce = BigInt(step + 1);
        if (kind < 0.5) {
          const forward = rng.chance(0.5);
          const reserveIn = forward ? now.a : now.b;
          // Sometimes near the pool's least amounts, to try them.
          const amountIn = rng.chance(0.15)
            ? rng.big(1n, 20_000n)
            : rng.big(1n, reserveIn > 0n ? reserveIn * 2n + 1n : 1n << 40n);
          if (reserveIn + amountIn > MAX_U64) continue;
          const { least, leastTip } = leastOf(terms, forward);
          const tip = rng.chance(0.5) ? leastTip : leastTip + rng.big(0n, 10_000n);
          const quote = quoteSwap(terms, now, forward, amountIn, 100n, tip);
          assert.equal(quote.cost, amountIn + tip);
          const waits = rng.chance(0.6);
          // Asking somewhat more than the pool pays now, so that waiting orders fill in part.
          const leastOut =
            quote.amountOut === 0n
              ? 1n
              : rng.chance(0.5)
                ? quote.amountOut
                : (quote.amountOut * (100n + rng.big(1n, 40n))) / 100n;
          const order: Order = {
            ...tokensOf(terms, forward),
            amountIn,
            tip,
            leastOut,
            waits,
            to: KEY,
            cancelHash: BigInt(seed * 1000 + step),
          };
          const place = (o: Order, paid = o.amountIn + o.tip) =>
            call(state, "placeOrders", legs({ pool: id, order: o }), wrapped(o.sells, paid));
          if (amountIn < least) {
            assert.equal(quote.reason, "too small");
            await fails(place(order), /order too small/);
            continue;
          }
          if (leastTip > 0n) {
            const short = { ...order, tip: leastTip - 1n };
            assert.equal(
              quoteSwap(terms, now, forward, amountIn, 100n, leastTip - 1n).reason,
              "tip too small",
            );
            await fails(place(short), /tip too small/);
          }
          await fails(
            place(order, order.amountIn + order.tip - 1n),
            /coin isn't the stated amount/,
          );
          ({ state } = await place(order));
          const due = settleOrder(terms, now, order);
          if (!waits && due.amountOut > 0n) assert.equal(due.amountOut, quote.amountOut);
          if (waits) {
            const limit = limitOrder(
              terms,
              now,
              forward,
              amountIn,
              forward ? { num: leastOut, den: amountIn } : { num: amountIn, den: leastOut },
              tip,
            );
            if (limit.leastOut === leastOut) assert.equal(limit.partNow, due.part);
          }
          const turn = await settleHead(placed(order), nonce);
          assert.deepEqual(turn.slot.part, due.part);
        } else if (kind < 0.65) {
          // A resting entry back in the queue for a later turn, filled or not.
          const pick = resting.findIndex(
            (e) => e.left >= leastOf(terms, e.order.sells === terms.tokenA).least,
          );
          if (pick < 0) continue;
          const [entry] = resting.splice(pick, 1);
          ({ state } = await call(
            state,
            "requeue",
            id,
            entry!.order,
            entry!.left,
            entry!.tip,
            entry!.origin,
          ));
          const turn = await settleHead(entry!, nonce);
          if (turn.rests && !turn.rests.renamed) {
            // Unfilled after its first turn: the same entry rests again, and tipped nothing.
            assert.equal(turn.tipped, 0n);
            assert.deepEqual(resting.at(-1), entry);
          }
        } else if (kind < 0.85) {
          const side = rng.chance(0.5) ? "a" : "b";
          const reserve = side === "a" ? now.a : now.b;
          const amount = rng.chance(0.15)
            ? rng.big(1n, 20_000n)
            : rng.big(1n, reserve > 0n ? reserve : 1n << 30n);
          const chosen = rng.chance(0.5)
            ? {}
            : rng.chance(0.5)
              ? { tipA: rng.big(0n, terms.leastTipA * 2n + 1n) }
              : {
                  tipA: rng.big(0n, terms.leastTipA + 1n),
                  tipB: rng.big(0n, terms.leastTipB + 1n),
                };
          let quote;
          try {
            quote = quoteDeposit(terms, now, side, amount, 0n, chosen);
          } catch {
            continue;
          }
          assert.deepEqual(
            { tipA: quote.tipA, tipB: quote.tipB },
            liquidityTips(terms, now, chosen),
          );
          const deposit = {
            amountA: quote.amountA,
            amountB: quote.amountB,
            tipA: quote.tipA,
            tipB: quote.tipB,
            leastShares: terms.leastShares,
            to: KEY,
            salt: ++salt,
          };
          const add = () =>
            call(
              state,
              "addLiquidity",
              id,
              deposit,
              wrapped(terms.tokenA, deposit.amountA + deposit.tipA),
              wrapped(terms.tokenB, deposit.amountB + deposit.tipB),
            );
          if (deposit.amountA < terms.leastA && deposit.amountB < terms.leastB) {
            assert.equal(quote.reason, "too small");
            await fails(add(), /deposit too small/);
            continue;
          }
          if (!tipsMeet(terms, deposit)) {
            if (quote.reason !== "too small") assert.equal(quote.reason, "tip too small");
            await fails(add(), /tip too small/);
            continue;
          }
          ({ state } = await add());
          const due = settleDeposit(now, deposit);
          if (quote.mints) assert.equal(due.shares, quote.shares);
          const settle = (s: bigint) =>
            call(state, "settleDeposit", id, deposit, s, due.takeA, due.takeB, nonce, TIPS_TO);
          await fails(settle(due.shares + 1n), /too many shares/);
          if (due.shares > 0n)
            await fails(settle(due.shares - 1n), /too few shares|not what the shares need/);
          const run = await settle(due.shares);
          ({ state } = run);
          tipsAre(run, [
            [terms.tokenA, deposit.tipA],
            [terms.tokenB, deposit.tipB],
          ]);
          assert.deepEqual(
            held(state, id),
            due.held,
            `reserves after deposit ${depositId(deposit)}`,
          );
        } else {
          const most = now.shares / 4n;
          if (most < 1n) continue;
          const w = rng.chance(0.15) && most > 20_000n ? rng.big(1n, 20_000n) : rng.big(1n, most);
          const chosen = rng.chance(0.6)
            ? {}
            : { tipA: rng.big(0n, terms.leastTipA + 1n), tipB: rng.big(0n, terms.leastTipB + 1n) };
          const quote = quoteWithdrawal(terms, now, w, undefined, chosen);
          const tips = withdrawalTips(terms, chosen);
          assert.deepEqual({ tipA: quote.tipA, tipB: quote.tipB }, tips);
          const withdrawal = { shares: w, ...tips, to: KEY, salt: ++salt };
          const remove = () => call(state, "removeLiquidity", id, withdrawal, shareCoin(id, w));
          if (w < terms.leastShares) {
            assert.equal(quote.reason, "too small");
            await fails(remove(), /withdrawal too small/);
            continue;
          }
          if (!withdrawalTipsMeet(terms, tips)) {
            assert.equal(quote.reason, "tip too small");
            await fails(remove(), /tip too small/);
            continue;
          }
          ({ state } = await remove());
          const due = settleWithdrawal(now, withdrawal);
          assert.deepEqual(
            [due.outA, due.outB, due.toA, due.toB],
            [quote.outA, quote.outB, quote.toA, quote.toB],
          );
          const settle = (outA: bigint) =>
            call(state, "settleWithdrawal", id, withdrawal, outA, due.outB, nonce, TIPS_TO);
          await fails(settle(due.outA + 1n), /not the withdrawal's part/);
          const run = await settle(due.outA);
          ({ state } = run);
          tipsAre(run, [
            [terms.tokenA, due.tipA],
            [terms.tokenB, due.tipB],
          ]);
          assert.deepEqual(
            held(state, id),
            due.held,
            `reserves after withdrawal ${withdrawalId(withdrawal)}`,
          );
        }
      }
    });
  }
  it("tried partial fills and later turns, filled or not", () => {
    if (SEEDS < 10) return;
    assert.ok(
      tried.parts > 0 && tried.laterTurns > 0 && tried.unfilledLater > 0,
      JSON.stringify(tried),
    );
  });
});

describe("partial fills", () => {
  const terms: Terms = {
    tokenA: new Uint8Array(32).fill(1),
    tokenB: new Uint8Array(32).fill(2),
    sqrtLow: 65_536n,
    sqrtHigh: 262_144n,
    feeBps: 30n,
    leastA: 100n,
    leastB: 100n,
    leastShares: 1n,
    leastTipA: 5n,
    leastTipB: 7n,
  };
  const now = {
    a: 10_000_000n,
    b: 40_000_000n,
    shares: liquidityOf(terms, 10_000_000n, 40_000_000n),
  };
  const order = {
    ...tokensOf(terms, true),
    amountIn: 3_000_000n,
    tip: 50n,
    leastOut: (3_000_000n * 37n) / 10n,
    waits: true,
  };

  it("fills the largest part the pool pays the price for, and tips the least then a share", () => {
    const turn = settleEntry(terms, now, placed(order));
    assert.ok(turn.slot.part > 0n && turn.slot.part < order.amountIn);
    // The price holds before the pay is rounded down.
    assert.ok((turn.slot.amountOut + 1n) * order.amountIn > turn.slot.part * order.leastOut);
    const pot = order.tip - terms.leastTipA;
    assert.equal(turn.slot.tipShare, (pot * turn.slot.part) / order.amountIn);
    assert.equal(turn.tipped, terms.leastTipA + turn.slot.tipShare);
    assert.deepEqual(turn.rests, {
      left: order.amountIn - turn.slot.part,
      tip: pot - turn.slot.tipShare,
      renamed: true,
    });
    // A later turn at the same reserves fills nothing more, tips nothing and rests the same entry.
    const rest = { order, left: turn.rests!.left, tip: turn.rests!.tip, origin: 1n };
    const again = settleEntry(terms, turn.held, rest);
    assert.equal(again.slot.part, 0n);
    assert.equal(again.tipped, 0n);
    assert.deepEqual(again.rests, { left: rest.left, tip: rest.tip, renamed: false });
  });

  it("fills all or nothing where what would be left is under the least, or it doesn't wait", () => {
    const strict = { ...terms, leastA: 2_000_000n };
    assert.equal(settleEntry(strict, now, placed(order)).slot.part, 0n);
    assert.equal(settleEntry(terms, now, placed({ ...order, waits: false })).slot.part, 0n);
  });

  it("refunds an order that doesn't wait, tipping all of its tip", () => {
    const turn = settleEntry(terms, now, placed({ ...order, waits: false }));
    assert.equal(turn.slot.part, 0n);
    assert.deepEqual(turn.pays, { sells: true, value: order.amountIn });
    assert.equal(turn.tipped, order.tip);
    assert.equal(turn.rests, undefined);
  });

  it("tips all it has on a first turn when that's under the least", () => {
    const turn = settleEntry(terms, now, placed({ ...order, tip: 3n, leastOut: 1n }));
    assert.equal(turn.slot.part, order.amountIn);
    assert.equal(turn.slot.tipShare, 0n);
    assert.equal(turn.tipped, 3n);
  });

  it("quotes limit orders' part now and their cost", () => {
    const limit = limitOrder(terms, now, true, order.amountIn, { num: 37n, den: 10n });
    assert.equal(limit.leastOut, order.leastOut);
    assert.equal(limit.fillsNow, false);
    assert.equal(limit.partNow, settleEntry(terms, now, placed({ ...order, tip: 5n })).slot.part);
    assert.deepEqual([limit.tip, limit.leastTip, limit.cost], [5n, 5n, order.amountIn + 5n]);
    assert.equal(limitOrder(terms, now, false, 1_000n, { num: 1n, den: 1n }, 70n).cost, 1_070n);
  });
});

describe("quote guards", () => {
  const terms: Terms = {
    tokenA: new Uint8Array(32).fill(1),
    tokenB: new Uint8Array(32).fill(2),
    sqrtLow: 65_536n,
    sqrtHigh: 262_144n,
    feeBps: 30n,
    leastA: 1n,
    leastB: 1n,
    leastShares: 1_000n,
    leastTipA: 0n,
    leastTipB: 0n,
  };
  const held = {
    a: 10_000_000n,
    b: 40_000_000n,
    shares: liquidityOf(terms, 10_000_000n, 40_000_000n),
  };

  it("pays a deposit's other side at least 1, even when its reserve is 0", () => {
    const onlyB = { a: 0n, b: 40_000_000n, shares: held.shares };
    const quote = quoteDeposit(terms, onlyB, "b", 1_000_000n);
    assert.ok(quote.amountA >= 1n && quote.amountB === 1_000_000n);
    assert.equal(quote.refundA, quote.amountA);
  });

  it("says when a deposit meets neither side's least", () => {
    const strict = { ...terms, leastA: 2_000_000n, leastB: 1n << 40n };
    assert.equal(quoteDeposit(strict, held, "a", 1_000_000n).reason, "too small");
    assert.equal(quoteDeposit(strict, held, "a", 2_000_000n).mints, true);
  });

  it("tips a deposit's cheaper side by default, and refuses a tip on neither", () => {
    // At the pool's price a unit of A is worth 4 of B.
    const tipped = { ...terms, leastTipA: 10n, leastTipB: 30n };
    assert.deepEqual(liquidityTips(tipped, held), { tipA: 0n, tipB: 30n });
    assert.deepEqual(liquidityTips({ ...tipped, leastTipB: 40n }, held), { tipA: 10n, tipB: 0n });
    assert.deepEqual(liquidityTips({ ...tipped, leastTipB: 39n }, held), { tipA: 0n, tipB: 39n });
    assert.deepEqual(liquidityTips({ ...tipped, leastTipB: 0n }, held), { tipA: 0n, tipB: 0n });
    assert.deepEqual(liquidityTips(tipped, held, { tipB: 1n }), { tipA: 0n, tipB: 1n });
    const quote = quoteDeposit(tipped, held, "a", 1_000_000n);
    assert.deepEqual([quote.tipA, quote.tipB, quote.mints], [0n, 30n, true]);
    const short = quoteDeposit(tipped, held, "a", 1_000_000n, 50n, { tipA: 9n, tipB: 29n });
    assert.equal(short.reason, "tip too small");
    assert.throws(
      () => quoteDeposit(tipped, held, "a", MAX_U64 - 5n, 50n, { tipA: 10n }),
      RangeError,
    );
  });

  it("tips a withdrawal both sides' least by default, out of what it pays", () => {
    const tipped = { ...terms, leastTipA: 10n, leastTipB: 30n };
    const quote = quoteWithdrawal(tipped, held, 5_000n);
    assert.deepEqual([quote.tipA, quote.tipB], [10n, 30n]);
    assert.deepEqual([quote.toA, quote.toB], [quote.outA - 10n, quote.outB - 30n]);
    assert.equal(quote.ok, true);
    assert.equal(
      quoteWithdrawal(tipped, held, 5_000n, undefined, { tipA: 9n }).reason,
      "tip too small",
    );
    assert.equal(
      quoteWithdrawal(tipped, held, 5_000n, undefined, { tipB: 29n }).reason,
      "tip too small",
    );
    // A side that pays less than its tip tips all it pays, and pays the provider nothing.
    const onlyB = { a: 0n, b: 40_000_000n, shares: held.shares };
    const one = quoteWithdrawal(tipped, onlyB, 5_000n);
    assert.deepEqual([one.outA, one.toA, one.toB], [0n, 0n, one.outB - 30n]);
    const all = quoteWithdrawal(tipped, held, 1_000n, undefined, { tipA: MAX_U64, tipB: MAX_U64 });
    assert.equal(all.reason, "pays nothing");
  });

  it("says when a withdrawal would strand the rest", () => {
    assert.equal(quoteWithdrawal(terms, held, 5_000n, 5_500n).strands, true);
    assert.equal(quoteWithdrawal(terms, held, 5_000n, 6_000n).strands, false);
    assert.equal(quoteWithdrawal(terms, held, 5_000n, 5_000n).strands, false);
  });

  it("says when a withdrawal rounds to nothing or is too small", () => {
    assert.equal(quoteWithdrawal(terms, held, 10n).reason, "too small");
    const tiny = { a: 1n, b: 1n, shares: 1n << 40n };
    assert.equal(quoteWithdrawal({ ...terms, leastShares: 1n }, tiny, 5n).reason, "pays nothing");
  });

  it("gives a minimum for the tolerance, and says when an order can't fill", () => {
    const quote = quoteSwap(terms, held, true, 100_000n, 100n);
    assert.equal(quote.leastOut, (quote.amountOut * 9_900n + 9_999n) / 10_000n);
    assert.ok(quote.priceImpactBps > 0n && quote.fee === 300n);
    assert.equal(
      quoteSwap(terms, { a: 0n, b: 0n, shares: held.shares }, true, 1n).reason,
      "nothing out",
    );
    assert.throws(() => quoteSwap(terms, held, true, 0n));
    assert.throws(() => quoteSwap(terms, held, true, MAX_U64 + 1n));
  });

  it("tips a swap its pool's least by default, or more if asked", () => {
    const tipped = { ...terms, leastTipA: 10n, leastTipB: 30n };
    const quote = quoteSwap(tipped, held, false, 100_000n);
    assert.deepEqual([quote.tip, quote.leastTip, quote.cost], [30n, 30n, 100_030n]);
    assert.equal(quoteSwap(tipped, held, true, 100_000n, 50n, 11n).cost, 100_011n);
    assert.equal(quoteSwap(tipped, held, true, 100_000n, 50n, 9n).reason, "tip too small");
    assert.throws(() => quoteSwap(tipped, held, true, 100_000n, 50n, -1n), RangeError);
  });
});
