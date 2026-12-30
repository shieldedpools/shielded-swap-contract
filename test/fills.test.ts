import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { ChargedState } from "@midnightntwrk/compact-runtime-v1";
import { ledger } from "@shieldedpools/swap";

import { atom, callAt, cancelled, depositId, EMPTY, entryId, held, idOf, orderId, originOf, poolId, replay, pushed, resting, restsPublished, waiting, withdrawalId, wrapped } from "./utils/dex.ts";
import { NIGHT, OTHER_TOKEN } from "./utils/fixtures.ts";
import {
  accepts,
  type Deposit,
  type Entry,
  forwardOf,
  liquidityOf,
  MAX,
  type Order,
  partOf,
  placed,
  price,
  quote,
  rangeBetween,
  rangeHolds,
  type Reserves,
  settleAll,
  settleDeposit,
  settleEntry,
  settleWithdrawal,
  type Slot,
  splits,
  type Terms,
} from "./utils/pools.ts";
import {
  cancel,
  CANCELLED,
  cost,
  create,
  deposit,
  depositOf,
  minted,
  netOf,
  orderOf,
  payout,
  place,
  placeLegs,
  requeue,
  restsAs,
  secretOf,
  settle,
  settleDepositOf,
  settleWithdrawalOf,
  sharesMinted,
  termsOf,
  TIPS_TO,
  tipsOf,
  withdraw,
  withdrawalOf,
} from "./utils/trades.ts";

// Orders that fill in part at their turn and rest what's left, the tips every entry pays whoever
// settles it, and identical orders, whose entries each rest under their own id. Without proofs,
// with the real shielded-pools module as the callee. The reference maths in utils/pools works out
// each part by itself, from the contract's condition, and never asks the circuit.

const M = 1_000_000n;
const RANGE = rangeBetween(price(1n, 2n), price(2n));
// Leasts of 1,000 of each token, so that an order of a few hundred thousand can fill in part, and
// least tips of 30 NIGHT and 20 OTHER_TOKEN.
const TERMS = termsOf(NIGHT, OTHER_TOKEN, RANGE, { leastA: 1_000n, leastB: 1_000n, leastTipA: 30n, leastTipB: 20n });
const ID = poolId(TERMS);
// Another pool of the same tokens, and one with them the other way round.
const OTHER = { ...TERMS, feeBps: 31n };
const OTHER_ID = poolId(OTHER);
const FLIPPED = termsOf(OTHER_TOKEN, NIGHT, RANGE, { leastA: 1_000n, leastB: 1_000n, leastTipA: 20n, leastTipB: 30n });
const FLIPPED_ID = poolId(FLIPPED);
const NOT_QUEUED = /expected a cell, received null/;
const ZERO_TIPS_TO = { bytes: new Uint8Array(32) };

const opened = async (t: Terms = TERMS, a = M, b = M, state = EMPTY) => (await create(state, t, a, b)).state;
const next = (state: ChargedState, id: Uint8Array) => ledger(state).markets.lookup(id).next;
const tokens = (t: Terms) => [t.tokenA, t.tokenB];

// A waiting order of `amountIn` whose price is what a part of `at` of it would fetch now, on
// average: it fills about that much, and no more, at its turn.
const limited = (state: ChargedState, forward: boolean, amountIn: bigint, at: bigint, more: Partial<Order> = {}, t = TERMS, id = ID) => {
  const probe = orderOf(forward, at, { tip: forward ? t.leastTipA : t.leastTipB, ...more }, t);
  const fetched = settleEntry(t, held(state, id), placed(probe)).slot.amountOut;
  return { ...probe, amountIn, leastOut: (fetched * amountIn) / at };
};

// Settles these entries, or orders as placed, honestly at the pool's reserves now, and returns
// the state after, its calls, each turn and what each leaves resting.
const turnOf = async (state: ChargedState, entries: (Entry | Order)[], t = TERMS, id = ID, tipsTo = TIPS_TO, nonce = 8n) => {
  const first = next(state, id);
  const { slots, turns } = settleAll(t, held(state, id), entries);
  const { state: after, calls } = await settle(state, id, slots, nonce, undefined, tipsTo);
  return { state: after, calls, turns, rests: turns.map((turn, i) => restsAs(id, first + BigInt(i), turn)) };
};

// The tip an order's first turn takes on a pool, and what it can earn of what's left.
const turnTipOf = (t: Terms, e: Entry) => {
  const least = forwardOf(t, e.order) ? t.leastTipA : t.leastTipB;
  return e.origin === 0n ? (e.tip < least ? e.tip : least) : 0n;
};
// What a settler would state for `entry` at these reserves if it claimed `part` filled: that part's
// fill and share of the tip, so that only the part is wrong.
const stating = (t: Terms, r: Reserves, slot: Slot, part: bigint): Slot => {
  const forward = forwardOf(t, slot.order);
  const [reserveIn, reserveOut] = forward ? [r.a, r.b] : [r.b, r.a];
  const pot = slot.tip - turnTipOf(t, slot);
  return { ...slot, part, amountOut: part > 0n ? quote(t, r.shares, forward, part, reserveIn, reserveOut) : 0n, tipShare: (pot * part) / slot.left };
};
// Every other statement a settler might make for an entry's honest slot: another part, a unit
// either way, none, all, or the least, with what it would earn; another amountOut or tipShare, a
// unit either way or 0; and the settlement must refuse each.
const refusesOthers = async (state: ChargedState, slot: Slot, t = TERMS, id = ID) => {
  const r = held(state, id);
  const least = forwardOf(t, slot.order) ? t.leastA : t.leastB;
  const parts = [slot.part + 1n, slot.part - 1n, 0n, slot.left, least, slot.left - least];
  const others: Slot[] = [
    ...parts.filter((part) => part >= 0n && part <= MAX && part !== slot.part).map((part) => stating(t, r, slot, part)),
    ...[slot.amountOut + 1n, slot.amountOut - 1n, 0n].map((amountOut) => ({ ...slot, amountOut })),
    ...[slot.tipShare + 1n, slot.tipShare - 1n, 0n].map((tipShare) => ({ ...slot, tipShare })),
  ];
  let tried = 0;
  for (const other of others) {
    if (other.amountOut < 0n || other.tipShare < 0n || JSON.stringify(other, big) === JSON.stringify(slot, big)) continue;
    // Past the reserve, the subtraction refuses it.
    await assert.rejects(settle(state, id, [other]), /shielded-dex:|subtraction would be negative/, `stated ${JSON.stringify(other, big)}`);
    tried++;
  }
  return tried;
};
const big = (_: string, v: unknown) => (typeof v === "bigint" ? `${v}` : v instanceof Uint8Array ? Buffer.from(v).toString("hex") : v);

// The tips these calls paid, by token, as tipsOf has them, leaving out the zeros.
const tipsIn = (pairs: [Uint8Array, bigint][]) => {
  const out = new Map<string, bigint>();
  for (const [token, amount] of pairs) if (amount > 0n) out.set(Buffer.from(token).toString("hex"), (out.get(Buffer.from(token).toString("hex")) ?? 0n) + amount);
  return out;
};

describe("filling in part", () => {
  for (const forward of [true, false]) {
    const way = forward ? "selling tokenA" : "selling tokenB";

    it(`fills whole when the pool takes all of it at its price, ${way}`, async () => {
      const state = await opened();
      const order = limited(state, forward, 50_000n, 50_000n);
      const { state: queued } = await place(state, ID, TERMS, order);
      const { state: after, calls, turns, rests } = await turnOf(queued, [order]);
      const turn = turns[0]!;
      assert.equal(turn.slot.part, order.amountIn);
      assert.ok(turn.slot.amountOut >= order.leastOut);
      assert.equal(rests[0], undefined);
      // All of its tip, and nothing rests.
      assert.equal(turn.tipped, order.tip);
      assert.deepEqual(minted(calls).map((c) => [c.value, c.commitment]), [[turn.slot.amountOut, payout(order, order.buys, turn.slot.amountOut, 8n, 0n)]]);
      assert.deepEqual(resting(after), []);
      assert.deepEqual(waiting(after, ID), []);
    });

    it(`fills the largest part the pool takes at its price, and rests the rest under a new origin, ${way}`, async () => {
      const state = await opened();
      const order = limited(state, forward, 300_000n, 100_000n, { tip: 1_000n });
      const { state: queued } = await place(state, ID, TERMS, order);
      const r = held(queued, ID);
      const { state: after, calls, turns, rests } = await turnOf(queued, [order]);
      const { slot, rests: left } = turns[0]!;
      // The part is the largest the pool takes, and leaves at least the least.
      assert.ok(slot.part > TERMS.leastA && slot.part < order.amountIn - TERMS.leastA, `part ${slot.part}`);
      assert.ok(accepts(TERMS, r, order, slot.part) && !accepts(TERMS, r, order, slot.part + 1n));
      assert.ok(!accepts(TERMS, r, order, order.amountIn));
      // It sells at its price or better, before rounding.
      assert.ok((slot.amountOut + 1n) * order.amountIn > order.leastOut * slot.part);
      assert.deepEqual(minted(calls).map((c) => [c.token, c.value, c.commitment]), [[Buffer.from(order.buys).toString("hex"), slot.amountOut, payout(order, order.buys, slot.amountOut, 8n, 0n)]]);
      // The first turn tips the least tip, and the part its share of the rest, rounded down.
      const least = forward ? TERMS.leastTipA : TERMS.leastTipB;
      assert.equal(slot.tipShare, ((order.tip - least) * slot.part) / order.amountIn);
      assert.deepEqual(tipsOf(calls).tips, tipsIn([[order.sells, least + slot.tipShare]]));
      // What rests is a new entry, at the origin of its pool and turn.
      const rest = rests[0]!;
      assert.deepEqual(rest, { order, left: order.amountIn - slot.part, tip: order.tip - least - slot.tipShare, origin: originOf(ID, 0n) });
      assert.deepEqual(left, { left: rest.left, tip: rest.tip, renamed: true });
      assert.deepEqual(resting(after), [idOf(rest)]);
      assert.equal(idOf(rest), entryId(order, rest.left, rest.tip, originOf(ID, 0n)));
      const moved = forward ? { a: r.a + slot.part, b: r.b - slot.amountOut, shares: r.shares } : { a: r.a - slot.amountOut, b: r.b + slot.part, shares: r.shares };
      assert.deepEqual(held(after, ID), moved);
      assert.ok(rangeHolds(TERMS, moved.a, moved.b, moved.shares));
    });

    it(`refuses any other part, amountOut or tip share, filled whole, in part or not at all, ${way}`, async () => {
      const state = await opened();
      const whole = limited(state, forward, 50_000n, 50_000n);
      const part = limited(state, forward, 300_000n, 100_000n, { tip: 997n });
      const none = { ...part, leastOut: part.leastOut * 4n, cancelHash: part.cancelHash ^ 1n };
      const unwaiting = { ...none, waits: false, cancelHash: part.cancelHash ^ 2n };
      let tried = 0;
      const kinds: string[] = [];
      for (const order of [whole, part, none, unwaiting]) {
        const { state: queued } = await place(state, ID, TERMS, order);
        const [turn] = settleAll(TERMS, held(queued, ID), [order]).turns;
        const { part: filled, left } = turn!.slot;
        kinds.push(filled === left ? "whole" : filled > 0n ? "part" : turn!.refunded ? "refund" : "rest");
        tried += await refusesOthers(queued, turn!.slot);
        // The honest one lands.
        await settle(queued, ID, [turn!.slot]);
      }
      assert.deepEqual(kinds, ["whole", "part", "rest", "refund"]);
      assert.ok(tried >= 30, `${tried} statements tried`);
    });

    it(`leaves an order the pool won't take its least of: rests one that waits, refunds one that doesn't, ${way}`, async () => {
      const state = await opened();
      const order = { ...limited(state, forward, 300_000n, 1_000n), leastOut: limited(state, forward, 300_000n, 1_000n).leastOut + 1_000n };
      assert.equal(partOf(TERMS, held(state, ID), placed(order)), 0n);
      const { state: queued } = await place(state, ID, TERMS, order);
      const { state: after, calls, turns, rests } = await turnOf(queued, [order]);
      assert.deepEqual(minted(calls), []);
      // It tips the least tip on its first turn, and rests the rest under a new origin.
      const least = forward ? TERMS.leastTipA : TERMS.leastTipB;
      assert.deepEqual(tipsOf(calls).tips, tipsIn([[order.sells, least]]));
      assert.deepEqual(rests[0], { order, left: order.amountIn, tip: order.tip - least, origin: originOf(ID, 0n) });
      assert.equal(turns[0]!.tipped, least);
      assert.deepEqual(resting(after), [idOf(rests[0]!)]);
      assert.deepEqual(held(after, ID), held(queued, ID));

      const once = { ...order, waits: false, cancelHash: order.cancelHash ^ 1n };
      const { state: q2 } = await place(state, ID, TERMS, once);
      const { state: refunded, calls: paid, rests: none } = await turnOf(q2, [once]);
      assert.equal(none[0], undefined);
      assert.deepEqual(minted(paid).map((c) => [c.value, c.commitment]), [[once.amountIn, payout(once, once.sells, once.amountIn, 8n, 0n)]]);
      // Leaving for good, it tips all of its tip.
      assert.deepEqual(tipsOf(paid).tips, tipsIn([[once.sells, once.tip]]));
      assert.deepEqual(resting(refunded), []);
    });
  }

  it("fills an order that doesn't wait whole or not at all, and one too small to split likewise", async () => {
    const state = await opened();
    const big = limited(state, true, 300_000n, 100_000n);
    const once = { ...big, waits: false };
    assert.equal(splits(TERMS, placed(once)), false);
    const [refund] = settleAll(TERMS, held(state, ID), [once]).turns;
    assert.deepEqual([refund!.slot.part, refund!.refunded], [0n, true]);
    // Under twice the least, there's no part that leaves the least.
    assert.equal(splits(TERMS, placed(orderOf(true, 1_999n, { tip: 30n, leastOut: 1_999n }, TERMS))), false);
    assert.equal(splits(TERMS, placed(orderOf(true, 2_000n, { tip: 30n, leastOut: 2_000n }, TERMS))), true);
    // Nor when a part of the least would be worth under a unit.
    const cheap = orderOf(true, 1_000_000n, { tip: 30n, leastOut: 999n }, TERMS);
    assert.equal(splits(TERMS, placed(cheap)), false);
    const { state: q } = await place(state, ID, TERMS, cheap);
    const [turn] = settleAll(TERMS, held(q, ID), [cheap]).turns;
    assert.equal(turn!.slot.part === 0n || turn!.slot.part === cheap.amountIn, true);
    await assert.rejects(settle(q, ID, [stating(TERMS, held(q, ID), turn!.slot, 1_000n)]), /shielded-dex:/);
  });

  it("takes exactly the least part, and leaves exactly the least, at the ends of the range of parts", async () => {
    const state = await opened();
    const r = held(state, ID);
    const order = orderOf(true, 3_000_000n, { tip: 30n }, TERMS);
    // The highest price, as a leastOut, at which the pool takes `amount` of the order.
    const priceAt = (amount: bigint) => {
      let [low, high] = [1n, order.amountIn * 4n];
      while (low < high) {
        const middle = (low + high + 1n) / 2n;
        if (accepts(TERMS, r, { ...order, leastOut: middle }, amount)) low = middle;
        else high = middle - 1n;
      }
      return { ...order, leastOut: low };
    };
    // At the price of the least part, that's all the pool takes.
    const atLeast = priceAt(TERMS.leastA);
    assert.ok(!accepts(TERMS, r, atLeast, TERMS.leastA + 1n));
    const [low] = settleAll(TERMS, r, [atLeast]).turns;
    assert.equal(low!.slot.part, TERMS.leastA);
    // At a price the pool meets for more than all but the least, and not for all of it, it takes
    // all but the least.
    const nearly = { ...priceAt(order.amountIn - 500n), cancelHash: order.cancelHash ^ 1n };
    assert.ok(!accepts(TERMS, r, nearly, nearly.amountIn));
    const [high] = settleAll(TERMS, r, [nearly]).turns;
    assert.equal(high!.slot.part, nearly.amountIn - TERMS.leastA);
    for (const order of [atLeast, nearly]) {
      const { state: q } = await place(state, ID, TERMS, order);
      const { rests } = await turnOf(q, [order]);
      assert.ok(rests[0]!.left >= TERMS.leastA);
      // A part a unit off either way is refused.
      const [turn] = settleAll(TERMS, held(q, ID), [order]).turns;
      await refusesOthers(q, turn!.slot);
    }
  });

  it("fills in part against a reserve near 2^64, up to exactly 2^64 - 1, both ways", async () => {
    const wide = { sqrtLow: 1n, sqrtHigh: (1n << 32n) - 1n };
    const t = termsOf(NIGHT, OTHER_TOKEN, wide, { leastA: 1_000n, leastB: 1_000n });
    const id = poolId(t);
    for (const forward of [true, false]) {
      const [a, b] = forward ? [MAX - 50_000n, MAX / 4n] : [MAX / 4n, MAX - 50_000n];
      const state = await opened(t, a, b);
      const order = orderOf(forward, 200_000n, { leastOut: 1_000n }, t);
      assert.ok(splits(t, placed(order)));
      const { state: q } = await place(state, id, t, order);
      const r = held(q, id);
      const [turn] = settleAll(t, r, [order]).turns;
      // Whole, the input reserve would pass 2^64 - 1: the part fills it exactly.
      assert.equal(turn!.slot.part, 50_000n);
      const { state: after } = await settle(q, id, [turn!.slot]);
      const reserves = held(after, id);
      assert.equal(forward ? reserves.a : reserves.b, MAX);
      await refusesOthers(q, turn!.slot, t, id);
    }
  });

  it("fills in part again and again, the market moving back between, until it's filled whole", async () => {
    let state = await opened();
    const order = limited(state, true, 600_000n, 200_000n, { tip: 10_001n });
    ({ state } = await place(state, ID, TERMS, order));
    let entry: Entry = placed(order);
    let [sold, bought, tipped, parts] = [0n, 0n, 0n, 0];
    const net = new Map<string, bigint>();
    for (let i = 0; i < 10; i++) {
      const turnNo = next(state, ID);
      const { state: after, calls, turns, rests } = await turnOf(state, [entry], TERMS, ID, TIPS_TO, BigInt(100 + i));
      netOf(calls, net);
      const { slot, tipped: tip } = turns[0]!;
      // Each turn pays its own coin, under its own turn's nonce.
      if (slot.part > 0n) assert.deepEqual(minted(calls).map((c) => c.commitment), [payout(entry, order.buys, slot.amountOut, BigInt(100 + i), turnNo)]);
      [sold, bought, tipped] = [sold + slot.part, bought + slot.amountOut, tipped + tip];
      if (slot.part > 0n && slot.part < entry.left) parts++;
      state = after;
      const rest = rests[0];
      if (!rest) break;
      assert.equal(sold + rest.left, order.amountIn);
      assert.equal(tipped + rest.tip, order.tip);
      // A counter-trade moves the market back, and the rest queues again.
      const back = orderOf(false, slot.amountOut > 1_000n ? slot.amountOut : 1_000n, { tip: TERMS.leastTipB, waits: false }, TERMS);
      ({ state } = await place(state, ID, TERMS, back));
      const turned = await turnOf(state, [back]);
      netOf(turned.calls, net);
      state = turned.state;
      ({ state } = await requeue(state, ID, rest));
      entry = rest;
    }
    assert.ok(parts >= 2, `${parts} partial fills`);
    assert.equal(sold, order.amountIn);
    // Over its life it tipped exactly its tip, and nothing of it is left anywhere.
    assert.equal(tipped, order.tip);
    assert.deepEqual(resting(state), []);
    assert.deepEqual(waiting(state, ID), []);
    // What it bought is at least its price, over all its parts.
    assert.ok(bought >= order.leastOut - BigInt(parts), `${bought} for ${order.leastOut}`);
  });

  it("fills what's left on another pool of its tokens, either way round, under that pool's origin", async () => {
    let state = await opened();
    state = await opened(OTHER, M, M, state);
    state = await opened(FLIPPED, M, M, state);
    for (const [t, id] of [[OTHER, OTHER_ID], [FLIPPED, FLIPPED_ID]] as const) {
      const order = limited(state, true, 300_000n, 100_000n, { tip: 501n });
      const { state: q } = await place(state, ID, TERMS, order);
      const { state: rested, rests } = await turnOf(q, [order]);
      const rest = rests[0]!;
      const { state: again } = await requeue(rested, id, rest);
      assert.deepEqual(waiting(again, id), [idOf(rest)]);
      const turnNo = next(again, id);
      const { state: after, calls, turns, rests: more } = await turnOf(again, [rest], t, id);
      const turn = turns[0]!;
      assert.ok(turn.slot.part > 0n);
      // A later turn takes no least tip: it earns only its share.
      assert.equal(turnTipOf(t, rest), 0n);
      assert.deepEqual(tipsOf(calls).tips, tipsIn([[order.sells, turn.tipped]]));
      assert.equal(turn.tipped, turn.rests ? turn.slot.tipShare : rest.tip);
      if (more[0]) assert.equal(more[0].origin, originOf(id, turnNo));
      assert.equal(resting(after).includes(idOf(rest)), false);
      if (more[0]) assert.equal(resting(after).includes(idOf(more[0])), true);
      state = after;
    }
  });

  it("splits one order over two pools, each leg filling in part on its own", async () => {
    let state = await opened();
    state = await opened(OTHER, M, M, state);
    const first = limited(state, true, 300_000n, 100_000n, { tip: 100n });
    const second = { ...limited(state, true, 300_000n, 100_000n, { tip: 100n }, OTHER, OTHER_ID) };
    ({ state } = await placeLegs(state, [{ pool: ID, order: first }, { pool: OTHER_ID, order: second }], wrapped(NIGHT, cost(first) + cost(second))));
    const a = await turnOf(state, [first]);
    const b = await turnOf(a.state, [second], OTHER, OTHER_ID);
    assert.ok(a.turns[0]!.slot.part > 0n && a.rests[0]);
    assert.ok(b.turns[0]!.slot.part > 0n && b.rests[0]);
    assert.notEqual(a.rests[0]!.origin, b.rests[0]!.origin);
    assert.deepEqual(resting(b.state), [idOf(a.rests[0]!), idOf(b.rests[0]!)].sort((x, y) => (x < y ? -1 : 1)));
  });

  it("refuses another left, tip or origin, at a turn, a requeue or a cancel", async () => {
    const state = await opened();
    const order = limited(state, true, 300_000n, 100_000n, { tip: 300n });
    const { state: q } = await place(state, ID, TERMS, order);
    const { state: rested, rests } = await turnOf(q, [order]);
    const rest = rests[0]!;
    const wrong: Entry[] = [
      { ...rest, left: rest.left + 1n },
      { ...rest, left: rest.left - 1n },
      { ...rest, tip: rest.tip + 1n },
      { ...rest, tip: rest.tip - 1n },
      { ...rest, origin: 0n },
      { ...rest, origin: originOf(ID, 1n) },
      { ...rest, origin: originOf(OTHER_ID, 0n) },
    ];
    for (const e of wrong) {
      await assert.rejects(requeue(rested, ID, e), /shielded-dex: order isn't resting/);
      await assert.rejects(cancel(rested, ID, e), /shielded-dex: order isn't resting/);
    }
    const { state: again } = await requeue(rested, ID, rest);
    const [turn] = settleAll(TERMS, held(again, ID), [rest]).turns;
    for (const e of wrong) await assert.rejects(settle(again, ID, [{ ...turn!.slot, ...e }]), NOT_QUEUED);
    // An order as placed is an entry of origin 0, which no longer is queued.
    await assert.rejects(settle(again, ID, [settleEntry(TERMS, held(again, ID), placed(order)).slot]), NOT_QUEUED);
    await settle(again, ID, [turn!.slot]);
  });
});

describe("tips", () => {
  it("refuses an order whose tip is under the pool's least tip, or a coin that doesn't pay it", async () => {
    const state = await opened();
    await assert.rejects(place(state, ID, TERMS, orderOf(true, 10_000n, { tip: 29n }, TERMS)), /shielded-dex: tip too small/);
    await assert.rejects(place(state, ID, TERMS, orderOf(false, 10_000n, { tip: 19n }, TERMS)), /shielded-dex: tip too small/);
    const order = orderOf(true, 10_000n, { tip: 30n }, TERMS);
    await assert.rejects(placeLegs(state, [{ pool: ID, order }], wrapped(NIGHT, order.amountIn)), /shielded-dex: coin isn't the stated amount/);
    await assert.rejects(placeLegs(state, [{ pool: ID, order }], wrapped(NIGHT, cost(order) + 1n)), /shielded-dex: coin isn't the stated amount/);
    await placeLegs(state, [{ pool: ID, order }], wrapped(NIGHT, cost(order)));
  });

  it("tips the least tip at an order's first turn, then nothing for a turn that fills nothing, which keeps its id", async () => {
    const state = await opened();
    const order = { ...limited(state, true, 300_000n, 1_000n, { tip: 75n }), leastOut: 10n ** 15n };
    const { state: q } = await place(state, ID, TERMS, order);
    const first = await turnOf(q, [order]);
    assert.deepEqual(tipsOf(first.calls).tips, tipsIn([[NIGHT, 30n]]));
    const rest = first.rests[0]!;
    assert.deepEqual([rest.left, rest.tip], [order.amountIn, 45n]);
    // Queued again, and missed again: it pays nothing, and rests as the same entry.
    const { state: again, calls: requeued } = await requeue(first.state, ID, rest);
    assert.deepEqual(tipsOf(requeued).tips, new Map());
    const second = await turnOf(again, [rest]);
    assert.deepEqual(tipsOf(second.calls).tips, new Map());
    assert.deepEqual(minted(second.calls), []);
    assert.deepEqual(second.rests[0], rest);
    assert.deepEqual(resting(second.state), [idOf(rest)]);
    // Nor does a turn that pays nothing ask for a tip address it can't use: any will do, but not none.
    await assert.rejects(settle(again, ID, [second.turns[0]!.slot], 8n, undefined, ZERO_TIPS_TO), /shielded-dex: zero recipient/);
  });

  it("takes all of a tip at the first turn when it's no more than the least, and none when the least is 0", async () => {
    const state = await opened();
    const order = { ...limited(state, true, 300_000n, 100_000n, { tip: 30n }) };
    const { state: q } = await place(state, ID, TERMS, order);
    const { calls, rests } = await turnOf(q, [order]);
    assert.deepEqual(tipsOf(calls).tips, tipsIn([[NIGHT, 30n]]));
    assert.equal(rests[0]!.tip, 0n);
    // On a pool with no least tip, a part earns its share from the first turn.
    const free = termsOf(NIGHT, OTHER_TOKEN, RANGE, { leastA: 1_000n, leastB: 1_000n });
    const freeId = poolId(free);
    const s2 = await opened(free);
    const tipped = limited(s2, true, 300_000n, 100_000n, { tip: 7n }, free, freeId);
    const { state: q2 } = await place(s2, freeId, free, tipped);
    const t2 = await turnOf(q2, [tipped], free, freeId);
    const { slot } = t2.turns[0]!;
    assert.equal(slot.tipShare, (7n * slot.part) / tipped.amountIn);
    assert.deepEqual(tipsOf(t2.calls).tips, tipsIn([[NIGHT, slot.tipShare]]));
  });

  it("pays a part its share of the tip rounded down, and keeps the remainder for what's left", async () => {
    const state = await opened();
    // A pot of 1,000 over 299,999: no part but the whole comes to a whole share.
    const order = limited(state, false, 299_999n, 100_000n, { tip: 1_020n });
    const { state: q } = await place(state, ID, TERMS, order);
    const { calls, turns, rests } = await turnOf(q, [order]);
    const { slot } = turns[0]!;
    const pot = 1_000n;
    assert.ok((pot * slot.part) % order.amountIn !== 0n, "the share is whole");
    assert.equal(slot.tipShare, (pot * slot.part) / order.amountIn);
    assert.deepEqual(tipsOf(calls).tips, tipsIn([[OTHER_TOKEN, 20n + slot.tipShare]]));
    assert.equal(rests[0]!.tip, pot - slot.tipShare);
    for (const tipShare of [slot.tipShare + 1n, slot.tipShare - 1n]) {
      await assert.rejects(settle(q, ID, [{ ...slot, tipShare }]), /shielded-dex: not the tip's share/);
    }
  });

  it("refunds what's left of an order and of its tip in one coin when it's cancelled", async () => {
    const state = await opened();
    const order = limited(state, true, 300_000n, 100_000n, { tip: 900n });
    const { state: q } = await place(state, ID, TERMS, order);
    const { state: rested, rests } = await turnOf(q, [order]);
    const rest = rests[0]!;
    const { state: after, calls } = await cancel(rested, ID, rest, secretOf(order), 41n);
    assert.deepEqual(minted(calls).map((c) => [c.token, c.value, c.commitment]), [[Buffer.from(NIGHT).toString("hex"), rest.left + rest.tip, payout(rest, NIGHT, rest.left + rest.tip, 41n, CANCELLED)]]);
    assert.deepEqual(tipsOf(calls).tips, new Map());
    assert.deepEqual(resting(after), []);
  });

  it("sends each settlement's tips to its tipsTo, one claim per token, and refuses none", async () => {
    let state = await opened();
    const a = limited(state, true, 50_000n, 50_000n, { tip: 40n });
    const b = limited(state, false, 50_000n, 50_000n, { tip: 25n });
    const c = limited(state, true, 30_000n, 30_000n, { tip: 31n });
    for (const order of [a, b, c]) ({ state } = await place(state, ID, TERMS, order));
    const settler = { bytes: new Uint8Array(32).fill(0x55) };
    const { slots } = settleAll(TERMS, held(state, ID), [a, b, c]);
    await assert.rejects(settle(state, ID, slots, 8n, undefined, ZERO_TIPS_TO), /shielded-dex: zero recipient/);
    const { calls } = await settle(state, ID, slots, 8n, undefined, settler);
    const own = calls.at(-1)!.effects.claimedUnshieldedSpends;
    // The claims are in the call's effects, which its proof fixes, so no one can send them elsewhere.
    assert.equal(own.size, 2);
    assert.deepEqual(tipsOf(calls), { tips: tipsIn([[NIGHT, 71n], [OTHER_TOKEN, 25n]]), to: [Buffer.from(settler.bytes).toString("hex")] });
  });
});

describe("tips on deposits and withdrawals", () => {
  const providing = async () => opened();

  it("takes a deposit with one tip at its least and the other 0, and refuses one with neither, or coins without them", async () => {
    const state = await providing();
    const d = depositOf(10_000n, 10_000n, { tipA: 30n, tipB: 0n });
    await deposit(state, ID, TERMS, d);
    await deposit(state, ID, TERMS, depositOf(10_000n, 10_000n, { tipA: 0n, tipB: 20n }));
    await assert.rejects(deposit(state, ID, TERMS, depositOf(10_000n, 10_000n, { tipA: 29n, tipB: 19n })), /shielded-dex: tip too small/);
    const run = (coinA: bigint, coinB: bigint) => callAt(undefined, state, "addLiquidity", ID, d, wrapped(NIGHT, coinA), wrapped(OTHER_TOKEN, coinB));
    await assert.rejects(run(d.amountA, d.amountB), /shielded-dex: coin isn't the stated amount/);
    await assert.rejects(run(d.amountA + d.tipA, d.amountB + 1n), /shielded-dex: coin isn't the stated amount/);
  });

  it("pays a deposit's tips at its turn, whether it mints or is refunded", async () => {
    const state = await providing();
    for (const [d, mints] of [
      [depositOf(10_000n, 10_000n, { tipA: 30n, tipB: 7n }), true],
      [depositOf(10_000n, 10_000n, { tipA: 0n, tipB: 20n }), true],
      [depositOf(10_000n, 10_000n, { tipA: 31n, tipB: 0n, leastShares: 10n ** 9n }), false],
    ] as [Deposit, boolean][]) {
      const { state: q } = await deposit(state, ID, TERMS, d);
      const due = settleDeposit(held(q, ID), d);
      assert.equal(due.mints, mints);
      await assert.rejects(settleDepositOf(q, ID, d, {}, 8n, undefined, ZERO_TIPS_TO), /shielded-dex: zero recipient/);
      const { state: after, calls } = await settleDepositOf(q, ID, d);
      assert.deepEqual(tipsOf(calls), { tips: tipsIn([[NIGHT, d.tipA], [OTHER_TOKEN, d.tipB]]), to: [Buffer.from(TIPS_TO.bytes).toString("hex")] });
      assert.deepEqual(sharesMinted(calls).map((m) => m.value), mints ? [due.shares] : []);
      // The reserves take only what the shares need; the tips never reach them.
      assert.deepEqual(held(after, ID), due.held);
      const net = netOf([...calls]);
      assert.equal(net.get(Buffer.from(NIGHT).toString("hex")) ?? 0n, -(d.amountA - due.takeA) - d.tipA);
    }
  });

  it("takes a withdrawal's tips out of what it's paid, and all of a side whose tip is more", async () => {
    const state = await providing();
    const shares = liquidityOf(RANGE, M, M) / 10n;
    const r = held(state, ID);
    const outA = (shares * r.a) / r.shares;
    for (const w of [
      withdrawalOf(shares, { tipA: 30n, tipB: 20n }),
      withdrawalOf(shares, { tipA: 45n, tipB: 31n }),
      withdrawalOf(shares, { tipA: outA + 5n, tipB: 20n }),
    ]) {
      const { state: q } = await withdraw(state, ID, w);
      const due = settleWithdrawal(held(q, ID), w);
      await assert.rejects(settleWithdrawalOf(q, ID, w, {}, 8n, undefined, ZERO_TIPS_TO), /shielded-dex: zero recipient/);
      const { state: after, calls } = await settleWithdrawalOf(q, ID, w);
      assert.deepEqual(tipsOf(calls).tips, tipsIn([[NIGHT, due.tipA], [OTHER_TOKEN, due.tipB]]));
      assert.deepEqual(minted(calls).map((c) => [c.token, c.value]), [
        ...(due.toA > 0n ? [[Buffer.from(NIGHT).toString("hex"), due.toA]] : []),
        ...(due.toB > 0n ? [[Buffer.from(OTHER_TOKEN).toString("hex"), due.toB]] : []),
      ]);
      assert.equal(due.tipA + due.toA, due.outA);
      assert.deepEqual(held(after, ID), due.held);
    }
    // Each side has to meet its least, however large the other: a tip is paid only out of what that side pays.
    const huge = (1n << 64n) - 1n;
    for (const tips of [{ tipA: 29n, tipB: huge }, { tipA: huge, tipB: 19n }, { tipA: huge, tipB: 0n }])
      await assert.rejects(withdraw(state, ID, withdrawalOf(shares, tips)), /shielded-dex: tip too small/);
  });
});

describe("identical orders", () => {
  it("places the same order twice on one pool only once it's left the queue, and on others at once", async () => {
    let state = await opened();
    state = await opened(OTHER, M, M, state);
    const order = limited(state, true, 300_000n, 100_000n, { tip: 99n });
    ({ state } = await place(state, ID, TERMS, order));
    await assert.rejects(place(state, ID, TERMS, order), /shielded-dex: order already queued/);
    ({ state } = await place(state, OTHER_ID, OTHER, order));
    // Both fill in part, and each copy's rest is its own entry.
    const one = await turnOf(state, [order]);
    const two = await turnOf(one.state, [order], OTHER, OTHER_ID);
    const [x, y] = [one.rests[0]!, two.rests[0]!];
    assert.notEqual(idOf(x), idOf(y));
    assert.equal(resting(two.state).length, 2);
    // While they rest, the same order can be placed again, as placed it's another entry.
    ({ state } = await place(two.state, ID, TERMS, order));
    assert.deepEqual(waiting(state, ID), [idOf(order)]);
  });

  it("stops every entry of an order queueing again once any is cancelled, and anyone refunds them all", async () => {
    let state = await opened();
    state = await opened(OTHER, M, M, state);
    const order = limited(state, true, 300_000n, 100_000n, { tip: 99n });
    ({ state } = await place(state, ID, TERMS, order));
    ({ state } = await place(state, OTHER_ID, OTHER, order));
    const one = await turnOf(state, [order]);
    const x = one.rests[0]!;
    // Its owner marks the copy still queued on the other pool.
    const { state: marked } = await cancel(one.state, OTHER_ID, order);
    assert.deepEqual(cancelled(marked), [orderId(order)]);
    const two = await turnOf(marked, [order], OTHER, OTHER_ID);
    const y = two.rests[0]!;
    for (const e of [x, y]) {
      await assert.rejects(requeue(two.state, ID, e), /shielded-dex: order cancelled/);
      await assert.rejects(requeue(two.state, OTHER_ID, e), /shielded-dex: order cancelled/);
    }
    // A stranger refunds both, each to the order's key, and the mark stays.
    const stranger = new Uint8Array(32).fill(0x99);
    let after = two.state;
    for (const [e, nonce] of [[x, 1n], [y, 2n]] as const) {
      const { state: s, calls } = await cancel(after, ID, e, stranger, nonce);
      assert.deepEqual(minted(calls).map((c) => c.commitment), [payout(e, NIGHT, e.left + e.tip, nonce, CANCELLED)]);
      after = s;
    }
    assert.deepEqual(resting(after), []);
    assert.deepEqual(cancelled(after), [orderId(order)]);
    // The same order placed again still joins, but what it leaves can't queue again.
    const { state: again } = await place(after, ID, TERMS, order);
    const three = await turnOf(again, [order]);
    await assert.rejects(requeue(three.state, ID, three.rests[0]!), /shielded-dex: order cancelled/);
  });
});

describe("joining", () => {
  it("never reads the market or the queue's length: joins proved on one state land after settlements and other joins", async () => {
    let state = await opened();
    state = await opened(OTHER, M, M, state);
    // A resting entry, for a requeue.
    const order = limited(state, true, 300_000n, 100_000n, { tip: 99n });
    ({ state } = await place(state, ID, TERMS, order));
    const rested = await turnOf(state, [order]);
    state = rested.state;
    const rest = rested.rests[0]!;
    const d = depositOf(10_000n, 10_000n, { tipA: 30n, tipB: 0n });
    const shares = liquidityOf(RANGE, M, M) / 100n;
    const w = withdrawalOf(shares, { tipA: 30n, tipB: 20n });
    const legs = [orderOf(true, 20_000n, { tip: 30n }, TERMS), orderOf(true, 20_000n, { tip: 31n }, TERMS)];
    const proved = [
      await placeLegs(state, [{ pool: ID, order: legs[0]! }, { pool: OTHER_ID, order: legs[1]! }], wrapped(NIGHT, cost(legs[0]!) + cost(legs[1]!))),
      await deposit(state, ID, TERMS, d),
      await withdraw(state, ID, w),
      await requeue(state, ID, rest),
    ];
    // Meanwhile the queue grows and is settled, and the market moves.
    let moved = state;
    const others = [orderOf(false, 40_000n, { tip: 20n }, TERMS), orderOf(true, 9_000n, { tip: 30n }, TERMS)];
    for (const o of others) ({ state: moved } = await place(moved, ID, TERMS, o));
    moved = (await turnOf(moved, others)).state;
    assert.notDeepEqual(held(moved, ID), held(state, ID));
    for (const p of proved) moved = replay(p, moved);
    // Each joined behind what was there when it landed, in landing order.
    assert.deepEqual(waiting(moved, ID), [idOf(legs[0]!), depositId(d), withdrawalId(w), idOf(rest)]);
    assert.deepEqual(waiting(moved, OTHER_ID), [idOf(legs[1]!)]);
    // But a settlement does read the market: one proved before the others settled doesn't land.
    const before = await place(state, ID, TERMS, others[0]!);
    const stale = await settle(before.state, ID, settleAll(TERMS, held(before.state, ID), [others[0]!]).slots);
    assert.throws(() => replay(stale, moved));
  });
});

describe("following an order", () => {
  // Checks what a settlement publishes against what its turns leave resting: one Rest for each
  // entry that rests, in slot order, naming the entry settled, whose entryId with the order is the
  // id the turn puts in the resting set. Returns the kinds of the turns.
  const follows = async (state: ChargedState, entries: Entry[]) => {
    const { turns } = settleAll(TERMS, held(state, ID), entries);
    const turn = next(state, ID);
    const rests = turns.map((t, i) => restsAs(ID, turn + BigInt(i), t));
    const { state: after, transcript } = await settle(state, ID, turns.map((t) => t.slot));
    const published = restsPublished(transcript.program);
    const rested = rests.flatMap((rest, i) => (rest ? [[entries[i]!, rest] as const] : []));
    assert.deepEqual(published, rested.map(([e, rest]) => ({ id: idOf(e), left: rest.left, tip: rest.tip, origin: rest.origin })));
    const cells = pushed(transcript.program).map((cell) => cell.join());
    for (const [i, p] of published.entries()) {
      // From the order of the entry it names alone, the follower has the next entry's id.
      const order = entries.find((e) => idOf(e) === p.id)!.order;
      const nextId = entryId(order, p.left, p.tip, p.origin);
      assert.equal(nextId, idOf(rested[i]![1]));
      assert.ok(cells.includes(atom(nextId)), "the resting id isn't in the transcript");
      assert.ok(resting(after).includes(nextId));
    }
    return turns.map((t) => (t.slot.part === t.slot.left ? "whole" : t.slot.part > 0n ? "part" : t.refunded ? "refund" : "missed"));
  };

  it("publishes what each turn leaves resting, filled in part or not at all, among whole fills", async () => {
    let state = await opened();
    const whole = limited(state, true, 20_000n, 20_000n);
    const part = limited(state, false, 300_000n, 100_000n, { tip: 777n });
    const missed = { ...limited(state, true, 300_000n, 1_000n, { tip: 55n }), leastOut: 10n ** 15n };
    for (const o of [whole, part, missed]) ({ state } = await place(state, ID, TERMS, o));
    assert.deepEqual(await follows(state, [whole, part, missed].map(placed)), ["whole", "part", "missed"]);
  });

  it("publishes an unfilled later turn's rest, which is the same entry, between a whole fill and a part", async () => {
    let state = await opened();
    // An entry that has had its first turn, and misses again.
    const missed = { ...limited(state, true, 300_000n, 1_000n, { tip: 55n }), leastOut: 10n ** 15n };
    ({ state } = await place(state, ID, TERMS, missed));
    const first = await turnOf(state, [missed]);
    const rest = first.rests[0]!;
    ({ state } = await requeue(first.state, ID, rest));
    const whole = limited(state, false, 20_000n, 20_000n);
    const part = limited(state, true, 300_000n, 100_000n, { tip: 901n });
    ({ state } = await place(state, ID, TERMS, whole));
    // The requeued entry is queued before these two.
    ({ state } = await place(state, ID, TERMS, part));
    const kinds = await follows(state, [rest, placed(whole), placed(part)]);
    assert.deepEqual(kinds, ["missed", "whole", "part"]);
    const published = restsPublished((await settle(state, ID, settleAll(TERMS, held(state, ID), [rest, placed(whole), placed(part)]).slots)).transcript.program);
    // A later turn that fills nothing rests the very entry it settled.
    assert.deepEqual(published[0], { id: idOf(rest), left: rest.left, tip: rest.tip, origin: rest.origin });
    assert.equal(entryId(rest.order, published[0]!.left, published[0]!.tip, published[0]!.origin), idOf(rest));
  });

  it("publishes nothing for a settlement where nothing rests", async () => {
    let state = await opened();
    const whole = limited(state, true, 20_000n, 20_000n);
    const once = { ...limited(state, false, 300_000n, 1_000n), leastOut: 10n ** 15n, waits: false };
    for (const o of [whole, once]) ({ state } = await place(state, ID, TERMS, o));
    assert.deepEqual(await follows(state, [placed(whole), placed(once)]), ["whole", "refund"]);
  });
});
