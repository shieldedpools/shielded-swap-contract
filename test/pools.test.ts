import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  CompactTypeBoolean,
  CompactTypeBytes,
  CompactTypeField,
  CompactTypeUnsignedInteger,
  convertBytesToUint,
  sampleContractAddress,
  transientHash,
  type ChargedState,
  type CompactType,
} from "@midnightntwrk/compact-runtime-v1";
import { ledger, pureCircuits } from "@shieldedpools/swap";

import {
  atom,
  call,
  cancelHash,
  deployed,
  depositId,
  DEX,
  EMPTY,
  held,
  entryId,
  idOf,
  orderId,
  originOf,
  payoutNonce,
  poolId,
  POOLS,
  published,
  pushed,
  resting,
  shareCoin,
  shareColour,
  terms,
  waiting,
  withdrawalId,
  wrapped,
} from "./utils/dex.ts";
import { bytes, hex, NIGHT, NONCE, OTHER_TOKEN, SHIELDED_RECIPIENT, shieldTo, ZERO_KEY } from "./utils/fixtures.ts";
import {
  type Deposit,
  type Entry,
  liquidityOf,
  placed,
  type Queued,
  LOCKED,
  offerFor,
  offers,
  type Order,
  outcomeOf,
  price,
  RANGE_UNIT,
  rangeBetween,
  rangeHolds,
  type Reserves,
  settleAll,
  settleDeposit,
  settleOrder,
  settleWithdrawal,
  sharesCovered,
  shareValue,
  type Slot,
  type Terms,
  tradeAllowed,
  type Withdrawal,
} from "./utils/pools.ts";
import {
  cancel,
  contract,
  create,
  deposit,
  depositOf,
  entryNonce,
  land,
  MAX,
  minted,
  names,
  netOf,
  NOW,
  orderOf,
  paidThroughWrapper,
  place,
  rawOf,
  requeue,
  restsAs,
  Rng,
  secretOf,
  settle,
  settleDepositOf,
  settleWithdrawalOf,
  shareCommitment,
  sharesMinted,
  shieldWith,
  termsOf,
  TIPS_TO,
  to,
  trade,
  unshielded,
  withdraw,
  withdrawalOf,
  wrappedCommitment,
} from "./utils/trades.ts";

// Shared pools: creating one, and deposits and withdrawals queued and settled among its orders,
// without proofs, with the real shielded-pools module as the callee.

const THIRD_TOKEN = bytes(2);
// From half a unit of OTHER_TOKEN per NIGHT to two.
const RANGE = rangeBetween(price(1n, 2n), price(2n));
// One step: a fixed price of about 1.5, where shares far outnumber the reserves.
const NARROW = { sqrtLow: 80_264n, sqrtHigh: 80_265n };
// Nearly everything a Uint<32> allows, where shares are about the reserves' geometric mean.
const WIDE = { sqrtLow: 1n, sqrtHigh: (1n << 32n) - 1n };
const M = 1_000_000n;
const TERMS = termsOf(NIGHT, OTHER_TOKEN, RANGE);
const ID = poolId(TERMS);
const SHARES = liquidityOf(RANGE, M, M);
// The runtime's refusal to look up an entry that isn't queued.
const NOT_QUEUED = /expected a cell, received null/;
const KEY = SHIELDED_RECIPIENT.bytes;
// The widest Offer the extremes make, in bits, a little under the widths the contract declares.
const WIDEST_DUE = 205n;
const WIDEST_PER = 141n;

const created = async (t: Terms = TERMS, a = M, b = M, state = EMPTY) => (await create(state, t, a, b)).state;
const queued = async (state: ChargedState, t: Terms, entries: Queued[], id = poolId(t)) => {
  for (const entry of entries) {
    if ("order" in entry) ({ state } = await place(state, id, t, entry.order));
    else if ("deposit" in entry) ({ state } = await deposit(state, id, t, entry.deposit));
    else ({ state } = await withdraw(state, id, entry.withdrawal));
  }
  return state;
};
// The share value of a pool's market now, and whether it's at least `before`.
const valueOf = (state: ChargedState, t: Terms, id = poolId(t)) => shareValue(t, held(state, id));
const noLower = (after: { num: bigint; den: bigint }, before: { num: bigint; den: bigint }) => after.num * before.den >= before.num * after.den;
const holds = (state: ChargedState, t: Terms, id = poolId(t)) => {
  const { a, b, shares } = held(state, id);
  return rangeHolds(t, a, b, shares);
};

// The contract's ids, rebuilt from the runtime's own hash: a tag, then the entry's fields.
const FIELD_MAX = 52435875175126190479447740508185965837690552500527637822603658699938581184512n;
const U64 = new CompactTypeUnsignedInteger(MAX, 8);
const KEY_TYPE = new CompactTypeBytes(32);
const tagOf = (tag: string) => {
  const raw = new TextEncoder().encode(tag);
  return convertBytesToUint(FIELD_MAX, raw.length, raw, "Field", "test");
};
type AnyType = CompactType<any>;
type Fields = [AnyType[], unknown[]];
const sequence = (types: AnyType[]): CompactType<unknown[]> =>
  ({
    alignment: () => types.flatMap((t) => t.alignment()),
    toValue: (values: unknown[]) => types.flatMap((t, i) => t.toValue(values[i])),
  }) as unknown as CompactType<unknown[]>;
const hashed = (tag: string | undefined, types: AnyType[], values: unknown[]) =>
  tag === undefined ? transientHash(sequence(types), values) : transientHash(sequence([CompactTypeField, ...types]), [tagOf(tag), ...values]);
const orderFields = (o: Order): Fields => [[KEY_TYPE, KEY_TYPE, U64, U64, U64, CompactTypeBoolean, KEY_TYPE, CompactTypeField], [o.sells, o.buys, o.amountIn, o.tip, o.leastOut, o.waits, o.to.bytes, o.cancelHash]];
const entryFields = (e: Entry): Fields => {
  const [types, values] = orderFields(e.order);
  return [[...types, U64, U64, CompactTypeField], [...values, e.left, e.tip, e.origin]];
};
const depositFields = (d: Deposit): Fields => [[U64, U64, U64, U64, U64, KEY_TYPE, CompactTypeField], [d.amountA, d.amountB, d.tipA, d.tipB, d.leastShares, d.to.bytes, d.salt]];
const withdrawalFields = (w: Withdrawal): Fields => [[U64, U64, U64, KEY_TYPE, CompactTypeField], [w.shares, w.tipA, w.tipB, w.to.bytes, w.salt]];

describe("deployment", () => {
  it("records the wrapper it calls and pays, and no pools", async () => {
    const { wrapper, pools, markets, queues, resting, cancelled } = ledger(EMPTY);
    assert.equal(hex(wrapper.bytes), POOLS);
    for (const map of [pools, markets, queues, resting, cancelled]) assert.ok(map.isEmpty());
    // It records whichever wrapper it's deployed with.
    const elsewhere = sampleContractAddress();
    assert.equal(hex(ledger(await deployed(elsewhere)).wrapper.bytes), elsewhere);
  });
});

describe("the client's arithmetic", () => {
  it("agrees with the contract's pure circuits, and hashes each kind of entry under its own tag", () => {
    assert.equal(pureCircuits.lockedShares(), LOCKED);
    // A pool's id covers every term.
    const changes: Partial<Terms>[] = [{ tokenA: THIRD_TOKEN }, { tokenB: THIRD_TOKEN }, { sqrtLow: RANGE.sqrtLow + 1n }, { sqrtHigh: RANGE.sqrtHigh + 1n }, { feeBps: 31n }, { leastA: 2n }, { leastB: 2n }, { leastShares: 2n }, { leastTipA: 1n }, { leastTipB: 1n }];
    const ids = [TERMS, ...changes.map((c) => ({ ...TERMS, ...c }))].map((t) => hex(poolId(t)));
    assert.equal(new Set(ids).size, ids.length);

    const order = orderOf(true, 5n);
    const d = depositOf(5n, 6n, { salt: 7n });
    const w = withdrawalOf(5n, { salt: 7n });
    assert.equal(orderId(order), hashed("shielded-dex:order", ...orderFields(order)));
    const entry = { order, left: 3n, tip: 2n, origin: 0x1234n };
    assert.equal(entryId(entry.order, entry.left, entry.tip, entry.origin), hashed("shielded-dex:entry", ...entryFields(entry)));
    assert.equal(idOf(order), hashed("shielded-dex:entry", ...entryFields(placed(order))));
    assert.equal(originOf(ID, 7n), hashed("shielded-dex:origin", [KEY_TYPE, U64], [ID, 7n]));
    assert.notEqual(idOf(order), orderId(order));
    assert.equal(depositId(d), hashed("shielded-dex:deposit", ...depositFields(d)));
    assert.equal(withdrawalId(w), hashed("shielded-dex:withdrawal", ...withdrawalFields(w)));
    // None is its bare hash, or another kind's tag on it.
    assert.notEqual(depositId(d), hashed(undefined, ...depositFields(d)));
    assert.notEqual(depositId(d), hashed("shielded-dex:withdrawal", ...depositFields(d)));
    assert.notEqual(withdrawalId(w), hashed("shielded-dex:deposit", ...withdrawalFields(w)));
    assert.notEqual(orderId(order), hashed(undefined, ...orderFields(order)));
    // Each covers every field.
    const deposits = [d, { ...d, amountA: 6n }, { ...d, amountB: 7n }, { ...d, tipA: 1n }, { ...d, tipB: 1n }, { ...d, leastShares: 2n }, { ...d, to: { bytes: bytes(0x33) } }, { ...d, salt: 8n }].map((x) => depositId(x));
    assert.equal(new Set(deposits).size, deposits.length);
    const withdrawals = [w, { ...w, shares: 6n }, { ...w, tipA: 1n }, { ...w, tipB: 1n }, { ...w, to: { bytes: bytes(0x33) } }, { ...w, salt: 8n }].map((x) => withdrawalId(x));
    assert.equal(new Set(withdrawals).size, withdrawals.length);
    const entries = [entry, { ...entry, left: 4n }, { ...entry, tip: 3n }, { ...entry, origin: 0n }, { ...entry, order: { ...order, tip: 1n } }].map((e) => entryId(e.order, e.left, e.tip, e.origin));
    assert.equal(new Set(entries).size, entries.length);
    const origins = [originOf(ID, 0n), originOf(ID, 1n), originOf(poolId({ ...TERMS, feeBps: 31n }), 0n)];
    assert.equal(new Set([...origins, 0n]).size, 4);
    assert.equal(new Set(withdrawals).size, withdrawals.length);
  });

  // test/utils/pools.ts mirrors the pure circuits, so the tests can hold one to the other.
  it("agrees with the contract's curve, and its ids and nonces cover every input", () => {
    assert.equal(pureCircuits.rangeUnit(), RANGE_UNIT);
    // An order's id covers every field, and a payout's nonce each of its inputs.
    const order = orderOf(true, 5n);
    const changes: Partial<Order>[] = [
      { sells: OTHER_TOKEN },
      { buys: NIGHT },
      { amountIn: 6n },
      { tip: 1n },
      { leastOut: 2n },
      { waits: false },
      { to: { bytes: bytes(0x33) } },
      { cancelHash: order.cancelHash + 1n },
    ];
    const ids = [order, ...changes.map((c) => ({ ...order, ...c }))].map((o) => orderId(o));
    assert.equal(new Set(ids).size, ids.length);
    assert.equal(orderId({ ...order }), ids[0]);
    assert.notEqual(cancelHash(bytes(0x51)), cancelHash(bytes(0x52)));
    const nonces = [
      payoutNonce(1n, ids[0]!, 0n),
      payoutNonce(2n, ids[0]!, 0n),
      payoutNonce(1n, ids[1]!, 0n),
      payoutNonce(1n, ids[0]!, 1n),
    ].map(hex);
    assert.equal(new Set(nonces).size, nonces.length);
    const rng = new Rng(7);
    let checked = 0;
    for (let i = 0; i < 600; i++) {
      // Anywhere a Uint<32> range and Uint<64> reserves and shares allow.
      const sqrtLow = rng.big(1n, rng.pick([1n << 20n, (1n << 32n) - 2n]));
      const sqrtHigh = sqrtLow + rng.big(1n, rng.pick([1n << 20n, (1n << 32n) - 1n - sqrtLow]));
      const range = { sqrtLow, sqrtHigh };
      const x = rng.big(0n, rng.pick([1n << 40n, MAX]));
      const y = rng.big(0n, rng.pick([1n << 40n, MAX]));
      if (liquidityOf(range, x, y) > MAX) continue;
      const s = liquidityOf(range, x, y) + rng.big(0n, 2n);
      assert.equal(pureCircuits.rangeHolds(x, y, s, sqrtLow, sqrtHigh), rangeHolds(range, x, y, s));
      const t = termsOf(NIGHT, OTHER_TOKEN, range, { feeBps: rng.big(0n, 9_999n) });
      const shares = s > MAX ? MAX : s;
      const forward = rng.chance(0.5);
      const amountIn = rng.big(0n, rng.pick([1n << 32n, MAX]));
      const amountOut = rng.big(0n, rng.pick([1n << 20n, MAX]));
      const [reserveIn, reserveOut] = forward ? [x, y] : [y, x];
      const offer = offerFor(t, shares, forward, reserveIn, reserveOut, amountIn);
      assert.deepEqual(
        pureCircuits.offerFor(t, shares, forward, reserveIn, reserveOut, amountIn),
        offer,
      );
      assert.equal(pureCircuits.offers(offer, amountOut), offers(offer, amountOut));
      const allowed = tradeAllowed(t, shares, forward, reserveIn, reserveOut, amountIn, amountOut);
      assert.equal(offers(offer, amountOut), allowed);
      checked++;
    }
    assert.ok(checked > 200, `${checked} checked`);
  });

  // offerFor states the curve's condition with the subtraction moved across. It must say what the
  // condition says, and fit the widths it declares, at every extreme of every input.
  it("offers what the curve allows, within its declared widths, at the extremes", () => {
    const ranges = [
      { sqrtLow: 1n, sqrtHigh: 2n },
      { sqrtLow: 1n, sqrtHigh: (1n << 32n) - 1n },
      { sqrtLow: (1n << 32n) - 2n, sqrtHigh: (1n << 32n) - 1n },
    ];
    let widest = { due: 0n, per: 0n };
    let checked = 0;
    for (const range of ranges) {
      for (const shares of [1n, MAX]) {
        for (const feeBps of [0n, 9_999n]) {
          const t = termsOf(NIGHT, OTHER_TOKEN, range, { feeBps });
          for (const forward of [true, false]) {
            for (const reserveIn of [0n, 1n, MAX]) {
              for (const reserveOut of [0n, 1n, MAX]) {
                for (const amountIn of [0n, 1n, MAX]) {
                  const offer = offerFor(t, shares, forward, reserveIn, reserveOut, amountIn);
                  if (offer.due > widest.due) widest = { ...widest, due: offer.due };
                  if (offer.per > widest.per) widest = { ...widest, per: offer.per };
                  // The contract's own, which would fail to build an Offer past its widths.
                  const own = pureCircuits.offerFor(
                    t,
                    shares,
                    forward,
                    reserveIn,
                    reserveOut,
                    amountIn,
                  );
                  assert.deepEqual(own, offer);
                  for (const amountOut of [0n, 1n, reserveOut, MAX, MAX + 1n]) {
                    const allowed = tradeAllowed(
                      t,
                      shares,
                      forward,
                      reserveIn,
                      reserveOut,
                      amountIn,
                      amountOut,
                    );
                    assert.equal(offers(offer, amountOut), allowed);
                    assert.equal(pureCircuits.offers(offer, amountOut), allowed);
                    checked++;
                  }
                }
              }
            }
          }
        }
      }
    }
    const bits = `${widest.due.toString(2).length} and ${widest.per.toString(2).length} bits`;
    assert.ok(widest.due < 1n << 207n && widest.per < 1n << 144n, bits);
    // Close to them: the widths aren't loose by more than a few bits.
    assert.ok(widest.due >= 1n << WIDEST_DUE && widest.per >= 1n << WIDEST_PER, bits);
    assert.equal(checked, 3 * 2 * 2 * 2 * 3 * 3 * 3 * 5);
  });

  it("works out exactly one outcome for a deposit, by the bounds the contract checks", () => {
    const rng = new Rng(11);
    for (let i = 0; i < 2_000; i++) {
      const s = rng.big(LOCKED + 1n, rng.pick([1n << 20n, MAX]));
      const zero = rng.int(4);
      const held: Reserves = { a: zero === 0 ? 0n : rng.big(1n, rng.pick([1n << 20n, MAX])), b: zero === 1 ? 0n : rng.big(1n, rng.pick([1n << 20n, MAX])), shares: s };
      const d = depositOf(rng.big(1n, rng.pick([1n << 20n, MAX])), rng.big(1n, rng.pick([1n << 20n, MAX])), { leastShares: rng.big(1n, rng.pick([1n << 10n, MAX])) });
      const m = sharesCovered(held, d);
      const covers = (k: bigint) => k * held.a <= d.amountA * s && k * held.b <= d.amountB * s;
      assert.ok(covers(m) && !covers(m + 1n));
      assert.ok(m < 1n << 128n);
      const out = settleDeposit(held, d);
      if (out.mints) {
        assert.ok(m >= d.leastShares && s + m <= MAX && held.a + out.takeA <= MAX && held.b + out.takeB <= MAX);
        // Rounded up, and never more than was paid.
        assert.ok(m * held.a <= out.takeA * s && out.takeA * s < m * held.a + s);
        assert.ok(m * held.b <= out.takeB * s && out.takeB * s < m * held.b + s);
        assert.equal(out.refundA + out.takeA, d.amountA);
        assert.equal(out.refundB + out.takeB, d.amountB);
        assert.ok(out.takeA + out.takeB > 0n);
        assert.ok(noLower(shareValue(TERMS, out.held), shareValue(TERMS, held)));
      } else {
        assert.deepEqual([out.refundA, out.refundB, out.held], [d.amountA, d.amountB, held]);
      }
    }
  });
});

describe("createPool", () => {
  it("has the wrapper unshield both coins, records the pool, and mints all but the locked shares", async () => {
    const { state, result, effects, calls } = await create(EMPTY, TERMS, M, 2n * M, liquidityOf(RANGE, M, 2n * M));
    const s = liquidityOf(RANGE, M, 2n * M);
    assert.deepEqual(names(calls), ["pools.unshield", "pools.unshield", "dex.createPool"]);
    assert.deepEqual(new Map(effects.unshieldedInputs), new Map([[unshielded(NIGHT), M], [unshielded(OTHER_TOKEN), 2n * M]]));
    assert.deepEqual(terms(state, ID), TERMS);
    assert.deepEqual(ledger(state).markets.lookup(ID), { reserveA: M, reserveB: 2n * M, shares: s, next: 0n });
    assert.deepEqual([waiting(state, ID), resting(state)], [[], []]);
    // The exchange's own coin, of the pool's own colour, under the caller's nonce.
    assert.deepEqual(result, { nonce: NONCE, color: new Uint8Array(Buffer.from(shareColour(ID), "hex")), value: s - LOCKED });
    assert.deepEqual(sharesMinted(calls), [{ domain: hex(ID), value: s - LOCKED }]);
    assert.deepEqual(effects.claimedShieldedSpends, [shareCommitment(ID, s - LOCKED, NONCE, KEY)]);
    assert.ok(holds(state, TERMS));
  });

  it("is for anyone, once for each set of terms, which may differ in any way", async () => {
    const state = await created();
    await assert.rejects(create(state, TERMS, M, M), /shielded-dex: pool exists/);
    await assert.rejects(create(state, TERMS, 2n * M, M), /shielded-dex: pool exists/);
    // The tokens the other way round are another pool, with another colour of shares.
    const swapped = termsOf(OTHER_TOKEN, NIGHT, RANGE);
    const { state: both, result } = await create(state, swapped, M, M);
    assert.equal(hex(result.color), shareColour(poolId(swapped)));
    assert.notEqual(shareColour(poolId(swapped)), shareColour(ID));
    assert.equal(ledger(both).pools.size(), 2n);
    await create(both, { ...TERMS, leastShares: 50n }, M, M);
  });

  it("takes exactly the range's shares, more than the locked ones, and refuses a unit more or less", async () => {
    await assert.rejects(create(EMPTY, TERMS, M, M, SHARES + 1n), /shielded-dex: not the range's shares/);
    await assert.rejects(create(EMPTY, TERMS, M, M, SHARES - 1n), /shielded-dex: not the range's shares/);
    // 290 of each holds at 990 shares, and 300 at 1,024.
    assert.deepEqual([liquidityOf(RANGE, 290n, 290n), liquidityOf(RANGE, 300n, 300n)], [990n, 1_024n]);
    await assert.rejects(create(EMPTY, TERMS, 290n, 290n), /shielded-dex: too few shares/);
    const { result } = await create(EMPTY, TERMS, 300n, 300n);
    assert.equal(result.value, 24n);
    // Amounts whose shares would pass 2^64 - 1 can't be stated.
    assert.ok(liquidityOf(RANGE, MAX, MAX) > MAX);
    await assert.rejects(create(EMPTY, TERMS, MAX, MAX, MAX), /shielded-dex: not the range's shares/);
  });

  it("refuses terms it can't trade on, zero amounts, coins off the amounts, and recipients nobody spends from", async () => {
    await assert.rejects(create(EMPTY, { ...TERMS, tokenB: NIGHT }, M, M), /shielded-dex: same token/);
    await assert.rejects(create(EMPTY, { ...TERMS, feeBps: 10_000n }, M, M), /shielded-dex: fee takes the whole trade/);
    await assert.rejects(create(EMPTY, { ...TERMS, sqrtLow: 0n }, M, M, SHARES), /shielded-dex: no such range/);
    await assert.rejects(create(EMPTY, { ...TERMS, sqrtLow: RANGE.sqrtHigh }, M, M, SHARES), /shielded-dex: no such range/);
    await assert.rejects(create(EMPTY, TERMS, 0n, M), /shielded-dex: zero amount/);
    await assert.rejects(create(EMPTY, TERMS, M, 0n), /shielded-dex: zero amount/);
    const run = (coinA: bigint, coinB: bigint) => call(EMPTY, "createPool", TERMS, M, M, SHARES, wrapped(NIGHT, coinA), wrapped(OTHER_TOKEN, coinB), NONCE, to);
    await assert.rejects(run(M - 1n, M), /shielded-dex: coin isn't the stated amount/);
    await assert.rejects(run(M, M + 1n), /shielded-dex: coin isn't the stated amount/);
    await assert.rejects(call(EMPTY, "createPool", TERMS, M, M, SHARES, wrapped(OTHER_TOKEN, M), wrapped(OTHER_TOKEN, M), NONCE, to), /shielded-pools: wrong token/);
    await assert.rejects(create(EMPTY, TERMS, M, M, SHARES, shieldTo.user(ZERO_KEY)), /shielded-dex: zero recipient/);
    await assert.rejects(create(EMPTY, TERMS, M, M, SHARES, shieldTo.contract(DEX)), /shielded-dex: recipient is this contract/);
    // Junk in the inactive side doesn't get past the checks.
    await assert.rejects(create(EMPTY, TERMS, M, M, SHARES, shieldTo.user(ZERO_KEY, bytes(0x55))), /shielded-dex: zero recipient/);
    const { calls } = await create(EMPTY, TERMS, M, M, SHARES, shieldTo.contract("11".repeat(32)));
    assert.equal(sharesMinted(calls)[0]!.value, SHARES - LOCKED);
  });
});

describe("createPool, at the edges", () => {
  it("claims each coin's release to this contract, and takes the tokens either way round", async () => {
    const { calls } = await create(EMPTY, TERMS, M, 2n * M, liquidityOf(RANGE, M, 2n * M));
    assert.deepEqual(
      [...calls[0]!.effects.claimedUnshieldedSpends],
      [[[unshielded(NIGHT), contract(DEX)], M]],
    );
    assert.deepEqual(
      [...calls[1]!.effects.claimedUnshieldedSpends],
      [[[unshielded(OTHER_TOKEN), contract(DEX)], 2n * M]],
    );
    // It holds no coin: the only one it makes is the share coin it mints.
    const own = calls.at(-1)!.effects;
    assert.deepEqual(
      [own.claimedShieldedReceives.length, own.shieldedMints.size, own.unshieldedOutputs.size],
      [0, 1, 0],
    );
    // OTHER_TOKEN as tokenA, NIGHT as tokenB: the range is in NIGHT per OTHER_TOKEN.
    const t = termsOf(OTHER_TOKEN, NIGHT, RANGE);
    const { state, effects } = await create(EMPTY, t, 3_000n, 2_100n);
    const byToken = (pairs: Iterable<[unknown, bigint]>) => [...pairs].toSorted(
      ([x], [y]) => rawOf(x).localeCompare(rawOf(y)),
    );
    assert.deepEqual(
      byToken(effects.unshieldedInputs),
      [[unshielded(NIGHT), 2_100n], [unshielded(OTHER_TOKEN), 3_000n]],
    );
    assert.deepEqual(
      held(state, poolId(t)),
      { a: 3_000n, b: 2_100n, shares: liquidityOf(RANGE, 3_000n, 2_100n) },
    );
  });

  it("records the least order of each token and the least shares, up to the creator's", async () => {
    for (const [leastA, leastB, leastShares] of [
      [0n, 0n, 0n],
      [1n, MAX, SHARES - LOCKED],
      [MAX, 7n, 1n],
    ] as const) {
      const t = termsOf(NIGHT, OTHER_TOKEN, RANGE, { leastA, leastB, leastShares });
      const { state } = await create(EMPTY, t, M, M);
      const stored = terms(state, poolId(t));
      assert.deepEqual(
        [stored.leastA, stored.leastB, stored.leastShares],
        [leastA, leastB, leastShares],
      );
    }
    // One more, and the creator couldn't withdraw.
    const t = { ...TERMS, leastShares: SHARES - LOCKED + 1n };
    await assert.rejects(create(EMPTY, t, M, M), /shielded-dex: too few shares/);
  });

  it("takes exactly the range's shares at any amounts that fit, and refuses a unit more or less", async () => {
    const cases = [
      [M, M],
      [M, 1n],
      [3_000n, 1_000_000_000n],
      [MAX / 4n, MAX / 4n],
      [300n, 300n],
    ] as const;
    for (const [a, b] of cases) {
      const s = liquidityOf(RANGE, a, b);
      assert.ok(s > LOCKED && s <= MAX, `${a}, ${b}`);
      await assert.rejects(
        create(EMPTY, TERMS, a, b, s + 1n),
        /shielded-dex: not the range's shares/,
      );
      await assert.rejects(
        create(EMPTY, TERMS, a, b, s - 1n),
        /shielded-dex: not the range's shares/,
      );
      const { state, result } = await create(EMPTY, TERMS, a, b, s);
      assert.deepEqual([held(state, ID), result.value], [{ a, b, shares: s }, s - LOCKED]);
    }
  });

  it("refuses a range upside down, and takes one step, and the highest fee", async () => {
    const upsideDown = { ...TERMS, sqrtLow: RANGE.sqrtHigh, sqrtHigh: RANGE.sqrtLow };
    await assert.rejects(create(EMPTY, upsideDown, M, M, SHARES), /shielded-dex: no such range/);
    await create(EMPTY, termsOf(NIGHT, OTHER_TOKEN, NARROW), M, M);
    await create(EMPTY, termsOf(NIGHT, OTHER_TOKEN, RANGE, { feeBps: 9_999n }), M, M);
    // Junk on the inactive side of a contract recipient doesn't get past the check either.
    const junk = shieldTo.contract(DEX, bytes(0x55));
    await assert.rejects(
      create(EMPTY, TERMS, M, M, SHARES, junk),
      /shielded-dex: recipient is this contract/,
    );
  });
});

describe("lifetime", () => {
  it("takes and settles orders, deposits and withdrawals at any block time: a pool never expires", async () => {
    const state = await created();
    for (const time of [0n, NOW, (1n << 53n) - 1n]) {
      const order = orderOf(true, 10_000n);
      const d = depositOf(5_000n, 5_000n);
      const w = withdrawalOf(5_000n);
      let next = (await place(state, ID, TERMS, order, time)).state;
      next = (await deposit(next, ID, TERMS, d, time)).state;
      next = (await withdraw(next, ID, w, time)).state;
      let reserves = held(state, ID);
      const [slot] = settleAll(TERMS, reserves, [order]).slots as [Slot];
      next = (await settle(next, ID, [slot], 8n, time)).state;
      reserves = settleAll(TERMS, reserves, [order]).held;
      next = (await settleDepositOf(next, ID, d, {}, 8n, time)).state;
      reserves = settleDeposit(reserves, d).held;
      next = (await settleWithdrawalOf(next, ID, w, {}, 8n, time)).state;
      assert.deepEqual(held(next, ID), settleWithdrawal(reserves, w).held);
    }
  });
});

describe("addLiquidity", () => {
  it("has the wrapper unshield both coins, and queues the deposit without touching the market", async () => {
    const state = await created();
    const d = depositOf(5_000n, 7_000n);
    const { state: after, effects, calls } = await deposit(state, ID, TERMS, d);
    assert.deepEqual(names(calls), ["pools.unshield", "pools.unshield", "dex.addLiquidity"]);
    assert.deepEqual(new Map(effects.unshieldedInputs), new Map([[unshielded(NIGHT), 5_000n], [unshielded(OTHER_TOKEN), 7_000n]]));
    assert.equal(effects.unshieldedOutputs.size + effects.shieldedMints.size + effects.claimedShieldedReceives.length, 0);
    assert.deepEqual(ledger(after).markets.lookup(ID), ledger(state).markets.lookup(ID));
    assert.deepEqual(waiting(after, ID), [depositId(d)]);
    // It takes its number behind an order.
    const order = orderOf(true, 10n);
    const two = await queued(state, TERMS, [placed(order), { deposit: d }]);
    assert.equal(ledger(two).queues.lookup(ID).lookup(depositId(d)), 1n);
  });

  it("publishes the whole deposit in its transcript, and stores only its id", async () => {
    const state = await created();
    const d = depositOf(0x1234n, 0x5678n, { tipA: 0x12n, tipB: 0x34n, leastShares: 0xabn, to: { bytes: bytes(0x44) }, salt: 0xdeadbeefn });
    const { state: after, transcript } = await deposit(state, ID, TERMS, d);
    const fields = [atom(d.amountA), atom(d.amountB), atom(d.tipA), atom(d.tipB), atom(d.leastShares), atom(d.to.bytes), atom(d.salt)];
    assert.ok(pushed(transcript.program).some((cell) => cell.join() === fields.join()), "the deposit isn't in the transcript");
    assert.deepEqual(published(after), { orders: 0, nonces: 0, rests: 0, deposits: 0, withdrawals: 0 });
  });

  it("refuses zero amounts, the zero key, too few shares, a missing pool, coins off the amounts and a copy", async () => {
    const t = termsOf(NIGHT, OTHER_TOKEN, RANGE, { leastShares: 500n });
    const state = await created(t);
    const id = poolId(t);
    for (const more of [{ amountA: 0n }, { amountB: 0n }, { leastShares: 0n }]) {
      await assert.rejects(deposit(await created(), ID, TERMS, depositOf(5n, 5n, more)), /shielded-dex: zero amount/);
    }
    await assert.rejects(deposit(state, id, t, depositOf(5n, 5n, { leastShares: 499n })), /shielded-dex: deposit too small/);
    await deposit(state, id, t, depositOf(5n, 5n, { leastShares: 500n }));
    await assert.rejects(deposit(state, id, t, depositOf(5n, 5n, { leastShares: 500n, to: ZERO_KEY })), /shielded-dex: zero recipient/);
    await assert.rejects(deposit(state, ID, TERMS, depositOf(5n, 5n)), /shielded-dex: no pool/);
    const d = depositOf(5_000n, 5_000n, { leastShares: 500n });
    const run = (a: bigint, b: bigint) => call(state, "addLiquidity", id, d, wrapped(NIGHT, a), wrapped(OTHER_TOKEN, b));
    await assert.rejects(run(4_999n, 5_000n), /shielded-dex: coin isn't the stated amount/);
    await assert.rejects(run(5_000n, 5_001n), /shielded-dex: coin isn't the stated amount/);
    await assert.rejects(call(state, "addLiquidity", id, d, wrapped(OTHER_TOKEN, 5_000n), wrapped(OTHER_TOKEN, 5_000n)), /shielded-pools: wrong token/);
    const once = (await deposit(state, id, t, d)).state;
    await assert.rejects(deposit(once, id, t, d), /shielded-dex: deposit already queued/);
    // Another salt is another deposit.
    await deposit(once, id, t, { ...d, salt: d.salt + 1n });
  });
});

describe("the least deposit", () => {
  it("pays in the least of one token or the other, at any leastShares", async () => {
    const least = { leastA: 100n, leastB: 200n, leastShares: 50n };
    const t = termsOf(NIGHT, OTHER_TOKEN, RANGE, least);
    const state = await created(t);
    const queue = (a: bigint, b: bigint) =>
      deposit(state, poolId(t), t, depositOf(a, b, { leastShares: 50n }));
    await queue(100n, 1n);
    await queue(1n, 200n);
    for (const [a, b] of [[1n, 1n], [99n, 199n]] as const) {
      await assert.rejects(queue(a, b), /shielded-dex: deposit too small/);
    }
  });
});

describe("removeLiquidity", () => {
  it("takes in a share coin of exactly its shares, and queues the withdrawal without touching the market", async () => {
    const state = await created();
    const w = withdrawalOf(10_000n);
    const { state: after, effects, calls } = await withdraw(state, ID, w);
    assert.deepEqual(names(calls), ["dex.removeLiquidity"]);
    // Received, and so burned: nothing pays it out again.
    assert.equal(effects.claimedShieldedReceives.length, 1);
    assert.equal(effects.claimedShieldedSpends.length + effects.unshieldedInputs.size + effects.unshieldedOutputs.size, 0);
    assert.deepEqual(ledger(after).markets.lookup(ID), ledger(state).markets.lookup(ID));
    assert.deepEqual(waiting(after, ID), [withdrawalId(w)]);
    const { transcript } = await withdraw(state, ID, { ...w, tipA: 3n, salt: 0xbeefn });
    const fields = [atom(w.shares), atom(3n), atom(w.tipB), atom(w.to.bytes), atom(0xbeefn)];
    assert.ok(pushed(transcript.program).some((cell) => cell.join() === fields.join()), "the withdrawal isn't in the transcript");
    assert.deepEqual(published(after), { orders: 0, nonces: 0, rests: 0, deposits: 0, withdrawals: 0 });
  });

  it("refuses another pool's shares, a wrapped coin, a coin off the amount, too few shares, the zero key and a copy", async () => {
    const t = termsOf(NIGHT, OTHER_TOKEN, RANGE, { leastShares: 500n });
    const id = poolId(t);
    const state = await created(t, M, M, await created());
    const w = withdrawalOf(1_000n);
    await assert.rejects(call(state, "removeLiquidity", id, w, shareCoin(ID, 1_000n)), /shielded-dex: not the pool's shares/);
    await assert.rejects(call(state, "removeLiquidity", id, w, wrapped(NIGHT, 1_000n)), /shielded-dex: not the pool's shares/);
    await assert.rejects(call(state, "removeLiquidity", id, w, shareCoin(id, 999n)), /shielded-dex: coin isn't the stated amount/);
    await assert.rejects(call(state, "removeLiquidity", id, w, shareCoin(id, 1_001n)), /shielded-dex: coin isn't the stated amount/);
    await assert.rejects(withdraw(state, id, withdrawalOf(499n)), /shielded-dex: withdrawal too small/);
    await withdraw(state, id, withdrawalOf(500n));
    await assert.rejects(withdraw(state, ID, withdrawalOf(0n)), /shielded-dex: zero amount/);
    await assert.rejects(withdraw(state, id, withdrawalOf(500n, { to: ZERO_KEY })), /shielded-dex: zero recipient/);
    await assert.rejects(withdraw(state, poolId({ ...t, feeBps: 1n }), w), /shielded-dex: no pool/);
    const once = (await withdraw(state, id, w)).state;
    await assert.rejects(withdraw(once, id, w), /shielded-dex: withdrawal already queued/);
  });
});

describe("settleDeposit", () => {
  // At equal reserves, 10,000 of each covers 34,141 shares, which take 10,000 of each, rounded up.
  it("mints the shares both amounts cover and takes exactly what they need, rounded up", async () => {
    const d = depositOf(10_000n, 10_000n);
    const state = await queued(await created(), TERMS, [{ deposit: d }]);
    const due = settleDeposit(held(state, ID), d);
    assert.deepEqual([due.shares, due.takeA, due.takeB, due.refundA, due.refundB], [34_141n, 10_000n, 10_000n, 0n, 0n]);
    const before = valueOf(state, TERMS);
    const { state: after, effects, calls, transcript } = await settleDepositOf(state, ID, d, {}, 77n);
    // No refund is due, so the mint is all it pays.
    assert.deepEqual(names(calls), ["dex.settleDeposit"]);
    assert.deepEqual(sharesMinted(calls), [{ domain: hex(ID), value: 34_141n }]);
    assert.deepEqual(effects.claimedShieldedSpends, [shareCommitment(ID, 34_141n, entryNonce(77n, depositId(d), 0n), KEY)]);
    assert.equal(effects.unshieldedInputs.size + effects.unshieldedOutputs.size, 0);
    assert.deepEqual(ledger(after).markets.lookup(ID), { reserveA: M + 10_000n, reserveB: M + 10_000n, shares: SHARES + 34_141n, next: 1n });
    assert.deepEqual(waiting(after, ID), []);
    assert.ok(holds(after, TERMS) && noLower(valueOf(after, TERMS), before));
    assert.ok(pushed(transcript.program).some((cell) => cell.join() === atom(77n)));
  });

  for (const side of ["A", "B"] as const) {
    it(`refunds what the shares don't need of token${side}, through the wrapper, under its own nonce`, async () => {
      const d = side === "A" ? depositOf(25_000n, 10_000n) : depositOf(10_000n, 25_000n);
      const [extra, token] = side === "A" ? [NIGHT, NIGHT] : [OTHER_TOKEN, OTHER_TOKEN];
      const state = await queued(await created(), TERMS, [{ deposit: d }]);
      const due = settleDeposit(held(state, ID), d);
      assert.ok(due.mints);
      const refund = side === "A" ? due.refundA : due.refundB;
      assert.deepEqual([due.shares, refund, side === "A" ? due.refundB : due.refundA], [34_141n, 15_000n, 0n]);
      const { state: after, calls } = await settleDepositOf(state, ID, d, {}, 5n);
      assert.deepEqual(names(calls), ["pools.shield", "dex.settleDeposit"]);
      const nonce = entryNonce(5n, depositId(d), 0n, side === "A" ? 1 : 2);
      assert.deepEqual(paidThroughWrapper(calls), [shieldWith(KEY, token, 15_000n, nonce)]);
      assert.equal(minted(calls)[0]!.commitment, wrappedCommitment(KEY, extra, 15_000n, nonce));
      assert.deepEqual(held(after, ID), due.held);
    });
  }

  it("pays a mint and two refunds under three different nonces, which the settler's nonce changes", async () => {
    // The side that bounds the shares is refunded only what rounding leaves, which is nothing
    // unless its reserve outnumbers the shares, as it can on a wide range.
    const t = termsOf(NIGHT, OTHER_TOKEN, WIDE);
    const id = poolId(t);
    const state0 = await created(t, 100n * M, M);
    assert.ok(held(state0, id).shares < 100n * M);
    let amountA = 1_000_000n;
    while (settleDeposit(held(state0, id), depositOf(amountA, 50_000n)).refundA === 0n) amountA++;
    const d = depositOf(amountA, 50_000n);
    const state = await queued(state0, t, [{ deposit: d }]);
    const due = settleDeposit(held(state, id), d);
    assert.ok(due.mints && due.refundA > 0n && due.refundB > 0n);
    const { effects, calls } = await settleDepositOf(state, id, d, {}, 6n);
    const nonces = [0, 1, 2].map((i) => entryNonce(6n, depositId(d), 0n, i));
    assert.equal(new Set(nonces.map(hex)).size, 3);
    assert.deepEqual(paidThroughWrapper(calls), [shieldWith(KEY, NIGHT, due.refundA, nonces[1]!), shieldWith(KEY, OTHER_TOKEN, due.refundB, nonces[2]!)]);
    assert.ok(effects.claimedShieldedSpends.includes(shareCommitment(id, due.shares, nonces[0]!, KEY)));
    const other = await settleDepositOf(state, id, d, {}, 7n);
    assert.notDeepEqual(paidThroughWrapper(other.calls).map((s) => s.nonce), paidThroughWrapper(calls).map((s) => s.nonce));
  });

  it("refunds both amounts in full when the shares are under the deposit's leastShares", async () => {
    const probe = depositOf(10_000n, 10_000n);
    const d = { ...probe, leastShares: settleDeposit({ a: M, b: M, shares: SHARES }, probe).shares + 1n };
    const state = await queued(await created(), TERMS, [{ deposit: d }]);
    const due = settleDeposit(held(state, ID), d);
    assert.deepEqual([due.mints, due.shares], [false, 34_141n]);
    // The settler can't mint them anyway.
    const { state: after, calls } = await settleDepositOf(state, ID, d, { takeA: 10_000n, takeB: 10_000n }, 3n);
    assert.deepEqual(sharesMinted(calls), []);
    assert.deepEqual(paidThroughWrapper(calls), [
      shieldWith(KEY, NIGHT, 10_000n, entryNonce(3n, depositId(d), 0n, 1)),
      shieldWith(KEY, OTHER_TOKEN, 10_000n, entryNonce(3n, depositId(d), 0n, 2)),
    ]);
    assert.deepEqual(ledger(after).markets.lookup(ID), { reserveA: M, reserveB: M, shares: SHARES, next: 1n });
  });

  it("refunds a deposit whose shares would pass 2^64 - 1, and one whose tokens would take a reserve past it", async () => {
    // Shares: on one step, 10^14 of each holds at about 1.6 * 10^19 shares, and a fifth as much
    // again would pass 2^64 - 1.
    const narrow = termsOf(NIGHT, OTHER_TOKEN, NARROW);
    const big = 10n ** 14n;
    const d = depositOf(big / 5n, big / 5n);
    let state = await queued(await created(narrow, big, big), narrow, [{ deposit: d }]);
    let due = settleDeposit(held(state, poolId(narrow)), d);
    assert.ok(!due.mints && due.shares <= MAX && held(state, poolId(narrow)).shares + due.shares > MAX);
    let { calls } = await settleDepositOf(state, poolId(narrow), d);
    assert.deepEqual([sharesMinted(calls), minted(calls).map((c) => c.value)], [[], [big / 5n, big / 5n]]);
    // A deposit half that size fits.
    const half = depositOf(big / 10n, big / 10n);
    state = await queued(await created(narrow, big, big), narrow, [{ deposit: half }]);
    ({ calls } = await settleDepositOf(state, poolId(narrow), half));
    assert.equal(sharesMinted(calls).length, 1);

    // Reserves: a wide range near 2^64 - 1 of tokenA, where one share takes millions of it.
    const wide = termsOf(NIGHT, OTHER_TOKEN, WIDE);
    const full = depositOf(10_000_000n, 10_000_000n);
    state = await queued(await created(wide, MAX - 10n, M), wide, [{ deposit: full }]);
    due = settleDeposit(held(state, poolId(wide)), full);
    assert.ok(!due.mints && due.shares >= 1n);
    // What the shares would take is still checked, so the settler states it.
    await assert.rejects(settleDepositOf(state, poolId(wide), full, { takeA: 10n }), /shielded-dex: not what the shares need/);
    ({ calls } = await settleDepositOf(state, poolId(wide), full));
    assert.deepEqual([sharesMinted(calls), minted(calls).map((c) => c.value)], [[], [10_000_000n, 10_000_000n]]);
  });

  it("refuses shares a unit more or less than both amounts cover, and takes a unit off either way", async () => {
    const state0 = (await trade(await created(), ID, TERMS, orderOf(false, 77_777n))).state;
    const d = depositOf(30_001n, 40_003n);
    const state = await queued(state0, TERMS, [{ deposit: d }]);
    const due = settleDeposit(held(state, ID), d);
    assert.ok(due.mints);
    await assert.rejects(settleDepositOf(state, ID, d, { shares: due.shares + 1n }), /shielded-dex: too many shares/);
    await assert.rejects(settleDepositOf(state, ID, d, { shares: due.shares - 1n }), /shielded-dex: too few shares/);
    for (const more of [{ takeA: due.takeA + 1n }, { takeA: due.takeA - 1n }, { takeB: due.takeB + 1n }, { takeB: due.takeB - 1n }]) {
      await assert.rejects(settleDepositOf(state, ID, d, more), /shielded-dex: not what the shares need/, JSON.stringify(more, (_, v) => `${v}`));
    }
    // And on a refunded deposit, its shares are still checked.
    const refunded = { ...d, salt: d.salt + 100n, leastShares: due.shares + 1n };
    const other = await queued(state0, TERMS, [{ deposit: refunded }]);
    await assert.rejects(settleDepositOf(other, ID, refunded, { shares: due.shares + 1n }), /shielded-dex: too many shares/);
    await assert.rejects(settleDepositOf(other, ID, refunded, { shares: due.shares - 1n }), /shielded-dex: too few shares/);
    await settleDepositOf(other, ID, refunded);
    await settleDepositOf(state, ID, d);
  });

  it("refuses a deposit out of turn, with any field changed, or settled as another kind", async () => {
    const order = orderOf(true, 1_000n);
    const d = depositOf(5_000n, 5_000n);
    const w = withdrawalOf(5_000n);
    const state = await queued(await created(), TERMS, [placed(order), { deposit: d }, { withdrawal: w }]);
    await assert.rejects(settleDepositOf(state, ID, d), /shielded-dex: not the next entry/);
    await assert.rejects(settleWithdrawalOf(state, ID, w), /shielded-dex: not the next entry/);
    const [slot] = settleAll(TERMS, held(state, ID), [order]).slots as [Slot];
    const next = (await settle(state, ID, [slot])).state;
    // An order slot can't settle the deposit, and the deposit's settlement takes nothing else.
    await assert.rejects(settle(next, ID, settleAll(TERMS, held(next, ID), [{ ...order, amountIn: 5_000n }]).slots), NOT_QUEUED);
    await assert.rejects(settleWithdrawalOf(next, ID, { shares: d.amountA, tipA: d.tipA, tipB: d.tipB, to: d.to, salt: d.salt }), NOT_QUEUED);
    for (const change of [{ amountA: 5_001n }, { amountB: 4_999n }, { tipA: 1n }, { tipB: 1n }, { leastShares: 2n }, { to: { bytes: bytes(0x33) } }, { salt: d.salt + 1n }]) {
      await assert.rejects(settleDepositOf(next, ID, { ...d, ...change }), NOT_QUEUED);
    }
    await assert.rejects(call(next, "settleDeposit", poolId({ ...TERMS, feeBps: 1n }), d, 1n, 1n, 1n, 8n, TIPS_TO), /shielded-dex: no pool/);
    const done = (await settleDepositOf(next, ID, d)).state;
    await assert.rejects(settleDepositOf(done, ID, d), NOT_QUEUED);
    await assert.rejects(settleDepositOf(done, ID, { amountA: w.shares, amountB: 0n, tipA: 0n, tipB: 0n, leastShares: 0n, to: w.to, salt: w.salt }), NOT_QUEUED);
    await settleWithdrawalOf(done, ID, w);
  });
});

describe("settleWithdrawal", () => {
  it("pays exactly its part of each reserve, rounded down, under two nonces, and lowers the shares", async () => {
    const state0 = (await trade(await created(), ID, TERMS, orderOf(true, 333_333n))).state;
    const w = withdrawalOf(123_457n);
    const state = await queued(state0, TERMS, [{ withdrawal: w }]);
    const before = held(state, ID);
    const due = settleWithdrawal(before, w);
    assert.ok(due.outA * before.shares < w.shares * before.a && due.outB * before.shares < w.shares * before.b, "both round");
    const { state: after, calls, effects } = await settleWithdrawalOf(state, ID, w, {}, 9n);
    assert.deepEqual(names(calls), ["pools.shield", "pools.shield", "dex.settleWithdrawal"]);
    const nonces = [0, 1].map((i) => entryNonce(9n, withdrawalId(w), 1n, i));
    assert.deepEqual(paidThroughWrapper(calls), [shieldWith(KEY, NIGHT, due.outA, nonces[0]!), shieldWith(KEY, OTHER_TOKEN, due.outB, nonces[1]!)]);
    assert.equal(effects.shieldedMints.size + effects.claimedShieldedReceives.length, 0);
    assert.deepEqual(ledger(after).markets.lookup(ID), { reserveA: before.a - due.outA, reserveB: before.b - due.outB, shares: before.shares - w.shares, next: 2n });
    assert.ok(holds(after, TERMS) && noLower(valueOf(after, TERMS), valueOf(state, TERMS)));
  });

  it("refuses either amount a unit more or less, and an entry out of turn", async () => {
    const w = withdrawalOf(123_457n);
    const state = await queued((await trade(await created(), ID, TERMS, orderOf(true, 333_333n))).state, TERMS, [{ withdrawal: w }]);
    const due = settleWithdrawal(held(state, ID), w);
    for (const more of [{ outA: due.outA + 1n }, { outA: due.outA - 1n }, { outB: due.outB + 1n }, { outB: due.outB - 1n }]) {
      await assert.rejects(settleWithdrawalOf(state, ID, w, more), /shielded-dex: not the withdrawal's part/);
    }
    await assert.rejects(settleWithdrawalOf(state, ID, { ...w, shares: w.shares + 1n }), NOT_QUEUED);
    const second = withdrawalOf(1_000n);
    const two = await queued(state, TERMS, [{ withdrawal: second }]);
    await assert.rejects(settleWithdrawalOf(two, ID, second), /shielded-dex: not the next entry/);
  });

  it("lets every share but the locked ones leave, and pays nothing for a part that rounds to 0", async () => {
    const t = termsOf(NIGHT, OTHER_TOKEN, RANGE, { leastShares: 1n });
    const all = withdrawalOf(SHARES - LOCKED);
    const { state } = await settleWithdrawalOf(await queued(await created(t), t, [{ withdrawal: all }]), ID, all);
    const left = held(state, ID);
    assert.equal(left.shares, LOCKED);
    assert.ok(left.a > 0n && left.b > 0n && holds(state, t));
    // A deposit still prices against what's left.
    const d = depositOf(1_000n, 1_000n);
    const { state: refilled, calls } = await settleDepositOf(await queued(state, t, [{ deposit: d }]), ID, d);
    assert.equal(sharesMinted(calls)[0]!.value, settleDeposit(left, d).shares);
    const tiny = withdrawalOf(1n);
    const due = settleWithdrawal(held(refilled, ID), tiny);
    assert.deepEqual([due.outA, due.outB], [0n, 0n]);
    const { state: after, calls: paid } = await settleWithdrawalOf(await queued(refilled, t, [{ withdrawal: tiny }]), ID, tiny);
    assert.deepEqual(names(paid), ["dex.settleWithdrawal"]);
    assert.equal(held(after, ID).shares, held(refilled, ID).shares - 1n);
  });
});

describe("one reserve at 0", () => {
  it("still trades, takes deposits of the other token alone, and pays withdrawals in it", async () => {
    const narrow = termsOf(NIGHT, OTHER_TOKEN, NARROW);
    const id = poolId(narrow);
    const big = 10n ** 12n;
    // Selling far more tokenA than the pool holds of tokenB takes all of it.
    const drain = orderOf(true, 3n * big, { leastOut: big });
    let state = (await trade(await created(narrow, big, big), id, narrow, drain)).state;
    assert.equal(held(state, id).b, 0n);
    assert.ok(holds(state, narrow));

    // A deposit mints against tokenA alone, and refunds all of its tokenB.
    const d = depositOf(1_000_000_000n, 5n);
    state = await queued(state, narrow, [{ deposit: d }]);
    const due = settleDeposit(held(state, id), d);
    assert.ok(due.mints && due.takeB === 0n && due.refundB === 5n);
    await assert.rejects(settleDepositOf(state, id, d, { takeB: 1n }), /shielded-dex: not what the shares need/);
    const before = valueOf(state, narrow);
    let calls;
    ({ state, calls } = await settleDepositOf(state, id, d, {}, 4n));
    assert.deepEqual(sharesMinted(calls).map((m) => m.value), [due.shares]);
    assert.deepEqual(minted(calls).map((m) => [m.token, m.value]), [[hex(OTHER_TOKEN), 5n], ...(due.refundA > 0n ? [[hex(NIGHT), due.refundA]] : [])].sort());
    assert.ok(noLower(valueOf(state, narrow), before) && holds(state, narrow));

    // Its bound on tokenA alone can pass 64 bits, which the settler states, and it's refunded.
    const huge = depositOf(10n ** 15n, 1n);
    state = await queued(state, narrow, [{ deposit: huge }]);
    const over = settleDeposit(held(state, id), huge);
    assert.ok(over.shares > MAX && !over.mints);
    await assert.rejects(settleDepositOf(state, id, huge, { shares: over.shares + 1n }), /shielded-dex: too many shares/);
    await assert.rejects(settleDepositOf(state, id, huge, { shares: MAX }), /shielded-dex: too few shares/);
    ({ state, calls } = await settleDepositOf(state, id, huge));
    assert.deepEqual(minted(calls).map((m) => m.value), [10n ** 15n, 1n]);

    // A withdrawal pays its tokenA, and no coin of tokenB.
    const w = withdrawalOf(due.shares);
    ({ state, calls } = await settleWithdrawalOf(await queued(state, narrow, [{ withdrawal: w }]), id, w));
    assert.deepEqual(minted(calls).map((m) => m.token), [hex(NIGHT)]);
    // And it trades back.
    const { amountOut } = await trade(state, id, narrow, orderOf(false, 1_000_000n));
    assert.ok(amountOut > 0n);
  });
});

describe("one queue", () => {
  it("settles trades, deposits and withdrawals in landing order, each at what the last one left", async () => {
    const entries: Queued[] = [
      placed(orderOf(true, 40_000n)),
      { deposit: depositOf(20_000n, 30_000n) },
      placed(orderOf(false, 25_000n)),
      placed(orderOf(true, 10_000n, { waits: false, leastOut: MAX })),
      { withdrawal: withdrawalOf(50_000n) },
      placed(orderOf(false, 60_000n)),
      { deposit: depositOf(1_000n, 1_000n) },
    ];
    let state = await queued(await created(), TERMS, entries);
    assert.deepEqual(waiting(state, ID), entries.map((e) => ("order" in e ? idOf(e) : "deposit" in e ? depositId(e.deposit) : withdrawalId(e.withdrawal))));
    let reserves = held(state, ID);
    let value = valueOf(state, TERMS);
    // The orders around a deposit price at the shares it leaves.
    for (let i = 0; i < entries.length; ) {
      const entry = entries[i]!;
      if ("order" in entry) {
        const run: Order[] = [];
        while (i < entries.length && "order" in entries[i]! && run.length < 3) run.push((entries[i++] as { order: Order }).order);
        const { slots, held: after } = settleAll(TERMS, reserves, run);
        ({ state } = await settle(state, ID, slots));
        reserves = after;
      } else {
        const outcome = outcomeOf(TERMS, reserves, entry);
        ({ state } = "deposit" in entry ? await settleDepositOf(state, ID, entry.deposit) : await settleWithdrawalOf(state, ID, entry.withdrawal));
        reserves = outcome.held;
        i++;
      }
      assert.deepEqual(held(state, ID), reserves);
      assert.ok(holds(state, TERMS) && noLower(valueOf(state, TERMS), value));
      value = valueOf(state, TERMS);
    }
    assert.deepEqual(waiting(state, ID), []);
    assert.equal(ledger(state).markets.lookup(ID).next, BigInt(entries.length));
  });

  it("lands deposits, withdrawals and orders proved against one state in one block, in any order", async () => {
    const state = (await trade(await created(), ID, TERMS, orderOf(true, 1_000n))).state;
    const entries: Queued[] = [
      placed(orderOf(true, 10_000n)),
      { deposit: depositOf(20_000n, 30_000n) },
      { withdrawal: withdrawalOf(40_000n) },
      placed(orderOf(false, 7_000n)),
      { deposit: depositOf(3_000n, 3_000n) },
    ];
    const proved = await Promise.all(
      entries.map((e) => ("order" in e ? place(state, ID, TERMS, e.order) : "deposit" in e ? deposit(state, ID, TERMS, e.deposit) : withdraw(state, ID, e.withdrawal))),
    );
    const ids = entries.map((e) => ("order" in e ? idOf(e) : "deposit" in e ? depositId(e.deposit) : withdrawalId(e.withdrawal)));
    for (const order of [[0, 1, 2, 3, 4], [4, 3, 2, 1, 0], [2, 0, 4, 1, 3]]) {
      const { state: after, landed, refused } = land(state, order.map((i) => proved[i]!));
      assert.deepEqual([landed.length, refused.length], [5, 0]);
      assert.deepEqual(waiting(after, ID), order.map((i) => ids[i]!));
      assert.deepEqual(held(after, ID), held(state, ID));
    }
    // A settlement proved after the first two landed still lands behind the rest.
    const { state: two } = land(state, [proved[1]!, proved[2]!]);
    const first = await settleDepositOf(two, ID, (entries[1] as { deposit: Deposit }).deposit);
    const { state: all, refused } = land(two, [proved[0]!, proved[3]!, first, proved[4]!]);
    assert.equal(refused.length, 0);
    assert.equal(ledger(all).markets.lookup(ID).next, 2n);
    assert.deepEqual(waiting(all, ID), [ids[2]!, ids[0]!, ids[3]!, ids[4]!]);
    // A copy of a queued deposit doesn't land.
    assert.equal(land(all, [proved[4]!]).refused.length, 1);
  });

  it("refunds a missed order that doesn't wait at its turn, and rests one that does until refunded", async () => {
    const limit = { ...orderOf(true, 10_000n), leastOut: 1_000_000n };
    const market = { ...limit, waits: false, cancelHash: limit.cancelHash + 1n };
    let state = await queued(await created(), TERMS, [placed(limit), placed(market)]);
    const { slots, turns } = settleAll(TERMS, held(state, ID), [limit, market]);
    const { state: after, calls } = await settle(state, ID, slots, 3n);
    assert.deepEqual(minted(calls).map((m) => m.value), [10_000n]);
    const rest = restsAs(ID, 0n, turns[0]!)!;
    assert.deepEqual(resting(after), [idOf(rest)]);
    // Refunded by its secret's holder, or anyone once it's marked.
    await assert.rejects(cancel(after, ID, rest, bytes(0xee)), /shielded-dex: not the order's secret/);
    await cancel(after, ID, rest);
    state = after;
    // Queued again and unfilled, it rests as the same entry.
    const again = (await requeue(state, ID, rest)).state;
    const marked = (await cancel(again, ID, rest)).state;
    const rests = (await settle(marked, ID, settleAll(TERMS, held(marked, ID), [rest]).slots)).state;
    assert.deepEqual(resting(rests), [idOf(rest)]);
    const { calls: refund } = await cancel(rests, ID, rest, bytes(0xee));
    assert.equal(minted(refund)[0]!.value, 10_000n);
  });
});

describe("random runs", () => {
  // A seeded run of trades, deposits, withdrawals, settlements, requeues and cancels on two pools.
  // After every step: per token, what the exchange took in less what it paid out is the reserves
  // plus what queued and resting entries paid in; each pool's reserves hold at its shares; shares
  // in circulation, those queued withdrawals handed in and the locked ones add up to its shares;
  // and no step lowered what a share is worth on the pool's curve.
  for (const seed of [1, 2]) {
    it(`keeps every invariant through 300 random steps, seed ${seed}`, async () => {
      const rng = new Rng(seed);
      // A least of 10 lets an order fill in part at a price of a tenth of a unit or more.
      const least = { leastA: 10n, leastB: 10n, leastShares: 10n };
      const ts = [termsOf(NIGHT, OTHER_TOKEN, RANGE, least), termsOf(OTHER_TOKEN, THIRD_TOKEN, NARROW, { feeBps: 100n, ...least })];
      const ids = ts.map((t) => poolId(t));
      const net = new Map<string, bigint>();
      let state = EMPTY;
      const take = (r: { state: ChargedState; calls: Parameters<typeof netOf>[0] }) => {
        ({ state } = r);
        netOf(r.calls, net);
        return r;
      };
      const queues: Queued[][] = [[], []];
      const rests: Entry[][] = [[], []];
      const circulating = [0n, 0n];
      const values = [] as { num: bigint; den: bigint }[];
      // What happened, so the run is known to have covered each outcome.
      const seen = new Map<string, number>();
      const saw = (what: string) => seen.set(what, (seen.get(what) ?? 0) + 1);
      const sizes = [M, 10n ** 9n];
      for (const [i, t] of ts.entries()) {
        const r = take(await create(state, t, sizes[i]!, sizes[i]!));
        circulating[i] = sharesMinted(r.calls)[0]!.value;
        values.push(valueOf(state, t));
      }
      const check = (step: number) => {
        const expected = new Map<string, bigint>();
        const add = (token: Uint8Array, amount: bigint) => expected.set(hex(token), (expected.get(hex(token)) ?? 0n) + amount);
        for (const [i, t] of ts.entries()) {
          const market = held(state, ids[i]!);
          add(t.tokenA, market.a);
          add(t.tokenB, market.b);
          let handedIn = 0n;
          for (const entry of queues[i]!) {
            if ("order" in entry) add(entry.order.sells, entry.left + entry.tip);
            else if ("deposit" in entry) {
              add(t.tokenA, entry.deposit.amountA + entry.deposit.tipA);
              add(t.tokenB, entry.deposit.amountB + entry.deposit.tipB);
            } else handedIn += entry.withdrawal.shares;
          }
          for (const e of rests[i]!) add(e.order.sells, e.left + e.tip);
          assert.ok(rangeHolds(t, market.a, market.b, market.shares), `step ${step}: pool ${i} doesn't hold`);
          assert.equal(circulating[i]! + handedIn + LOCKED, market.shares, `step ${step}: pool ${i}'s shares`);
          const value = shareValue(t, market);
          assert.ok(noLower(value, values[i]!), `step ${step}: pool ${i}'s share value fell`);
          values[i] = value;
          assert.equal(waiting(state, ids[i]!).length, queues[i]!.length);
        }
        const nonzero = (map: Map<string, bigint>) => new Map([...map].filter(([, v]) => v !== 0n));
        assert.deepEqual(nonzero(net), nonzero(expected), `step ${step}: balances`);
        assert.deepEqual(published(state), { orders: 0, nonces: 0, rests: 0, deposits: 0, withdrawals: 0 });
      };
      const settleHead = async (i: number) => {
        const t = ts[i]!;
        const id = ids[i]!;
        const head = queues[i]![0]!;
        if ("order" in head) {
          const run: Entry[] = [];
          while (run.length < 3 && queues[i]!.length > 0 && "order" in queues[i]![0]!) run.push(queues[i]!.shift() as Entry);
          const first = ledger(state).markets.lookup(id).next;
          const { slots, turns } = settleAll(t, held(state, id), run);
          take(await settle(state, id, slots, rng.big(1n, MAX)));
          for (const [k, turn] of turns.entries()) {
            const rest = restsAs(id, first + BigInt(k), turn);
            if (rest) rests[i]!.push(rest);
            const { part, left } = turn.slot;
            saw(part === left ? "filled" : part > 0n ? "filled in part" : turn.refunded ? "refunded" : "rested");
          }
        } else if ("deposit" in head) {
          queues[i]!.shift();
          const due = settleDeposit(held(state, id), head.deposit);
          if (rng.chance(0.2)) await assert.rejects(settleDepositOf(state, id, head.deposit, { shares: due.shares + 1n }), /too many shares/);
          const r = take(await settleDepositOf(state, id, head.deposit, {}, rng.big(1n, MAX)));
          assert.deepEqual(sharesMinted(r.calls).map((m) => m.value), due.mints ? [due.shares] : []);
          if (due.mints) circulating[i]! += due.shares;
          saw(due.mints ? "minted" : "deposit refunded");
        } else {
          queues[i]!.shift();
          take(await settleWithdrawalOf(state, id, head.withdrawal, {}, rng.big(1n, MAX)));
          saw("withdrawn");
        }
        const { a, b } = held(state, id);
        if (a === 0n || b === 0n) saw("a reserve at 0");
      };
      for (let step = 0; step < 300; step++) {
        const i = rng.int(2);
        const t = ts[i]!;
        const id = ids[i]!;
        const size = sizes[i]!;
        const roll = rng.next();
        const amount = () => rng.big(1n, rng.pick([size / 1_000n, size / 10n, size]));
        // Mostly none, as the pools ask for none.
        const tip = () => (rng.chance(0.6) ? 0n : rng.big(1n, rng.pick([10n, size / 100n])));
        if (roll < 0.25) {
          // Some ask for more than they're due, and a few would take a whole side.
          const forward = rng.chance(0.5);
          const amountIn = rng.chance(0.05) ? 5n * size : 9n + amount();
          // And some are limits near what the pool pays now, which may fill in part.
          const now = settleOrder(t, held(state, id), orderOf(forward, amountIn, { leastOut: 1n }, t)).amountOut;
          const near = (now * rng.big(97n, 104n)) / 100n + 1n;
          const leastOut = rng.chance(0.3) ? near : rng.chance(0.3) ? rng.big(1n, 2n * size) : 1n;
          const order = orderOf(forward, amountIn, { leastOut, waits: rng.chance(0.5), tip: tip() }, t);
          take(await place(state, id, t, order));
          queues[i]!.push(placed(order));
        } else if (roll < 0.45) {
          const d = depositOf(9n + amount(), amount(), { leastShares: rng.chance(0.2) ? rng.big(10n, 10n * size) : 10n, tipA: tip(), tipB: tip() });
          take(await deposit(state, id, t, d));
          queues[i]!.push({ deposit: d });
        } else if (roll < 0.55 && circulating[i]! >= 10n) {
          const w = withdrawalOf(rng.big(10n, rng.chance(0.1) ? circulating[i]! : 10n + circulating[i]! / 5n), { tipA: tip(), tipB: rng.chance(0.1) ? MAX : tip() });
          take(await withdraw(state, id, w));
          circulating[i]! -= w.shares;
          queues[i]!.push({ withdrawal: w });
        } else if (roll < 0.62 && rests[i]!.length > 0) {
          const e = rests[i]!.splice(rng.int(rests[i]!.length), 1)[0]!;
          if (rng.chance(0.5)) take(await cancel(state, id, e, secretOf(e.order), rng.big(1n, MAX)));
          else {
            take(await requeue(state, id, e));
            queues[i]!.push(e);
          }
        } else if (queues[i]!.length > 0) {
          await settleHead(i);
        }
        check(step);
      }
      // Everything left settles, and every share but the locked ones can leave.
      for (const i of [0, 1]) {
        while (queues[i]!.length > 0) await settleHead(i);
        const w = withdrawalOf(circulating[i]!);
        if (w.shares >= 10n) {
          take(await withdraw(state, ids[i]!, w));
          circulating[i] = 0n;
          queues[i]!.push({ withdrawal: w });
          await settleHead(i);
        }
        check(1_000 + i);
        if (w.shares >= 10n) assert.equal(held(state, ids[i]!).shares, LOCKED);
      }
      for (const what of ["filled", "filled in part", "rested", "refunded", "minted", "deposit refunded", "withdrawn", "a reserve at 0"]) {
        assert.ok(seen.has(what), `never ${what}: ${JSON.stringify([...seen])}`);
      }
    });
  }
});
