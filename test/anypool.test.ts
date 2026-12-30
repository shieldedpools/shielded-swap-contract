import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { ChargedState } from "@midnightntwrk/compact-runtime-v1";
import { ledger } from "@shieldedpools/swap";

import { type Call, cancelled, EMPTY, held, idOf, orderId, poolId, resting, waiting, wrapped } from "./utils/dex.ts";
import { bytes, hex, NIGHT, OTHER_TOKEN } from "./utils/fixtures.ts";
import { type Entry, type Order, placed, price, rangeBetween, settleAll, settleOrder, type Terms } from "./utils/pools.ts";
import {
  cancel,
  CANCELLED,
  create,
  land,
  MAX,
  minted,
  netOf,
  orderOf,
  payout,
  placeLegs,
  requeue,
  restsAs,
  secretOf,
  selling,
  settle,
  termsOf,
} from "./utils/trades.ts";

// An order names its tokens, not a pool. It can be placed on any pool of them, as copies on
// several pools, paid for by anyone, and a resting entry can be queued again on any pool of them
// whose least it meets. Each copy is its own entry: what rests has the origin of the turn that left
// it, so copies never share a resting id. Resting entries and the marks of cancelled orders are the
// exchange's. These tests attack that, without proofs, and check after every call that the
// exchange holds exactly every pool's reserves plus what every queued and resting entry still
// holds, and that every unit paid in is paid out once or is still owed.

const THIRD_TOKEN = bytes(2);
const M = 1_000_000n;
const RANGE = rangeBetween(price(1n, 2n), price(2n));
// Pools of NIGHT and OTHER_TOKEN: A at a price of about 1; B, another fee, at a better price for
// NIGHT; R with the tokens the other way round, also better; LARGE taking only large orders. And
// pools that share one token, or none.
const A = termsOf(NIGHT, OTHER_TOKEN, RANGE);
const B = termsOf(NIGHT, OTHER_TOKEN, RANGE, { feeBps: 31n });
const R = termsOf(OTHER_TOKEN, NIGHT, RANGE);
const LARGE = termsOf(NIGHT, OTHER_TOKEN, RANGE, { feeBps: 32n, leastA: 50_000n, leastB: 50_000n });
const HALF = termsOf(NIGHT, THIRD_TOKEN, RANGE);
const OTHERS = termsOf(OTHER_TOKEN, THIRD_TOKEN, RANGE);
const POOLS: [Terms, bigint, bigint][] = [
  [A, M, M],
  [B, M, (18n * M) / 10n],
  [R, (18n * M) / 10n, M],
  [LARGE, M, M],
  [HALF, M, M],
  [OTHERS, M, M],
];
const ID = (t: Terms) => poolId(t);
const NO_POOL = poolId({ ...A, feeBps: 99n });

// Every entry these tests made, by id, so the balance check can price what's queued and resting.
const known = new Map<bigint, Entry>();
const track = (order: Order) => {
  known.set(idOf(order), placed(order));
  return order;
};

// A world: the state and everything the exchange took in and paid out to reach it.
type World = { state: ChargedState; net: Map<string, bigint> };
const step = (w: World, r: { state: ChargedState; calls: Call[] }) => {
  w.state = r.state;
  netOf(r.calls, w.net);
  holds(w);
  return r;
};
// The invariant: per token, what the exchange took in less what it paid out is every pool's
// reserves plus every queued and resting copy's amount. Each copy counts once for each queue it's
// in, and a resting order once.
const holds = (w: World) => {
  const expected = new Map<string, bigint>();
  const add = (token: Uint8Array, v: bigint) => expected.set(hex(token), (expected.get(hex(token)) ?? 0n) + v);
  const view = ledger(w.state);
  for (const [id, p] of view.pools) {
    const m = view.markets.lookup(id);
    add(p.tokenA, m.reserveA);
    add(p.tokenB, m.reserveB);
    for (const e of waiting(w.state, id)) {
      const entry = known.get(e)!;
      add(entry.order.sells, entry.left + entry.tip);
    }
  }
  for (const e of resting(w.state)) add(known.get(e)!.order.sells, known.get(e)!.left + known.get(e)!.tip);
  const nonzero = (m: Map<string, bigint>) => new Map([...m].filter(([, v]) => v !== 0n));
  assert.deepEqual(nonzero(w.net), nonzero(expected), "the exchange holds other than its pools and entries");
};
const opened = async (): Promise<World> => {
  const w: World = { state: EMPTY, net: new Map() };
  for (const [t, a, b] of POOLS) step(w, await create(w.state, t, a, b));
  return w;
};
// Places `order` on these pools in one call, paid by anyone with one coin of what it sells.
const placeOn = async (w: World, order: Order, pools: Terms[]) =>
  step(w, await placeLegs(w.state, pools.map((t) => ({ pool: ID(t), order })), wrapped(order.sells, (order.amountIn + order.tip) * BigInt(pools.length))));
// Settles the next entries on a pool, and returns what each turn leaves resting, if anything.
const settleHead = async (w: World, t: Terms, nonce = 8n) => {
  const entries = waiting(w.state, ID(t)).slice(0, 3).map((e) => known.get(e)!);
  const first = ledger(w.state).markets.lookup(ID(t)).next;
  const { slots, turns } = settleAll(t, held(w.state, ID(t)), entries);
  const rests = turns.map((turn, k) => restsAs(ID(t), first + BigInt(k), turn));
  for (const rest of rests) if (rest) known.set(idOf(rest), rest);
  const settled = step(w, await settle(w.state, ID(t), slots, nonce));
  return { ...settled, rests };
};
// The entry a pool's last settlement left resting, of its first slot.
const restOf = (r: { rests: (Entry | undefined)[] }) => r.rests[0]!;
// What an order selling NIGHT is due on a pool now.
const dueOn = (w: World, t: Terms, order: Order) => settleOrder(t, held(w.state, ID(t)), order).amountOut;
// An order selling `amountIn` of NIGHT that misses on every pool here and waits, unless told.
const missing = (amountIn = 10_000n, more: Partial<Order> = {}) => track(orderOf(true, amountIn, { leastOut: 10n * M, ...more }));
// What a call minted, as [token, value].
const paid = (calls: Call[]) => minted(calls).map(({ token, value }) => [token, value]);

describe("copies of an order on several pools", () => {
  it("rests every copy that misses as an entry of its own, whichever pool settles first", async () => {
    for (const first of [A, B]) {
      const w = await opened();
      const order = missing();
      await placeOn(w, order, [A, B, R]);
      // Placed, the copies share an id, each in its own pool's queue.
      for (const t of [A, B, R]) assert.deepEqual(waiting(w.state, ID(t)), [idOf(order)]);
      const second = first === A ? B : A;
      const rests: Entry[] = [];
      for (const [t, nonce] of [[first, 20n], [second, 21n], [R, 22n]] as const) {
        const r = await settleHead(w, t, nonce);
        assert.deepEqual(paid(r.calls), []);
        rests.push(restOf(r));
      }
      // Three entries, with three origins, all resting at once.
      assert.equal(new Set(rests.map((e) => e.origin)).size, 3);
      assert.deepEqual(resting(w.state), rests.map((e) => idOf(e)).toSorted((x, y) => (x < y ? -1 : 1)));
      // Each is refunded once, naming any pool.
      for (const [i, e] of rests.entries()) {
        const { calls } = step(w, await cancel(w.state, ID(OTHERS), e, secretOf(order), BigInt(30 + i)));
        assert.deepEqual(paid(calls), [[hex(NIGHT), 10_000n]]);
        await assert.rejects(cancel(w.state, ID(A), e), /shielded-dex: order isn't resting/);
      }
      assert.deepEqual([resting(w.state), ...[A, B, R].map((t) => waiting(w.state, ID(t)))], [[], [], [], []]);
    }
  });

  it("fills one copy and rests the other, or rests one and fills the other later", async () => {
    // A copy that fills, then one that misses.
    let w = await opened();
    const probe = track(selling(A, NIGHT, 10_000n));
    // Asks for what A pays and less than B: fills on B, misses on A.
    const order = track({ ...probe, leastOut: dueOn(w, A, probe) + 1n });
    assert.ok(dueOn(w, B, order) > order.leastOut);
    await placeOn(w, order, [B, A]);
    const dueB = dueOn(w, B, order);
    const fill = await settleHead(w, B);
    assert.deepEqual(paid(fill.calls), [[hex(OTHER_TOKEN), dueB]]);
    const missed = restOf(await settleHead(w, A));
    assert.deepEqual(resting(w.state), [idOf(missed)]);

    // A copy that rests, then one that fills: both stand, and the resting one is still owed.
    w = await opened();
    await placeOn(w, order, [A, B]);
    const rest = restOf(await settleHead(w, A));
    assert.deepEqual(resting(w.state), [idOf(rest)]);
    const later = await settleHead(w, B);
    assert.equal(minted(later.calls).length, 1);
    assert.deepEqual(resting(w.state), [idOf(rest)]);
    const { calls } = step(w, await cancel(w.state, ID(B), rest, secretOf(order), 5n));
    assert.deepEqual(paid(calls), [[hex(NIGHT), 10_000n]]);
  });

  it("places an order again while a copy rests, and queues a resting copy beside one as placed", async () => {
    const w = await opened();
    const order = missing();
    await placeOn(w, order, [A]);
    const first = restOf(await settleHead(w, A));
    // Placed again while a copy rests: it's another entry, on any pool, the same one too.
    await placeOn(w, order, [B]);
    await assert.rejects(placeOn(w, order, [B]), /shielded-dex: order already queued/);
    await placeOn(w, order, [A]);
    // The resting one queues beside the copy as placed.
    step(w, await requeue(w.state, ID(B), first));
    assert.deepEqual(waiting(w.state, ID(B)), [idOf(order), idOf(first)]);
    await assert.rejects(requeue(w.state, ID(R), first), /shielded-dex: order isn't resting/);
    // All three miss and rest, the requeued one as it was, and the others as entries of their own.
    const onB = await settleHead(w, B);
    const onA = await settleHead(w, A);
    const rests = [...onB.rests, ...onA.rests] as Entry[];
    assert.equal(rests[1]!.origin, first.origin);
    assert.equal(new Set(rests.map((e) => idOf(e))).size, 3);
    assert.deepEqual(resting(w.state), rests.map((e) => idOf(e)).toSorted((x, y) => (x < y ? -1 : 1)));
    for (const e of rests) step(w, await cancel(w.state, ID(A), e, secretOf(order), 7n));
    assert.deepEqual(resting(w.state), []);
  });

  it("marks every entry of an order when any one is cancelled, for good, and anyone refunds each that rests", async () => {
    const w = await opened();
    const order = missing();
    await placeOn(w, order, [A, B]);
    const early = restOf(await settleHead(w, A));
    // Placed once more, on R.
    await placeOn(w, order, [R]);
    await assert.rejects(cancel(w.state, ID(B), order, bytes(0xee)), /shielded-dex: not the order's secret/);
    // The owner names any pool where an entry is queued.
    step(w, await cancel(w.state, ID(B), order));
    assert.deepEqual(cancelled(w.state), [orderId(order)]);
    const onB = restOf(await settleHead(w, B));
    const onR = restOf(await settleHead(w, R));
    // No entry of it can queue again, even the one that rested before the mark.
    for (const e of [early, onB, onR]) {
      for (const t of [A, B, R]) await assert.rejects(requeue(w.state, ID(t), e), /shielded-dex: order cancelled/);
    }
    // A stranger may refund each, naming any pool, and the mark stays for the rest.
    step(w, await cancel(w.state, ID(OTHERS), onB, bytes(0xee), 6n));
    assert.deepEqual(cancelled(w.state), [orderId(order)]);
    await assert.rejects(requeue(w.state, ID(A), early), /shielded-dex: order cancelled/);
    step(w, await cancel(w.state, ID(OTHERS), early, bytes(0xee), 7n));
    step(w, await cancel(w.state, ID(OTHERS), onR, bytes(0xee), 8n));
    assert.deepEqual([resting(w.state), cancelled(w.state)], [[], [orderId(order)]]);
  });

  it("marks a copy placed after a cancel, which joins and settles but, resting, is anyone's to refund", async () => {
    const w = await opened();
    const order = missing();
    await placeOn(w, order, [A]);
    step(w, await cancel(w.state, ID(A), order));
    // Placing a copy isn't checked against the mark: it joins.
    await placeOn(w, order, [B]);
    const onB = restOf(await settleHead(w, B));
    await assert.rejects(requeue(w.state, ID(R), onB), /shielded-dex: order cancelled/);
    const onA = restOf(await settleHead(w, A));
    step(w, await cancel(w.state, ID(A), onA, bytes(0xee)));
    // The mark outlives the refunds, so a copy placed again is marked too.
    await placeOn(w, order, [A]);
    const again = restOf(await settleHead(w, A));
    await assert.rejects(requeue(w.state, ID(B), again), /shielded-dex: order cancelled/);
    for (const e of [onB, again]) step(w, await cancel(w.state, ID(R), e, bytes(0xee), 9n));
    assert.deepEqual(resting(w.state), []);
  });

  it("lands settlements of two pools proved against one state in either order, copies that rest too", async () => {
    // Copies that fill don't read each other, and nor do copies that rest, as each rests as an
    // entry of its own: both land, either way round.
    for (const miss of [false, true]) {
      for (const flip of [false, true]) {
        const w = await opened();
        const order = miss ? missing() : track(selling(A, NIGHT, 10_000n));
        await placeOn(w, order, [A, B]);
        const proved = await Promise.all([A, B].map((t) => settle(w.state, ID(t), settleAll(t, held(w.state, ID(t)), [placed(order)]).slots, 30n)));
        const { state, landed, refused } = land(w.state, flip ? proved.toReversed() : proved);
        assert.deepEqual([landed.length, refused.length], [2, 0]);
        assert.equal(resting(state).length, miss ? 2 : 0);
      }
    }
  });

  // A payout's nonce is the settler's nonce, the entry's id and its turn. Copies as placed share an
  // id, so a settler who reuses a nonce on two pools where their turns are the same makes the same
  // coin twice when both are refunded at their turn. The ledger refuses a coin that's already on
  // the chain, so the second settlement fails and is sent again with another nonce: see the
  // end-to-end test. Resting entries have ids of their own, so their refunds never do.
  it("pays two copies as placed the same coin if a settler reuses a nonce where their turns match", async () => {
    const w = await opened();
    const order = missing(10_000n, { waits: false });
    await placeOn(w, order, [A, B]);
    const one = await settleHead(w, A, 77n);
    const two = await settleHead(w, B, 77n);
    assert.equal(minted(one.calls)[0]!.commitment, minted(two.calls)[0]!.commitment);
    // With nonces of their own, they differ.
    const v = await opened();
    await placeOn(v, order, [A, B]);
    const [x, y] = [await settleHead(v, A, 77n), await settleHead(v, B, 78n)];
    assert.notEqual(minted(x.calls)[0]!.commitment, minted(y.calls)[0]!.commitment);
    // Refunds by cancel all use the turn 2^64 - 1, but an order that rests, is refunded, is placed
    // again, rests again and is refunded under the same nonce rests as another entry each time.
    const u = await opened();
    const rests = missing();
    const refunds: string[] = [];
    for (let i = 0; i < 2; i++) {
      await placeOn(u, rests, [A]);
      const e = restOf(await settleHead(u, A));
      const { calls } = step(u, await cancel(u.state, ID(A), e, secretOf(rests), 55n));
      refunds.push(String(minted(calls)[0]!.commitment));
      assert.equal(refunds[i], String(payout(e, NIGHT, 10_000n, 55n, CANCELLED)));
    }
    assert.notEqual(refunds[0], refunds[1]);
    assert.ok(MAX > 0n);
  });
});

describe("requeueing a resting entry on any pool", () => {
  it("fills there, at least at its limit, either way round, and pays its own key what it bought", async () => {
    for (const into of [B, R]) {
      const w = await opened();
      const probe = track(selling(A, NIGHT, 10_000n, { to: { bytes: bytes(0x5a) } }));
      const order = track({ ...probe, leastOut: dueOn(w, A, probe) + 1n });
      await placeOn(w, order, [A]);
      const rest = restOf(await settleHead(w, A));
      assert.deepEqual(resting(w.state), [idOf(rest)]);
      step(w, await requeue(w.state, ID(into), rest));
      const due = dueOn(w, into, order);
      assert.ok(due >= order.leastOut);
      const { calls } = await settleHead(w, into, 12n);
      const turn = ledger(w.state).markets.lookup(ID(into)).next - 1n;
      assert.deepEqual(minted(calls).map((m) => [m.token, m.value, m.commitment]), [[hex(OTHER_TOKEN), due, payout(rest, OTHER_TOKEN, due, 12n, turn)]]);
      assert.deepEqual(resting(w.state), []);
    }
  });

  it("refuses a pool of other tokens, one sharing only one token, one nobody created, one whose least it misses, and an entry cancelled or not resting", async () => {
    const w = await opened();
    const order = missing();
    await assert.rejects(requeue(w.state, ID(A), order), /shielded-dex: order isn't resting/);
    await placeOn(w, order, [A]);
    const rest = restOf(await settleHead(w, A));
    const tries: [Terms | Uint8Array, RegExp][] = [
      [OTHERS, /shielded-dex: not the pool's tokens/],
      [HALF, /shielded-dex: not the pool's tokens/],
      [NO_POOL, /shielded-dex: no pool/],
      [LARGE, /shielded-dex: order too small/],
    ];
    for (const [t, why] of tries) await assert.rejects(requeue(w.state, t instanceof Uint8Array ? t : ID(t), rest), why);
    // At LARGE's least, it can.
    const big = missing(50_000n);
    await placeOn(w, big, [A]);
    const bigRest = restOf(await settleHead(w, A));
    step(w, await requeue(w.state, ID(LARGE), bigRest));
    // Cancelled while queued, then resting: refused everywhere.
    step(w, await cancel(w.state, ID(LARGE), bigRest));
    await settleHead(w, LARGE);
    for (const t of [A, B, R, LARGE]) await assert.rejects(requeue(w.state, ID(t), bigRest), /shielded-dex: order cancelled/);
    holds(w);
  });
});

describe("cancelling an order that can be on any pool", () => {
  it("refunds a resting entry for its owner, naming any pool, and refuses a stranger", async () => {
    const w = await opened();
    const order = missing();
    await placeOn(w, order, [A]);
    const rest = restOf(await settleHead(w, A));
    await assert.rejects(cancel(w.state, ID(B), rest, bytes(0xee)), /shielded-dex: not the order's secret/);
    await assert.rejects(cancel(w.state, NO_POOL, rest), /shielded-dex: no pool/);
    const { calls } = step(w, await cancel(w.state, ID(OTHERS), rest, secretOf(order), 3n));
    assert.deepEqual(minted(calls).map((m) => m.commitment), [payout(rest, NIGHT, 10_000n, 3n, CANCELLED)]);
  });

  it("marks one queued on another pool after a requeue; it misses, can't queue anywhere, and anyone refunds it", async () => {
    const w = await opened();
    const order = missing();
    await placeOn(w, order, [A]);
    const rest = restOf(await settleHead(w, A));
    step(w, await requeue(w.state, ID(R), rest));
    // Naming the pool it rested in finds it neither queued nor resting there: refused, harmlessly.
    await assert.rejects(cancel(w.state, ID(A), rest), /shielded-dex: order isn't resting/);
    await assert.rejects(cancel(w.state, ID(R), rest, bytes(0xee)), /shielded-dex: not the order's secret/);
    step(w, await cancel(w.state, ID(R), rest));
    // Unfilled again, it rests as the same entry.
    assert.deepEqual(restOf(await settleHead(w, R)), rest);
    for (const t of [A, B, R]) await assert.rejects(requeue(w.state, ID(t), rest), /shielded-dex: order cancelled/);
    const { calls } = step(w, await cancel(w.state, ID(HALF), rest, bytes(0xee), 4n));
    assert.deepEqual(paid(calls), [[hex(NIGHT), 10_000n]]);
  });

  it("only marks when the named pool has the entry queued, and refunds one resting naming another", async () => {
    const w = await opened();
    const order = missing();
    await placeOn(w, order, [A]);
    const first = restOf(await settleHead(w, A));
    step(w, await requeue(w.state, ID(B), first));
    await placeOn(w, order, [A]);
    const second = restOf(await settleHead(w, A));
    // One rests, and one is queued on B.
    assert.deepEqual([resting(w.state), waiting(w.state, ID(B))], [[idOf(second)], [idOf(first)]]);
    // Naming the resting one on B, where it isn't queued, refunds it.
    const { calls } = step(w, await cancel(w.state, ID(B), second, secretOf(order), 5n));
    assert.deepEqual(paid(calls), [[hex(NIGHT), 10_000n]]);
    assert.deepEqual(cancelled(w.state), []);
    // Naming the queued one on B marks the order.
    const { calls: marking } = step(w, await cancel(w.state, ID(B), first));
    assert.deepEqual(paid(marking), []);
    assert.deepEqual(cancelled(w.state), [orderId(order)]);
    await settleHead(w, B);
    assert.deepEqual(resting(w.state), [idOf(first)]);
    await assert.rejects(requeue(w.state, ID(R), first), /shielded-dex: order cancelled/);
    step(w, await cancel(w.state, ID(R), first, bytes(0xee), 6n));
  });
});
