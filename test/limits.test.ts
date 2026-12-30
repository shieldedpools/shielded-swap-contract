import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { ChargedState } from "@midnightntwrk/compact-runtime-v1";
import { ledger } from "@shieldedpools/swap";

import {
  call,
  EMPTY,
  held,
  idOf,
  poolId,
  resting,
  shareCoin,
  waiting,
  wrapped,
} from "./utils/dex.ts";
import { COIN_PAST_64_BITS, hex, NIGHT, OTHER_TOKEN as USDM } from "./utils/fixtures.ts";
import {
  type Deposit,
  limitRange,
  liquidityOf,
  LOCKED,
  type Order,
  placed,
  type Price,
  quote,
  price,
  RANGE_UNIT as Q,
  type Range,
  rangeBetween,
  rangeHolds,
  settleAll,
  settleDeposit,
  settleEntry,
  settleOrder,
  type Slot,
  settleWithdrawal,
  shareValue,
  type Terms,
  tradeAllowed,
  type Withdrawal,
} from "./utils/pools.ts";
import {
  cancel,
  CANCELLED,
  create,
  deposit,
  depositOf,
  land,
  leastIn,
  MAX,
  minted,
  netOf,
  orderOf,
  paidThroughWrapper,
  payout,
  place,
  restsAs,
  Rng,
  settle,
  settleDepositOf,
  settleWithdrawalOf,
  sharesMinted,
  termsOf,
  tipsOf,
  trade,
  withdraw,
  withdrawalOf,
} from "./utils/trades.ts";

// Every amount is a Uint<64> of base units, and so is a pool's shares. One order can move any
// amount a token can have. An order that would take a reserve past 2^64 - 1 rests, as does one
// due less than it accepts, and a deposit that would take a reserve or the shares past it is
// refunded, so every entry settles, whatever the reserves are by its turn.

const U64 = /expected value of type .*Uint<0\.\.18446744073709551616>/;
const RANGE = rangeBetween(price(1n, 2n), price(2n));
// Nearly everything a Uint<32> allows, where shares are about the reserves' geometric mean.
const WIDE: Range = { sqrtLow: 1n, sqrtHigh: (1n << 32n) - 1n };
// NIGHT's whole supply: 24 billion, with 6 decimals. USDM has 6 decimals too, so a price in base
// units is the price in whole tokens.
const SUPPLY = 24_000_000_000n * 1_000_000n;
const M = 1_000_000n;

const noLower = (after: { num: bigint; den: bigint }, before: { num: bigint; den: bigint }) =>
  after.num * before.den >= before.num * after.den;
const holds = (state: ChargedState, t: Terms, id = poolId(t)) => {
  const { a, b, shares } = held(state, id);
  return rangeHolds(t, a, b, shares);
};

// Places `order` and settles it, and checks the circuit takes exactly what it's due and nothing
// else: not a unit more or less of what it fills, what that pays or what it tips, nor none or all
// of it. One it can't fill whole is refunded at its turn if it doesn't wait, and otherwise fills
// what part it can and rests, and its trader cancels what's left, for exactly what that holds.
// Returns what it was paid, and the state after.
const settlesExactly = async (state: ChargedState, t: Terms, order: Order, id = poolId(t)) => {
  const { state: queued } = await place(state, id, t, order);
  const before = held(queued, id);
  const turn = ledger(queued).markets.lookup(id).next;
  const due = settleEntry(t, before, placed(order));
  const { slot } = due;
  const out = slot.amountOut;
  const forward = hex(order.sells) === hex(t.tokenA);
  const [reserveIn, reserveOut] = forward ? [before.a, before.b] : [before.b, before.a];
  const quoted = (part: bigint) => (part > 0n ? quote(t, before.shares, forward, part, reserveIn, reserveOut) : 0n);
  const wrong: Slot[] = [];
  for (const part of [slot.part + 1n, slot.part - 1n, 0n, slot.left]) {
    if (part === slot.part || part < 0n || part > MAX) continue;
    // Paid as that part would be, and as this one is.
    wrong.push({ ...slot, part, amountOut: quoted(part) }, { ...slot, part });
  }
  for (const amountOut of [out + 1n, out - 1n, 0n]) if (amountOut !== out && amountOut >= 0n && amountOut <= MAX) wrong.push({ ...slot, amountOut });
  for (const tipShare of [slot.tipShare + 1n, slot.tipShare - 1n, 0n]) if (tipShare !== slot.tipShare && tipShare >= 0n && tipShare <= MAX) wrong.push({ ...slot, tipShare });
  const why =
    /shielded-dex: (too much out|too little out|less than the order accepts|order can be filled|order can't fill in part|part too small|too little filled|more than is left|not the tip's share)|subtraction would be negative/;
  for (const w of wrong) {
    await assert.rejects(settle(queued, id, [w]), why, `${w.part} for ${w.amountOut}, tipping ${w.tipShare}, instead of ${slot.part} for ${out}, tipping ${slot.tipShare}`);
  }
  let { state: after, calls } = await settle(queued, id, [slot]);
  paidThroughWrapper(calls);
  assert.deepEqual(tipsOf(calls).tips, due.tipped > 0n ? new Map([[hex(order.sells), due.tipped]]) : new Map());
  const coins = minted(calls);
  // A fill pays the token bought, and a refund what it paid.
  if (slot.part > 0n) {
    assert.deepEqual(coins.map((c) => [c.token, c.value, c.commitment]), [[hex(order.buys), out, payout(order, order.buys, out, 8n, turn)]]);
  } else if (due.refunded) {
    assert.deepEqual(coins.map((c) => [c.token, c.value, c.commitment]), [[hex(order.sells), order.amountIn, payout(order, order.sells, order.amountIn, 8n, turn)]]);
  } else assert.deepEqual(coins, []);
  const rest = restsAs(id, turn, due);
  assert.deepEqual(resting(after), rest ? [idOf(rest)] : []);
  if (rest) {
    ({ state: after, calls } = await cancel(after, id, rest, undefined, 3n));
    assert.deepEqual(resting(after), []);
    const refund = rest.left + rest.tip;
    assert.deepEqual(minted(calls).map((c) => [c.token, c.value, c.commitment]), [[hex(order.sells), refund, payout(rest, order.sells, refund, 3n, CANCELLED)]]);
  }
  assert.deepEqual(held(after, id), due.held);
  assert.deepEqual(waiting(after, id), []);
  assert.ok(holds(after, t, id));
  assert.ok(noLower(shareValue(t, held(after, id)), shareValue(t, before)));
  return { state: after, amountOut: out, part: slot.part };
};

// Queues `d` and settles it, and checks the circuit takes only its one outcome: shares a unit
// more or less, or takes a unit off either way, are refused. Returns the outcome and the state.
const depositSettlesExactly = async (state: ChargedState, t: Terms, d: Deposit, id = poolId(t)) => {
  const { state: queued } = await deposit(state, id, t, d);
  const before = held(queued, id);
  const due = settleDeposit(before, d);
  const why = /shielded-dex: (too many shares|too few shares|not what the shares need)|expected value of type/;
  const wrong: { shares?: bigint; takeA?: bigint; takeB?: bigint }[] = [
    { shares: due.shares + 1n },
  ];
  if (due.shares > 0n) wrong.push({ shares: due.shares - 1n });
  // The takes are checked whenever the shares are enough and fit, even if a reserve would overflow.
  if (due.shares >= d.leastShares && before.shares + due.shares <= MAX) {
    wrong.push({ takeA: due.takeA + 1n }, { takeB: due.takeB + 1n });
    if (due.takeA > 0n) wrong.push({ takeA: due.takeA - 1n });
    if (due.takeB > 0n) wrong.push({ takeB: due.takeB - 1n });
  }
  for (const more of wrong) {
    if ((more.takeA ?? 0n) > MAX || (more.takeB ?? 0n) > MAX) continue;
    await assert.rejects(
      settleDepositOf(queued, id, d, more),
      why,
      JSON.stringify(more, (_, v) => `${v}`),
    );
  }
  const { state: after, calls } = await settleDepositOf(queued, id, d);
  paidThroughWrapper(calls);
  // Its tips, whether it mints or not.
  const tips = new Map([[hex(t.tokenA), d.tipA], [hex(t.tokenB), d.tipB]].filter(([, v]) => v !== 0n) as [string, bigint][]);
  assert.deepEqual(tipsOf(calls).tips, tips);
  assert.deepEqual(sharesMinted(calls).map((m) => m.value), due.mints ? [due.shares] : []);
  if (due.mints) assert.ok(due.shares >= d.leastShares);
  const refunds = [
    ...(due.refundA > 0n ? [[hex(t.tokenA), due.refundA]] : []),
    ...(due.refundB > 0n ? [[hex(t.tokenB), due.refundB]] : []),
  ];
  assert.deepEqual(minted(calls).map((c) => [c.token, c.value]), refunds);
  assert.deepEqual(held(after, id), due.held);
  assert.ok(holds(after, t, id) && noLower(shareValue(t, due.held), shareValue(t, before)));
  return { state: after, due };
};

// Queues `w` and settles it, refusing either amount a unit off. Returns what it paid.
const withdrawalSettlesExactly = async (
  state: ChargedState,
  t: Terms,
  w: Withdrawal,
  id = poolId(t),
) => {
  const { state: queued } = await withdraw(state, id, w);
  const before = held(queued, id);
  const due = settleWithdrawal(before, w);
  for (const more of [
    { outA: due.outA + 1n },
    { outB: due.outB + 1n },
    ...(due.outA > 0n ? [{ outA: due.outA - 1n }] : []),
    ...(due.outB > 0n ? [{ outB: due.outB - 1n }] : []),
  ]) {
    await assert.rejects(
      settleWithdrawalOf(queued, id, w, more),
      /shielded-dex: not the withdrawal's part|expected value of type/,
    );
  }
  const { state: after, calls } = await settleWithdrawalOf(queued, id, w);
  paidThroughWrapper(calls);
  // Its tips come out of what it's paid, and no coin pays a side left with nothing.
  const paid = [
    ...(due.toA > 0n ? [[hex(t.tokenA), due.toA]] : []),
    ...(due.toB > 0n ? [[hex(t.tokenB), due.toB]] : []),
  ];
  assert.deepEqual(minted(calls).map((c) => [c.token, c.value]), paid);
  const tips = new Map([[hex(t.tokenA), due.tipA], [hex(t.tokenB), due.tipB]].filter(([, v]) => v !== 0n) as [string, bigint][]);
  assert.deepEqual(tipsOf(calls).tips, tips);
  assert.deepEqual(held(after, id), due.held);
  assert.ok(holds(after, t, id) && noLower(shareValue(t, due.held), shareValue(t, before)));
  return { state: after, outA: due.outA, outB: due.outB };
};

// Creates a pool and returns it with the shares that circulate.
const pool = async (t: Terms, a: bigint, b: bigint, state = EMPTY) => {
  const { state: after, result } = await create(state, t, a, b);
  return { state: after, id: poolId(t), circulating: result.value };
};

describe("large orders", () => {
  // Each created with NIGHT and a single unit of USDM, so it sells NIGHT from near the low end of
  // its range up. A one-step range's shares are about its reserve times sqrtLow^2 / Q, so it holds
  // much less than the whole supply before they would pass 2^64 - 1.
  const cases: { name: string; range: Range; a: bigint; limit?: Price }[] = [
    {
      name: "the whole supply, from $0.02 to $0.08",
      range: rangeBetween(price(2n, 100n), price(8n, 100n)),
      a: SUPPLY,
    },
    {
      name: "a quarter of the supply, one step at $0.04",
      range: limitRange(price(4n, 100n)),
      a: SUPPLY / 4n,
      limit: price(4n, 100n),
    },
    {
      name: "a five-hundredth of the supply, one step at $5",
      range: limitRange(price(5n)),
      a: SUPPLY / 500n,
      limit: price(5n),
    },
  ];

  it("can't put NIGHT's whole supply in a one-step pool, as its shares would pass 2^64 - 1", async () => {
    for (const p of [price(4n, 100n), price(5n)]) {
      const t = termsOf(NIGHT, USDM, limitRange(p));
      assert.ok(liquidityOf(t, SUPPLY, 1n) > MAX);
      await assert.rejects(
        create(EMPTY, t, SUPPLY, 1n, MAX),
        /shielded-dex: not the range's shares/,
      );
    }
  });

  for (const { name, range, a, limit } of cases) {
    it(`sells all of a pool's NIGHT through one order: ${name}`, async () => {
      const t = termsOf(NIGHT, USDM, range, { feeBps: 0n });
      const { state, id, circulating } = await pool(t, a, 1n);
      const { shares } = held(state, id);
      assert.ok(shares <= MAX);

      const paid = leastIn(t, shares, false, a, 1n, a)!;
      const { state: after, amountOut } = await settlesExactly(
        state,
        t,
        orderOf(false, paid, { leastOut: a }),
      );
      assert.equal(amountOut, a);
      assert.deepEqual(held(after, id), { a: 0n, b: paid + 1n, shares });
      // A unit less doesn't buy it all, so an order that asks for all of it is refunded, or if it
      // waits, fills what part it can and rests what's left.
      assert.equal(
        (await settlesExactly(state, t, orderOf(false, paid - 1n, { leastOut: a, waits: false }))).amountOut,
        0n,
      );
      // It can split only where a unit of it buys a unit of NIGHT or more.
      const part = (await settlesExactly(state, t, orderOf(false, paid - 1n, { leastOut: a }))).part;
      assert.ok(part < paid - 1n && (part > 0n) === (a >= paid - 1n), `${part}`);

      // Within the range, and a one-step range at no less than its price.
      assert.ok(paid * Q * Q >= a * t.sqrtLow * t.sqrtLow, `${paid} is below the range`);
      assert.ok(paid * Q * Q <= a * t.sqrtHigh * t.sqrtHigh, `${paid} is above the range`);
      if (limit) assert.ok(paid * limit.den >= a * limit.num, `${paid} is below the limit`);
      // Every share but the locked ones leaves with its part of the USDM, rounded down.
      const { outA, outB } = await withdrawalSettlesExactly(after, t, withdrawalOf(circulating));
      assert.deepEqual([outA, outB], [0n, ((paid + 1n) * circulating) / shares]);
    });

    it(`lands large orders proved on one state in either order, with exact totals: ${name}`, async () => {
      const t = termsOf(NIGHT, USDM, range);
      const { state, id } = await pool(t, a, 1n);
      const { shares } = held(state, id);
      // Each buys about a tenth of the NIGHT.
      const pay = leastIn(t, shares, false, a / 10n, 1n, a)!;
      const orders = [0n, 1n, 2n, 3n].map((i) => orderOf(false, pay + i));
      const proved = await Promise.all(orders.map((o) => place(state, id, t, o)));
      for (const landing of [[0, 1, 2, 3], [3, 2, 1, 0]]) {
        const { state: queued, refused } = land(state, landing.map((i) => proved[i]!));
        assert.equal(refused.length, 0);
        const inTurn = landing.map((i) => orders[i]!);
        const { slots, held: left } = settleAll(t, held(queued, id), inTurn);
        assert.ok(
          slots.every((s) => s.amountOut > 1n << 40n && s.order.amountIn > 1n << 20n),
          "the amounts aren't large",
        );
        const first = await settle(queued, id, slots.slice(0, 3));
        const last = await settle(first.state, id, slots.slice(3));
        assert.deepEqual(held(last.state, id), left);
        // What the exchange took in and paid out is exactly what the pool moved.
        const net = netOf([...proved, first, last].flatMap((p) => p.calls));
        const sold = slots.reduce((sum, s) => sum + s.amountOut, 0n);
        assert.equal(net.get(hex(NIGHT)), -sold);
        assert.equal(net.get(hex(USDM)), 4n * pay + 6n);
        assert.deepEqual(left, { a: a - sold, b: 1n + 4n * pay + 6n, shares });
      }
    });
  }

  it("trades, deposits and withdraws amounts at 2^32 and a unit either side, both ways", async () => {
    const t = termsOf(NIGHT, USDM, RANGE);
    const big = 10n ** 15n;
    const { state, id } = await pool(t, big, big);
    const { shares } = held(state, id);
    const around = [(1n << 32n) - 1n, 1n << 32n, (1n << 32n) + 1n];
    for (const forward of [true, false]) {
      for (const amount of around) {
        // That much in, for exactly its due.
        const { amountOut } = await settlesExactly(state, t, orderOf(forward, amount));
        assert.ok(amountOut > 0n);
        // That much out, for the least that buys it, which a unit less doesn't.
        const least = leastIn(t, shares, forward, amount, big, big)!;
        assert.equal(
          (await settlesExactly(state, t, orderOf(forward, least, { leastOut: amount }))).amountOut,
          amount,
        );
        const short = orderOf(forward, least - 1n, { leastOut: amount });
        assert.equal((await settlesExactly(state, t, short)).amountOut, 0n);
      }
    }
    for (const amount of around) {
      // A pool created with them, which pays back all but the locked shares' part.
      const made = await pool(t, amount, amount + 1n);
      assert.deepEqual(
        held(made.state, id),
        { a: amount, b: amount + 1n, shares: liquidityOf(t, amount, amount + 1n) },
      );
      const { outA, outB } = await withdrawalSettlesExactly(
        made.state,
        t,
        withdrawalOf(made.circulating),
      );
      assert.ok(amount - outA < LOCKED && amount + 1n - outB < LOCKED);
      // And a deposit of them, on either side.
      const { due } = await depositSettlesExactly(state, t, depositOf(amount, amount + 1n));
      assert.ok(due.mints && due.takeA === amount && due.refundB === 1n);
    }
  });
});

describe("64-bit limits", () => {
  it("refuses coins worth 2^64 or more, and amounts that large", async () => {
    const t = termsOf(NIGHT, USDM, RANGE);
    const { state, id } = await pool(t, M, M);
    const d = depositOf(1_000n, 1_000n);
    await assert.rejects(
      call(state, "addLiquidity", id, d, wrapped(NIGHT, MAX + 1_001n), wrapped(USDM, 1_000n)),
      COIN_PAST_64_BITS,
    );
    await assert.rejects(
      call(state, "addLiquidity", id, d, wrapped(NIGHT, 1_000n), wrapped(USDM, MAX + 1_001n)),
      COIN_PAST_64_BITS,
    );
    await assert.rejects(
      deposit(state, id, t, depositOf(MAX + 1n, 1n)),
      /expected value of type struct Deposit<.*amountA: Uint<0\.\.18446744073709551616>/,
    );
    await assert.rejects(
      deposit(state, id, t, depositOf(1n, 1n, { leastShares: MAX + 1n })),
      /expected value of type struct Deposit</,
    );
    // A share coin of 2^64 or more doesn't cast to a withdrawal's shares.
    await assert.rejects(
      call(state, "removeLiquidity", id, withdrawalOf(1_000n), shareCoin(id, MAX + 1_001n)),
      /shielded-dex: coin isn't the stated amount/,
    );
    await assert.rejects(
      withdraw(state, id, withdrawalOf(MAX + 1n)),
      /expected value of type struct Withdrawal</,
    );
    await assert.rejects(create(EMPTY, t, MAX + 1n, 1n, MAX), U64);
    await assert.rejects(create(EMPTY, t, M, M, MAX + 1n), U64);

    const queued = (await deposit(state, id, t, d)).state;
    await assert.rejects(settleDepositOf(queued, id, d, { takeA: MAX + 1n }), U64);
    await assert.rejects(
      settleDepositOf(queued, id, d, { shares: 1n << 128n }),
      /expected value of type Uint<0\.\.340282366920938463463374607431768211456>/,
    );
    const w = withdrawalOf(1_000n);
    const out = (await withdraw(state, id, w)).state;
    await assert.rejects(settleWithdrawalOf(out, id, w, { outA: MAX + 1n }), U64);
  });

  // A reserve of NIGHT a million units below 2^64 - 1, with 1,000,000 USDM to buy.
  const START = MAX - 1_000_000n;
  const nearTheTop = async () => {
    const t = termsOf(NIGHT, USDM, rangeBetween(price(1n, 4n), price(4n)));
    return { t, ...(await pool(t, START, 10n ** 12n)) };
  };

  it("fills a reserve to exactly 2^64 - 1, rests an order that would pass it, and every share can still leave", async () => {
    const { state, t, id, circulating } = await nearTheTop();
    assert.equal((await settlesExactly(state, t, orderOf(true, 1_000_001n))).amountOut, 0n);
    assert.equal((await settlesExactly(state, t, orderOf(true, MAX))).amountOut, 0n);
    assert.equal(
      (await settlesExactly(state, t, orderOf(true, MAX, { waits: false }))).amountOut,
      0n,
    );
    const { state: full, amountOut } = await settlesExactly(state, t, orderOf(true, 1_000_000n));
    assert.ok(amountOut > 0n);
    assert.equal(held(full, id).a, MAX);

    // Nothing more goes in, but it still sells.
    assert.equal((await settlesExactly(full, t, orderOf(true, 1n))).amountOut, 0n);
    const { amountOut: back } = await settlesExactly(full, t, orderOf(false, 1_000_000n));
    assert.ok(back > 0n);
    // No deposit can mint, as any share would take more NIGHT, so it's refunded.
    const { due } = await depositSettlesExactly(full, t, depositOf(M, M));
    assert.ok(!due.mints && due.shares > 0n);
    // Every share but the locked ones leaves, with nearly all of it in one coin.
    const { outA } = await withdrawalSettlesExactly(full, t, withdrawalOf(circulating));
    assert.ok(outA > MAX - MAX / 10_000_000n, `${outA}`);
  });

  // Placing doesn't read the reserves, so orders proved against one state all land, and the one
  // whose turn comes when it would pass 2^64 - 1 rests.
  it("lands orders that together would pass 2^64 - 1, and rests the one that would", async () => {
    const { state, t, id } = await nearTheTop();
    for (const [size, rests] of [[500_000n, false], [600_000n, true]] as const) {
      const orders = [orderOf(true, size), orderOf(true, size)];
      const { state: queued, refused } = land(
        state,
        await Promise.all(orders.map((o) => place(state, id, t, o))),
      );
      assert.deepEqual(refused, []);
      const { slots } = settleAll(t, held(queued, id), orders);
      assert.ok(slots[0]!.amountOut > 0n);
      assert.equal(slots[1]!.amountOut === 0n, rests);
      const { state: after, calls } = await settle(queued, id, slots);
      assert.equal(held(after, id).a, rests ? START + size : MAX);
      assert.deepEqual(
        minted(calls).map((c) => c.token),
        rests ? [hex(USDM)] : [hex(USDM), hex(USDM)],
      );
      assert.deepEqual(resting(after), rests ? [idOf(restsAs(id, 1n, settleAll(t, held(queued, id), orders).turns[1]!)!)] : []);
      // Filling it anyway is refused.
      if (rests) await assert.rejects(
        settle(queued, id, [slots[0]!, { ...slots[1]!, part: size, amountOut: 1n }]),
        /shielded-dex: less than the order accepts/,
      );
    }
  });
});

// Every queued entry has to settle, or the queue behind it stops. These look for one that can't at
// the extremes of every amount, and of the terms.
describe("every entry settles", () => {
  // `full` when no deposit can mint: any share would take a reserve or the shares past 2^64 - 1.
  type Extreme = { name: string; t: Terms; a: bigint; b: bigint; drain?: boolean; full?: boolean };
  // One step around 1, holding as much tokenA as keeps its shares within 2^64 - 1.
  const STEP: Range = { sqrtLow: Q - 1n, sqrtHigh: Q };
  const extremes: Extreme[] = [
    { name: "a pool of 1M each", t: termsOf(NIGHT, USDM, RANGE), a: M, b: M },
    { name: "the fewest shares, 1,024", t: termsOf(NIGHT, USDM, RANGE), a: 300n, b: 300n },
    {
      name: "both reserves within 2^50 of 2^64 - 1",
      t: termsOf(NIGHT, USDM, WIDE),
      a: MAX - (1n << 50n),
      b: MAX - (1n << 50n),
    },
    {
      name: "a reserve of 2^64 - 1 and one of 1",
      t: termsOf(NIGHT, USDM, WIDE),
      a: MAX,
      b: 1n,
      full: true,
    },
    {
      name: "no tokenB, after a trade took it all",
      t: termsOf(NIGHT, USDM, RANGE),
      a: 1_000n,
      b: 1_000n,
      drain: true,
    },
    {
      name: "shares near 2^64, no fee",
      t: termsOf(NIGHT, USDM, STEP, { feeBps: 0n }),
      a: 281_479_271_743_487n,
      b: 1n,
      full: true,
    },
    {
      name: "the widest range, the highest fee",
      t: termsOf(NIGHT, USDM, WIDE, { feeBps: 9_999n }),
      a: MAX / 3n,
      b: 7n,
    },
    {
      // Where a part worth a thousandth of a unit at its price can fill, and every entry tips.
      name: "a least of 1,000 of each, and least tips",
      t: termsOf(NIGHT, USDM, RANGE, { leastA: 1_000n, leastB: 1_000n, leastTipA: 7n, leastTipB: 11n }),
      a: M,
      b: M,
    },
  ];
  // Whether a pool takes an order selling `amountIn`, tipping `tip`, or a deposit or withdrawal.
  const takes = (t: Terms, forward: boolean, amountIn: bigint, tip: bigint) =>
    amountIn >= (forward ? t.leastA : t.leastB) && tip >= (forward ? t.leastTipA : t.leastTipB);
  const tipsEnough = (t: Terms, tipA: bigint, tipB: bigint) => tipA >= t.leastTipA || tipB >= t.leastTipB;
  const enough = (t: Terms, amountA: bigint, amountB: bigint) => amountA >= t.leastA || amountB >= t.leastB;
  // Each pool as created, or drained of tokenB.
  const start = async ({ t, a, b, drain }: Extreme) => {
    const made = await pool(t, a, b);
    if (!drain) return made;
    const { state, amountOut } = await trade(
      made.state,
      made.id,
      t,
      orderOf(true, 10n * a, { leastOut: b }),
    );
    assert.equal(amountOut, b);
    return { ...made, state };
  };
  const amounts = [1n, 2n, 1_000n, (1n << 63n) - 1n, MAX - 1n, MAX];

  for (const c of extremes) {
    it(`settles orders of 1 to 2^64 - 1, accepting 1 to 2^64 - 1, on ${c.name}`, async () => {
      const { state } = await start(c);
      let fills = 0;
      let parts = 0;
      let count = 0;
      for (const forward of [true, false]) {
        for (const amountIn of amounts) {
          // Asking a unit or more for each, some fill in part.
          for (const leastOut of [1n, 2n, amountIn / 2n || 1n, amountIn, MAX]) {
            // Some wait, and some are refunded at their turn. Some tip, as much as a coin can pay.
            const room = MAX - amountIn;
            const least = forward ? c.t.leastTipA : c.t.leastTipB;
            const some = least + 5n;
            const tip = count % 3 === 1 ? (room < some ? room : some) : count % 3 === 2 ? room : least;
            // Those asking half a unit for each wait, so that they can fill in part.
            const waits = count++ % 2 === 0 || leastOut === amountIn / 2n;
            if (!takes(c.t, forward, amountIn, tip) || tip > room) continue;
            const order = orderOf(forward, amountIn, { leastOut, tip, waits });
            const { amountOut, part } = await settlesExactly(state, c.t, order);
            if (amountOut > 0n) fills++;
            if (part > 0n && part < amountIn) parts++;
          }
        }
      }
      assert.ok(fills > 0 && fills < count, `${fills} of ${count} filled`);
      // A least above a unit lets an order worth under a unit for each fill in part.
      if (c.t.leastA > 1n) assert.ok(parts > 0, "nothing filled in part");
    });

    it(`settles deposits of 1 to 2^64 - 1, asking 1 to 2^64 - 1 shares, and withdrawals, on ${c.name}`, async () => {
      const { state, circulating } = await start(c);
      let mints = 0;
      let count = 0;
      for (const amountA of [1n, 1_000n, MAX]) {
        for (const amountB of [1n, 1_000n, MAX]) {
          for (const leastShares of [1n, MAX]) {
            count++;
            // Tipping all a coin can pay on top, on one side or the other, or the least.
            const tipA = count % 2 === 0 || MAX - amountA < c.t.leastTipA ? MAX - amountA : c.t.leastTipA;
            const tipB = count % 3 === 0 ? MAX - amountB : 0n;
            if (!enough(c.t, amountA, amountB) || !tipsEnough(c.t, tipA, tipB)) continue;
            const d = depositOf(amountA, amountB, { leastShares, tipA, tipB });
            if ((await depositSettlesExactly(state, c.t, d)).due.mints) mints++;
          }
        }
      }
      // Asking for 2^64 - 1 shares never mints, as no pool can hold them.
      assert.ok(
        c.full ? mints === 0 : mints > 0 && mints <= count / 2,
        `${mints} of ${count} minted`,
      );
      // Tipping nothing, a little, and more than it's paid.
      for (const shares of [1n, circulating / 2n, circulating]) {
        for (const [tipA, tipB] of [[0n, 0n], [1n, MAX], [MAX, 3n], [c.t.leastTipA, c.t.leastTipB]] as const) {
          if (tipA < c.t.leastTipA || tipB < c.t.leastTipB) continue;
          await withdrawalSettlesExactly(state, c.t, withdrawalOf(shares, { tipA, tipB }));
        }
      }
    });
  }

  it("fills an order at exactly its leastOut, and rests it a unit higher", async () => {
    for (const c of extremes) {
      const { state, id } = await start(c);
      for (const amountIn of [1_000n, 1n << 62n]) {
        const due = settleOrder(c.t, held(state, id), orderOf(false, amountIn)).amountOut;
        if (due === 0n) continue;
        const tip = c.t.leastTipB;
        assert.equal(
          (await settlesExactly(state, c.t, orderOf(false, amountIn, { leastOut: due, tip }))).amountOut,
          due,
        );
        // A unit higher, it isn't filled whole: one that doesn't wait is refunded.
        const more = orderOf(false, amountIn, { leastOut: due + 1n, waits: false, tip });
        assert.equal((await settlesExactly(state, c.t, more)).amountOut, 0n);
        assert.ok((await settlesExactly(state, c.t, { ...more, waits: true })).part < amountIn);
      }
    }
  });

  it("pays out 2^64 - 1 in one order, and a whole reserve of 1", async () => {
    // Filled to exactly 2^64 - 1 of NIGHT, near the low end of a sixteenth to one, where its
    // shares are about a third of it and all of it costs about a quarter as much USDM.
    const t = termsOf(NIGHT, USDM, rangeBetween(price(1n, 16n), price(1n)));
    const made = await pool(t, MAX - 1_000_000n, 1_000n);
    const { state } = await settlesExactly(made.state, t, orderOf(true, 1_000_000n));
    const { a, b, shares } = held(state, made.id);
    assert.equal(a, MAX);
    const paid = leastIn(t, shares, false, MAX, b, MAX)!;
    assert.equal(
      (await settlesExactly(state, t, orderOf(false, paid, { leastOut: MAX }))).amountOut,
      MAX,
    );

    const small = termsOf(NIGHT, USDM, RANGE);
    const one = await pool(small, 2_000n, 1n);
    const cheapest = leastIn(small, held(one.state, one.id).shares, true, 1n, 2_000n, 1n)!;
    const { state: empty, amountOut } = await settlesExactly(
      one.state,
      small,
      orderOf(true, cheapest),
    );
    assert.equal(amountOut, 1n);
    assert.deepEqual(
      held(empty, one.id),
      { a: 2_000n + cheapest, b: 0n, shares: held(one.state, one.id).shares },
    );
    // With nothing left to sell, anything more that way rests.
    assert.equal((await settlesExactly(empty, small, orderOf(true, 1n))).amountOut, 0n);
  });

  it("settles random entries of any size on random pools, one after another", async () => {
    const rng = new Rng(13);
    const size = () => rng.pick(
      [
        1n,
        2n,
        rng.big(1n, 1n << 20n),
        rng.big(1n, 1n << 40n),
        rng.big(1n, MAX),
        MAX - rng.big(0n, 1_000n),
        MAX,
      ],
    );
    const counts = { fills: 0, missed: 0, mints: 0, refunded: 0, withdrawn: 0, pools: 0 };
    for (let i = 0; i < 16; i++) {
      const range = rng.pick([RANGE, STEP, WIDE, limitRange(price(4n, 100n))]);
      const t = termsOf(NIGHT, USDM, range, { feeBps: rng.pick([0n, 30n, 9_999n]) });
      const [a, b] = [size(), size()];
      const s = liquidityOf(t, a, b);
      if (s <= LOCKED || s > MAX) continue;
      counts.pools++;
      let { state, circulating } = await pool(t, a, b);
      for (let j = 0; j < 8; j++) {
        const roll = rng.next();
        if (roll < 0.6) {
          const settled = await settlesExactly(
            state,
            t,
            orderOf(
              rng.chance(0.5),
              size(),
              { leastOut: rng.chance(0.7) ? 1n : size(), waits: rng.chance(0.5) },
            ),
          );
          ({ state } = settled);
          counts[settled.amountOut > 0n ? "fills" : "missed"]++;
        } else if (roll < 0.85) {
          const settled = await depositSettlesExactly(
            state,
            t,
            depositOf(size(), size(), { leastShares: rng.chance(0.7) ? 1n : size() }),
          );
          ({ state } = settled);
          if (settled.due.mints) circulating += settled.due.shares;
          counts[settled.due.mints ? "mints" : "refunded"]++;
        } else if (circulating > 0n) {
          const shares = rng.big(1n, circulating);
          ({ state } = await withdrawalSettlesExactly(state, t, withdrawalOf(shares)));
          circulating -= shares;
          counts.withdrawn++;
        }
      }
    }
    const { fills, missed, mints, refunded, withdrawn } = counts;
    assert.ok(
      fills > 10 && missed > 10 && mints > 3 && refunded > 3 && withdrawn > 3,
      JSON.stringify(counts),
    );
  });
});

describe("shares near 2^64", () => {
  // A one-step pool's shares are about its reserve times sqrtLow * sqrtHigh / Q, so 2^48 NIGHT at
  // just under $1 comes within 2^16 of 2^64, the most a share count holds.
  const near: Range = { sqrtLow: Q - 1n, sqrtHigh: Q };
  const A = 281_479_271_743_487n;

  it("creates a pool whose shares are close to 2^64, and sells all of its NIGHT in one order", async () => {
    const t = termsOf(NIGHT, USDM, near, { feeBps: 0n });
    const s = liquidityOf(t, A, 1n);
    assert.ok(s <= MAX && s > MAX - (1n << 16n) && liquidityOf(t, A + 1n, 1n) > MAX, `${s}`);
    await assert.rejects(create(EMPTY, t, A + 1n, 1n, MAX), /shielded-dex: not the range's shares/);
    const { state, id, circulating } = await pool(t, A, 1n);

    const paid = leastIn(t, s, false, A, 1n, A)!;
    const { state: after, amountOut } = await settlesExactly(
      state,
      t,
      orderOf(false, paid, { leastOut: A }),
    );
    assert.equal(amountOut, A);
    // At no less than its low end.
    assert.ok(paid * Q * Q >= A * near.sqrtLow * near.sqrtLow);
    assert.equal(
      (await settlesExactly(state, t, orderOf(false, paid - 1n, { leastOut: A, waits: false }))).amountOut,
      0n,
    );
    assert.ok((await settlesExactly(state, t, orderOf(false, paid - 1n, { leastOut: A }))).part < paid - 1n);
    // A deposit can't take the shares past 2^64 - 1, so it's refunded.
    const { due } = await depositSettlesExactly(state, t, depositOf(A, A));
    assert.ok(!due.mints && due.shares > 1n << 16n);
    const { outB } = await withdrawalSettlesExactly(after, t, withdrawalOf(circulating));
    assert.equal(outB, ((paid + 1n) * circulating) / s);
  });

  it("can't create one whose shares would pass 2^64 - 1, but creates a smaller one that trades it all", async () => {
    const over: Range = { sqrtLow: Q, sqrtHigh: Q + 1n };
    const t = termsOf(NIGHT, USDM, over);
    assert.ok(liquidityOf(t, MAX, 1n) > MAX);
    // Its shares can't be stated, and any that can is less than the range's.
    await assert.rejects(create(EMPTY, t, MAX, 1n, MAX + 1n), U64);
    await assert.rejects(create(EMPTY, t, MAX, 1n, MAX), /shielded-dex: not the range's shares/);
    const a = A / 2n;
    const { state, id } = await pool(t, a, 1n);
    const pay = leastIn(t, held(state, id).shares, false, a, 1n, a)!;
    assert.equal((await trade(state, id, t, orderOf(false, pay, { leastOut: a }))).amountOut, a);
  });
});

// A pool created with a single unit of tokenB sells tokenA from just above the low end of its
// range up, so on a one-step range it sells at a fixed price. Its shares are rounded down, which
// leaves its curve a little more tokenA than the range's own, and so a slightly lower price at the
// start. These check, by exact arithmetic, that no trade can reach below the low end because of it.
describe("limit prices", () => {
  // The least tokenB that buys `k` of tokenA from a pool holding `a` and `b`, with its range's
  // shares, by the contract's own rule, or 0 if none is needed.
  const cheapest = (t: Terms, a: bigint, b: bigint, k: bigint) => {
    const s = liquidityOf(t, a, b);
    const vIn = b * Q + s * t.sqrtLow;
    const vOut = a * t.sqrtHigh + s * Q;
    const den = (vOut - k * t.sqrtHigh) * Q;
    const paid = vIn === 0n ? 0n : (vIn * k * t.sqrtHigh + den - 1n) / den;
    const allowed = (j: bigint) => tradeAllowed(t, s, false, b, a, j, k);
    assert.ok(
      allowed(paid) && (paid === 0n || !allowed(paid - 1n)),
      "cheapest isn't the contract's rule",
    );
    return paid;
  };
  // Whether `paid` of tokenB for `k` of tokenA is below the low end, sqrtLow^2 / Q^2.
  const below = (t: Terms, k: bigint, paid: bigint) => paid * Q * Q < k * t.sqrtLow * t.sqrtLow;
  const noFee = (range: Range) => termsOf(NIGHT, USDM, range, { feeBps: 0n });
  // Every k up to 2,000, and a spread of larger ones.
  const ks = (a: bigint) =>
    a <= 2_000n
      ? Array.from({ length: Number(a) }, (_, i) => BigInt(i + 1))
      : [1n, 2n, 3n, 10n, 100n, a / 1_000n + 1n, a / 10n, a / 2n, a - 1n, a];

  // Here the pool holds tokenA alone, as one does once trades take all its tokenB.
  it("never sells below the range's low end at its range's shares, over small and random cases", () => {
    const rng = new Rng(11);
    const cases: [Range, bigint][] = [];
    // Small: every rounding matters.
    for (let sqrtLow = 1n; sqrtLow <= 40n; sqrtLow++) {
      for (let sqrtHigh = sqrtLow + 1n; sqrtHigh <= sqrtLow + 40n; sqrtHigh += 3n) {
        for (const a of [1n, 2n, 7n, 50n, 1_000n, 7_000n, 50_000n]) cases.push(
          [{ sqrtLow, sqrtHigh }, a],
        );
      }
    }
    // Shares just past a whole number, where flooring them gives up most.
    for (let i = 0; i < 1_500; i++) {
      const sqrtLow = rng.big(1n, 3n * Q);
      const sqrtHigh = sqrtLow + rng.big(1n, 4n * Q);
      const width = Q * (sqrtHigh - sqrtLow);
      const x = (rng.big(1n, 20n) * width + rng.big(0n, width)) / (sqrtHigh * sqrtLow) + 1n;
      if (x <= 2_000n) cases.push([{ sqrtLow, sqrtHigh }, x]);
    }
    // Anywhere a Uint<32> range and a Uint<64> reserve allow.
    for (let i = 0; i < 3_000; i++) {
      const sqrtLow = rng.big(1n, (1n << 31n) - 1n);
      const sqrtHigh = sqrtLow + rng.pick([1n, rng.big(1n, 1_000n), rng.big(1n, (1n << 31n) - 1n)]);
      const a = rng.pick([rng.big(1n, 20n), rng.big(1n, 1n << 40n), rng.big(1n, MAX)]);
      cases.push([{ sqrtLow, sqrtHigh }, a]);
    }

    let checked = 0;
    let zero = 0;
    let large = 0;
    for (const [range, a] of cases) {
      const t = noFee(range);
      const s = liquidityOf(t, a, 0n);
      // A pool can't have more shares than 2^64 - 1.
      if (s > MAX) continue;
      if (s === 0n) {
        zero++;
        continue;
      }
      if (s >= 1n << 48n) large++;
      for (const k of ks(a)) {
        const paid = cheapest(t, a, 0n, k);
        assert.ok(
          !below(t, k, paid),
          `${k} of ${a} on ${range.sqrtLow}..${range.sqrtHigh}: ${paid} is below`,
        );
        checked++;
      }
    }
    assert.ok(
      checked > 250_000 && zero > 2_000 && large > 300,
      `${checked} checked, ${zero} with no shares, ${large} past 2^48`,
    );
  });

  // limitRange rounds the limit's root up, so the low end is at or above the limit. With the
  // check above, a pool on it never sells tokenA below the limit.
  it("puts limitRange's low end at or above the limit, and as close as a step allows", () => {
    const rng = new Rng(12);
    for (let i = 0; i < 2_000; i++) {
      const limit = price(rng.big(1n, 10n ** 9n), rng.big(1n, 10n ** 9n));
      const { sqrtLow, sqrtHigh } = limitRange(limit);
      assert.equal(sqrtHigh, sqrtLow + 1n);
      assert.ok(sqrtLow * sqrtLow * limit.den >= limit.num * Q * Q);
      assert.ok((sqrtLow - 1n) * (sqrtLow - 1n) * limit.den < limit.num * Q * Q);
      const a = rng.big(1n, rng.pick([10n ** 6n, 10n ** 12n, 10n ** 16n]));
      const t = noFee({ sqrtLow, sqrtHigh });
      const s = liquidityOf(t, a, 0n);
      if (s === 0n || s > MAX) continue;
      for (const k of [1n, 2n, a / 3n + 1n, a]) {
        const paid = cheapest(t, a, 0n, k);
        assert.ok(
          paid * limit.den >= k * limit.num,
          `limit ${limit.num}/${limit.den}, ${k} of ${a}`,
        );
      }
    }
  });

  it("holds a one-step pool to its price through the contract, unit by unit", async () => {
    // 3 base units of tokenB per 7 of tokenA.
    const limit = price(3n, 7n);
    const t = noFee(limitRange(limit));
    const { state } = await pool(t, 280n, 1n);
    for (const k of [1n, 2n, 13n, 91n, 280n]) {
      const paid = cheapest(t, 280n, 1n, k);
      const { amountOut } = await settlesExactly(state, t, orderOf(false, paid, { leastOut: k }));
      assert.ok(amountOut >= k);
      assert.ok(paid * limit.den >= amountOut * limit.num);
      // A unit less buys less, so it rests, or pays nothing and is refused.
      if (paid > 1n) assert.equal(
        (await settlesExactly(state, t, orderOf(false, paid - 1n, { leastOut: k }))).amountOut,
        0n,
      );
      else await assert.rejects(
        place(state, poolId(t), t, orderOf(false, paid - 1n)),
        /shielded-dex: zero amount/,
      );
    }
  });
});
