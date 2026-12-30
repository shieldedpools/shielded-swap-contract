import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { ChargedState } from "@midnightntwrk/compact-runtime-v1";
import { ledger } from "@shieldedpools/swap";

import { atom, EMPTY, held, idOf, orderId, poolId, published, pushed, resting, waiting, wrapped } from "./utils/dex.ts";
import { bytes, COIN_PAST_64_BITS, hex, NIGHT, OTHER_TOKEN, ZERO_KEY } from "./utils/fixtures.ts";
import { type Leg, legs, type Order, placed, price, rangeBetween, settleAll, settleEntry, settleOrder, type Terms, UNUSED_LEG, forwardOf } from "./utils/pools.ts";
import {
  create,
  land,
  MAX,
  minted,
  names,
  netOf,
  type Part,
  paidThroughWrapper,
  payout,
  place,
  placeLegs,
  restsAs,
  selling,
  settle,
  split,
  termsOf,
  unshielded,
} from "./utils/trades.ts";

// Orders split over several pools, or several on one pool, in one placeOrders call paid with one
// coin, without proofs, with the real shielded-pools module as the callee. Each then settles in
// its own pool's turn.

const THIRD_TOKEN = bytes(2);
const M = 1_000_000n;
const RANGE = rangeBetween(price(1n, 2n), price(2n));
// Three pools that buy NIGHT: one with it as tokenA, one with it as tokenB, and one for a third
// token. And one that only takes large orders of NIGHT.
const A = termsOf(NIGHT, OTHER_TOKEN, RANGE);
const B = termsOf(OTHER_TOKEN, NIGHT, RANGE);
const C = termsOf(NIGHT, THIRD_TOKEN, RANGE);
const LARGE = termsOf(NIGHT, OTHER_TOKEN, RANGE, { leastA: 5_000n, feeBps: 31n });
const POOLS = [A, B, C, LARGE];
const NO_POOL = poolId({ ...A, feeBps: 99n });

const opened = async () => {
  let state = EMPTY;
  for (const t of POOLS) ({ state } = await create(state, t, M, M));
  return state;
};
const sellingNight = (t: Terms, amountIn: bigint, more: Partial<Order> = {}): Part => ({ terms: t, order: selling(t, NIGHT, amountIn, more) });
const leg = ({ terms, order }: Part): Leg => ({ pool: poolId(terms), order });
// Every pool's queue and resting set.
const queues = (state: ChargedState) => POOLS.map((t) => [waiting(state, poolId(t)), resting(state)]);
// The slots that settle these orders on their pool honestly now.
const due = (state: ChargedState, t: Terms, orders: Order[]) => settleAll(t, held(state, poolId(t)), orders).slots;

describe("placeOrders over several pools", () => {
  it("queues two orders on pools that hold NIGHT either way round, paid with one NIGHT coin", async () => {
    const state = await opened();
    const parts = [sellingNight(A, 10_000n), sellingNight(B, 20_000n)];
    assert.deepEqual(parts.map(({ terms, order }) => forwardOf(terms, order)), [true, false]);
    const { state: after, effects, calls } = await split(state, parts);
    // One coin, one unshield, for the total.
    assert.deepEqual(names(calls), ["pools.unshield", "dex.placeOrders"]);
    assert.deepEqual([...effects.unshieldedInputs], [[unshielded(NIGHT), 30_000n]]);
    assert.equal(effects.unshieldedOutputs.size + effects.shieldedMints.size, 0);
    for (const { terms, order } of parts) {
      assert.deepEqual(waiting(after, poolId(terms)), [idOf(order)]);
      assert.deepEqual(held(after, poolId(terms)), held(state, poolId(terms)));
    }
    assert.deepEqual(waiting(after, poolId(C)), []);
  });

  it("queues three orders on three pools, and each settles in its own pool and pays its own key", async () => {
    const state = await opened();
    const keys = [bytes(0x31), bytes(0x32), bytes(0x33)];
    const parts = [A, B, C].map((t, i) => sellingNight(t, 10_000n * BigInt(i + 1), { to: { bytes: keys[i]! } }));
    let { state: s, calls } = await split(state, parts);
    assert.deepEqual(netOf(calls), new Map([[hex(NIGHT), 60_000n]]));
    for (const [i, { terms, order }] of parts.entries()) {
      const id = poolId(terms);
      assert.deepEqual(waiting(s, id), [idOf(order)]);
      const [slot] = due(s, terms, [order]);
      assert.ok(slot!.amountOut > 0n);
      const settled = await settle(s, id, [slot!], 40n + BigInt(i));
      s = settled.state;
      // It buys the pool's other token, paid through the wrapper to the leg's own key.
      const out = order.buys;
      paidThroughWrapper(settled.calls);
      assert.deepEqual(minted(settled.calls), [
        { token: hex(out), value: slot!.amountOut, commitment: payout(order, out, slot!.amountOut, 40n + BigInt(i), 0n) },
      ]);
      assert.deepEqual(order.to.bytes, keys[i]);
      assert.deepEqual(waiting(s, id), []);
      // The other pools are where they were.
      for (const other of parts.slice(i + 1)) assert.deepEqual(waiting(s, poolId(other.terms)), [idOf(other.order)]);
    }
  });

  it("queues several orders on one pool, numbered in leg order behind what's there, and settles them together", async () => {
    const state = await opened();
    const ahead = selling(A, OTHER_TOKEN, 3_000n);
    const { state: one } = await place(state, poolId(A), A, ahead);
    const parts = [sellingNight(A, 1_000n), sellingNight(A, 2_000n), sellingNight(A, 4_000n)];
    const { state: after } = await split(one, parts);
    const id = poolId(A);
    assert.deepEqual(waiting(after, id), [ahead, ...parts.map((p) => p.order)].map((o) => idOf(o)));
    assert.deepEqual(parts.map(({ order }) => ledger(after).queues.lookup(id).lookup(idOf(order))), [1n, 2n, 3n]);
    const orders = [ahead, parts[0]!.order, parts[1]!.order];
    const { state: settled, calls } = await settle(after, id, due(after, A, orders));
    assert.equal(minted(calls).length, 3);
    assert.deepEqual(waiting(settled, id), [idOf(parts[2]!.order)]);
  });

  it("is one order when one leg is used, and allows an unused leg between used ones", async () => {
    const state = await opened();
    const [first, last] = [sellingNight(A, 1_000n), sellingNight(C, 2_000n)];
    const { state: gapped } = await placeLegs(state, [leg(first), UNUSED_LEG, leg(last)], wrapped(NIGHT, 3_000n));
    const { state: packed } = await split(state, [first, last]);
    assert.deepEqual(queues(gapped), queues(packed));
    assert.deepEqual(waiting(gapped, poolId(C)), [idOf(last.order)]);
  });

  it("ignores everything in an unused leg, even a pool nobody created and a zero key", async () => {
    const state = await opened();
    const used = sellingNight(A, 1_000n);
    const junk: Leg = { pool: NO_POOL, order: { ...selling(B, OTHER_TOKEN, 0n), leastOut: 0n, to: ZERO_KEY } };
    const tokenJunk: Leg = { pool: poolId(B), order: { ...selling(B, OTHER_TOKEN, 0n), leastOut: 5n } };
    const { state: after, effects } = await placeLegs(state, [leg(used), junk, tokenJunk], wrapped(NIGHT, 1_000n));
    assert.deepEqual([...effects.unshieldedInputs], [[unshielded(NIGHT), 1_000n]]);
    assert.deepEqual(queues(after), queues((await place(state, poolId(A), A, used.order)).state));
  });

  it("queues the same order on two pools of its tokens, either way round, as two copies paid twice", async () => {
    const state = await opened();
    const order = selling(A, NIGHT, 5_000n);
    const used = [A, B, LARGE].map((t) => ({ pool: poolId(t), order }));
    const { state: after, effects } = await placeLegs(state, used, wrapped(NIGHT, 15_000n));
    assert.deepEqual([...effects.unshieldedInputs], [[unshielded(NIGHT), 15_000n]]);
    for (const t of [A, B, LARGE]) assert.deepEqual(waiting(after, poolId(t)), [idOf(order)]);
    // Not on a pool of other tokens.
    await assert.rejects(placeLegs(state, [{ pool: poolId(C), order }], wrapped(NIGHT, 5_000n)), /shielded-dex: not the pool's tokens/);
  });

  it("publishes every used leg's order and pool in its transcript, and stores only their ids", async () => {
    const state = await opened();
    const parts = [sellingNight(A, 0x1234n, { leastOut: 0xabn }), sellingNight(B, 7n, { waits: false }), sellingNight(C, 99n)];
    const { state: after, transcript } = await split(state, parts);
    const cells = pushed(transcript.program).map((cell) => cell.join());
    for (const { terms, order } of parts) {
      const fields = [atom(order.sells), atom(order.buys), atom(order.amountIn), atom(order.tip), atom(order.leastOut), atom(order.waits), atom(order.to.bytes), atom(order.cancelHash)];
      assert.ok(cells.includes(fields.join()), "an order isn't in the transcript");
      assert.ok(cells.includes(atom(poolId(terms))), "a pool isn't in the transcript");
    }
    assert.deepEqual(published(after), { orders: 0, nonces: 0, rests: 0, deposits: 0, withdrawals: 0 });
  });

  it("fills one leg, refunds another and rests a third, each on its own pool's terms", async () => {
    const state = await opened();
    const ask = (t: Terms, amountIn: bigint) => settleOrder(t, held(state, poolId(t)), selling(t, NIGHT, amountIn)).amountOut + 1n;
    const fills = sellingNight(A, 10_000n);
    const refunded = sellingNight(B, 10_000n, { leastOut: ask(B, 10_000n), waits: false });
    const rests = sellingNight(C, 10_000n, { leastOut: ask(C, 10_000n), waits: true });
    let { state: s } = await split(state, [fills, refunded, rests]);
    const outcomes = [];
    for (const { terms, order } of [fills, refunded, rests]) {
      const id = poolId(terms);
      const slots = due(s, terms, [order]);
      const settled = await settle(s, id, slots, 50n);
      s = settled.state;
      outcomes.push(minted(settled.calls).map(({ token, value }) => [token, value]));
    }
    const filled = due(state, A, [fills.order])[0]!.amountOut;
    assert.deepEqual(outcomes, [[[hex(OTHER_TOKEN), filled]], [[hex(NIGHT), 10_000n]], []]);
    assert.deepEqual(resting(s), [idOf(restsAs(poolId(C), 0n, settleEntry(C, held(state, poolId(C)), placed(rests.order)))!)]);
    assert.deepEqual([...POOLS.map((t) => waiting(s, poolId(t)))], [[], [], [], []]);
  });

  it("takes a total of exactly 2^64 - 1", async () => {
    const state = await opened();
    const parts = [sellingNight(A, MAX - 2n), sellingNight(B, 1n), sellingNight(C, 1n)];
    const { effects } = await split(state, parts);
    assert.deepEqual([...effects.unshieldedInputs], [[unshielded(NIGHT), MAX]]);
  });
});

describe("placeOrders refusals", () => {
  // Each refusal is of the whole call: the state it ran on is all there is afterwards, so every
  // queue and the exchange's balance are as they were. The proved-then-landed test below checks
  // the same on a ledger replay.
  const refuses = async (state: ChargedState, used: Leg[], coin: ReturnType<typeof wrapped>, why: RegExp, what: string) => {
    const before = queues(state);
    await assert.rejects(placeLegs(state, used, coin), why, what);
    assert.deepEqual(queues(state), before);
  };

  it("refuses a coin a unit over or under the total, or of the other token", async () => {
    const state = await opened();
    const parts = [sellingNight(A, 1_000n), sellingNight(B, 2_000n), sellingNight(C, 3_000n)];
    const used = parts.map(leg);
    for (const n of [2, 3]) {
      const total = parts.slice(0, n).reduce((s, { order }) => s + order.amountIn, 0n);
      // With tips, each counts on top of its order's amount, and only the used legs' count.
      const tipped = used.slice(0, n).map((l, i) => ({ ...l, order: { ...l.order, tip: BigInt(i + 1) } }));
      const tips = BigInt((n * (n + 1)) / 2);
      await refuses(state, tipped, wrapped(NIGHT, total), /shielded-dex: coin isn't the stated amount/, `${n} legs, tips unpaid`);
      await refuses(state, tipped, wrapped(NIGHT, total + tips - 1n), /shielded-dex: coin isn't the stated amount/, `${n} legs, a unit of tip short`);
      await refuses(state, tipped, wrapped(NIGHT, total + tips + 1n), /shielded-dex: coin isn't the stated amount/, `${n} legs, a unit of tip over`);
      await placeLegs(state, tipped, wrapped(NIGHT, total + tips));
      const junkTip = [...used.slice(0, n), ...(n < 3 ? [{ ...UNUSED_LEG, order: { ...UNUSED_LEG.order, tip: 5n } }] : [])];
      await placeLegs(state, junkTip, wrapped(NIGHT, total));
      await refuses(state, used.slice(0, n), wrapped(NIGHT, total + 1n), /shielded-dex: coin isn't the stated amount/, `${n} legs, over`);
      await refuses(state, used.slice(0, n), wrapped(NIGHT, total - 1n), /shielded-dex: coin isn't the stated amount/, `${n} legs, under`);
      // Worth the first leg alone.
      await refuses(state, used.slice(0, n), wrapped(NIGHT, 1_000n), /shielded-dex: coin isn't the stated amount/, `${n} legs, the first's`);
      await refuses(state, used.slice(0, n), wrapped(OTHER_TOKEN, total), /shielded-pools: wrong token/, `${n} legs, other token`);
    }
  });

  it("refuses totals past 2^64 - 1, without wrapping round", async () => {
    const state = await opened();
    const two = [sellingNight(A, MAX), sellingNight(B, 1n)].map(leg);
    await refuses(state, two, wrapped(NIGHT, MAX + 1n), COIN_PAST_64_BITS, "2^64");
    await refuses(state, two, wrapped(NIGHT, 0n), /shielded-dex: coin isn't the stated amount/, "2^64 wrapped to 0");
    const three = [sellingNight(A, MAX), sellingNight(B, MAX), sellingNight(C, MAX)].map(leg);
    const total = 3n * MAX;
    await refuses(state, three, wrapped(NIGHT, total), COIN_PAST_64_BITS, "3 x (2^64 - 1)");
    for (const wraps of [total % (MAX + 1n), total - 2n * (MAX + 1n), MAX])
      await refuses(state, three, wrapped(NIGHT, wraps), /shielded-dex: coin isn't the stated amount/, `wrapped to ${wraps}`);
    // Each a unit less than 2^64 - 1 is just as refused once they add past it.
    const near = [sellingNight(A, MAX - 1n), sellingNight(B, 2n)].map(leg);
    await refuses(state, near, wrapped(NIGHT, 0n), /shielded-dex: coin isn't the stated amount/, "2^64 - 1 + 1, wrapped");
    await refuses(state, near, wrapped(NIGHT, MAX), /shielded-dex: coin isn't the stated amount/, "2^64 - 1 + 1, capped");
  });

  it("refuses legs that sell different tokens, in either later position", async () => {
    const state = await opened();
    const night = [sellingNight(A, 1_000n), sellingNight(B, 1_000n)].map(leg);
    // Buying NIGHT on A, which sells OTHER_TOKEN.
    const other = leg({ terms: A, order: selling(A, OTHER_TOKEN, 1_000n) });
    await refuses(state, [night[0]!, other], wrapped(NIGHT, 2_000n), /shielded-dex: orders sell different tokens/, "second");
    await refuses(state, [...night, other], wrapped(NIGHT, 3_000n), /shielded-dex: orders sell different tokens/, "third");
    await refuses(state, [night[0]!, UNUSED_LEG, other], wrapped(NIGHT, 2_000n), /shielded-dex: orders sell different tokens/, "third after a gap");
    // The same pool both ways.
    const back = leg({ terms: B, order: selling(B, OTHER_TOKEN, 1_000n) });
    await refuses(state, [night[1]!, back], wrapped(NIGHT, 2_000n), /shielded-dex: orders sell different tokens/, "one pool both ways");
    // The first leg fixes the token, so the coin of the others is refused too.
    await refuses(state, [other, night[0]!], wrapped(NIGHT, 2_000n), /shielded-dex: orders sell different tokens/, "first other");
  });

  it("refuses a leg whose tokens aren't its pool's, in any position, however close", async () => {
    const state = await opened();
    const night = sellingNight(A, 1_000n).order;
    const wrong: [string, Partial<Order>][] = [
      // It sells a token of the pool but buys one the pool doesn't have.
      ["sells right, buys wrong", { buys: THIRD_TOKEN }],
      ["sells right, buys the same", { buys: NIGHT }],
      ["sells a token the pool doesn't have", { sells: THIRD_TOKEN, buys: OTHER_TOKEN }],
      ["neither", { sells: THIRD_TOKEN, buys: bytes(9) }],
    ];
    for (const [what, more] of wrong) {
      for (let i = 0; i < 3; i++) {
        const used = [A, B, LARGE].map((t) => leg(sellingNight(t, 5_000n)));
        used[i] = { ...used[i]!, order: { ...used[i]!.order, ...more } };
        // The coin is of what the first leg sells, so a first leg selling THIRD_TOKEN is paid in it.
        const coin = wrapped(used[0]!.order.sells, 15_000n);
        await refuses(state, used, coin, /shielded-dex: not the pool's tokens/, `${what}, leg ${i + 1}`);
      }
    }
    // An order of C's tokens on A, and A's on C.
    await refuses(state, [{ pool: poolId(A), order: selling(C, NIGHT, 1_000n) }], wrapped(NIGHT, 1_000n), /shielded-dex: not the pool's tokens/, "C's on A");
    await refuses(state, [{ pool: poolId(C), order: night }], wrapped(NIGHT, 1_000n), /shielded-dex: not the pool's tokens/, "A's on C");
  });

  it("refuses a pool nobody created in any position", async () => {
    const state = await opened();
    const used = [sellingNight(A, 1_000n), sellingNight(B, 1_000n), sellingNight(C, 1_000n)].map(leg);
    for (let i = 0; i < 3; i++) {
      const changed = used.map((l, j) => (j === i ? { ...l, pool: NO_POOL } : l));
      await refuses(state, changed, wrapped(NIGHT, 3_000n), /shielded-dex: no pool/, `leg ${i + 1}`);
    }
  });

  it("refuses a first leg that's unused, whatever follows", async () => {
    const state = await opened();
    const used = leg(sellingNight(A, 1_000n));
    await refuses(state, [UNUSED_LEG, used], wrapped(NIGHT, 1_000n), /shielded-dex: zero amount/, "unused then used");
    await refuses(state, [UNUSED_LEG, UNUSED_LEG, used], wrapped(NIGHT, 1_000n), /shielded-dex: zero amount/, "two unused then used");
    await refuses(state, [], wrapped(NIGHT, 0n), /shielded-dex: zero amount/, "none used");
  });

  it("refuses a leg under its pool's least, with no least, or with a zero key, in any position", async () => {
    const state = await opened();
    const base = () => [sellingNight(A, 5_000n), sellingNight(B, 5_000n), sellingNight(LARGE, 5_000n)].map(leg);
    const at = (i: number, more: Partial<Order>) => base().map((l, j) => (j === i ? { ...l, order: { ...l.order, ...more } } : l));
    const total = 15_000n;
    // LARGE takes at least 5,000 of NIGHT, and A and B any.
    const small = base();
    small[2] = { ...small[2]!, order: { ...small[2]!.order, amountIn: 4_999n } };
    await refuses(state, small, wrapped(NIGHT, total - 1n), /shielded-dex: order too small/, "a leg under its pool's least");
    const first = [small[2]!, ...base().slice(0, 2)];
    await refuses(state, first, wrapped(NIGHT, total - 1n), /shielded-dex: order too small/, "the first under its least");
    for (let i = 0; i < 3; i++) {
      await refuses(state, at(i, { leastOut: 0n }), wrapped(NIGHT, total), /shielded-dex: zero amount/, `no least out, leg ${i + 1}`);
      await refuses(state, at(i, { to: ZERO_KEY }), wrapped(NIGHT, total), /shielded-dex: zero recipient/, `zero key, leg ${i + 1}`);
    }
    // And at exactly the least, it's queued.
    const { state: after } = await placeLegs(state, base(), wrapped(NIGHT, total));
    assert.equal(waiting(after, poolId(LARGE)).length, 1);
  });

  it("refuses two identical legs in any two positions", async () => {
    const state = await opened();
    const used = [sellingNight(A, 1_000n), sellingNight(B, 1_000n)].map(leg);
    await refuses(state, [used[0]!, used[0]!], wrapped(NIGHT, 2_000n), /shielded-dex: order already queued/, "1 and 2");
    await refuses(state, [used[0]!, used[1]!, used[0]!], wrapped(NIGHT, 3_000n), /shielded-dex: order already queued/, "1 and 3");
    await refuses(state, [used[0]!, used[1]!, used[1]!], wrapped(NIGHT, 3_000n), /shielded-dex: order already queued/, "2 and 3");
    await refuses(state, [used[0]!, UNUSED_LEG, used[0]!], wrapped(NIGHT, 2_000n), /shielded-dex: order already queued/, "1 and 3 after a gap");
  });

  it("refuses a leg whose order is already queued on its pool, but not one resting", async () => {
    const state = await opened();
    const queued = selling(B, NIGHT, 1_000n);
    const { state: one } = await place(state, poolId(B), B, queued);
    const fresh = leg(sellingNight(A, 1_000n));
    for (const used of [[{ pool: poolId(B), order: queued }, fresh], [fresh, { pool: poolId(B), order: queued }]])
      await refuses(one, used, wrapped(NIGHT, 2_000n), /shielded-dex: order already queued/, "queued");
    // An order that asks more than it's due, so it rests at its turn.
    const greedy = selling(C, NIGHT, 1_000n);
    const limit = { ...greedy, leastOut: settleOrder(C, held(state, poolId(C)), greedy).amountOut + 1n };
    const { state: queuedLimit } = await place(state, poolId(C), C, limit);
    const turn = settleEntry(C, held(queuedLimit, poolId(C)), placed(limit));
    const { state: rests } = await settle(queuedLimit, poolId(C), [turn.slot]);
    const rest = restsAs(poolId(C), 0n, turn)!;
    assert.deepEqual(resting(rests), [idOf(rest)]);
    // What rests has an origin, so the order as placed is another entry, and queues again.
    for (const used of [[fresh, { pool: poolId(C), order: limit }], [{ pool: poolId(C), order: limit }, fresh]]) {
      const { state: two } = await placeLegs(rests, used, wrapped(NIGHT, 2_000n));
      assert.deepEqual([waiting(two, poolId(C)), resting(two)], [[idOf(limit)], [idOf(rest)]]);
    }
  });

  it("is queued whole or not at all when proved against one state and landed on another", async () => {
    const state = await opened();
    const parts = [sellingNight(A, 1_000n), sellingNight(B, 2_000n), sellingNight(C, 3_000n)];
    const proved = await split(state, parts);
    // The third leg's order lands first on its own, so the split's third leg is a copy by then.
    const rival = await place(state, poolId(C), C, parts[2]!.order);
    const { state: after, landed, refused } = land(state, [rival, proved]);
    assert.deepEqual([landed, refused], [[rival], [proved]]);
    assert.deepEqual(waiting(after, poolId(A)), []);
    assert.deepEqual(waiting(after, poolId(B)), []);
    assert.deepEqual(waiting(after, poolId(C)), [idOf(parts[2]!.order)]);
    // Landed alone, it queues all three, and the exchange takes in exactly the total.
    const alone = land(state, [proved]);
    assert.equal(alone.refused.length, 0);
    for (const { terms, order } of parts) assert.deepEqual(waiting(alone.state, poolId(terms)), [idOf(order)]);
    assert.deepEqual(netOf(proved.calls), new Map([[hex(NIGHT), 6_000n]]));
  });
});
