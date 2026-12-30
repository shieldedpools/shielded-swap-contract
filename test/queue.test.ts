import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { ChargedState } from "@midnightntwrk/compact-runtime-v1";
import { ledger } from "@shieldedpools/swap";

import { atom, callAt, cancelled, DEX, EMPTY, held, idOf, orderId, payoutNonce, poolId, published, pushed, resting, waiting, wrapped } from "./utils/dex.ts";
import { bytes, COIN_PAST_64_BITS, hex, NIGHT, OTHER_TOKEN, ZERO_KEY } from "./utils/fixtures.ts";
import { type Entry, liquidityOf, type Order, placed as asPlaced, price, rangeBetween, rangeHolds, type Reserves, settleAll, settleEntry, settleOrder, type Slot, slots, type Terms, UNUSED, forwardOf } from "./utils/pools.ts";
import {
  cancel,
  CANCELLED,
  contract,
  create,
  MAX,
  minted,
  names,
  netOf,
  NOW,
  orderOf,
  paidThroughWrapper,
  payout,
  place,
  placeLegs,
  requeue,
  restsAs,
  secretOf,
  settle,
  shieldOf,
  termsOf,
  trade,
  unshielded,
  flipped,
  TIPS_TO,
} from "./utils/trades.ts";

// Orders placed on pools, settled, rested, queued again and cancelled, without proofs, with the
// real shielded-pools module as the callee.

const THIRD_TOKEN = bytes(2);
// From half a unit of OTHER_TOKEN per NIGHT to two.
const RANGE = rangeBetween(price(1n, 2n), price(2n));
const M = 1_000_000n;
const TERMS = termsOf(NIGHT, OTHER_TOKEN, RANGE);
const ID = poolId(TERMS);
// Another pool on the same tokens.
const OTHER = termsOf(NIGHT, OTHER_TOKEN, RANGE, { feeBps: 31n });
const OTHER_ID = poolId(OTHER);
const START: Reserves = { a: M, b: M, shares: liquidityOf(RANGE, M, M) };
// A pool nobody created.
const NO_POOL = poolId({ ...TERMS, feeBps: 99n });
// The runtime's refusal to look up an order that isn't queued.
const NOT_QUEUED = /expected a cell, received null/;

const opened = async (t: Terms = TERMS, a = M, b = M, state = EMPTY) => (await create(state, t, a, b)).state;
// Places these orders in turn.
const placed = async (state: ChargedState, orders: Order[], t = TERMS, id = ID) => {
  for (const order of orders) ({ state } = await place(state, id, t, order));
  return state;
};
// The slots that settle these entries, or orders as placed, honestly from the pool's reserves now.
const due = (state: ChargedState, orders: (Entry | Order)[], t = TERMS, id = ID) => settleAll(t, held(state, id), orders).slots;
const holds = (state: ChargedState, t: Terms, id = poolId(t)) => {
  const { a, b, shares } = held(state, id);
  return rangeHolds(t, a, b, shares);
};
const moved = (before: Reserves, forward: boolean, amountIn: bigint, amountOut: bigint): Reserves =>
  forward
    ? { a: before.a + amountIn, b: before.b - amountOut, shares: before.shares }
    : { a: before.a - amountOut, b: before.b + amountIn, shares: before.shares };
// The token an order pays in, and the one a fill pays out.
const tokens = (_: Terms, order: Order) => [order.sells, order.buys] as [Uint8Array, Uint8Array];
// An order that asks a unit more than it's due at these reserves, so it rests. Under about one
// OTHER_TOKEN per NIGHT, any part of it would be worth under a unit, so it doesn't fill in part.
const greedy = (reserves: Reserves, forward: boolean, amountIn: bigint, t = TERMS) => {
  const order = orderOf(forward, amountIn);
  const greedy = { ...order, leastOut: settleOrder(t, reserves, order).amountOut + 1n };
  assert.equal(settleOrder(t, reserves, greedy).part, 0n, "it fills in part");
  return greedy;
};
// Places `order` and has it rest on its turn, unfilled, and returns the state and what rests.
const rests = async (state: ChargedState, order: Order, t = TERMS, id = ID): Promise<[ChargedState, Entry]> => {
  const queued = await placed(state, [order], t, id);
  const turn = settleEntry(t, held(queued, id), asPlaced(order));
  const { state: after, calls } = await settle(queued, id, [turn.slot]);
  assert.deepEqual(minted(calls), []);
  return [after, restsAs(id, ledger(queued).markets.lookup(id).next, turn)!];
};
const rested = async (state: ChargedState, order: Order, t = TERMS, id = ID) => (await rests(state, order, t, id))[0];

describe("placeOrders, with one order", () => {
  it("has the wrapper unshield the coin, and queues the order without touching the reserves", async () => {
    const state = await opened();
    const order = orderOf(true, 100_000n);
    const { state: after, effects, calls } = await place(state, ID, TERMS, order);
    assert.deepEqual(names(calls), ["pools.unshield", "dex.placeOrders"]);
    assert.equal(calls[0]!.effects.claimedShieldedReceives.length, 1);
    assert.deepEqual([...calls[0]!.effects.claimedUnshieldedSpends], [[[unshielded(NIGHT), contract(DEX)], 100_000n]]);
    assert.deepEqual([...effects.unshieldedInputs], [[unshielded(NIGHT), 100_000n]]);
    assert.equal(effects.unshieldedOutputs.size, 0);
    // This contract never holds or mints a coin.
    assert.equal(effects.claimedShieldedReceives.length, 0);
    assert.equal(effects.shieldedMints.size, 0);

    assert.deepEqual(held(after, ID), START);
    assert.deepEqual(waiting(after, ID), [idOf(order)]);
    assert.equal(ledger(after).markets.lookup(ID).next, 0n);
    // The other way, it takes tokenB, and numbers the second order 1.
    const back = orderOf(false, 7n);
    const { state: two, effects: other } = await place(after, ID, TERMS, back);
    assert.deepEqual([...other.unshieldedInputs], [[unshielded(OTHER_TOKEN), 7n]]);
    assert.deepEqual(waiting(two, ID), [idOf(order), idOf(back)]);
    assert.equal(ledger(two).queues.lookup(ID).lookup(idOf(back)), 1n);
  });

  it("refuses a coin a unit off the amount, the other token's coin, and one past 64 bits", async () => {
    const state = await opened();
    const order = orderOf(true, 100_000n);
    const run = (coin: ReturnType<typeof wrapped>) => placeLegs(state, [{ pool: ID, order }], coin);
    await assert.rejects(run(wrapped(NIGHT, 99_999n)), /shielded-dex: coin isn't the stated amount/);
    await assert.rejects(run(wrapped(NIGHT, 100_001n)), /shielded-dex: coin isn't the stated amount/);
    await assert.rejects(run(wrapped(OTHER_TOKEN, 100_000n)), /shielded-pools: wrong token/);
    await assert.rejects(placeLegs(state, [{ pool: ID, order: flipped(order) }], wrapped(NIGHT, 100_000n)), /shielded-pools: wrong token/);
    await assert.rejects(run(wrapped(NIGHT, MAX + 1n + 100_000n)), COIN_PAST_64_BITS);
  });

  it("refuses zero amounts, the zero key, a missing pool", async () => {
    const state = await opened();
    await assert.rejects(place(state, ID, TERMS, orderOf(true, 0n)), /shielded-dex: zero amount/);
    await assert.rejects(place(state, ID, TERMS, orderOf(true, 10n, { leastOut: 0n })), /shielded-dex: zero amount/);
    await assert.rejects(place(state, ID, TERMS, orderOf(true, 10n, { to: ZERO_KEY })), /shielded-dex: zero recipient/);
    await assert.rejects(place(state, NO_POOL, TERMS, orderOf(true, 10n)), /shielded-dex: no pool/);
  });

  it("refuses an order smaller than the pool's least of the token it sells", async () => {
    const t = termsOf(NIGHT, OTHER_TOKEN, RANGE, { leastA: 5_000n, leastB: 300n });
    const id = poolId(t);
    const state = await opened(t);
    await assert.rejects(place(state, id, t, orderOf(true, 4_999n)), /shielded-dex: order too small/);
    await assert.rejects(place(state, id, t, orderOf(false, 299n)), /shielded-dex: order too small/);
    await place(state, id, t, orderOf(true, 5_000n));
    await place(state, id, t, orderOf(false, 300n));
    // Each least applies to its own token only.
    await place(state, id, t, orderOf(false, 4_999n));
  });

  // A queue is a set of entry ids, so a second copy would be ignored, and what it paid stranded.
  // What rests has a new origin, so a copy of a resting order is another entry.
  it("refuses a second copy of a queued order, and takes it again once it has filled or rests", async () => {
    const order = orderOf(false, 5_000n);
    const once = await placed(await opened(), [order]);
    await assert.rejects(place(once, ID, TERMS, order), /shielded-dex: order already queued/);
    // A copy on another pool is a different entry there.
    const both = await opened(OTHER, M, M, once);
    await place(both, OTHER_ID, OTHER, order);

    const { state: settled } = await settle(once, ID, due(once, [order]));
    const { state: again } = await place(settled, ID, TERMS, order);
    assert.equal(ledger(again).queues.lookup(ID).lookup(idOf(order)), 1n);

    const state = await opened();
    const limit = greedy(held(state, ID), true, 10_000n);
    const [rested, entry] = await rests(state, limit);
    const { state: two } = await place(rested, ID, TERMS, limit);
    assert.deepEqual([waiting(two, ID), resting(two)], [[idOf(limit)], [idOf(entry)]]);
  });

  // The queue keeps only an order's hash. The circuit looks the order up in a set that's always
  // empty, which puts all of it in the transcript a settler reads.
  it("publishes the whole order in its transcript, and stores only its id", async () => {
    const state = await opened();
    for (const order of [
      orderOf(true, 0x123456n, { leastOut: 0xabcdn, cancelHash: 0xdeadbeefn, to: { bytes: bytes(0x44) } }),
      orderOf(false, 1n, { leastOut: MAX, waits: false }),
    ]) {
      const { state: after, transcript } = await place(state, ID, TERMS, order);
      const fields = [atom(order.sells), atom(order.buys), atom(order.amountIn), atom(order.tip), atom(order.leastOut), atom(order.waits), atom(order.to.bytes), atom(order.cancelHash)];
      assert.ok(pushed(transcript.program).some((cell) => cell.join() === fields.join()), "the order isn't in the transcript");
      assert.deepEqual(published(after), { orders: 0, nonces: 0, rests: 0, deposits: 0, withdrawals: 0 });
      assert.deepEqual([...ledger(after).queues.lookup(ID)], [[idOf(order), 0n]]);
    }
  });
});

describe("settle", () => {
  it("pays each order its due at what the last one left, through the wrapper to its key, under its own nonce", async () => {
    const orders = [orderOf(true, 100_000n), orderOf(false, 250_000n, { to: { bytes: bytes(0x33) } }), orderOf(true, 40_000n)];
    const state = await placed(await opened(), orders);
    const used = due(state, orders);
    const { state: after, effects, calls, transcript } = await settle(state, ID, used, 77n);
    assert.deepEqual(names(calls), ["pools.shield", "pools.shield", "pools.shield", "dex.settle"]);
    assert.ok(used.every((s) => s.amountOut > 0n));

    // Each at what the last left, and each coin is the shield call the exchange claimed.
    const shields = paidThroughWrapper(calls);
    let reserves = START;
    for (const [turn, { order, amountOut }] of used.entries()) {
      assert.equal(amountOut, settleOrder(TERMS, reserves, order).amountOut);
      reserves = moved(reserves, forwardOf(TERMS, order), order.amountIn, amountOut);
      const [, out] = tokens(TERMS, order);
      const coin = minted(calls)[turn]!;
      assert.deepEqual([coin.token, coin.value], [hex(out), amountOut]);
      assert.equal(coin.commitment, payout(order, out, amountOut, 77n, BigInt(turn)));
      assert.deepEqual(shields[turn], shieldOf(order, out, amountOut, 77n, BigInt(turn)));
    }
    assert.deepEqual(held(after, ID), reserves);
    assert.ok(holds(after, TERMS));
    // Three different nonces, and nothing paid in.
    assert.equal(new Set(used.map(({ order }, turn) => hex(payoutNonce(77n, idOf(order), BigInt(turn))))).size, 3);
    assert.equal(effects.unshieldedInputs.size, 0);
    assert.equal(effects.claimedShieldedReceives.length + effects.shieldedMints.size, 0);

    assert.deepEqual(waiting(after, ID), []);
    assert.equal(ledger(after).markets.lookup(ID).next, 3n);
    // The nonce is published like an order: by a lookup in a set that stays empty.
    assert.ok(pushed(transcript.program).some((cell) => cell.join() === atom(77n)));
    assert.deepEqual(published(after), { orders: 0, nonces: 0, rests: 0, deposits: 0, withdrawals: 0 });
  });

  it("settles one, two or three at a time, with unused slots anywhere after the first", async () => {
    const orders = [orderOf(true, 1_000n), orderOf(false, 2_000n), orderOf(true, 3_000n)];
    const state = await placed(await opened(), orders);
    const [a, b, c] = due(state, orders) as [Slot, Slot, Slot];
    const end = held((await settle(state, ID, [a, b, c])).state, ID);
    const layouts: Slot[][][] = [
      [[a], [b], [c]],
      [[a, b], [c]],
      [[a], [b, c]],
      [[a, UNUSED, b], [c, UNUSED]],
      [[a, UNUSED, UNUSED], [b, UNUSED, c]],
    ];
    for (const layout of layouts) {
      let s = state;
      for (const used of layout) ({ state: s } = await callAt(NOW, s, "settle", ID, slots(...used), 8n, TIPS_TO));
      assert.deepEqual(held(s, ID), end);
      assert.deepEqual(waiting(s, ID), []);
    }
    await assert.rejects(callAt(NOW, state, "settle", ID, [UNUSED, a, b], 8n, TIPS_TO), /shielded-dex: nothing to settle/);
    await assert.rejects(callAt(NOW, state, "settle", ID, [UNUSED, UNUSED, UNUSED], 8n, TIPS_TO), /shielded-dex: nothing to settle/);
    await assert.rejects(settle(state, NO_POOL, [a]), /shielded-dex: no pool/);
  });

  it("refuses orders out of turn: reordered, skipped, repeated, or another pool's", async () => {
    const orders = [orderOf(true, 1_000n), orderOf(false, 2_000n), orderOf(true, 3_000n)];
    const state = await placed(await opened(), orders);
    const [a, b, c] = due(state, orders) as [Slot, Slot, Slot];
    await assert.rejects(settle(state, ID, [b]), /shielded-dex: not the next order/);
    await assert.rejects(settle(state, ID, [b, a]), /shielded-dex: not the next order/);
    await assert.rejects(settle(state, ID, [a, c]), /shielded-dex: not the next order/);
    await assert.rejects(settle(state, ID, [c, b, a]), /shielded-dex: not the next order/);
    // Settled orders aren't queued any more.
    await assert.rejects(settle(state, ID, [a, a]), NOT_QUEUED);
    const { state: first } = await settle(state, ID, [a]);
    await assert.rejects(settle(first, ID, [a]), NOT_QUEUED);
    // An order queued on another pool, even one whose next number is its own.
    const other = OTHER_ID;
    const elsewhere = orderOf(true, 1_000n);
    const both = await placed(await opened(OTHER, M, M, first), [elsewhere], OTHER, other);
    await assert.rejects(settle(both, ID, due(both, [elsewhere])), NOT_QUEUED);
    await assert.rejects(settle(both, other, [b]), NOT_QUEUED);
    // An order nobody placed, and a resting one.
    await assert.rejects(settle(both, other, due(both, [orderOf(true, 1_000n)], OTHER, other)), NOT_QUEUED);
    const { state: settled } = await settle(both, other, due(both, [elsewhere], OTHER, other));
    const limit = greedy(held(settled, other), true, 1_000n, OTHER);
    const [after, entry] = await rests(settled, limit, OTHER, other);
    await assert.rejects(settle(after, other, due(after, [entry], OTHER, other)), NOT_QUEUED);
    await assert.rejects(settle(after, other, due(after, [limit], OTHER, other)), NOT_QUEUED);
  });

  it("refuses an entry with any field of its order, or its left, tip or origin, changed", async () => {
    const order = orderOf(true, 100_000n, { leastOut: 5n, tip: 3n });
    const state = await placed(await opened(), [order]);
    const [slot] = due(state, [order]) as [Slot];
    const changes: Partial<Order>[] = [
      { cancelHash: order.cancelHash + 1n },
      { to: { bytes: bytes(0x33) } },
      { leastOut: 4n },
      { leastOut: 6n },
      { waits: false },
      { amountIn: 99_999n },
      { amountIn: 100_001n },
      { tip: 2n },
      { tip: 4n },
      flipped(order),
    ];
    const why = (change: object) => JSON.stringify(change, (_, v) => (typeof v === "bigint" ? `${v}` : v));
    for (const change of changes) {
      const changed = { ...order, ...change };
      await assert.rejects(settle(state, ID, due(state, [changed])), NOT_QUEUED, why(change));
    }
    const entry = asPlaced(order);
    for (const change of [{ left: 99_999n }, { left: 100_001n }, { tip: 2n }, { tip: 4n }, { tip: 0n }, { origin: 1n }]) {
      await assert.rejects(settle(state, ID, due(state, [{ ...entry, ...change }])), NOT_QUEUED, why(change));
    }
    await settle(state, ID, [slot]);
  });

  it("pays exactly what's due, and refuses a unit more or less, in both directions", async () => {
    for (const forward of [true, false]) {
      const order = orderOf(forward, 333_333n);
      const state = await placed(await opened(), [order]);
      const [slot] = due(state, [order]) as [Slot];
      await assert.rejects(settle(state, ID, [{ ...slot, amountOut: slot.amountOut + 1n }]), /shielded-dex: too much out/);
      await assert.rejects(settle(state, ID, [{ ...slot, amountOut: slot.amountOut - 1n }]), /shielded-dex: too little out/);
      const { state: after } = await settle(state, ID, [slot]);
      assert.deepEqual(held(after, ID), moved(START, forward, 333_333n, slot.amountOut));
      // In a later slot, priced at what the earlier ones left.
      const next = [orderOf(!forward, 1_000n), orderOf(forward, 50_000n)];
      const two = await placed(after, next);
      const [first, second] = due(two, next) as [Slot, Slot];
      await assert.rejects(settle(two, ID, [first, { ...second, amountOut: second.amountOut + 1n }]), /shielded-dex: too much out/);
      await assert.rejects(settle(two, ID, [first, { ...second, amountOut: second.amountOut - 1n }]), /shielded-dex: too little out/);
      // Priced as if it were first is wrong.
      const alone = settleOrder(TERMS, held(two, ID), next[1]!).amountOut;
      assert.notEqual(alone, second.amountOut);
      await assert.rejects(settle(two, ID, [first, { ...second, amountOut: alone }]), /shielded-dex: too (much|little) out/);
    }
  });

  it("rests an order due less than it accepts, paying nothing, and refuses to fill it, or to rest one it can fill", async () => {
    const state = await opened();
    const probe = settleOrder(TERMS, START, orderOf(true, 100_000n)).amountOut;
    // One accepts exactly its due, and the next a unit more than its own.
    const exact = orderOf(true, 100_000n, { leastOut: probe });
    const after = settleOrder(TERMS, START, exact).held;
    const limit = greedy(after, true, 100_000n);
    const short = limit.leastOut - 1n;
    const last = orderOf(true, 50_000n);
    const queued = await placed(state, [exact, limit, last]);
    const [a, b, c] = due(queued, [exact, limit, last]) as [Slot, Slot, Slot];
    assert.deepEqual([a.amountOut, b.amountOut], [probe, 0n]);

    // Filling below leastOut, or resting a fillable order, is refused.
    await assert.rejects(settle(queued, ID, [{ ...a, amountOut: probe - 1n }]), /shielded-dex: too little out/);
    await assert.rejects(settle(queued, ID, [{ ...a, part: 0n, amountOut: 0n }]), /shielded-dex: order can be filled/);
    await assert.rejects(settle(queued, ID, [a, { ...b, amountOut: short }]), /shielded-dex: too much out/);
    await assert.rejects(settle(queued, ID, [a, { ...b, part: b.left, amountOut: short }]), /shielded-dex: less than the order accepts/);
    // A unit of it is at its price, but it can't fill in part.
    await assert.rejects(settle(queued, ID, [a, { ...b, part: 1n, amountOut: 1n }]), /shielded-dex: order can't fill in part/);

    const { state: done, calls } = await settle(queued, ID, [a, b, c], 5n);
    // Two coins: the resting one is paid nothing, moves no reserve, and steps aside.
    assert.deepEqual(minted(calls).map((m) => m.value), [probe, c.amountOut]);
    paidThroughWrapper(calls);
    assert.equal(c.amountOut, settleOrder(TERMS, after, last).amountOut);
    assert.deepEqual(held(done, ID), settleOrder(TERMS, after, last).held);
    assert.deepEqual(waiting(done, ID), []);
    assert.deepEqual(resting(done), [idOf(restsAs(ID, 1n, settleEntry(TERMS, after, asPlaced(limit)))!)]);
    assert.equal(ledger(done).markets.lookup(ID).next, 3n);
  });

  it("rests rather than fills an order that would take the input reserve past 2^64 - 1", async () => {
    // From a quarter to four, as on RANGE MAX - 10 of NIGHT would hold at more than 2^64 - 1 shares.
    const t = termsOf(NIGHT, OTHER_TOKEN, rangeBetween(price(1n, 4n), price(4n)));
    const id = poolId(t);
    const state = await opened(t, MAX - 10n, M);
    const over = orderOf(true, 11n);
    const queued = await placed(state, [over], t, id);
    await assert.rejects(settle(queued, id, [{ ...asPlaced(over), part: 11n, amountOut: 1n, tipShare: 0n }]), /shielded-dex: less than the order accepts/);
    const [after, entry] = await rests(state, over, t, id);
    assert.deepEqual(resting(after), [idOf(entry)]);
    // Ten fits exactly.
    const { state: full, amountOut } = await trade(state, id, t, orderOf(true, 10n));
    assert.ok(amountOut > 0n);
    assert.equal(held(full, id).a, MAX);
  });

  it("drains each side completely, and rests what comes after until it trades back", async () => {
    for (const forward of [true, false]) {
      const state = await opened();
      // Far more than the side is worth: it pays the whole reserve.
      const all = orderOf(forward, 10n * M, { leastOut: M });
      const { state: edge, amountOut } = await trade(state, ID, TERMS, all);
      assert.equal(amountOut, M);
      assert.deepEqual(held(edge, ID), moved(START, forward, 10n * M, M));
      assert.ok(holds(edge, TERMS));
      // Nothing is left to pay: any order that way rests, and a fill of 1 is refused, by the
      // subtraction from the reserve.
      const more = orderOf(forward, MAX - 11n * M);
      const queued = await placed(edge, [more]);
      await assert.rejects(settle(queued, ID, [{ ...asPlaced(more), part: more.amountIn, amountOut: 1n, tipShare: 0n }]), /shielded-dex: less than the order accepts/);
      await assert.rejects(settle(queued, ID, [{ ...asPlaced(more), amountOut: 1n, part: 0n, tipShare: 0n }]), /shielded-dex: too much out/);
      const [after, entry] = await rests(edge, more);
      assert.deepEqual(resting(after), [idOf(entry)]);
      assert.deepEqual(held(after, ID), held(edge, ID));
      // It trades back from the edge.
      const { amountOut: back } = await trade(after, ID, TERMS, orderOf(!forward, 100_000n));
      assert.ok(back > 0n);
    }
  });

  it("trades on narrow and wide ranges", async () => {
    const ranges = [
      // One step: a fixed price of about 1.5.
      { sqrtLow: 80_264n, sqrtHigh: 80_265n },
      // Nearly everything a Uint<32> allows.
      { sqrtLow: 1n, sqrtHigh: (1n << 32n) - 1n },
    ];
    for (const range of ranges) {
      const t = termsOf(NIGHT, OTHER_TOKEN, range);
      const id = poolId(t);
      let state = await opened(t, 10n * M, 10n * M);
      for (const forward of [true, false, false, true]) {
        const order = orderOf(forward, M);
        const queued = await placed(state, [order], t, id);
        const [slot] = due(queued, [order], t, id) as [Slot];
        assert.ok(slot.amountOut > 0n);
        await assert.rejects(settle(queued, id, [{ ...slot, amountOut: slot.amountOut + 1n }]), /shielded-dex: too much out/);
        ({ state } = await settle(queued, id, [slot]));
        assert.ok(holds(state, t));
      }
    }
    // With no fee, the narrow range trades at its price: between its two ends.
    const { sqrtLow, sqrtHigh } = ranges[0]!;
    const t = termsOf(NIGHT, OTHER_TOKEN, ranges[0]!, { feeBps: 0n });
    const out = settleOrder(t, { a: 10n * M, b: 10n * M, shares: liquidityOf(ranges[0]!, 10n * M, 10n * M) }, orderOf(true, M)).amountOut;
    assert.ok(out * 65_536n ** 2n >= M * sqrtLow * sqrtLow - 65_536n ** 2n);
    assert.ok(out * 65_536n ** 2n <= M * sqrtHigh * sqrtHigh);
    assert.equal(out, 1_499_980n);
  });

  it("charges the pool's fee, from none to 9,999 basis points", async () => {
    const outs: bigint[] = [];
    for (const feeBps of [0n, 30n, 9_999n]) {
      const t = termsOf(NIGHT, OTHER_TOKEN, RANGE, { feeBps });
      const id = poolId(t);
      const order = orderOf(true, 20n * M);
      const queued = await placed(await opened(t, 100n * M, 100n * M), [order], t, id);
      const [slot] = due(queued, [order], t, id) as [Slot];
      await assert.rejects(settle(queued, id, [{ ...slot, amountOut: slot.amountOut + 1n }]), /shielded-dex: too much out/);
      await assert.rejects(settle(queued, id, [{ ...slot, amountOut: slot.amountOut - 1n }]), /shielded-dex: too little out/);
      await settle(queued, id, [slot]);
      outs.push(slot.amountOut);
    }
    // A hundredth of a percent of 20,000,000 counts 2,000 of them, which buy a little less.
    assert.ok(outs[0]! > outs[1]! && outs[1]! > outs[2]!);
    assert.equal(outs[2], 1_999n);
  });

  it("refunds an order that doesn't wait at its turn, in both directions, and fills the ones around it", async () => {
    for (const forward of [true, false]) {
      const state = await opened();
      const ahead = orderOf(forward, 10_000n);
      const missed = { ...greedy(settleOrder(TERMS, START, ahead).held, forward, 20_000n), waits: false };
      const behind = { ...orderOf(!forward, 30_000n), waits: false };
      const queued = await placed(state, [ahead, missed, behind]);
      const used = due(queued, [ahead, missed, behind]);
      assert.deepEqual(used.map((slot) => slot.amountOut > 0n), [true, false, true]);
      // The settler can't fill it for less, or say that it waits.
      const fill = { ...used[1]!, part: used[1]!.left, amountOut: missed.leastOut - 1n };
      await assert.rejects(settle(queued, ID, [used[0]!, fill]), /shielded-dex: less than the order accepts/);
      await assert.rejects(settle(queued, ID, [used[0]!, { ...used[1]!, order: { ...missed, waits: true } }]), NOT_QUEUED);
      const { state: after, calls } = await settle(queued, ID, used, 6n);
      const [paid] = tokens(TERMS, missed);
      const coins = minted(calls);
      assert.equal(coins.length, 3);
      assert.deepEqual([coins[1]!.token, coins[1]!.value], [hex(paid), 20_000n]);
      assert.equal(coins[1]!.commitment, payout(missed, paid, 20_000n, 6n, 1n));
      assert.deepEqual([waiting(after, ID), resting(after)], [[], []]);
      assert.deepEqual(held(after, ID), settleAll(TERMS, START, [ahead, behind]).held);
      await assert.rejects(requeue(after, ID, missed), /shielded-dex: order isn't resting/);
      await assert.rejects(cancel(after, ID, missed), /shielded-dex: order isn't resting/);
    }
  });

  it("refuses to refund an order that doesn't wait when it can be filled", async () => {
    const order = { ...orderOf(true, 10_000n), waits: false };
    const queued = await placed(await opened(), [order]);
    await assert.rejects(settle(queued, ID, [{ ...asPlaced(order), part: 0n, amountOut: 0n, tipShare: 0n }]), /shielded-dex: order can be filled/);
    const { calls } = await settle(queued, ID, due(queued, [order]));
    assert.equal(minted(calls)[0]!.token, hex(OTHER_TOKEN));
  });

  it("still refunds an order that doesn't wait after its trader cancels it in the queue", async () => {
    const order = { ...greedy(START, true, 20_000n), waits: false };
    const marked = (await cancel(await placed(await opened(), [order]), ID, order)).state;
    const { state: after, calls } = await settle(marked, ID, due(marked, [order]));
    assert.deepEqual(minted(calls).map(({ token, value }) => [token, value]), [[hex(NIGHT), 20_000n]]);
    assert.deepEqual([waiting(after, ID), resting(after)], [[], []]);
  });

  it("can't pay out more than 2^64 - 1 of a token in one call, but settles the same orders one at a time", async () => {
    // Two refunds of one token, together a unit past 64 bits.
    const orders = [MAX, 1n].map((amountIn) => ({ ...orderOf(true, amountIn), leastOut: MAX, waits: false }));
    let state = await placed(await opened(), orders);
    await assert.rejects(settle(state, ID, due(state, orders)), /arithmetic overflow/);
    for (const order of orders) {
      const { state: after, calls } = await settle(state, ID, due(state, [order]));
      assert.deepEqual(minted(calls).map((coin) => coin.value), [order.amountIn]);
      state = after;
    }
    assert.deepEqual([waiting(state, ID), resting(state)], [[], []]);
  });

  it("holds exactly the reserves and the queued and resting orders, by what each call takes in and pays out", async () => {
    let state = EMPTY;
    const net = new Map<string, bigint>();
    const ts = [TERMS, termsOf(OTHER_TOKEN, NIGHT, RANGE), termsOf(NIGHT, THIRD_TOKEN, RANGE)];
    const ids = ts.map((t) => poolId(t));
    const queues: Entry[][] = [[], [], []];
    const resting_: Entry[][] = [[], [], []];
    const take = (r: { state: ChargedState; calls: Parameters<typeof netOf>[0] }) => {
      ({ state } = r);
      netOf(r.calls, net);
    };
    for (const [i, [a, b]] of ([[M, M], [1_500n, 8_800n], [900_000n, 1n]] as const).entries()) take(await create(state, ts[i]!, a, b));
    // The second pool is small, so it trades small amounts.
    const sizes = [40_000n, 50n, 40_000n];
    const check = () => {
      const expected = new Map<string, bigint>();
      const add = (token: Uint8Array, amount: bigint) => expected.set(hex(token), (expected.get(hex(token)) ?? 0n) + amount);
      for (const [i, t] of ts.entries()) {
        const { a, b } = held(state, ids[i]!);
        add(t.tokenA, a);
        add(t.tokenB, b);
        for (const e of [...queues[i]!, ...resting_[i]!]) add(tokens(t, e.order)[0], e.left + e.tip);
        assert.deepEqual(waiting(state, ids[i]!), queues[i]!.map((e) => idOf(e)));
      }
      // Resting entries are the exchange's, whichever pool they missed in.
      assert.deepEqual(resting(state), resting_.flat().map((e) => idOf(e)).toSorted((x, y) => (x < y ? -1 : 1)));
      const nonzero = (map: Map<string, bigint>) => new Map([...map].filter(([, v]) => v !== 0n));
      assert.deepEqual(nonzero(net), nonzero(expected));
    };
    const settleNext = async (i: number) => {
      const next = queues[i]!.splice(0, 3);
      const first = ledger(state).markets.lookup(ids[i]!).next;
      const { turns } = settleAll(ts[i]!, held(state, ids[i]!), next);
      const settled = await settle(state, ids[i]!, turns.map((t) => t.slot));
      take(settled);
      resting_[i]!.push(...turns.flatMap((t, k) => restsAs(ids[i]!, first + BigInt(k), t) ?? []));
    };
    for (let step = 0; step < 24; step++) {
      const i = step % 3;
      const t = ts[i]!;
      if (step % 4 === 3) await settleNext(i);
      else if (step % 7 === 6 && resting_[i]!.length > 0) {
        // Cancel one, or queue it again.
        const e = resting_[i]!.shift()!;
        if (step % 2 === 0) take(await cancel(state, ids[i]!, e));
        else {
          take(await requeue(state, ids[i]!, e));
          queues[i]!.push(e);
        }
      } else {
        // Some ask for more than they're due, and rest. Some tip.
        const order = orderOf(i !== 2 && step % 2 === 0, sizes[i]! + BigInt(step), { leastOut: step % 5 === 0 ? sizes[i]! * 10n : 1n, tip: BigInt(step % 3) }, t);
        take(await place(state, ids[i]!, t, order));
        queues[i]!.push(asPlaced(order));
      }
      check();
    }
    // What's left settles, and the resting orders' traders take them back.
    for (const i of ts.keys()) {
      while (queues[i]!.length > 0) {
        await settleNext(i);
        check();
      }
      while (resting_[i]!.length > 0) {
        take(await cancel(state, ids[i]!, resting_[i]!.shift()!));
        check();
      }
    }
  });
});

describe("requeue", () => {
  // A limit order is an order that asks for more than the pool pays now. It rests, and fills
  // once queued again after the price has come to it.
  it("fills a resting order only through the queue, at its leastOut or better, after resting many times", async () => {
    let [state, limit] = await rests(await opened(), greedy(START, true, 100_000n));
    // Queued again before the price moves, it rests again as the same entry, any number of times.
    for (let i = 0; i < 4; i++) {
      const { state: queued } = await requeue(state, ID, limit);
      assert.deepEqual([waiting(queued, ID), resting(queued)], [[idOf(limit)], []]);
      const { state: again, calls } = await settle(queued, ID, due(queued, [limit]));
      assert.deepEqual(minted(calls), []);
      assert.deepEqual(resting(again), [idOf(limit)]);
      state = again;
    }
    // Others buy NIGHT, which raises what it pays for it.
    ({ state } = await trade(state, ID, TERMS, orderOf(false, 200_000n)));
    assert.deepEqual(resting(state), [idOf(limit)]);
    const { state: queued } = await requeue(state, ID, limit);
    // It takes its place at the back, behind an order placed before it was queued again.
    const ahead = orderOf(true, 1_000n);
    const both = await placed(queued, [ahead]);
    assert.deepEqual(waiting(both, ID), [idOf(limit), idOf(ahead)]);
    const [slot] = due(queued, [limit]) as [Slot];
    assert.equal(slot.part, limit.left);
    assert.ok(slot.amountOut >= limit.order.leastOut);
    const { state: filled, calls } = await settle(queued, ID, [slot]);
    assert.deepEqual(minted(calls).map((m) => m.value), [slot.amountOut]);
    assert.deepEqual([waiting(filled, ID), resting(filled)], [[], []]);
  });

  it("is for anyone, and refuses an entry that isn't resting", async () => {
    const state = await opened();
    const order = greedy(held(state, ID), true, 100_000n);
    await assert.rejects(requeue(state, ID, order), /shielded-dex: order isn't resting/);
    const queued = await placed(state, [order]);
    // Queued there, it's a copy the queue would swallow; queued elsewhere, it isn't resting.
    await assert.rejects(requeue(queued, ID, order), /shielded-dex: order already queued/);
    const elsewhere = await opened(OTHER, M, M, queued);
    await assert.rejects(requeue(elsewhere, OTHER_ID, order), /shielded-dex: order isn't resting/);
    const [after, limit] = await rests(state, order);
    await assert.rejects(requeue(after, NO_POOL, limit), /shielded-dex: no pool/);
    await assert.rejects(requeue(after, ID, { ...limit, order: { ...order, leastOut: order.leastOut - 1n } }), /shielded-dex: order isn't resting/);
    // Nor as placed, nor with its left, tip or origin changed.
    await assert.rejects(requeue(after, ID, order), /shielded-dex: order isn't resting/);
    for (const change of [{ left: limit.left - 1n }, { tip: 1n }, { origin: 0n }, { origin: limit.origin + 1n }]) {
      await assert.rejects(requeue(after, ID, { ...limit, ...change }), /shielded-dex: order isn't resting/);
    }
    const { state: again, effects } = await requeue(after, ID, limit);
    assert.equal(effects.unshieldedInputs.size + effects.unshieldedOutputs.size, 0);
    assert.equal(ledger(again).queues.lookup(ID).lookup(idOf(limit)), 1n);
    await assert.rejects(requeue(again, ID, limit), /shielded-dex: order already queued/);
    const other = await opened(OTHER, M, M, again);
    await assert.rejects(requeue(other, OTHER_ID, limit), /shielded-dex: order isn't resting/);
  });

  it("refuses an entry smaller than the pool's least of the token it sells", async () => {
    const order = greedy(START, true, 5_000n);
    const [after, limit] = await rests(await opened(), order);
    const t = termsOf(NIGHT, OTHER_TOKEN, RANGE, { leastA: 5_001n });
    const state = await opened(t, M, M, after);
    await assert.rejects(requeue(state, poolId(t), limit), /shielded-dex: order too small/);
    const exact = termsOf(NIGHT, OTHER_TOKEN, RANGE, { leastA: 5_000n });
    await requeue(await opened(exact, M, M, state), poolId(exact), limit);
  });
});

describe("cancelOrder", () => {
  it("refunds a resting entry to its key, for the holder of its secret, and moves no reserve", async () => {
    const state = await opened();
    for (const forward of [true, false]) {
      const [rested, limit] = await rests(state, greedy(held(state, ID), forward, 100_000n));
      const { state: after, calls, transcript, effects } = await cancel(rested, ID, limit, undefined, 42n);
      assert.deepEqual(names(calls), ["pools.shield", "dex.cancelOrder"]);
      const [paid] = tokens(TERMS, limit.order);
      assert.deepEqual(minted(calls).map((m) => [m.token, m.value, m.commitment]), [[hex(paid), 100_000n, payout(limit, paid, 100_000n, 42n, CANCELLED)]]);
      assert.deepEqual(paidThroughWrapper(calls), [shieldOf(limit, paid, 100_000n, 42n, CANCELLED)]);
      assert.equal(effects.unshieldedInputs.size, 0);
      assert.deepEqual(held(after, ID), START);
      assert.deepEqual([waiting(after, ID), resting(after)], [[], []]);
      assert.ok(pushed(transcript.program).some((cell) => cell.join() === atom(42n)));
      assert.deepEqual(published(after), { orders: 0, nonces: 0, rests: 0, deposits: 0, withdrawals: 0 });
      // Once.
      await assert.rejects(cancel(after, ID, limit), /shielded-dex: order isn't resting/);
      // Nor by its order as placed, or another entry.
      await assert.rejects(cancel(rested, ID, limit.order), /shielded-dex: order isn't resting/);
      await assert.rejects(cancel(rested, ID, { ...limit, left: limit.left + 1n }), /shielded-dex: order isn't resting/);
    }
  });

  it("refuses a stranger an order that isn't marked", async () => {
    const [rested, limit] = await rests(await opened(), greedy(START, true, 100_000n));
    await assert.rejects(cancel(rested, ID, limit, bytes(0xee)), /shielded-dex: not the order's secret/);
    const { calls } = await cancel(rested, ID, limit, secretOf(limit.order));
    assert.equal(minted(calls)[0]!.commitment, payout(limit, NIGHT, 100_000n, 9n, CANCELLED));
  });

  // A queued order's fate is already fixed by its number, so a cancel only marks it: it still has
  // its turn, and if it rests it can't queue again, and anyone can refund it.
  it("marks a queued order for the holder of its secret, pays nothing, and leaves it its turn", async () => {
    const state = await opened();
    const order = orderOf(true, 100_000n);
    const queued = await placed(state, [order]);
    await assert.rejects(cancel(queued, ID, order, bytes(0xee)), /shielded-dex: not the order's secret/);
    const { state: marked, calls, effects } = await cancel(queued, ID, order);
    assert.deepEqual(names(calls), ["dex.cancelOrder"]);
    assert.equal(effects.unshieldedInputs.size + effects.unshieldedOutputs.size, 0);
    assert.deepEqual([waiting(marked, ID), resting(marked), cancelled(marked)], [[idOf(order)], [], [orderId(order)]]);
    // Twice changes nothing more.
    const { state: twice } = await cancel(marked, ID, order);
    assert.deepEqual(cancelled(twice), [orderId(order)]);
    // It fills as if unmarked, and the mark stays behind.
    const { state: filled, calls: paid } = await settle(twice, ID, due(twice, [order]));
    assert.deepEqual(minted(paid).map((m) => m.value), [settleOrder(TERMS, START, order).amountOut]);
    assert.deepEqual([waiting(filled, ID), resting(filled), cancelled(filled)], [[], [], [orderId(order)]]);
    await assert.rejects(cancel(filled, ID, order), /shielded-dex: order isn't resting/);
    await assert.rejects(cancel(filled, NO_POOL, order), /shielded-dex: no pool/);
  });

  it("refunds a marked order that rested, for anyone, and it can't queue again", async () => {
    const state = await opened();
    const order = greedy(held(state, ID), true, 100_000n);
    const { state: marked } = await cancel(await placed(state, [order]), ID, order);
    const turn = settleEntry(TERMS, START, asPlaced(order));
    const { state: rested } = await settle(marked, ID, [turn.slot]);
    const limit = restsAs(ID, 0n, turn)!;
    assert.deepEqual([resting(rested), cancelled(rested)], [[idOf(limit)], [orderId(order)]]);
    await assert.rejects(requeue(rested, ID, limit), /shielded-dex: order cancelled/);
    const { state: refunded, calls } = await cancel(rested, ID, limit, bytes(0xee), 4n);
    assert.equal(minted(calls)[0]!.commitment, payout(limit, NIGHT, 100_000n, 4n, CANCELLED));
    // The mark stays, for any other entry of the order.
    assert.deepEqual([waiting(refunded, ID), resting(refunded), cancelled(refunded)], [[], [], [orderId(order)]]);
    assert.deepEqual(held(refunded, ID), START);
  });

  // A mark outlives an order that fills. The same order placed again is a new order with the old
  // mark: it fills or is refunded like any other, but if it rests it can't queue again.
  it("leaves a stale mark on the same order placed again after it filled", async () => {
    let state = await opened();
    const probe = orderOf(true, 100_000n);
    const order = { ...probe, leastOut: settleOrder(TERMS, START, probe).amountOut };
    ({ state } = await cancel(await placed(state, [order]), ID, order));
    ({ state } = await settle(state, ID, due(state, [order])));
    // Others buy NIGHT back, so placed again it fills.
    ({ state } = await trade(state, ID, TERMS, orderOf(false, 300_000n)));
    const again = await placed(state, [order]);
    const { state: filled, calls } = await settle(again, ID, due(again, [order]));
    assert.equal(minted(calls).length, 1);
    assert.deepEqual(cancelled(filled), [orderId(order)]);
    // Others sell NIGHT, so placed a third time it rests, can't queue again, and anyone refunds it.
    ({ state } = await trade(filled, ID, TERMS, orderOf(true, 400_000n)));
    const [rested, entry] = await rests(state, order);
    await assert.rejects(requeue(rested, ID, entry), /shielded-dex: order cancelled/);
    const { state: refunded } = await cancel(rested, ID, entry, bytes(0xee));
    assert.deepEqual([resting(refunded), cancelled(refunded)], [[], [orderId(order)]]);
  });
});
