import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { ChargedState } from "@midnightntwrk/compact-runtime-v1";
import { ledger } from "@shieldedpools/swap";

import {
  BYTES_WRITTEN,
  cancelled,
  depositId,
  EMPTY,
  held,
  idOf,
  orderId,
  poolId,
  replay,
  resting,
  waiting,
  withdrawalId,
} from "./utils/dex.ts";
import { bytes, hex, NIGHT, OTHER_TOKEN as USDM } from "./utils/fixtures.ts";
import {
  liquidityOf,
  type Order,
  price,
  rangeBetween,
  rangeHolds,
  type Reserves,
  placed,
  settleAll,
  settleDeposit,
  settleEntry,
  settleWithdrawal,
  type Terms,
  forwardOf,
} from "./utils/pools.ts";
import {
  cancel,
  create,
  deposit,
  depositOf,
  land,
  minted,
  netOf,
  NOW,
  orderOf,
  place,
  requeue,
  restsAs,
  Rng,
  settle,
  settleDepositOf,
  settleWithdrawalOf,
  sharesMinted,
  termsOf,
  withdraw,
  withdrawalOf,
} from "./utils/trades.ts";

// Calls proved against one state, landed onto another as the ledger does when other transactions
// landed first. Joining a queue reads neither the reserves nor the queue's length, so orders,
// deposits and withdrawals proved against one state land in any order. Settling reads both, so it
// fixes them.

// About $10,000 of NIGHT and USDM at $0.039 a NIGHT, from -20% to +20%, at 1%. Both have 6
// decimals, so a price in base units is the price in whole tokens.
const RANGE = rangeBetween(price(311n, 10_000n), price(466n, 10_000n));
const TERMS = termsOf(NIGHT, USDM, RANGE, { feeBps: 100n });
const ID = poolId(TERMS);
// 129,000 NIGHT and 5,000 USDM.
const [A, B] = [129_000_000_000n, 5_000_000_000n];
const START: Reserves = { a: A, b: B, shares: liquidityOf(RANGE, A, B) };
// $25 of each: 641 NIGHT, and 25 USDM.
const NIGHT_IN = 641_000_000n;
const USDM_IN = 25_000_000n;

const opened = async () => (await create(EMPTY, TERMS, A, B)).state;
const order = (forward: boolean, more: Partial<Order> = {}) => orderOf(
  forward,
  forward ? NIGHT_IN : USDM_IN,
  more,
);
const proveOrders = (state: ChargedState, orders: Order[], t = TERMS, id = ID) => Promise.all(
  orders.map((o) => place(state, id, t, o)),
);
// Settles every waiting order, three at a time, in the order they're numbered.
const settleQueue = async (state: ChargedState, orders: Order[], t = TERMS, id = ID) => {
  const byId = new Map(orders.map((o) => [idOf(o), o]));
  let queue = waiting(state, id).map((i) => byId.get(i)!);
  const calls: Awaited<ReturnType<typeof settle>>["calls"] = [];
  while (queue.length > 0) {
    const settled = await settle(state, id, settleAll(t, held(state, id), queue.slice(0, 3)).slots);
    ({ state } = settled);
    calls.push(...settled.calls);
    queue = queue.slice(3);
  }
  return { state, calls };
};
const holds = (state: ChargedState, t: Terms = TERMS, id = ID) => {
  const { a, b, shares } = held(state, id);
  return rangeHolds(t, a, b, shares);
};

describe("orders proved against one state", () => {
  it("all land, in any order, numbered as they land, and settle in that order", async () => {
    const state = await opened();
    const rng = new Rng(5);
    const orders = Array.from(
      { length: 20 },
      () => order(rng.chance(0.5), { leastOut: rng.chance(0.2) ? MANY : 1n }),
    );
    const proved = await proveOrders(state, orders);
    for (let round = 0; round < 3; round++) {
      const shuffled = rng.shuffle(orders.map((o, i) => [o, proved[i]!] as const));
      const { state: landed, refused } = land(state, shuffled.map(([, p]) => p));
      assert.deepEqual(refused, []);
      const landing = shuffled.map(([o]) => o);
      assert.deepEqual(waiting(landed, ID), landing.map((o) => idOf(o)));
      const settled = await settleQueue(landed, orders);
      const after = settled.state;
      assert.deepEqual(held(after, ID), settleAll(TERMS, START, landing).held);
      assert.ok(holds(after));
      // Landed in another order, they'd settle to other reserves.
      if (round === 0) assert.notDeepEqual(settleAll(TERMS, START, orders).held, held(after, ID));
      // What the exchange took in and paid out is what the pool moved.
      const net = netOf([...proved.flatMap((p) => p.calls), ...settled.calls]);
      // Those asking too much rest, and what they paid stays with the exchange.
      const { a, b } = held(after, ID);
      const rested = (forward: boolean) =>
        orders
          .filter((o) => forwardOf(TERMS, o) === forward && o.leastOut === MANY)
          .reduce((sum, o) => sum + o.amountIn, 0n);
      assert.deepEqual(
        [net.get(hex(NIGHT)), net.get(hex(USDM))],
        [a - A + rested(true), b - B + rested(false)],
      );
      assert.equal(resting(after).length, orders.filter((o) => o.leastOut === MANY).length);
    }
  });

  // What writing to a short queue costs depends on its shape, which shifts as orders land, so an
  // order's budget for bytes written can't just be a multiple of what its proof's run wrote.
  it("land behind more orders than were waiting when they were proved, within their gas", async () => {
    let state = await opened();
    // Which shapes cost more depends on how the maps' trees fall: with these, proved behind 5 and
    // landed behind 60, every write costs more than twice what it did.
    for (let i = 0; i < 5; i++) ({ state } = await place(state, ID, TERMS, order(false)));
    let later = state;
    for (let i = 0; i < 55; i++) ({ state: later } = await place(later, ID, TERMS, order(false)));
    // The least budget for bytes written that lands `proved` on `onto`.
    const least = (proved: Awaited<ReturnType<typeof place>>, onto: ChargedState) => {
      let [low, high] = [0n, BYTES_WRITTEN];
      while (low < high) {
        const middle = (low + high) / 2n;
        try {
          replay(
            {
              transcript: {
                ...proved.transcript,
                gas: { ...proved.transcript.gas, bytesWritten: middle },
              },
            },
            onto,
            NOW,
          );
          high = middle;
        } catch {
          low = middle + 1n;
        }
      }
      return low;
    };
    const ratios = [];
    for (const proved of await proveOrders(state, Array.from({ length: 12 }, () => order(true)))) {
      assert.equal(land(later, [proved]).refused.length, 0);
      const [then, now] = [least(proved, state), least(proved, later)];
      assert.ok(now < BYTES_WRITTEN, `${now} bytes`);
      ratios.push(Number(now) / Number(then));
    }
    assert.ok(Math.max(...ratios) > 2, ratios.map((r) => r.toFixed(2)).join(", "));
  });

  it("refuse a second copy of the same order, whichever lands first", async () => {
    const state = await opened();
    const one = order(true);
    const [first, second] = await proveOrders(state, [one, one]);
    const { state: after, landed } = land(state, [second!, first!]);
    assert.deepEqual(landed, [second]);
    assert.deepEqual(waiting(after, ID), [idOf(one)]);
  });
});

describe("settlements", () => {
  it("land with orders landing between their proof and them", async () => {
    const state = await opened();
    const first = [order(true), order(false)];
    const queued = land(state, await proveOrders(state, first)).state;
    const settling = await settle(queued, ID, settleAll(TERMS, held(queued, ID), first).slots);
    // More orders, proved before or after the settlement, land ahead of it.
    const later = [order(false), order(true), order(false)];
    const before = await proveOrders(queued, later.slice(0, 2));
    const after = await proveOrders(settling.state, later.slice(2));
    const { state: done, refused } = land(queued, [before[0]!, before[1]!, settling, after[0]!]);
    assert.deepEqual(refused, []);
    assert.deepEqual(held(done, ID), settleAll(TERMS, START, first).held);
    assert.deepEqual(waiting(done, ID), later.map((o) => idOf(o)));
    const { state: settled } = await settleQueue(done, later);
    assert.deepEqual(held(settled, ID), settleAll(TERMS, START, [...first, ...later]).held);
  });

  it("proved one on another both land, and rival ones on one state only the first", async () => {
    const state = await opened();
    const orders = [order(true), order(false), order(true), order(false)];
    const queued = land(state, await proveOrders(state, orders)).state;
    const one = await settle(
      queued,
      ID,
      settleAll(TERMS, held(queued, ID), orders.slice(0, 2)).slots,
    );
    const two = await settle(
      one.state,
      ID,
      settleAll(TERMS, held(one.state, ID), orders.slice(2)).slots,
    );
    const chain = land(queued, [one, two]);
    assert.deepEqual(chain.refused, []);
    assert.deepEqual(held(chain.state, ID), held(two.state, ID));
    // The second can't land first: its order isn't next.
    assert.deepEqual(land(queued, [two, one]).landed, [one]);

    // Two settling the same orders, with other nonces, and one settling only the first.
    const rivals = await Promise.all(
      [9n, 10n].map(
        (nonce) => settle(
          queued,
          ID,
          settleAll(TERMS, held(queued, ID), orders.slice(0, 2)).slots,
          nonce,
        ),
      ),
    );
    const short = await settle(
      queued,
      ID,
      settleAll(TERMS, held(queued, ID), orders.slice(0, 1)).slots,
      11n,
    );
    for (const sequence of [[rivals[0]!, rivals[1]!, short], [short, rivals[0]!, rivals[1]!]]) {
      const { landed } = land(queued, sequence);
      assert.deepEqual(landed, [sequence[0]]);
    }
  });
});

describe("requeueing and cancelling", () => {
  // An order asking a unit more than it's due now, placed and left resting, and what rests.
  const rested = async (state: ChargedState) => {
    const probe = order(true);
    const placedLimit = {
      ...probe,
      leastOut: settleAll(TERMS, held(state, ID), [probe]).slots[0]!.amountOut + 1n,
    };
    const queued = land(state, await proveOrders(state, [placedLimit])).state;
    const turn = settleEntry(TERMS, held(queued, ID), placed(placedLimit));
    const { state: after } = await settle(queued, ID, [turn.slot]);
    return { state: after, limit: restsAs(ID, ledger(queued).markets.lookup(ID).next, turn)! };
  };

  // Anyone may requeue a resting order, so a refund can be undone by queueing the order first.
  // The trader's retry then marks it, and once it rests again it's refunded for good.
  it("can't be undone by queueing the order ahead of its cancel", async () => {
    const { state, limit } = await rested(await opened());
    const refund = await cancel(state, ID, limit);
    const ahead = await requeue(state, ID, limit);
    const { state: queued, landed } = land(state, [ahead, refund]);
    assert.deepEqual(landed, [ahead]);
    // The retry marks it, as it's queued now.
    const retry = await cancel(queued, ID, limit);
    const marked = land(queued, [retry]).state;
    assert.deepEqual(cancelled(marked), [orderId(limit.order)]);
    // Unfilled again, it rests as the same entry.
    const { state: again } = await settle(marked, ID, settleAll(TERMS, held(marked, ID), [limit]).slots);
    assert.deepEqual(resting(again), [idOf(limit)]);
    await assert.rejects(requeue(again, ID, limit), /shielded-dex: order cancelled/);
    // Anyone can refund it now.
    const { state: done, calls } = await cancel(again, ID, limit, bytes(0xee));
    assert.equal(minted(calls)[0]!.value, limit.left);
    assert.deepEqual([waiting(done, ID), resting(done), cancelled(done)], [[], [], [orderId(limit.order)]]);
  });

  // Settling never reads the mark, so a mark can't break a settlement being proved. A mark proved
  // while the order was queued reads that it's queued, so it fails once the settlement has landed.
  it("lands a mark and a settlement in that order, and only the settlement the other way", async () => {
    const state = await opened();
    for (const greedy of [false, true]) {
      const o = order(true);
      const limit = greedy ? {
        ...o,
        leastOut: settleAll(TERMS, held(state, ID), [o]).slots[0]!.amountOut + 1n,
      } : o;
      const queued = land(state, await proveOrders(state, [limit])).state;
      const mark = await cancel(queued, ID, limit);
      const settling = await settle(queued, ID, settleAll(TERMS, held(queued, ID), [limit]).slots);
      const first = land(queued, [mark, settling]);
      assert.deepEqual(first.refused, []);
      assert.deepEqual(cancelled(first.state), [orderId(limit)]);
      assert.deepEqual(held(first.state, ID), held(settling.state, ID));
      const second = land(queued, [settling, mark]);
      assert.deepEqual(second.landed, [settling]);
      if (greedy) {
        // Resting and unmarked, it can still queue again, and the trader can still refund it.
        const rest = restsAs(ID, 0n, settleEntry(TERMS, held(queued, ID), placed(limit)))!;
        await requeue(second.state, ID, rest);
        assert.equal(
          minted((await cancel(second.state, ID, rest)).calls)[0]!.value,
          limit.amountIn,
        );
      }
    }
  });

  // A turn that fills nothing leaves a resting entry as it was, so a refund proved before it was
  // queued again still lands once it rests again.
  it("lands a refund proved before a requeue, once an unfilled turn rests it again", async () => {
    const { state, limit } = await rested(await opened());
    const refund = await cancel(state, ID, limit, undefined, 5n);
    const queued = (await requeue(state, ID, limit)).state;
    assert.deepEqual(land(queued, [refund]).landed, []);
    const again = (await settle(queued, ID, settleAll(TERMS, held(queued, ID), [limit]).slots)).state;
    assert.deepEqual(resting(again), [idOf(limit)]);
    const { state: done, landed } = land(again, [refund]);
    assert.deepEqual(landed, [refund]);
    assert.deepEqual(resting(done), []);
  });

  it("refuses a stranger's mark, and a second refund", async () => {
    const { state, limit } = await rested(await opened());
    const queued = (await requeue(state, ID, limit)).state;
    await assert.rejects(
      cancel(queued, ID, limit, bytes(0xee)),
      /shielded-dex: not the order's secret/,
    );
    const refunds = await Promise.all(
      [1n, 2n].map((nonce) => cancel(state, ID, limit, undefined, nonce)),
    );
    assert.equal(land(state, refunds).landed.length, 1);
  });

  // Requeues, refunds and their copies, a settlement of another order that rests and a rival to
  // it, a deposit's settlement proved on that settlement, and a withdrawal joining, all proved on
  // one state and landed in random orders. A small model says which land.
  it("land requeues, refunds, copies, rival settlements and a deposit in any order, as the model says", async () => {
    const start = await opened();
    const { state: rests, limit } = await rested(start);
    const other = { ...order(false), leastOut: MANY };
    const d = depositOf(NIGHT_IN, USDM_IN);
    const withOther = land(rests, await proveOrders(rests, [other])).state;
    const state = (await deposit(withOther, ID, TERMS, d)).state;
    const otherSlots = settleAll(TERMS, held(state, ID), [other]).slots;
    const first = await settle(state, ID, otherSlots);
    const proved = {
      requeue: await requeue(state, ID, limit),
      requeue2: await requeue(state, ID, limit),
      refund: await cancel(state, ID, limit, undefined, 1n),
      refund2: await cancel(state, ID, limit, undefined, 2n),
      settle: first,
      settle2: await settle(state, ID, otherSlots, 3n),
      // Proved once the other order rested, so it reads that the deposit is next.
      deposit: await settleDepositOf(first.state, ID, d),
      withdraw: await withdraw(state, ID, withdrawalOf(1_000_000n)),
    };
    const due = settleDeposit(held(state, ID), d);
    assert.ok(due.mints && due.refundA + due.refundB > 0n);
    type Kind = keyof typeof proved;
    const rng = new Rng(21);
    const seen = new Set<string>();
    for (let round = 0; round < 40; round++) {
      const kinds = rng.shuffle(Object.keys(proved) as Kind[]);
      // The limit order rests, and the other is queued ahead of the deposit.
      let [limitRests, otherQueued, depositQueued] = [true, true, true];
      const expected = kinds.filter((kind) => {
        if (kind.startsWith("requeue") || kind.startsWith("refund")) {
          if (!limitRests) return false;
          limitRests = false;
        } else if (kind.startsWith("settle")) {
          if (!otherQueued) return false;
          otherQueued = false;
        } else if (kind === "deposit") {
          // Either settlement leaves it next, at the same reserves.
          if (otherQueued || !depositQueued) return false;
          depositQueued = false;
        }
        return true;
      });
      const { state: after, landed } = land(state, kinds.map((kind) => proved[kind]));
      assert.deepEqual(
        landed.map((p) => kinds[kinds.map((k) => proved[k]).indexOf(p)]),
        expected,
        kinds.join(", "),
      );
      seen.add(expected.join());
      // Nothing is ever both queued and resting, and only a refund and the deposit pay out.
      const queuedIds = waiting(after, ID);
      assert.ok(resting(after).every((id) => !queuedIds.includes(id)));
      const net = netOf(landed.flatMap((p) => p.calls));
      const refunded = expected.some((kind) => kind.startsWith("refund"));
      const settled = expected.includes("deposit");
      assert.equal(
        net.get(hex(NIGHT)) ?? 0n,
        (refunded ? -limit.left : 0n) - (settled ? due.refundA : 0n),
      );
      assert.equal(net.get(hex(USDM)) ?? 0n, settled ? -due.refundB : 0n);
      assert.deepEqual(held(after, ID), settled ? due.held : START);
    }
    assert.ok(seen.size > 10, `${seen.size} different outcomes`);
  });
});

describe("deposits and withdrawals among orders", () => {
  it("settle in turn, one proved on another, and only the first of rival settlements lands", async () => {
    const state = await opened();
    const [o1, o2] = [order(true), order(false)];
    const d = depositOf(NIGHT_IN, USDM_IN);
    const w = withdrawalOf(10_000_000n);
    const proved = await Promise.all(
      [
        place(state, ID, TERMS, o1),
        deposit(state, ID, TERMS, d),
        withdraw(state, ID, w),
        place(state, ID, TERMS, o2),
      ],
    );
    const { state: queued, refused } = land(state, proved);
    assert.deepEqual(refused, []);
    assert.deepEqual(
      waiting(queued, ID),
      [idOf(o1), depositId(d), withdrawalId(w), idOf(o2)],
    );

    // Each settlement proved on the one before it.
    const one = await settle(queued, ID, settleAll(TERMS, held(queued, ID), [o1]).slots);
    const two = await settleDepositOf(one.state, ID, d);
    const three = await settleWithdrawalOf(two.state, ID, w);
    const four = await settle(three.state, ID, settleAll(TERMS, held(three.state, ID), [o2]).slots);
    const chain = land(queued, [one, two, three, four]);
    assert.deepEqual(chain.refused, []);
    let reserves = settleAll(TERMS, START, [o1]).held;
    reserves = settleWithdrawal(settleDeposit(reserves, d).held, w).held;
    assert.deepEqual(held(chain.state, ID), settleAll(TERMS, reserves, [o2]).held);
    // None lands ahead of its turn, so out of order only the first in turn lands.
    assert.deepEqual(land(queued, [two, three, one, four]).landed, [one]);
    assert.deepEqual(land(queued, [one, three, two]).landed, [one, two]);

    // Two settling the deposit with other nonces: only the first lands. Each mints its own coin.
    const rivals = await Promise.all(
      [20n, 21n].map((nonce) => settleDepositOf(one.state, ID, d, {}, nonce)),
    );
    assert.notDeepEqual(
      rivals[0]!.effects.claimedShieldedSpends,
      rivals[1]!.effects.claimedShieldedSpends,
    );
    assert.deepEqual(land(one.state, rivals).landed, [rivals[0]]);
    const exits = await Promise.all(
      [22n, 23n].map((nonce) => settleWithdrawalOf(two.state, ID, w, {}, nonce)),
    );
    assert.deepEqual(land(two.state, exits.toReversed()).landed, [exits[1]]);
  });

  // A settlement reads the market and the entry's number, which joining doesn't change.
  it("land a deposit's and a withdrawal's settlement behind entries that landed after their proof", async () => {
    const state = await opened();
    const d = depositOf(NIGHT_IN, USDM_IN);
    const w = withdrawalOf(10_000_000n);
    const queued = (await withdraw((await deposit(state, ID, TERMS, d)).state, ID, w)).state;
    const settleD = await settleDepositOf(queued, ID, d);
    const settleW = await settleWithdrawalOf(settleD.state, ID, w);
    const later = await Promise.all([
      place(queued, ID, TERMS, order(true)),
      deposit(queued, ID, TERMS, depositOf(NIGHT_IN, USDM_IN)),
      withdraw(queued, ID, withdrawalOf(5_000_000n)),
    ]);
    const { state: after, refused } = land(
      queued,
      [later[0]!, settleD, later[1]!, settleW, later[2]!],
    );
    assert.deepEqual(refused, []);
    assert.deepEqual(held(after, ID), settleWithdrawal(settleDeposit(START, d).held, w).held);
    assert.equal(waiting(after, ID).length, 3);
    assert.equal(ledger(after).markets.lookup(ID).next, 2n);
    // Each pays what it was proved to.
    assert.deepEqual(
      sharesMinted(settleD.calls).map((m) => m.value),
      [settleDeposit(START, d).shares],
    );
  });

  it("land behind more entries than were waiting when they were proved, within their gas", async () => {
    let state = await opened();
    for (let i = 0; i < 2; i++) ({ state } = await place(state, ID, TERMS, order(false)));
    let later = state;
    for (let i = 0; i < 8; i++) {
      ({ state: later } = await deposit(later, ID, TERMS, depositOf(NIGHT_IN, USDM_IN)));
    }
    const proved = await Promise.all([
      ...Array.from({ length: 4 }, () => deposit(state, ID, TERMS, depositOf(NIGHT_IN, USDM_IN))),
      ...Array.from(
        { length: 4 },
        (_, i) => withdraw(state, ID, withdrawalOf(1_000_000n + BigInt(i))),
      ),
    ]);
    assert.deepEqual(land(later, proved).refused, []);
  });
});

describe("other pools", () => {
  // 40 USDM and 3,000 NIGHT, with the tokens the other way round, so it shares both with this one.
  const otherTerms = termsOf(USDM, NIGHT, RANGE);
  const OTHER = poolId(otherTerms);

  it("are created, trade, take deposits and pay withdrawals without conflicting with this one", async () => {
    const state = await opened();
    const createOther = await create(state, otherTerms, 40_000_000n, 3_000_000_000n);
    const third = await create(state, termsOf(NIGHT, USDM, RANGE), 10_000_000n, 10_000_000n);
    const orders = [true, false, true, false].map((forward) => order(forward));
    const proved = [
      ...(await proveOrders(state, orders)),
      await deposit(state, ID, TERMS, depositOf(NIGHT_IN, USDM_IN)),
    ];

    const rng = new Rng(9);
    for (let round = 0; round < 4; round++) {
      const { state: landed, refused } = land(state, rng.shuffle([createOther, third, ...proved]));
      assert.deepEqual(refused, []);
      assert.deepEqual(
        held(landed, OTHER),
        {
          a: 40_000_000n,
          b: 3_000_000_000n,
          shares: liquidityOf(RANGE, 40_000_000n, 3_000_000_000n),
        },
      );
      assert.equal(waiting(landed, ID).length, 5);
    }

    // Once both exist: orders and settlements on each, and the other's deposit, withdrawal and
    // their settlements, all land together.
    const both = land(createOther.state, proved).state;
    const mine = await settle(both, ID, settleAll(TERMS, held(both, ID), orders.slice(0, 3)).slots);
    const otherOrder = orderOf(true, 1_000_000n);
    const d = depositOf(4_000_000n, 300_000_000n);
    const w = withdrawalOf(1_000_000n);
    const placeOther = await place(both, OTHER, otherTerms, otherOrder);
    const depositOther = await deposit(both, OTHER, otherTerms, d);
    const withdrawOther = await withdraw(both, OTHER, w);
    const joined = land(both, [placeOther, depositOther, withdrawOther]).state;
    const settleOther = await settle(
      joined,
      OTHER,
      settleAll(otherTerms, held(both, OTHER), [otherOrder]).slots,
    );
    const settleD = await settleDepositOf(settleOther.state, OTHER, d);
    const settleW = await settleWithdrawalOf(settleD.state, OTHER, w);
    const { state: after, refused } = land(
      both,
      [placeOther, mine, depositOther, withdrawOther, settleOther, settleD, settleW],
    );
    assert.deepEqual(refused, []);
    assert.deepEqual(held(after, OTHER), held(settleW.state, OTHER));
    assert.deepEqual(held(after, ID), held(mine.state, ID));
  });

  it("can't create the same pool twice from one state", async () => {
    const first = await create(EMPTY, TERMS, A, B);
    const second = await create(EMPTY, TERMS, 5_000_000n, 5_000_000n);
    const { state, landed } = land(EMPTY, [first, second]);
    assert.deepEqual(landed, [first]);
    assert.deepEqual(held(state, ID), START);
  });
});

// More than any $25 order is due, so it's refunded.
const MANY = 10n ** 15n;
