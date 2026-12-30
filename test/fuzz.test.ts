// Invariant fuzzing: a seeded random driver over every circuit, without proofs, on up to six pools
// at once, of four token pairs that share their tokens, with either token as tokenA, on wide and
// narrow ranges, with fees from none to 9,999 basis points, least sizes and least tips from none to
// large. Amounts span a single base unit to 2^64 - 1, so reserves and shares fill up, orders fill
// in part and rest, and deposits are refunded for it.
//
// The model keeps each pool's reserves and shares, its queue of entries, deposits and withdrawals
// in landing order and the number of the next to settle, the entries resting, the orders marked
// cancelled, and the shares in circulation. It works out what each entry is due by its own search
// of the contract's rules, not the client's division, and holds the client to it: the part that
// fills, what it pays, the tip's share, and what rests under which id. After every step it checks:
//
// 1. the ledger's pools, reserves, shares, queues, numbers, resting sets and marks are the model's,
//    and no queue holds an id twice;
// 2. per token, what the exchange's own effects took in less what they paid out, tips included,
//    equals the sum of every pool's reserves plus what's left of every queued and resting order and
//    of its tip, and what every queued deposit paid in;
// 3. every pool's reserves hold at its shares, which are at least the locked ones;
// 4. what one share of a pool is worth on its own curve never falls;
// 5. the shares in circulation, those queued withdrawals handed in and the locked ones add up to
//    the pool's shares;
// 6. the sets that publish entries and nonces are empty;
// 7. every entry is paid exactly once, with the only outcome the model allows: a fill of exactly
//    the part the rules give, a deposit's shares at least its leastShares, and every refund exact,
//    each coin to the entry's key under its own nonce, through the wrapper as the exchange claimed;
//    and every tip to the settler's address, exactly what the turn earns. Over an order's life,
//    what it sold and what's left add up to its amountIn, and what it tipped and what's left of its
//    tip to its tip.
//
// Orders are placed one to a call, or split over up to three pools, or several on one pool, paid
// with one coin, and each settles in its own pool's turn. A split must be refused whole, changing
// nothing, if any leg would be, or its coin isn't worth exactly the total with tips, which can pass
// 2^64 - 1. Identical orders can be placed again while one is queued elsewhere or rests: each
// entry that rests has its own id.
//
// Entries, requeues, cancels, copies of them and rival and chained settlements are proved against
// one state and landed in a random order, and each must land exactly when the model says. Every
// settlement is either the honest one, which must succeed, or a broken one, which must be refused
// and change nothing: another part, amountOut or tip share, one more, one less or 0, another
// left, tip or origin, out of turn, or tips to no one. Every few steps, and at the end, every queue
// is settled, every resting entry refunded and every share withdrawn on a copy: no entry may ever
// block a queue.
//
// One call can't pay out more than 2^64 - 1 of a token in all, tips included, as the VM's addition
// of its outputs overflows. So the settler takes fewer orders at a time there, and the fuzzer
// checks the larger settlement is refused for that alone.
//
// FUZZ_SEEDS (comma-separated) and FUZZ_STEPS widen the run, and a failure names its seed and step.
// `npm run test:fuzz` runs ten seeds of 400 steps, each in its own process.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { ChargedState } from "@midnightntwrk/compact-runtime-v1";
import { ledger } from "@shieldedpools/swap";

import {
  type Call,
  callAt,
  cancelHash,
  depositId,
  EMPTY,
  entryId,
  orderId,
  originOf,
  poolId,
  published,
  replay,
  restsPublished,
  shareCoin,
  withdrawalId,
  wrapped,
} from "./utils/dex.ts";
import {
  bytes,
  COIN_PAST_64_BITS,
  hex,
  NIGHT,
  NONCE,
  OTHER_TOKEN,
  SHIELDED_RECIPIENT,
  ZERO_KEY,
} from "./utils/fixtures.ts";
import {
  accepts,
  type Deposit,
  type Entry,
  forwardOf,
  legs,
  liquidityOf,
  LOCKED,
  offerFor,
  offers,
  type Order,
  placed,
  price,
  rangeBetween,
  rangeHolds,
  type Range,
  type Reserves,
  settleDeposit,
  settleEntry,
  settleWithdrawal,
  shareValue,
  type Slot,
  slots,
  type Terms,
  tradesTokensOf,
  UNUSED,
  UNUSED_LEG,
  type Withdrawal,
} from "./utils/pools.ts";
import {
  CANCELLED,
  cost,
  entryNonce,
  MAX,
  minted,
  netOf,
  NOW,
  paidThroughWrapper,
  payout,
  Rng,
  shareCommitment,
  sharesMinted,
  shieldOf,
  termsOf,
  tipsOf,
  to,
  wrappedCommitment,
} from "./utils/trades.ts";

const SEEDS = (process.env.FUZZ_SEEDS ?? "1,2,3").split(",").map(Number);
const STEPS = Number(process.env.FUZZ_STEPS ?? 200);
const THIRD_TOKEN = bytes(2);
// What a broken call may be refused with: the contracts' own checks, a lookup of an entry that
// isn't queued, a subtraction past a reserve, or a value past its type.
const REFUSED =
  /shielded-(dex|pools):|expected a cell, received null|subtraction would be negative|expected value of type|cast from Field or Uint value/;
// Each pair shares a token with another, and NIGHT and OTHER_TOKEN come both ways round.
const PAIRS: [Uint8Array, Uint8Array][] = [
  [NIGHT, OTHER_TOKEN],
  [OTHER_TOKEN, NIGHT],
  [NIGHT, THIRD_TOKEN],
  [THIRD_TOKEN, OTHER_TOKEN],
];
const RANGES: Range[] = [
  // A quarter to four of tokenB per tokenA: trades reach the edges now and then.
  rangeBetween(price(1n, 4n), price(4n)),
  // A tenth either side of one.
  rangeBetween(price(9n, 10n), price(11n, 10n)),
  // A single step, a fixed price of about 1.5, where shares far outnumber the reserves.
  { sqrtLow: 80_264n, sqrtHigh: 80_265n },
  // Nearly everything a Uint<32> allows, where shares are about the reserves' geometric mean.
  { sqrtLow: 1n, sqrtHigh: (1n << 32n) - 1n },
];
const FEES = [0n, 30n, 100n, 9_999n];

// An amount of any size: as often a few units as a few billion, sometimes within a million of
// 2^64 - 1, and now and then exactly that.
const anySize = (rng: Rng) => {
  if (rng.chance(0.02)) return MAX;
  if (rng.chance(0.03)) return MAX - rng.big(0n, 1_000_000n);
  const bits = 1n + BigInt(rng.int(64));
  return rng.big(1n, (1n << bits) - 1n);
};
const clamp = (x: bigint, low: bigint, high: bigint) => (x < low ? low : x > high ? high : x);
const min = (x: bigint, y: bigint) => (x < y ? x : y);
const max = (x: bigint, y: bigint) => (x > y ? x : y);

// The largest k in [0, top] with ok(k), for ok true at 0 and monotone.
const largest = (top: bigint, ok: (k: bigint) => boolean) => {
  let [low, high] = [0n, top];
  while (low < high) {
    const middle = (low + high + 1n) / 2n;
    if (ok(middle)) low = middle;
    else high = middle - 1n;
  }
  return low;
};

// Each token's total, leaving out the zeros, as tipsOf reports them.
const byToken = (pairs: [Uint8Array, bigint][]) => {
  const out = new Map<string, bigint>();
  for (const [token, amount] of pairs) {
    if (amount > 0n) out.set(hex(token), (out.get(hex(token)) ?? 0n) + amount);
  }
  return out;
};

// The model's own rules, each found by searching the contract's condition itself.
//
// What an entry's turn does: `whole` fills all that's left, `part` fills some and rests the rest,
// `missed` fills nothing and rests, and `refund` fills nothing and pays back what's left.
type EntryKind = "whole" | "part" | "missed" | "refund";
type EntryOutcome = {
  kind: EntryKind;
  slot: Slot;
  // The least tip the first turn takes, and all the turn tips the settler.
  turnTip: bigint;
  tipped: bigint;
  // What rests after it, under its id, if anything.
  rests?: Entry;
  reserves: Reserves;
};
const entryOutcome = (p: Pool, r: Reserves, e: Entry, turn: bigint): EntryOutcome => {
  const t = p.terms;
  const { order, left, tip, origin } = e;
  const forward = forwardOf(t, order);
  const [reserveIn, reserveOut] = forward ? [r.a, r.b] : [r.b, r.a];
  const least = forward ? t.leastA : t.leastB;
  // Whether the pool takes `k` at the order's price or better, as the contract checks it.
  const ok = (k: bigint) => accepts(t, r, order, k);
  const splits = order.waits && left >= 2n * least && least * order.leastOut >= order.amountIn;
  // All of it if it's accepted, or the largest part that is and leaves at least the least, or none.
  const part = ok(left) ? left : splits && ok(least) ? largest(left - least, ok) : 0n;
  const offer = offerFor(t, r.shares, forward, reserveIn, reserveOut, part);
  const amountOut = largest(reserveOut, (k) => offers(offer, k));
  const leastTip = forward ? t.leastTipA : t.leastTipB;
  const first = origin === 0n;
  const turnTip = first ? min(tip, leastTip) : 0n;
  const pot = tip - turnTip;
  const tipShare = largest(pot, (k) => k * left <= pot * part);
  const resting = order.waits && part < left;
  const tipLeft = resting ? pot - tipShare : 0n;
  const kind: EntryKind =
    part === left ? "whole" : part > 0n ? "part" : order.waits ? "missed" : "refund";
  const result: EntryOutcome = {
    kind,
    slot: { ...e, part, amountOut, tipShare },
    turnTip,
    tipped: tip - tipLeft,
    reserves: forward
      ? { a: r.a + part, b: r.b - amountOut, shares: r.shares }
      : { a: r.a - amountOut, b: r.b + part, shares: r.shares },
  };
  if (resting) {
    const renamed = first || part > 0n;
    result.rests = { order, left: left - part, tip: tipLeft, origin: renamed ? originOf(p.id, turn) : origin };
  }
  const client = settleEntry(t, r, e);
  assert.deepEqual(
    [client.slot, client.held, client.tipped, client.refunded, client.rests?.left, client.rests?.tip],
    [result.slot, result.reserves, result.tipped, kind === "refund", result.rests?.left, result.rests?.tip],
    "the client's settlement isn't the model's",
  );
  // Before rounding, each part sells at the order's price or better.
  if (part > 0n) assert.ok((amountOut + 1n) * order.amountIn > order.leastOut * part, "a part sold below its price");
  return result;
};

type DepositKind = "minted" | "too few" | "too many shares" | "too full";
type DepositOutcome = {
  kind: DepositKind;
  shares: bigint;
  takeA: bigint;
  takeB: bigint;
  refundA: bigint;
  refundB: bigint;
  reserves: Reserves;
};
const depositOutcome = (r: Reserves, d: Deposit): DepositOutcome => {
  const s = r.shares;
  // The most both amounts cover, and the least of each token that covers them.
  const shares = largest(
    (1n << 128n) - 1n,
    (k) => k * r.a <= d.amountA * s && k * r.b <= d.amountB * s,
  );
  const least = (reserve: bigint) => MAX - largest(MAX, (k) => (MAX - k) * s >= shares * reserve);
  const enough = shares >= d.leastShares && s + shares <= MAX;
  const [takeA, takeB] = enough ? [least(r.a), least(r.b)] : [0n, 0n];
  const fits = r.a + takeA <= MAX && r.b + takeB <= MAX;
  const refused: DepositKind = shares < d.leastShares ? "too few" : "too many shares";
  const kind: DepositKind = !enough ? refused : fits ? "minted" : "too full";
  const mints = kind === "minted";
  const result: DepositOutcome = {
    kind,
    shares,
    takeA,
    takeB,
    refundA: mints ? d.amountA - takeA : d.amountA,
    refundB: mints ? d.amountB - takeB : d.amountB,
    reserves: mints ? { a: r.a + takeA, b: r.b + takeB, shares: s + shares } : r,
  };
  const client = settleDeposit(r, d);
  const got = [
    client.shares,
    client.takeA,
    client.takeB,
    client.mints,
    client.refundA,
    client.refundB,
    client.held,
  ];
  const want = [shares, takeA, takeB, mints, result.refundA, result.refundB, result.reserves];
  assert.deepEqual(got, want, "the client's deposit isn't the model's");
  if (mints) assert.ok(shares >= d.leastShares && takeA <= d.amountA && takeB <= d.amountB);
  return result;
};

// A withdrawal's parts of each reserve, and of those, what tips the settler and what's paid to `to`.
type WithdrawalOutcome = {
  outA: bigint;
  outB: bigint;
  tipA: bigint;
  tipB: bigint;
  toA: bigint;
  toB: bigint;
  reserves: Reserves;
};
const withdrawalOutcome = (r: Reserves, w: Withdrawal): WithdrawalOutcome => {
  const outA = largest(r.a, (k) => k * r.shares <= w.shares * r.a);
  const outB = largest(r.b, (k) => k * r.shares <= w.shares * r.b);
  const [tipA, tipB] = [min(outA, w.tipA), min(outB, w.tipB)];
  const result = {
    outA,
    outB,
    tipA,
    tipB,
    toA: outA - tipA,
    toB: outB - tipB,
    reserves: { a: r.a - outA, b: r.b - outB, shares: r.shares - w.shares },
  };
  const client = settleWithdrawal(r, w);
  assert.deepEqual(
    [client.outA, client.outB, client.tipA, client.tipB, client.toA, client.toB, client.held],
    [outA, outB, tipA, tipB, result.toA, result.toB, result.reserves],
    "the client's withdrawal isn't the model's",
  );
  return result;
};

// What a queue holds: an order's entry, a deposit or a withdrawal.
type Queued = Entry | { deposit: Deposit } | { withdrawal: Withdrawal };
const kindOf = (q: Queued): "order" | "deposit" | "withdrawal" =>
  "order" in q ? "order" : "deposit" in q ? "deposit" : "withdrawal";
const ids = new WeakMap<object, bigint>();
// The id the ledger stores for what's queued, remembered for each model object, which never
// changes.
const idOf = (q: Queued) => {
  let id = ids.get(q);
  if (id === undefined) {
    id =
      "order" in q
        ? entryId(q.order, q.left, q.tip, q.origin)
        : "deposit" in q
          ? depositId(q.deposit)
          : withdrawalId(q.withdrawal);
    ids.set(q, id);
  }
  return id;
};
const keyOf = (q: Queued) => `${kindOf(q)}:${idOf(q)}`;

type Pool = {
  id: Uint8Array;
  terms: Terms;
  reserves: Reserves;
  // The queued entries, in the order they landed, and the number of the first.
  queue: Queued[];
  next: bigint;
  // The shares minted and not yet handed in.
  circulating: bigint;
  // What a share was worth at the last check.
  value: { num: bigint; den: bigint };
};
// What a settlement was proved against, and leaves.
type View = { reserves: Reserves; next: bigint; queue: Queued[] };
const viewOf = (p: Pool): View => ({ reserves: p.reserves, next: p.next, queue: [...p.queue] });

// What an order has sold and tipped over its turns so far, before the entry it's at now.
type Life = { sold: bigint; tipped: bigint };

class World {
  state: ChargedState = EMPTY;
  time = NOW;
  // What the exchange's own effects say it holds of each token.
  held = new Map<string, bigint>();
  readonly pools = new Map<string, Pool>();
  // How many of each entry are queued or resting and not yet paid, by kind and id: each is paid
  // once. Copies of an order as placed can be queued on several pools, paid for by anyone.
  readonly unpaid = new Map<string, number>();
  // The entries resting, which are the exchange's and not a pool's, by id, with the pool each last
  // left, and the orders marked cancelled, by orderId.
  readonly resting = new Map<bigint, { entry: Entry; pool: Pool }>();
  readonly cancelled = new Set<bigint>();
  // Each entry's order's life so far, by id, for entries that have had a turn.
  readonly life = new Map<bigint, Life>();
  // Each order's cancel secret, by its cancelHash.
  readonly secrets = new Map<bigint, Uint8Array>();
  readonly counts = new Map<string, number>();
  readonly refusals = new Map<string, number>();
  readonly covered = new Map<string, number>();
  readonly rng: Rng;
  constructor(rng: Rng) {
    this.rng = rng;
  }
  all() {
    return [...this.pools.values()];
  }
  count(what: string, n = 1) {
    this.counts.set(what, (this.counts.get(what) ?? 0) + n);
  }
  take(state: ChargedState, calls: Call[], circuit: string) {
    this.state = state;
    netOf(calls, this.held);
    this.covered.set(circuit, (this.covered.get(circuit) ?? 0) + 1);
  }
  async run(circuit: Parameters<typeof callAt>[2], ...args: unknown[]) {
    const out = await callAt(this.time, this.state, circuit, ...args);
    this.take(out.state, out.calls, circuit);
    return out;
  }
  // Runs a call that must be refused, and checks it changed nothing. `expected` is a call the model
  // says fails, rather than one broken on purpose.
  async refuse(why: RegExp, broken: () => Promise<unknown>, expected = false) {
    const [state, held] = [this.state, new Map(this.held)];
    let message = "";
    await assert.rejects(broken(), (error: unknown) => {
      message = String(error);
      assert.match(message, why);
      const key = message.match(/(shielded-(?:dex|pools):[^"\n]*)/)?.[1] ?? message.slice(0, 50);
      if (NOT_QUEUED.test(message)) this.count("cell lookups refused");
      this.refusals.set(key, (this.refusals.get(key) ?? 0) + 1);
      return true;
    });
    assert.equal(this.state, state, "a refused call changed the state");
    assert.deepEqual(this.held, held, "a refused call moved tokens");
    this.count(expected ? "failed as the model said" : "broken calls refused");
    return message;
  }
  // Records that entry `q` left its queue or the resting set, paid, once.
  paid(q: Queued) {
    const key = keyOf(q);
    const left = this.unpaid.get(key) ?? 0;
    assert.ok(left > 0, "an entry was paid more times than it was queued");
    if (left === 1) this.unpaid.delete(key);
    else this.unpaid.set(key, left - 1);
  }
  owe(q: Queued) {
    const key = keyOf(q);
    this.unpaid.set(key, (this.unpaid.get(key) ?? 0) + 1);
  }
  join(p: Pool, q: Queued) {
    p.queue.push(q);
    this.owe(q);
  }
  rest(p: Pool, entry: Entry, life: Life) {
    const id = idOf(entry);
    assert.ok(!this.resting.has(id), "two entries rest under one id");
    this.resting.set(id, { entry, pool: p });
    this.life.set(id, life);
    this.owe(entry);
  }
  // What the order of an entry had sold and tipped before it.
  lifeOf(entry: Entry): Life {
    if (entry.origin === 0n) return { sold: 0n, tipped: 0n };
    const life = this.life.get(idOf(entry));
    assert.ok(life, "an entry with an origin has no past");
    return life;
  }
  // Whether an entry of this order rests.
  restsAny(order: Order) {
    const id = orderId(order);
    return [...this.resting.values()].some(({ entry }) => orderId(entry.order) === id);
  }
}

type Action = (w: World, wrong: boolean) => Promise<boolean>;
type Program = Awaited<ReturnType<typeof callAt>>["transcript"]["program"];
const tokenIn = (_: Pool, order: Order) => order.sells;
const forwardIn = (p: Pool, order: Order) => forwardOf(p.terms, order);
// The least of what it sells that an order needs on a pool, and the least tip.
const leastOf = (p: Pool, order: Order) => (forwardIn(p, order) ? p.terms.leastA : p.terms.leastB);
const leastTipOf = (p: Pool, order: Order) =>
  forwardIn(p, order) ? p.terms.leastTipA : p.terms.leastTipB;
const isQueued = (p: Pool, q: Queued) => {
  const key = keyOf(q);
  return p.queue.some((x) => keyOf(x) === key);
};
// Whether an order can join `p`'s queue as placed now, by the contract's order of checks: its
// tokens, the pool's least and least tip, then a copy queued there. A copy may rest: what rests
// has an origin, so it's another entry.
const joinExpect = (p: Pool, order: Order): RegExp | true => {
  if (!tradesTokensOf(p.terms, order)) return /shielded-dex: not the pool's tokens/;
  if (order.amountIn < leastOf(p, order)) return /shielded-dex: order too small/;
  if (order.tip < leastTipOf(p, order)) return /shielded-dex: tip too small/;
  if (isQueued(p, placed(order))) return /shielded-dex: order already queued/;
  return true;
};
// A fresh key for each entry, as a client makes.
const freshKey = (w: World) => ({ bytes: w.rng.secret() });
const runRequeue = (w: World, p: Pool, e: Entry) =>
  w.run("requeue", p.id, e.order, e.left, e.tip, e.origin);
const proveRequeue = (w: World, p: Pool, e: Entry) =>
  callAt(w.time, w.state, "requeue", p.id, e.order, e.left, e.tip, e.origin);
const proveCancel = (w: World, p: Pool, e: Entry, secret: Uint8Array, nonce: bigint) =>
  callAt(w.time, w.state, "cancelOrder", p.id, e.order, e.left, e.tip, e.origin, secret, nonce);

// A least tip: often none, sometimes a unit, a few or many.
const someLeastTip = (rng: Rng) => {
  const roll = rng.next();
  return roll < 0.4 ? 0n : roll < 0.6 ? 1n : roll < 0.9 ? rng.big(1n, 1_000n) : rng.big(1n, 10n ** 9n);
};

// Creates a pool on random terms. Some terms are taken, and some amounts hold too few shares or
// more than 2^64 - 1.
const createPool: Action = async (w, wrong) => {
  if (w.pools.size >= 6) return false;
  const rng = w.rng;
  const [tokenA, tokenB] = rng.pick(PAIRS);
  let range = rng.pick(RANGES);
  let a = rng.chance(0.05) ? rng.big(1n, 5_000n) : anySize(rng);
  // Mostly of a size with tokenA, as a real pool's are.
  let b = rng.chance(0.7) ? rng.big(1n, a < 2n ? 2n : 2n * a > MAX ? MAX : 2n * a) : anySize(rng);
  // Sometimes near the top: shares within a few times of 2^64 - 1 on one step, or a reserve near
  // it on a wide range, so deposits that would pass it come up.
  // Every run gets one of the latter, after its first two pools.
  const nearTop = (q: Pool) => q.reserves.a > MAX / 2n || q.reserves.b > MAX / 2n;
  const wantTop = w.pools.size >= 2 && !w.all().some(nearTop) && rng.chance(0.5);
  // Every run also tries, now and then until it has, a pool on the step a little past it, whose
  // shares can't be stated.
  const wantPast = !wantTop && !w.counts.has("pools refused for too many shares") && rng.chance(0.25);
  if (wantTop || wantPast || rng.chance(0.3)) {
    const lots = () => rng.big(5n * 10n ** 13n, 11n * 10n ** 13n);
    const past = () => rng.big(12n * 10n ** 13n, 2n * 10n ** 14n);
    if (wantPast) [range, a, b] = [RANGES[2]!, past(), past()];
    else if (!wantTop && rng.chance(0.5)) [range, a, b] = [RANGES[2]!, lots(), lots()];
    else [range, a, b] = [RANGES[3]!, MAX - rng.big(0n, 1n << 40n), rng.big(1n, 10n ** 12n)];
  }
  // Least sizes of a few units up, so that waiting orders can fill in part.
  const least = () => {
    if (rng.chance(0.2)) return rng.pick([0n, 1n]);
    return rng.chance(0.9) ? rng.big(2n, 1_000_000n) : anySize(rng);
  };
  const leastShares = rng.pick([0n, 1n, 10n, 1_000n, rng.big(1n, 100_000n)]);
  const terms = termsOf(
    tokenA,
    tokenB,
    range,
    {
      feeBps: rng.pick(FEES),
      leastA: least(),
      leastB: least(),
      leastShares,
      leastTipA: someLeastTip(rng),
      leastTipB: someLeastTip(rng),
    },
  );
  const existing = w.all();
  // Now and then the terms of a pool that exists, with other amounts.
  const t = existing.length > 0 && rng.chance(0.1) ? rng.pick(existing).terms : terms;
  const id = poolId(t);
  const s = liquidityOf(t, a, b);
  const stated = s > MAX ? MAX : s;
  const tooFew = s <= LOCKED || s < LOCKED + t.leastShares;
  const run = (shares: bigint, coinA = a, coinB = b) =>
    w.run(
      "createPool",
      t,
      a,
      b,
      shares,
      wrapped(t.tokenA, coinA),
      wrapped(t.tokenB, coinB),
      NONCE,
      to,
    );
  // The terms and shares are checked before whether the pool exists.
  const expect =
    tooFew
      ? /shielded-dex: too few shares/
      : s > MAX
        ? /shielded-dex: not the range's shares/
        : w.pools.has(hex(id))
          ? /shielded-dex: pool exists/
          : true;
  if (expect !== true) {
    await w.refuse(expect, () => run(stated), true);
    const why = s > MAX ? "too many shares" : tooFew ? "too few shares" : "as taken";
    w.count(`pools refused ${s > MAX || tooFew ? "for " : ""}${why}`);
    return true;
  }
  if (wrong) {
    const off = rng.chance(0.5) ? 1n : -1n;
    await w.refuse(
      REFUSED,
      rng.pick([() => run(s + off), () => run(s, a + off, b), () => run(s, a, b + off)]),
    );
    return true;
  }
  const { result, calls } = await run(s);
  assert.deepEqual(sharesMinted(calls).map((m) => m.value), [s - LOCKED]);
  assert.equal((result as { value: bigint }).value, s - LOCKED);
  const reserves = { a, b, shares: s };
  w.pools.set(hex(id), {
    id,
    terms: t,
    reserves,
    queue: [],
    next: 0n,
    circulating: s - LOCKED,
    value: shareValue(t, reserves),
  });
  // Pools that share a token with one already made.
  if (existing.some(
    (q) => [q.terms.tokenA, q.terms.tokenB].some(
      (x) => hex(x) === hex(t.tokenA) || hex(x) === hex(t.tokenB),
    ),
  )) {
    w.count("pools sharing a token");
  }
  w.count("pools created");
  return true;
};

// Every order the fuzzer makes, from a pool's terms, the way it trades there and its amounts. It
// names its tokens, so it can join any pool of them.
const orderIn = (
  t: Terms,
  forward: boolean,
  amountIn: bigint,
  tip: bigint,
  leastOut: bigint,
  waits: boolean,
  to: { bytes: Uint8Array },
  cancelHash: bigint,
): Order => {
  const [sells, buys] = forward ? [t.tokenA, t.tokenB] : [t.tokenB, t.tokenA];
  return { sells, buys, amountIn, tip, leastOut, waits, to, cancelHash };
};

// A waiting order sized and priced from the pool as it is, so that the largest part it accepts
// falls between the pool's least and all but the least: its price is the highest at which the
// pool takes a part of some size in that range, and all of it fetches less. Undefined where the
// pool can't fill one in part: its least is under 2, or the price it'd need is too coarse.
// The reserves a pool will have when what's queued on it now has settled, which is where an entry
// joining now takes its turn.
const projected = (p: Pool): Reserves => {
  let r = p.reserves;
  for (const [i, q] of p.queue.entries()) {
    r = "order" in q
      ? entryOutcome(p, r, q, p.next + BigInt(i)).reserves
      : "deposit" in q
        ? depositOutcome(r, q.deposit).reserves
        : withdrawalOutcome(r, q.withdrawal).reserves;
  }
  return r;
};

const partialOrder = (w: World, p: Pool, forward: boolean): Order | undefined => {
  const rng = w.rng;
  const least = forward ? p.terms.leastA : p.terms.leastB;
  const leastTip = forward ? p.terms.leastTipA : p.terms.leastTipB;
  const r = projected(p);
  const heldIn = forward ? r.a : r.b;
  if (least < 2n || 2n * least > MAX / 2n) return undefined;
  const tip = min(leastTip + (rng.chance(0.5) ? 0n : rng.big(0n, 100_000n)), MAX / 2n);
  // From a few times the least to several times the input reserve.
  const scale = heldIn > 4n * least ? heldIn : 4n * least;
  const top = min(rng.chance(0.3) ? scale << BigInt(rng.int(3)) : scale >> BigInt(rng.int(8)), MAX - tip);
  if (top < 2n * least) return undefined;
  const amountIn = rng.big(2n * least, top);
  const secret = rng.secret();
  const hash = cancelHash(secret);
  const probe = orderIn(p.terms, forward, amountIn, tip, 1n, true, freshKey(w), hash);
  const target = rng.big(least, amountIn - least);
  const leastOut = largest(MAX, (k) => accepts(p.terms, r, { ...probe, leastOut: k }, target));
  const order = { ...probe, leastOut };
  if (leastOut === 0n) return undefined;
  const { part } = settleEntry(p.terms, r, placed(order)).slot;
  if (part === 0n || part === amountIn) return undefined;
  w.secrets.set(hash, secret);
  return order;
};

// Often one that fills in part; less often in a split, whose legs together must stay within 2^64 - 1.
const freshOrder = (w: World, p: Pool, forward = w.rng.chance(0.5), partly = 0.6): Order => {
  const rng = w.rng;
  if (rng.chance(partly)) {
    const partial = partialOrder(w, p, forward);
    if (partial) return partial;
  }
  const [heldIn, heldOut] = forward ? [p.reserves.a, p.reserves.b] : [p.reserves.b, p.reserves.a];
  const least = forward ? p.terms.leastA : p.terms.leastB;
  const leastTip = forward ? p.terms.leastTipA : p.terms.leastTipB;
  const low = least > 1n ? least : 1n;
  // Mostly the pool's least tip or a little more, sometimes a lot more. A coin pays the order and
  // its tip, so they can't pass 2^64 - 1 together.
  const roll = rng.next();
  const extra =
    roll < 0.35 ? 0n : roll < 0.75 ? rng.big(0n, 1_000n) : roll < 0.95 ? rng.big(0n, 10n ** 12n) : anySize(rng);
  const tip = low >= MAX ? 0n : min(leastTip + extra, MAX - low);
  // Now and then a large order that waits, at a price between what all of it would fetch and what
  // a small part would: it can only fill in part.
  const limited = rng.chance(0.25);
  // Mostly up to a share of what the pool holds, sometimes any size, and no less than its least.
  const scale = heldIn > heldOut ? heldIn : heldOut;
  const size = limited ? heldIn >> BigInt(rng.int(7)) : rng.chance(0.2) ? anySize(rng) : scale >> BigInt(rng.int(21));
  const top = min(size, MAX - tip);
  const amountIn = low >= MAX ? MAX : rng.big(low, top < low ? low : top);
  const secret = rng.secret();
  const hash = cancelHash(secret);
  w.secrets.set(hash, secret);
  const waits = limited || rng.chance(0.6);
  const probe = orderIn(p.terms, forward, amountIn, tip, 1n, waits, freshKey(w), hash);
  // What it would be paid as things stand, whole, and what a small part of it would, scaled up to
  // the whole.
  const dueOf = (amount: bigint) => settleEntry(p.terms, p.reserves, placed({ ...probe, amountIn: amount })).slot.amountOut;
  const due = dueOf(amountIn);
  const near = (x: bigint) => clamp(x + rng.big(0n, 2n) - 1n, 1n, MAX);
  if (limited && due > 0n) {
    const piece = amountIn / 1_024n > low ? amountIn / 1_024n : low < amountIn ? low : amountIn;
    const atMarket = (dueOf(piece) * amountIn) / piece;
    if (atMarket > due + 1n) {
      const between = due + ((atMarket - due) * rng.big(1n, 99n)) / 100n;
      return { ...probe, leastOut: clamp(between, 1n, MAX) };
    }
  }
  // Mostly whatever it's due, sometimes near its due, sometimes any size.
  const pick = rng.next();
  const leastOut = pick < 0.45 || due === 0n ? 1n : pick < 0.8 ? near(due) : anySize(rng);
  return { ...probe, leastOut };
};

// A deposit's or withdrawal's tips: for each side none, the pool's least or a little more, so that
// one of them meets its least, as the contract asks. `room` is how much each side can take.
const freshTips = (w: World, p: Pool, roomA = MAX, roomB = MAX) => {
  const rng = w.rng;
  const side = (least: bigint, room: bigint) =>
    min(rng.chance(0.3) ? 0n : least + (rng.chance(0.6) ? 0n : rng.big(0n, 10_000n)), room);
  let tipA = side(p.terms.leastTipA, roomA);
  let tipB = side(p.terms.leastTipB, roomB);
  if (tipA < p.terms.leastTipA && tipB < p.terms.leastTipB) {
    if (rng.chance(0.5)) tipA = min(p.terms.leastTipA, roomA);
    else tipB = min(p.terms.leastTipB, roomB);
  }
  return { tipA, tipB };
};
const tipsMet = (p: Pool, x: { tipA: bigint; tipB: bigint }) =>
  x.tipA >= p.terms.leastTipA || x.tipB >= p.terms.leastTipB;

const freshDeposit = (w: World, p: Pool): Deposit => {
  const rng = w.rng;
  const { a, b, shares } = p.reserves;
  // Mostly in proportion to the reserves, for a part of the shares, and sometimes any size. Near
  // the top, a large part, which may not fit.
  const near = shares > MAX / 8n || a > MAX / 2n || b > MAX / 2n;
  const part = shares >> BigInt(rng.int(near ? 4 : 24));
  const of = (reserve: bigint) => clamp((part * reserve) / shares + rng.big(0n, 3n), 1n, MAX);
  let amountA = rng.chance(0.75) ? of(a) : anySize(rng);
  let amountB = rng.chance(0.75) ? of(b) : anySize(rng);
  // At least the pool's least of one token.
  const { leastA, leastB } = p.terms;
  if (amountA < leastA && amountB < leastB) {
    if (rng.chance(0.5)) amountA = leastA;
    else amountB = leastB;
  }
  const probe: Deposit = {
    amountA,
    amountB,
    ...freshTips(w, p, MAX - amountA, MAX - amountB),
    leastShares: 1n,
    to: freshKey(w),
    salt: rng.big(0n, MAX),
  };
  const due = depositOutcome(p.reserves, probe).shares;
  const least = p.terms.leastShares > 1n ? p.terms.leastShares : 1n;
  // Mostly the pool's least, sometimes exactly what it's due or a unit more, sometimes any size.
  const roll = rng.next();
  const asked = roll < 0.6 ? least : roll < 0.85 ? due + rng.big(0n, 1n) : anySize(rng);
  return { ...probe, leastShares: clamp(asked, least, MAX) };
};

// A withdrawal's tips: at least the pool's least of both, and now and then more than it will be paid
// of a side.
const withdrawalTips = (w: World, p: Pool, shares: bigint) => {
  const fresh = freshTips(w, p);
  let [tipA, tipB] = [max(fresh.tipA, p.terms.leastTipA), max(fresh.tipB, p.terms.leastTipB)];
  const over = (reserve: bigint, least: bigint) =>
    min(max((shares * reserve) / p.reserves.shares + w.rng.big(0n, 2n), least), MAX);
  if (w.rng.chance(0.1)) tipA = over(p.reserves.a, p.terms.leastTipA);
  if (w.rng.chance(0.1)) tipB = over(p.reserves.b, p.terms.leastTipB);
  return { tipA, tipB };
};

// Places two orders of nearly 2^64 - 1 each the same way, with their tips, that don't wait and ask
// for all of it, so both are refunded, and together they pay out more than one call can.
const whales = async (w: World, p: Pool) => {
  const forward = w.rng.chance(0.5);
  const orders: Order[] = [];
  const tip = forward ? p.terms.leastTipA : p.terms.leastTipB;
  for (let i = 0; i < 2; i++) {
    const secret = w.rng.secret();
    const hash = cancelHash(secret);
    w.secrets.set(hash, secret);
    const amountIn = MAX - tip - w.rng.big(0n, 1_000n);
    if (amountIn < (forward ? p.terms.leastA : p.terms.leastB) || amountIn < MAX / 2n) return false;
    orders.push(orderIn(p.terms, forward, amountIn, tip, MAX, false, freshKey(w), hash));
  }
  // Both in one call would need a coin worth more than 2^64 - 1, and the total doesn't wrap round
  // to what's left over.
  const token = tokenIn(p, orders[0]!);
  const both = legs(...orders.map((order) => ({ pool: p.id, order })));
  const total = cost(orders[0]!) + cost(orders[1]!);
  await w.refuse(
    COIN_PAST_64_BITS,
    () => w.run("placeOrders", both, wrapped(token, total)),
  );
  await w.refuse(
    /shielded-dex: coin isn't the stated amount/,
    () => w.run("placeOrders", both, wrapped(token, total - (MAX + 1n))),
  );
  w.count("split orders refused for a total past 2^64 - 1");
  for (const order of orders) {
    await w.run("placeOrders", legs({ pool: p.id, order }), wrapped(token, cost(order)));
    w.join(p, placed(order));
  }
  w.count("pairs of whale orders placed");
  return true;
};

// Every order entry queued on any pool, and every one resting.
const knownEntries = (w: World): Entry[] => [
  ...w.all().flatMap((q) => q.queue.flatMap((e) => ("order" in e ? [e] : []))),
  ...[...w.resting.values()].map(({ entry }) => entry),
];
const knownOrders = (w: World) => knownEntries(w).map((e) => e.order);
const poolsFor = (w: World, order: Order) => w.all().filter((q) => tradesTokensOf(q.terms, order));

// Places an order, or a copy of one queued or resting. A copy anyone pays for joins a pool of its
// tokens where it isn't queued as placed, if it meets that pool's least and least tip, and is
// refused otherwise. Now and then the order is split over two or three pools, or several orders on
// one, in one call.
const placeOrders: Action = async (w, wrong) => {
  if (w.pools.size === 0) return false;
  const rng = w.rng;
  let p = rng.pick(w.all());
  if (rng.chance(0.2)) return placeSplit(w, p, wrong);
  if (!wrong && rng.chance(0.08)) return whales(w, p);
  let order = freshOrder(w, p);
  const known = knownOrders(w);
  // Often a copy that can join, on a pool of its tokens where it isn't queued, so that copies of
  // waiting orders meet in several queues. Sometimes any known order, mostly on a pool of its
  // tokens, sometimes the one it's queued on, now and then any.
  const open = known.flatMap((o) => poolsFor(w, o).filter((q) => joinExpect(q, o) === true).map((q) => [o, q] as const));
  if (open.length > 0 && rng.chance(0.3)) {
    const waiting = open.filter(([o]) => o.waits);
    [order, p] = rng.pick(waiting.length > 0 && rng.chance(0.6) ? waiting : open);
  } else if (known.length > 0 && rng.chance(0.12)) {
    order = rng.pick(known);
    const fits = poolsFor(w, order);
    p = rng.chance(0.9) && fits.length > 0 ? rng.pick(fits) : rng.pick(w.all());
  }
  const run = (o = order, value = cost(o), token = tokenIn(p, o), id = p.id) => () =>
    w.run("placeOrders", legs({ pool: id, order: o }), wrapped(token, value));
  const expect = joinExpect(p, order);
  if (expect !== true) {
    await w.refuse(expect, run(), true);
    return true;
  }
  const copy = w.all().some((q) => isQueued(q, placed(order)));
  const rests = w.restsAny(order);
  if (wrong) {
    const least = leastOf(p, order);
    const leastTip = leastTipOf(p, order);
    const changed = (change: Partial<Order>) => run({ ...order, ...change });
    // A pool that trades one of its tokens and not the other, if there is one.
    const half = w.all().find(
      (q) => !tradesTokensOf(q.terms, order) &&
        [q.terms.tokenA, q.terms.tokenB].some((x) => hex(x) === hex(order.sells)),
    );
    const options = [
      run(order, cost(order) - 1n),
      run(order, cost(order) + 1n),
      run(order, cost(order), order.buys),
      // It sells the right token but buys one this pool doesn't have, or the same one.
      changed({ buys: order.sells }),
      changed({ buys: bytes(0x77) }),
      changed({ sells: order.buys, buys: order.buys }),
      changed({ amountIn: 0n }),
      changed({ leastOut: 0n }),
      changed({ to: ZERO_KEY }),
      run(
        order,
        cost(order),
        tokenIn(p, order),
        poolId({ ...p.terms, feeBps: p.terms.feeBps ^ 1n }),
      ),
    ];
    // Paid for without its tip, or with it twice.
    if (order.tip > 0n) options.push(run(order, order.amountIn), run(order, cost(order) + order.tip));
    if (half) options.push(run(order, cost(order), order.sells, half.id));
    if (least > 1n) options.push(changed({ amountIn: least - 1n }));
    if (leastTip > 0n) options.push(changed({ tip: leastTip - 1n }));
    await w.refuse(REFUSED, rng.pick(options));
    return true;
  }
  await run()();
  w.join(p, placed(order));
  w.count(copy ? "copies placed on another pool" : rests ? "copies placed while one rests" : "orders placed");
  if (order.tip > 0n) w.count("orders placed with a tip");
  return true;
};

// The pools an order selling `token` can go to, each with the way it trades there.
const sellers = (w: World, token: Uint8Array) =>
  w.all().flatMap((p) =>
    hex(p.terms.tokenA) === hex(token)
      ? [{ p, forward: true }]
      : hex(p.terms.tokenB) === hex(token)
        ? [{ p, forward: false }]
        : [],
  );
type Part = { p: Pool; order: Order };
const totalOf = (parts: Part[]) => parts.reduce((sum, { order }) => sum + cost(order), 0n);
// What placing these parts in one call is refused with, by the contract's order of checks, or
// true if it queues them all: each leg is checked and queued in turn, then the coin.
const splitExpect = (parts: Part[], value: bigint): RegExp | true => {
  const queued = new Set<string>();
  for (const { p, order } of parts) {
    const key = `${hex(p.id)}:${idOf(placed(order))}`;
    const alone = joinExpect(p, order);
    if (alone !== true && !/already queued/.test(alone.source)) return alone;
    if (alone !== true || queued.has(key)) return /shielded-dex: order already queued/;
    queued.add(key);
  }
  if (value > MAX) return COIN_PAST_64_BITS;
  return value === totalOf(parts) ? true : /shielded-dex: coin isn't the stated amount/;
};
// The legs a call takes for these parts: in order, and now and then with an unused one between
// the first and the rest, which changes nothing.
const legsWith = (parts: { pool: Uint8Array; order: Order }[], gap: boolean) =>
  gap && parts.length === 2 ? [parts[0]!, UNUSED_LEG, parts[1]!] : legs(...parts);

// Places two or three orders that sell the same token in one call, paid with one coin: on pools
// that hold the token either way round, sometimes two on one pool, sometimes a copy of an order
// queued or resting there, or of another leg, which is refused if it's queued there. Large orders
// can add up past 2^64 - 1, which no coin is worth, so that's refused too.
const placeSplit = async (w: World, first: Pool, wrong: boolean) => {
  const rng = w.rng;
  const forward = rng.chance(0.5);
  const token = forward ? first.terms.tokenA : first.terms.tokenB;
  const pools = sellers(w, token);
  const n = 2 + rng.int(2);
  const parts: Part[] = [{ p: first, order: freshOrder(w, first, forward, 0.2) }];
  while (parts.length < n) {
    const roll = rng.next();
    if (roll < 0.06) {
      parts.push(rng.pick(parts));
      continue;
    }
    const { p, forward: way } = rng.pick(pools);
    // A copy of an order queued or resting anywhere that would trade here.
    const copies = knownOrders(w).filter(
      (o) => tradesTokensOf(p.terms, o) && forwardIn(p, o) === way,
    );
    const order = roll < 0.12 && copies.length > 0 ? rng.pick(copies) : freshOrder(w, p, way, 0.2);
    parts.push({ p, order });
  }
  const total = totalOf(parts);
  const gap = rng.chance(0.4);
  const run = (
    ps: { pool: Uint8Array; order: Order }[] = parts.map(({ p, order }) => ({ pool: p.id, order })),
    value = total,
    coinToken = token,
  ) => () => w.run("placeOrders", legsWith(ps, gap), wrapped(coinToken, value));
  const expect = splitExpect(parts, total);
  if (expect !== true) {
    await w.refuse(expect, run(), true);
    if (total > MAX) w.count("split orders refused for a total past 2^64 - 1");
    return true;
  }
  if (wrong) {
    const i = rng.int(parts.length);
    const legsOf = () => parts.map(({ p, order }) => ({ pool: p.id, order }));
    const change = (more: Partial<Order>, pool?: Uint8Array) => {
      const ps = legsOf();
      ps[i] = { pool: pool ?? ps[i]!.pool, order: { ...ps[i]!.order, ...more } };
      return run(ps);
    };
    const { p, order } = parts[i]!;
    const least = leastOf(p, order);
    const leastTip = leastTipOf(p, order);
    const options = [
      run(legsOf(), total - 1n),
      run(legsOf(), total + 1n),
      run(legsOf(), total, forward ? first.terms.tokenB : first.terms.tokenA),
      // A leg selling the other token of its pool.
      change({ sells: order.buys, buys: order.sells }),
      // Selling the same token, but buying one the pool doesn't trade.
      change({ buys: order.sells }),
      change({ leastOut: 0n }),
      change({ to: ZERO_KEY }),
      change({}, poolId({ ...p.terms, feeBps: p.terms.feeBps ^ 1n })),
      // The first leg unused.
      () => w.run("placeOrders", [UNUSED_LEG, ...legsOf()].slice(0, 3), wrapped(token, total)),
    ];
    // A leg's tip a unit more than the coin pays for.
    options.push(change({ tip: order.tip + 1n }));
    if (least > 1n) options.push(change({ amountIn: least - 1n }));
    if (leastTip > 0n) options.push(change({ tip: leastTip - 1n }));
    await w.refuse(REFUSED, rng.pick(options));
    return true;
  }
  await run()();
  for (const part of parts) w.join(part.p, placed(part.order));
  w.count("orders placed", parts.length);
  w.count("split orders placed");
  w.count(`split orders of ${parts.length}`);
  if (new Set(parts.map(({ p }) => hex(p.id))).size < parts.length)
    w.count("split orders with several on one pool");
  if (parts.some(({ p, order }) => forwardIn(p, order) !== forward))
    w.count("split orders trading both ways round");
  if (gap && parts.length === 2) w.count("split orders with an unused leg between");
  if (total > MAX / 2n) w.count("split orders of more than 2^63 in all");
  return true;
};

// Whether a deposit can join `p`'s queue now, by the contract's order of checks. A fresh one meets
// the pool's leasts of size, though not always of tips.
const depositExpect = (p: Pool, d: Deposit): RegExp | true => {
  if (!tipsMet(p, d)) return /shielded-dex: tip too small/;
  if (isQueued(p, { deposit: d })) return /shielded-dex: deposit already queued/;
  return true;
};

// Queues a deposit, or a copy of one queued, which is refused.
const addLiquidity: Action = async (w, wrong) => {
  if (w.pools.size === 0) return false;
  const rng = w.rng;
  // Now and then a pool with a reserve near 2^64, where a deposit may not fit.
  const full = w.all().filter((q) => q.reserves.a > MAX / 2n || q.reserves.b > MAX / 2n);
  const p = full.length > 0 && rng.chance(0.25) ? rng.pick(full) : rng.pick(w.all());
  const copies = p.queue.flatMap((e) => ("deposit" in e ? [e.deposit] : []));
  const d = rng.chance(0.1) && copies.length > 0 ? rng.pick(copies) : freshDeposit(w, p);
  const run =
    (x = d, coinA = x.amountA + x.tipA, coinB = x.amountB + x.tipB, id = p.id, tokenA = p.terms.tokenA) => () =>
      w.run("addLiquidity", id, x, wrapped(tokenA, coinA), wrapped(p.terms.tokenB, coinB));
  const expect = depositExpect(p, d);
  if (expect !== true) {
    await w.refuse(expect, run(), true);
    return true;
  }
  if (wrong) {
    const changed = (change: Partial<Deposit>) => run({ ...d, ...change });
    const options = [
      run(d, d.amountA + d.tipA - 1n),
      run(d, d.amountA + d.tipA, d.amountB + d.tipB + 1n),
      run(d, d.amountA + d.tipA, d.amountB + d.tipB, p.id, p.terms.tokenB),
      changed({ amountA: 0n }),
      changed({ amountB: 0n }),
      changed({ leastShares: 0n }),
      changed({ to: ZERO_KEY }),
      run(d, d.amountA + d.tipA, d.amountB + d.tipB, poolId({ ...p.terms, leastShares: p.terms.leastShares + 1n })),
    ];
    // Paid without its tips.
    if (d.tipA > 0n) options.push(run(d, d.amountA));
    if (d.tipB > 0n) options.push(run(d, d.amountA + d.tipA, d.amountB));
    if (p.terms.leastShares > 1n) options.push(changed({ leastShares: p.terms.leastShares - 1n }));
    const { leastA, leastB, leastTipA, leastTipB } = p.terms;
    if (leastA > 1n && leastB > 1n)
      options.push(changed({ amountA: leastA - 1n, amountB: leastB - 1n }));
    if (leastTipA > 0n && leastTipB > 0n)
      options.push(changed({ tipA: leastTipA - 1n, tipB: leastTipB - 1n }));
    await w.refuse(REFUSED, rng.pick(options));
    return true;
  }
  await run()();
  w.join(p, { deposit: d });
  w.count("deposits queued");
  if (d.tipA === 0n || d.tipB === 0n) w.count("deposits tipping one side or none");
  return true;
};

// Some of the shares in circulation, at least the pool's least, if there are that many.
const someShares = (w: World, p: Pool, budget = p.circulating) => {
  const least = p.terms.leastShares > 1n ? p.terms.leastShares : 1n;
  if (budget < least) return undefined;
  if (w.rng.chance(0.1)) return budget;
  return w.rng.big(least, least + (budget - least) / BigInt(1 + w.rng.int(8)));
};
const freshWithdrawal = (w: World, p: Pool, shares: bigint): Withdrawal => ({
  shares,
  ...withdrawalTips(w, p, shares),
  to: freshKey(w),
  salt: w.rng.big(0n, MAX),
});

// Queues a withdrawal, handing in a share coin, or a copy of one queued, which is refused.
const removeLiquidity: Action = async (w, wrong) => {
  const ready = w.all().filter((p) => someShares(w, p) !== undefined);
  if (ready.length === 0) return false;
  const rng = w.rng;
  const p = rng.pick(ready);
  const copies = p.queue.flatMap((e) => ("withdrawal" in e ? [e.withdrawal] : []));
  const x = rng.chance(0.1) && copies.length > 0 ? rng.pick(copies) : freshWithdrawal(w, p, someShares(w, p)!);
  const run = (v = x, coin = shareCoin(p.id, v.shares), id = p.id) => () => w.run(
    "removeLiquidity",
    id,
    v,
    coin,
  );
  if (isQueued(p, { withdrawal: x })) {
    await w.refuse(/shielded-dex: withdrawal already queued/, run(), true);
    return true;
  }
  if (wrong) {
    const other = w.all().find((q) => q !== p);
    const options = [
      run(x, shareCoin(p.id, x.shares - 1n)),
      run(x, shareCoin(p.id, x.shares + 1n)),
      run(x, wrapped(p.terms.tokenA, x.shares)),
      run({ ...x, shares: 0n }, shareCoin(p.id, 0n)),
      run({ ...x, to: ZERO_KEY }),
      run(x, shareCoin(p.id, x.shares), poolId({ ...p.terms, feeBps: p.terms.feeBps ^ 1n })),
    ];
    if (other) options.push(run(x, shareCoin(other.id, x.shares)));
    if (p.terms.leastShares > 1n) {
      const fewer = p.terms.leastShares - 1n;
      options.push(run({ ...x, shares: fewer }, shareCoin(p.id, fewer)));
    }
    const { leastTipA, leastTipB } = p.terms;
    // Either one short is refused, however large the other.
    if (leastTipA > 0n) options.push(run({ ...x, tipA: leastTipA - 1n, tipB: rng.chance(0.5) ? MAX : x.tipB }));
    if (leastTipB > 0n) options.push(run({ ...x, tipA: rng.chance(0.5) ? MAX : x.tipA, tipB: leastTipB - 1n }));
    await w.refuse(REFUSED, rng.pick(options));
    return true;
  }
  await run()();
  p.circulating -= x.shares;
  w.join(p, { withdrawal: x });
  w.count("withdrawals queued");
  return true;
};

// The honest settlement of what's next on a pool as `view` has it: one to three orders, with
// unused slots in random places after the first, or a deposit or a withdrawal alone, tipping
// `tipsTo`.
type Used = { entry: Entry; outcome: EntryOutcome; turn: bigint };
type Plan = { p: Pool; pre: View; post: View; nonce: bigint; tipsTo: { bytes: Uint8Array } } & (
  | { kind: "orders"; used: Used[]; layout: Slot[]; split: boolean }
  | { kind: "deposit"; deposit: Deposit; outcome: DepositOutcome }
  | { kind: "withdrawal"; withdrawal: Withdrawal; outcome: WithdrawalOutcome }
);
const plan = (w: World, p: Pool, pre: View): Plan => {
  const head = pre.queue[0]!;
  const nonce = w.rng.big(0n, MAX);
  const tipsTo = freshKey(w);
  if ("deposit" in head) {
    const outcome = depositOutcome(pre.reserves, head.deposit);
    const post = { ...pre, reserves: outcome.reserves, next: pre.next + 1n, queue: pre.queue.slice(1) };
    return { p, pre, post, nonce, tipsTo, kind: "deposit", deposit: head.deposit, outcome };
  }
  if ("withdrawal" in head) {
    const outcome = withdrawalOutcome(pre.reserves, head.withdrawal);
    const post = { ...pre, reserves: outcome.reserves, next: pre.next + 1n, queue: pre.queue.slice(1) };
    return { p, pre, post, nonce, tipsTo, kind: "withdrawal", withdrawal: head.withdrawal, outcome };
  }
  let run = 0;
  while (run < 3 && run < pre.queue.length && "order" in pre.queue[run]!) run++;
  // As many as can go, half the time, and otherwise fewer.
  const count = w.rng.chance(0.5) ? run : 1 + w.rng.int(run);
  let reserves = pre.reserves;
  const used: Used[] = [];
  // One call can't pay out more than 2^64 - 1 of a token, tips included, so an order that would
  // is left for the next.
  const paying = new Map<string, bigint>();
  const add = (token: Uint8Array, amount: bigint) => {
    const total = (paying.get(hex(token)) ?? 0n) + amount;
    paying.set(hex(token), total);
    return total <= MAX;
  };
  let split = false;
  for (const [i, e] of pre.queue.slice(0, count).entries()) {
    const entry = e as Entry;
    const turn = pre.next + BigInt(i);
    const outcome = entryOutcome(p, reserves, entry, turn);
    const before = new Map(paying);
    const { slot } = outcome;
    const coin = outcome.kind === "refund" ? add(entry.order.sells, entry.left) : add(entry.order.buys, slot.amountOut);
    const tip = add(entry.order.sells, outcome.tipped);
    if (!coin || !tip) {
      paying.clear();
      for (const [k, v] of before) paying.set(k, v);
      split = true;
      break;
    }
    used.push({ entry, outcome, turn });
    reserves = outcome.reserves;
  }
  const settled = used.map((u) => u.outcome.slot);
  // Two orders may sit in slots 0 and 1, or 0 and 2.
  const spread = settled.length === 2 && w.rng.chance(0.5);
  const layout = spread ? [settled[0]!, UNUSED, settled[1]!] : slots(...settled);
  const post = { reserves, next: pre.next + BigInt(used.length), queue: pre.queue.slice(used.length) };
  return { p, pre, post, nonce, tipsTo, kind: "orders", used, layout, split };
};

const prove = (w: World, s: Plan, state = w.state) => {
  const id = s.p.id;
  if (s.kind === "orders") return callAt(w.time, state, "settle", id, s.layout, s.nonce, s.tipsTo);
  if (s.kind === "deposit") {
    const { shares, takeA, takeB } = s.outcome;
    return callAt(w.time, state, "settleDeposit", id, s.deposit, shares, takeA, takeB, s.nonce, s.tipsTo);
  }
  const { outA, outB } = s.outcome;
  return callAt(w.time, state, "settleWithdrawal", id, s.withdrawal, outA, outB, s.nonce, s.tipsTo);
};

// Checks the tips a call paid: exactly these, all to `tipsTo`.
const checkTips = (w: World, calls: Call[], want: Map<string, bigint>, tipsTo: { bytes: Uint8Array }) => {
  const { tips, to: recipients } = tipsOf(calls);
  assert.deepEqual(tips, want, "the tips aren't what the turns earn");
  assert.deepEqual(recipients, want.size > 0 ? [hex(tipsTo.bytes)] : [], "a tip went astray");
  if (want.size > 0) w.count("settlements paying tips");
};

// What a landed settlement does to the model, after checking each coin and tip it paid.
const apply = (w: World, s: Plan, calls: Call[], program: Program) => {
  const p = s.p;
  assert.equal(p.next, s.pre.next, "a settlement landed out of turn");
  assert.deepEqual(p.reserves, s.pre.reserves, "a settlement landed on other reserves");
  const coins = minted(calls);
  const shields = paidThroughWrapper(calls);
  const mints = sharesMinted(calls);
  if (s.kind === "orders") {
    let paid = 0;
    for (const { entry, outcome: o, turn } of s.used) {
      const { order } = entry;
      const life = w.lifeOf(entry);
      const sold = life.sold + o.slot.part;
      const tipped = life.tipped + o.tipped;
      w.count(
        o.kind === "whole" ? "fills whole" : o.kind === "part" ? "fills in part" : o.kind === "missed" ? "rests unfilled" : "refunds at their turn",
      );
      if (entry.origin !== 0n) {
        w.count(`requeued entries: ${o.kind}`);
        w.life.delete(idOf(entry));
      }
      if (o.kind === "whole" && entry.origin !== 0n && sold === order.amountIn) w.count("orders filled whole over several turns");
      if (o.turnTip > 0n && o.turnTip === entry.tip) w.count("first turns taking all of a tip");
      if (o.slot.tipShare > 0n && o.slot.tipShare * entry.left !== (entry.tip - o.turnTip) * o.slot.part) w.count("tip shares rounded down");
      w.paid(entry);
      if (o.kind === "whole" || o.kind === "part") {
        // A fill pays exactly the pool's offer, and an order filled whole at least its leastOut.
        if (o.kind === "whole" && entry.origin === 0n) assert.ok(o.slot.amountOut >= order.leastOut);
      }
      if (o.kind !== "missed") {
        const [token, value] =
          o.kind === "refund" ? [order.sells, entry.left] : [order.buys, o.slot.amountOut];
        assert.deepEqual(
          [coins[paid]!.token, coins[paid]!.value],
          [hex(token), value],
          `turn ${turn} paid the wrong coin`,
        );
        assert.equal(
          coins[paid]!.commitment,
          payout(entry, token, value, s.nonce, turn),
          `turn ${turn} paid the wrong key or nonce`,
        );
        assert.deepEqual(shields[paid], shieldOf(entry, token, value, s.nonce, turn));
        paid++;
        const size = value > 1n << 60n ? "past 2^60" : value > 1n << 32n ? "past 2^32" : "up to 2^32";
        w.count(`payouts ${size}`);
        const whole = forwardIn(p, order) ? p.reserves.b : p.reserves.a;
        if (o.kind !== "refund" && value === whole) w.count("fills of a whole reserve");
      }
      if (o.rests) {
        // Over its life so far, what it sold and has left is all it sells, and the same of its tip.
        assert.equal(sold + o.rests.left, order.amountIn, "an order's parts don't add up");
        assert.equal(tipped + o.rests.tip, order.tip, "an order's tips don't add up");
        if (idOf(o.rests) === idOf(entry)) w.count("unfilled entries resting under the same id");
        w.rest(p, o.rests, { sold, tipped });
      } else {
        // It's left for good, and tipped all of its tip.
        assert.equal(tipped, order.tip, "an order that left didn't tip exactly its tip");
        if (o.kind === "whole") assert.equal(sold, order.amountIn);
      }
      if (w.all().some((q) => q !== p && isQueued(q, entry)) || w.restsAny(order))
        w.count("copies settled while another is queued or rests");
      p.reserves = o.reserves;
    }
    assert.equal(coins.length, paid);
    assert.deepEqual(mints, []);
    // What rests is published, entry by entry, so a follower needs no replay.
    const rests = s.used.flatMap((u) => (u.outcome.rests ? [{ id: idOf(u.entry), left: u.outcome.rests.left, tip: u.outcome.rests.tip, origin: u.outcome.rests.origin }] : []));
    assert.deepEqual(restsPublished(program), rests, "the rests published aren't what rested");
    const tips = byToken(s.used.map((u) => [u.entry.order.sells, u.outcome.tipped]));
    checkTips(w, calls, tips, s.tipsTo);
    w.count(`settlements of ${s.used.length}`);
  } else if (s.kind === "deposit") {
    const { deposit: d, outcome: o } = s;
    const id = depositId(d);
    const turn = s.pre.next;
    w.count(o.kind === "minted" ? "deposits minted" : `deposits refunded: ${o.kind}`);
    if (o.kind === "minted") {
      assert.ok(o.shares >= d.leastShares, "a deposit minted less than it asked");
      assert.deepEqual(mints.map((m) => [m.domain, m.value]), [[hex(p.id), o.shares]]);
      const own = calls.at(-1)!.effects.claimedShieldedSpends;
      assert.ok(
        own.includes(shareCommitment(p.id, o.shares, entryNonce(s.nonce, id, turn), d.to.bytes)),
        "the shares went astray",
      );
      p.circulating += o.shares;
    } else assert.deepEqual(mints, []);
    // What the shares don't need comes back, each token under its own nonce, and the tips go to
    // the settler, minted or not.
    const refunds = [
      ...(o.refundA > 0n ? [[p.terms.tokenA, o.refundA, 1] as const] : []),
      ...(o.refundB > 0n ? [[p.terms.tokenB, o.refundB, 2] as const] : []),
    ];
    assert.deepEqual(coins.map((c) => [c.token, c.value]), refunds.map(([t, v]) => [hex(t), v]));
    for (const [i, [token, value, index]] of refunds.entries()) {
      assert.equal(
        coins[i]!.commitment,
        wrappedCommitment(d.to.bytes, token, value, entryNonce(s.nonce, id, turn, index)),
      );
    }
    checkTips(w, calls, byToken([[p.terms.tokenA, d.tipA], [p.terms.tokenB, d.tipB]]), s.tipsTo);
    if (o.kind === "minted" && (o.refundA > 0n || o.refundB > 0n)) w.count(
      "deposits minted with change",
    );
    if (o.kind !== "minted" && d.tipA + d.tipB > 0n) w.count("deposits refunded paying tips");
    w.paid({ deposit: d });
    p.reserves = o.reserves;
  } else {
    const { withdrawal: x, outcome: o } = s;
    const id = withdrawalId(x);
    // Each side pays `to` what's left once its tip is taken, if anything.
    const outs = [
      ...(o.toA > 0n ? [[p.terms.tokenA, o.toA, 0] as const] : []),
      ...(o.toB > 0n ? [[p.terms.tokenB, o.toB, 1] as const] : []),
    ];
    assert.deepEqual(coins.map((c) => [c.token, c.value]), outs.map(([t, v]) => [hex(t), v]));
    for (const [i, [token, value, index]] of outs.entries()) {
      assert.equal(
        coins[i]!.commitment,
        wrappedCommitment(x.to.bytes, token, value, entryNonce(s.nonce, id, s.pre.next, index)),
      );
    }
    checkTips(w, calls, byToken([[p.terms.tokenA, o.tipA], [p.terms.tokenB, o.tipB]]), s.tipsTo);
    assert.deepEqual(mints, []);
    w.count(outs.length === 2 ? "withdrawals paid" : "withdrawals paid in one token or none");
    if ((o.outA > 0n && o.toA === 0n) || (o.outB > 0n && o.toB === 0n))
      w.count("withdrawals tipping all of a side");
    w.paid({ withdrawal: x });
    p.reserves = o.reserves;
  }
  assert.deepEqual(p.reserves, s.post.reserves);
  p.queue.splice(0, s.pre.queue.length - s.post.queue.length);
  p.next = s.post.next;
  if (p.reserves.a === 0n || p.reserves.b === 0n) w.count("settlements leaving a reserve at 0");
};

// A slot for an entry stating `part` of it, with the amount and tip share that part would earn at
// these reserves, so that only the part is wrong.
const statingPart = (p: Pool, r: Reserves, slot: Slot, turnTip: bigint, part: bigint): Slot => {
  const forward = forwardIn(p, slot.order);
  const [reserveIn, reserveOut] = forward ? [r.a, r.b] : [r.b, r.a];
  const offer = offerFor(p.terms, r.shares, forward, reserveIn, reserveOut, part);
  const pot = slot.tip - turnTip;
  return {
    ...slot,
    part,
    amountOut: largest(reserveOut, (k) => offers(offer, k)),
    tipShare: largest(pot, (k) => k * slot.left <= pot * part),
  };
};
// The honest slot for an entry at these reserves, or nothing stated, for one of other tokens.
const dueSlot = (p: Pool, r: Reserves, e: Entry, turn: bigint): Slot =>
  tradesTokensOf(p.terms, e.order) ? entryOutcome(p, r, e, turn).slot : { ...e, part: 0n, amountOut: 0n, tipShare: 0n };

// Breaks an honest settlement of orders in one of the ways a settler might try.
const brokenOrders = (w: World, s: Plan & { kind: "orders" }): Slot[] => {
  const rng = w.rng;
  const p = s.p;
  const r = p.reserves;
  const first = s.used[0]!;
  const slot = first.outcome.slot;
  const { order, left, part } = slot;
  const pot = slot.tip - first.outcome.turnTip;
  const least = leastOf(p, order);
  const statedPart = (x: bigint) => statingPart(p, r, slot, first.outcome.turnTip, clamp(x, 0n, MAX));
  const options: (() => Slot[])[] = [
    // Another part, each with what it would earn: a unit more or less, none, all, the least.
    () => [statedPart(part + 1n)],
    () => [statedPart(part - 1n)],
    () => [statedPart(0n)],
    () => [statedPart(left)],
    () => [statedPart(least)],
    () => [statedPart(left - least)],
    // Another amount out: a unit more or less, or none.
    () => [{ ...slot, amountOut: slot.amountOut + 1n }],
    () => [{ ...slot, amountOut: slot.amountOut - 1n }],
    () => [{ ...slot, amountOut: 0n }],
    // Another share of the tip: a unit more or less, none, or all.
    () => [{ ...slot, tipShare: slot.tipShare + 1n }],
    () => [{ ...slot, tipShare: slot.tipShare - 1n }],
    () => [{ ...slot, tipShare: 0n }],
    () => [{ ...slot, tipShare: pot }],
    // Another entry of the order: more or less left, or of its tip, or another origin.
    () => [{ ...slot, left: left + rng.pick([1n, -1n]) }],
    () => [{ ...slot, tip: slot.tip + rng.pick([1n, -1n]) }],
    () => [{ ...slot, origin: slot.origin === 0n ? originOf(p.id, p.next) : rng.pick([0n, slot.origin ^ 1n]) }],
    // Any field of the order changed.
    () => {
      const change = rng.pick<Partial<Order>>([
        { cancelHash: order.cancelHash ^ 1n },
        { to: freshKey(w) },
        { leastOut: order.leastOut + 1n },
        { waits: !order.waits },
        { amountIn: order.amountIn ^ 1n },
        { tip: order.tip ^ 1n },
        { sells: order.buys, buys: order.sells },
        { buys: order.sells },
      ]);
      return [{ ...slot, order: { ...order, ...change } }];
    },
    // The first slot unused.
    () => [UNUSED, slot, UNUSED],
    // The same entry twice.
    () => [slot, dueSlot(p, first.outcome.reserves, first.entry, first.turn + 1n)],
    // An entry nobody placed, another pool's, or a resting one.
    () => {
      const other = w.all().find((q) => q !== p && q.queue.length > 0 && "order" in q.queue[0]!);
      const candidates = [
        other ? (other.queue[0] as Entry) : undefined,
        [...w.resting.values()][0]?.entry,
        placed({ ...order, cancelHash: rng.big(0n, MAX) }),
      ];
      const e = rng.pick(candidates.filter((x) => x !== undefined));
      return [dueSlot(p, r, e, p.next)];
    },
  ];
  // Out of turn: the next entry behind the first, or skipping one.
  const behind = p.queue.slice(1).flatMap((e) => ("order" in e ? [e] : []));
  if (behind.length > 0) options.push(() => [dueSlot(p, r, behind[0]!, p.next)]);
  if (behind.length > 1 && "order" in p.queue[1]!) {
    options.push(() => [slot, dueSlot(p, first.outcome.reserves, behind[1]!, p.next + 1n)]);
  }
  // A later slot a unit off, priced at what the first left.
  if (s.used.length > 1) {
    const second = s.used[1]!.outcome.slot;
    options.push(
      () => [slot, { ...second, amountOut: second.amountOut + 1n }],
      () => [slot, { ...second, tipShare: second.tipShare + 1n }],
      () => [slot, statingPart(p, first.outcome.reserves, second, s.used[1]!.outcome.turnTip, second.part + 1n)],
    );
  }
  // Every amount a Uint<64>, so the call gets as far as the checks.
  const capped = (x: Slot) => ({
    ...x,
    left: clamp(x.left, 0n, MAX),
    tip: clamp(x.tip, 0n, MAX),
    part: clamp(x.part, 0n, MAX),
    amountOut: clamp(x.amountOut, 0n, MAX),
    tipShare: clamp(x.tipShare, 0n, MAX),
  });
  return slots(...rng.pick(options)().map(capped));
};
const big = (_: string, v: unknown) =>
  typeof v === "bigint" ? `${v}` : v instanceof Uint8Array ? hex(v) : v;

// Breaks an honest settlement of a deposit or withdrawal.
const brokenEntry = (w: World, s: Plan & { kind: "deposit" | "withdrawal" }) => {
  const rng = w.rng;
  const p = s.p;
  const id = p.id;
  const at = (circuit: "settleDeposit" | "settleWithdrawal", ...args: unknown[]) => () => w.run(
    circuit,
    id,
    ...args,
    s.nonce,
    s.tipsTo,
  );
  // Each with whether it names an entry that isn't queued, which the lookup refuses first.
  const options: [() => Promise<unknown>, boolean][] = [];
  // A later deposit or withdrawal, out of turn.
  const later = p.queue.slice(1).find((e) => !("order" in e));
  if (later && "deposit" in later) {
    const o = depositOutcome(p.reserves, later.deposit);
    options.push([at("settleDeposit", later.deposit, o.shares, o.takeA, o.takeB), false]);
  } else if (later && "withdrawal" in later) {
    const o = withdrawalOutcome(p.reserves, later.withdrawal);
    options.push([at("settleWithdrawal", later.withdrawal, o.outA, o.outB), false]);
  }
  if (s.kind === "deposit") {
    const { deposit: d, outcome: o } = s;
    const go = (more: { d?: Deposit; shares?: bigint; takeA?: bigint; takeB?: bigint }) =>
      at(
        "settleDeposit",
        more.d ?? d,
        more.shares ?? o.shares,
        more.takeA ?? o.takeA,
        more.takeB ?? o.takeB,
      );
    options.push([go({ shares: o.shares + 1n }), false]);
    if (o.shares > 0n) options.push([go({ shares: o.shares - 1n }), false]);
    // The takes are checked whenever the shares are enough and fit.
    if (o.kind === "minted" || o.kind === "too full") {
      options.push([go({ takeA: o.takeA + 1n }), false], [go({ takeB: o.takeB + 1n }), false]);
      if (o.takeA > 0n) options.push([go({ takeA: o.takeA - 1n }), false]);
      if (o.takeB > 0n) options.push([go({ takeB: o.takeB - 1n }), false]);
    }
    const change = rng.pick<Partial<Deposit>>(
      [
        { amountA: d.amountA ^ 1n },
        { amountB: d.amountB ^ 1n },
        { tipA: d.tipA ^ 1n },
        { tipB: d.tipB ^ 1n },
        { leastShares: d.leastShares ^ 1n },
        { to: freshKey(w) },
        { salt: d.salt ^ 1n },
      ],
    );
    options.push([go({ d: { ...d, ...change } }), true]);
    // Settled as a withdrawal of the same fields.
    options.push([at("settleWithdrawal", { shares: d.amountA, tipA: d.tipA, tipB: d.tipB, to: d.to, salt: d.salt }, 0n, 0n), true]);
  } else {
    const { withdrawal: x, outcome: o } = s;
    const go = (more: { x?: Withdrawal; outA?: bigint; outB?: bigint }) => at(
      "settleWithdrawal",
      more.x ?? x,
      more.outA ?? o.outA,
      more.outB ?? o.outB,
    );
    options.push([go({ outA: o.outA + 1n }), false], [go({ outB: o.outB + 1n }), false]);
    if (o.outA > 0n) options.push([go({ outA: o.outA - 1n }), false]);
    if (o.outB > 0n) options.push([go({ outB: o.outB - 1n }), false]);
    const change = rng.pick<Partial<Withdrawal>>(
      [
        { shares: x.shares ^ 1n },
        { tipA: x.tipA ^ 1n },
        { tipB: x.tipB ^ 1n },
        { to: freshKey(w) },
        { salt: x.salt ^ 1n },
      ],
    );
    options.push([go({ x: { ...x, ...change } }), true]);
    // Settled as a deposit, or as an order.
    options.push([
      at(
        "settleDeposit",
        { amountA: x.shares, amountB: 0n, tipA: x.tipA, tipB: x.tipB, leastShares: 0n, to: x.to, salt: x.salt },
        0n,
        0n,
        0n,
      ),
      true,
    ]);
  }
  // An order slot where the entry is.
  const order = orderIn(p.terms, true, 1n, 0n, 1n, false, SHIELDED_RECIPIENT, 1n);
  options.push([() => w.run("settle", id, slots({ ...placed(order), part: 0n, amountOut: 0n, tipShare: 0n }), s.nonce, s.tipsTo), true]);
  return rng.pick(options);
};

// The tips of an honest settlement sent to no one, which is refused.
const toNoOne = (w: World, s: Plan) => {
  const zero = { bytes: new Uint8Array(32) };
  return () => prove(w, { ...s, tipsTo: zero }).then((out) => w.take(out.state, out.calls, "settle"));
};

// The runtime's refusal to look up an id a queue doesn't hold. Only a slot naming an entry that
// isn't queued, at its point in the settlement, may get it.
const NOT_QUEUED = /expected a cell, received null/;
// Whether some used slot names an entry the queue no longer holds when its turn comes: one that
// isn't queued, or one an earlier slot took.
// A slot with a value past 2^64 - 1 names no entry: the call is refused on its type first.
const typed = (x: Slot) => [x.order.amountIn, x.order.tip, x.order.leastOut, x.left, x.tip].every((v) => v >= 0n && v <= MAX);
const namesMissing = (p: Pool, layout: Slot[]) => {
  const held = new Set(p.queue.map(idOf));
  for (const x of layout) {
    if (x.order.amountIn === 0n) continue;
    if (!typed(x)) return true;
    const id = entryId(x.order, x.left, x.tip, x.origin);
    if (!held.has(id)) return true;
    held.delete(id);
  }
  return false;
};
// Checks a broken settlement's refusal against what it names: a lookup that fails only for an
// entry that isn't queued, and always for a first slot that names one.
const checkLookup = (w: World, p: Pool, layout: Slot[], message: string) => {
  const first = layout[0]!;
  const firstMissing = first.order.amountIn > 0n && typed(first) && !p.queue.some((q) => idOf(q) === entryId(first.order, first.left, first.tip, first.origin));
  if (NOT_QUEUED.test(message)) {
    assert.ok(namesMissing(p, layout), "a lookup failed for an entry that's queued");
    w.count("lookups refused for entries not queued");
  }
  if (firstMissing) assert.match(message, NOT_QUEUED, "a first slot naming no queued entry got past its lookup");
};

const settle: Action = async (w, wrong) => {
  const ready = w.all().filter((p) => p.queue.length > 0);
  if (ready.length === 0) return false;
  const p = w.rng.pick(ready);
  const s = plan(w, p, viewOf(p));
  // Often a few broken ones first, which must change nothing, and then the honest one.
  if (wrong || w.rng.chance(0.4)) {
    if (s.kind === "orders") {
      for (let i = 0; i < 3; i++) {
        const bad = brokenOrders(w, s);
        // A capped amount could land on the honest one, or the first of it, which settles fewer:
        // then it isn't broken.
        const text = (x: Slot[]) => JSON.stringify(x, big);
        const used = bad.filter((x) => x.order.amountIn > 0n);
        const honest = s.used.slice(0, used.length).map((u) => u.outcome.slot);
        if (bad[0]!.order.amountIn > 0n && text(used) === text(honest)) continue;
        const message = await w.refuse(REFUSED, () => w.run("settle", p.id, bad, s.nonce, s.tipsTo));
        checkLookup(w, p, bad, message);
      }
      // An entry not filled whole can't be filled whole, with what that would pay, nor one filled
      // in part with one unit more.
      const first = s.used[0]!;
      const { slot, turnTip } = first.outcome;
      if (slot.part < slot.left) {
        const whole = slots(statingPart(p, p.reserves, slot, turnTip, slot.left));
        await w.refuse(/less than the order accepts/, () => w.run("settle", p.id, whole, s.nonce, s.tipsTo));
        w.count("entries refused a whole fill they don't accept");
      }
      if (slot.part > 0n && slot.part < slot.left) {
        const more = slots(statingPart(p, p.reserves, slot, turnTip, slot.part + 1n));
        await w.refuse(REFUSED, () => w.run("settle", p.id, more, s.nonce, s.tipsTo));
        w.count("parts refused one unit more");
      }
    } else {
      for (let i = 0; i < 3; i++) {
        const [broken, misses] = brokenEntry(w, s);
        const message = await w.refuse(REFUSED, broken);
        assert.equal(NOT_QUEUED.test(message), misses, `a deposit or withdrawal's lookup: ${message.slice(0, 80)}`);
        if (misses) w.count("lookups refused for entries not queued");
      }
      // Nor can an order behind it go first.
      const behind = p.queue.flatMap((e) => ("order" in e ? [e] : []))[0];
      if (behind) {
        const early = slots(dueSlot(p, p.reserves, behind, p.next));
        const run = () => w.run("settle", p.id, early, s.nonce, s.tipsTo);
        await w.refuse(/shielded-dex: not the next order/, run);
      }
    }
    // Nor can its tips go to no one.
    await w.refuse(/shielded-dex: zero recipient/, toNoOne(w, s));
    if (wrong) return true;
  }
  if (s.kind === "orders" && s.split) {
    // The one more order it left out would pay more than 2^64 - 1 of a token in all.
    const more = s.used.length + 1;
    const all = p.queue.slice(0, more) as Entry[];
    let r = p.reserves;
    const full = all.map((e, i) => {
      const o = entryOutcome(p, r, e, p.next + BigInt(i));
      r = o.reserves;
      return o.slot;
    });
    await w.refuse(
      /arithmetic overflow/,
      () => w.run("settle", p.id, slots(...full), s.nonce, s.tipsTo),
      true,
    );
    w.count("settlements split to stay within 2^64 - 1 out");
  }
  const out = await prove(w, s);
  w.take(
    out.state,
    out.calls,
    s.kind === "orders" ? "settle" : s.kind === "deposit" ? "settleDeposit" : "settleWithdrawal",
  );
  apply(w, s, out.calls, out.transcript.program);
  return true;
};

// What queueing a resting entry again on `p` should do now, by the contract's order of checks.
// Any pool of its tokens will do, if what's left meets its least and the entry isn't queued there.
const requeueExpect = (w: World, p: Pool, e: Entry) => {
  if (!tradesTokensOf(p.terms, e.order)) return /shielded-dex: not the pool's tokens/;
  if (e.left < leastOf(p, e.order)) return /shielded-dex: order too small/;
  if (w.cancelled.has(orderId(e.order))) return /shielded-dex: order cancelled/;
  if (isQueued(p, e)) return /shielded-dex: order already queued/;
  if (!w.resting.has(idOf(e))) return /shielded-dex: order isn't resting/;
  return true;
};
const applyRequeue = (w: World, p: Pool, e: Entry, calls: Call[]) => {
  assert.deepEqual(minted(calls), []);
  assert.deepEqual(tipsOf(calls).tips, new Map(), "a requeue paid a tip");
  const id = idOf(e);
  const from = w.resting.get(id)!.pool;
  w.resting.delete(id);
  // It keeps its id, and its place among what's unpaid.
  p.queue.push(e);
  w.count("requeues");
  if (e.tip > 0n) w.count("requeues keeping a tip");
  if (from !== p) w.count("requeues into another pool");
  if (forwardIn(p, e.order) !== forwardIn(from, e.order)) w.count("requeues into a pool the other way round");
  if (w.all().some((q) => q.queue.some((x) => "order" in x && x !== e && orderId(x.order) === orderId(e.order))))
    w.count("requeues while a copy is queued");
};

// A resting entry's `left`, `tip` or `origin` changed: an entry that isn't resting.
const misstated = (w: World, e: Entry): Entry => {
  const rng = w.rng;
  return rng.pick<Entry>([
    { ...e, left: e.left + 1n },
    { ...e, left: e.left - 1n },
    { ...e, tip: e.tip + 1n },
    ...(e.tip > 0n ? [{ ...e, tip: e.tip - 1n }] : []),
    { ...e, origin: e.origin ^ 1n },
    { ...e, origin: 0n },
    { ...e, left: e.order.amountIn, tip: e.order.tip },
  ]);
};

const requeue: Action = async (w, wrong) => {
  const rng = w.rng;
  const resting = [...w.resting.values()].map(({ entry }) => entry);
  if (resting.length === 0 && !wrong) return false;
  // Broken: a queued entry, one nobody placed, a resting one misstated, or one on a pool it can't
  // join. Often one whose order has a copy queued somewhere, if there is one.
  const copied = resting.filter((e) => w.all().some((q) => q.queue.some((x) => "order" in x && orderId(x.order) === orderId(e.order))));
  // As a settler would, often an entry that would fill some now on a pool it can join, which may
  // not be the one it rested in.
  const filling = wrong ? [] : resting.flatMap((r) => poolsFor(w, r.order).filter(
    (q) => requeueExpect(w, q, r) === true && settleEntry(q.terms, projected(q), r).slot.part > 0n,
  ).map((q) => [r, q] as const));
  if (filling.length > 0 && rng.chance(0.8)) {
    // Now and then into a pool holding its tokens the other way round, if one would fill it.
    const turned = filling.filter(([r, q]) => forwardIn(q, r.order) !== forwardIn(w.resting.get(idOf(r))!.pool, r.order));
    const [r, q] = rng.pick(turned.length > 0 && rng.chance(0.3) ? turned : filling);
    const out = await runRequeue(w, q, r);
    applyRequeue(w, q, r, out.calls);
    w.count("requeues of entries that would fill");
    return true;
  }
  let e: Entry;
  if (resting.length > 0 && (!wrong || rng.chance(0.5))) {
    e = rng.pick(copied.length > 0 && rng.chance(0.5) ? copied : resting);
  } else if (resting.length > 0 && rng.chance(0.5)) {
    e = misstated(w, rng.pick(resting));
  } else {
    e = rng.pick([...knownEntries(w), placed(freshOrder(w, rng.pick(w.all())))]);
  }
  e = { ...e, left: clamp(e.left, 0n, MAX), tip: clamp(e.tip, 0n, MAX) };
  // Mostly a pool of its tokens, any of them, and sometimes any pool.
  const fits = poolsFor(w, e.order);
  const p = !wrong && fits.length > 0 && rng.chance(0.85) ? rng.pick(fits) : rng.pick(w.all());
  const expect = requeueExpect(w, p, e);
  if (expect !== true) {
    await w.refuse(expect, () => runRequeue(w, p, e), true);
    w.count(`requeues refused: ${expect.source.replace("shielded-dex: ", "")}`);
    return true;
  }
  if (wrong) {
    // A pool nobody created.
    const nowhere = { ...p, id: poolId({ ...p.terms, feeBps: p.terms.feeBps ^ 1n }) };
    await w.refuse(/shielded-dex: no pool/, () => runRequeue(w, nowhere, e));
    return true;
  }
  const out = await runRequeue(w, p, e);
  applyRequeue(w, p, e, out.calls);
  return true;
};

// What cancelling entry `e` naming `p` with or without its secret should do now: mark its order,
// refund it, or fail. Queued on `p`, it's marked, even if an entry of it rests; otherwise if it
// rests it's refunded, whichever pool is named.
const cancelExpect = (w: World, p: Pool, e: Entry, isOwner: boolean): "mark" | "refund" | RegExp => {
  if (isQueued(p, e)) return isOwner ? "mark" : /shielded-dex: not the order's secret/;
  if (!w.resting.has(idOf(e))) return /shielded-dex: order isn't resting/;
  return isOwner || w.cancelled.has(orderId(e.order)) ? "refund" : /shielded-dex: not the order's secret/;
};
// What a landed cancel does to the model, after checking any refund it paid.
type Cancel = "mark" | "refund";
const applyCancel = (
  w: World,
  p: Pool,
  e: Entry,
  what: Cancel,
  nonce: bigint,
  calls: Call[],
) => {
  const mark = orderId(e.order);
  assert.deepEqual(tipsOf(calls).tips, new Map(), "a cancel paid a tip");
  if (what === "mark") {
    assert.deepEqual(minted(calls), []);
    if (w.cancelled.has(mark)) w.count("marks made twice");
    w.cancelled.add(mark);
    w.count("marks");
    if (w.restsAny(e.order)) w.count("marks while an entry rests");
    return;
  }
  // What's left of it and of its tip, in one coin.
  const token = e.order.sells;
  const value = e.left + e.tip;
  const [coin] = minted(calls);
  assert.deepEqual(
    [coin!.token, coin!.value, coin!.commitment],
    [hex(token), value, payout(e, token, value, nonce, CANCELLED)],
  );
  assert.deepEqual(paidThroughWrapper(calls), [shieldOf(e, token, value, nonce, CANCELLED)]);
  const id = idOf(e);
  const life = w.life.get(id)!;
  assert.equal(life.sold + e.left, e.order.amountIn, "a refund isn't what's left");
  assert.equal(life.tipped + e.tip, e.order.tip, "a refund isn't what's left of the tip");
  w.count(w.cancelled.has(mark) ? "marked entries refunded" : "cancels refunded");
  if (life.sold > 0n) w.count("cancels refunding what's left after a fill");
  if (w.resting.get(id)!.pool !== p) w.count("cancels naming another pool");
  if (w.all().some((q) => q.queue.some((x) => "order" in x && orderId(x.order) === mark)))
    w.count("cancels refunded while a copy is queued");
  w.resting.delete(id);
  w.life.delete(id);
  // The mark stays, for every other entry of the order.
  w.paid(e);
};

const cancelOrder: Action = async (w, wrong) => {
  const entries = knownEntries(w);
  if (entries.length === 0) return false;
  const rng = w.rng;
  // Often one whose order has an entry resting and one queued, if there is one.
  const both = entries.filter((e) => w.restsAny(e.order) && w.all().some((q) => q.queue.some((x) => "order" in x && orderId(x.order) === orderId(e.order))));
  // Or one partly filled.
  const partly = entries.filter((x) => x.origin !== 0n && x.left < x.order.amountIn);
  let e = both.length > 0 && rng.chance(0.4) ? rng.pick(both) : partly.length > 0 && rng.chance(0.4) ? rng.pick(partly) : rng.pick(entries);
  // Broken now and then by a misstated entry.
  if (wrong && rng.chance(0.4)) e = misstated(w, e);
  e = { ...e, left: clamp(e.left, 0n, MAX), tip: clamp(e.tip, 0n, MAX) };
  // A pool it's queued on, the one it rested in, or any pool at all.
  const queuedOn = w.all().filter((q) => isQueued(q, e));
  const restedIn = w.resting.get(idOf(e))?.pool;
  const roll = rng.next();
  const p =
    roll < 0.4 && queuedOn.length > 0
      ? rng.pick(queuedOn)
      : roll < 0.7 && restedIn !== undefined
        ? restedIn
        : rng.pick(w.all());
  // Mostly with its secret; a stranger sometimes, and always when broken.
  const isOwner = !wrong && rng.chance(0.8);
  const secret = isOwner ? w.secrets.get(e.order.cancelHash)! : rng.secret();
  const nonce = rng.big(0n, MAX);
  const expect = cancelExpect(w, p, e, isOwner);
  const run = () => w.run("cancelOrder", p.id, e.order, e.left, e.tip, e.origin, secret, nonce);
  if (expect instanceof RegExp) {
    await w.refuse(expect, run, !wrong);
    return true;
  }
  const out = await run();
  applyCancel(w, p, e, expect, nonce, out.calls);
  return true;
};

// Proves entries, requeues and cancels, sometimes copies of them, and sometimes rival settlements
// and one proved on another, against the current state, and lands them in a random order.
const batch: Action = async (w, wrong) => {
  if (w.pools.size === 0 || wrong) return false;
  const rng = w.rng;
  type Out = Awaited<ReturnType<typeof callAt>>;
  type Proved =
    | { kind: "join"; p: Pool; entry: Queued; out: Out }
    | { kind: "split"; parts: Part[]; out: Out }
    | { kind: "settle"; s: Plan; out: Out }
    | { kind: "requeue"; p: Pool; entry: Entry; out: Out }
    | {
        kind: "cancel";
        p: Pool;
        entry: Entry;
        isOwner: boolean;
        what: Cancel;
        nonce: bigint;
        out: Out;
      };
  const proved: Proved[] = [];
  // What withdrawals proved here may hand in, so the model's shares never go below 0.
  const budget = new Map(w.all().map((p) => [p, p.circulating]));
  const join = (p: Pool, entry: Queued) => {
    if ("order" in entry) return callAt(
      w.time,
      w.state,
      "placeOrders",
      legs({ pool: p.id, order: entry.order }),
      wrapped(tokenIn(p, entry.order), cost(entry.order)),
    );
    if ("deposit" in entry) {
      const d = entry.deposit;
      return callAt(
        w.time,
        w.state,
        "addLiquidity",
        p.id,
        d,
        wrapped(p.terms.tokenA, d.amountA + d.tipA),
        wrapped(p.terms.tokenB, d.amountB + d.tipB),
      );
    }
    return callAt(
      w.time,
      w.state,
      "removeLiquidity",
      p.id,
      entry.withdrawal,
      shareCoin(p.id, entry.withdrawal.shares),
    );
  };
  // Orders that sell the same token, on one pool or several, in one call.
  const split = (parts: Part[]) => callAt(
    w.time,
    w.state,
    "placeOrders",
    legs(...parts.map(({ p, order }) => ({ pool: p.id, order }))),
    wrapped(tokenIn(parts[0]!.p, parts[0]!.order), totalOf(parts)),
  );
  for (let i = 0; i < 2 + rng.int(8); i++) {
    const last = rng.chance(0.15) ? proved.at(-1) : undefined;
    if (last?.kind === "split") {
      proved.push({ ...last, out: await split(last.parts) });
      continue;
    }
    if (last?.kind === "join") {
      // A copy of a withdrawal hands in shares too, which the model allows for if it lands.
      if ("withdrawal" in last.entry) {
        const left = budget.get(last.p)!;
        if (left < last.entry.withdrawal.shares) continue;
        budget.set(last.p, left - last.entry.withdrawal.shares);
      }
      proved.push({ ...last, out: await join(last.p, last.entry) });
      continue;
    }
    if (last?.kind === "requeue") {
      proved.push({ ...last, out: await proveRequeue(w, last.p, last.entry) });
      continue;
    }
    if (last?.kind === "cancel") {
      const nonce = rng.big(0n, MAX);
      const secret = last.isOwner ? w.secrets.get(last.entry.order.cancelHash)! : rng.secret();
      proved.push({ ...last, nonce, out: await proveCancel(w, last.p, last.entry, secret, nonce) });
      continue;
    }
    const p = rng.pick(w.all());
    const roll = rng.next();
    if (roll < 0.1) {
      const forward = rng.chance(0.5);
      const pools = sellers(w, forward ? p.terms.tokenA : p.terms.tokenB);
      const parts: Part[] = [{ p, order: freshOrder(w, p, forward) }];
      for (let n = 1 + rng.int(2); n > 0; n--) {
        const { p: q, forward: way } = rng.pick(pools);
        parts.push({ p: q, order: freshOrder(w, q, way) });
      }
      if (totalOf(parts) > MAX) continue;
      proved.push({ kind: "split", parts, out: await split(parts) });
      // Sometimes proved twice, so that only one lands.
      if (rng.chance(0.3)) proved.push({ kind: "split", parts, out: await split(parts) });
    } else if (roll < 0.4) {
      // Now and then a copy of an order queued or resting, on a pool of its tokens.
      const known = knownOrders(w);
      let [q, order] = [p, freshOrder(w, p)];
      if (known.length > 0 && rng.chance(0.25)) {
        order = rng.pick(known);
        const fits = poolsFor(w, order);
        if (fits.length === 0) continue;
        q = rng.pick(fits);
        if (joinExpect(q, order) !== true) continue;
      }
      if (joinExpect(q, order) !== true) continue;
      proved.push({ kind: "join", p: q, entry: placed(order), out: await join(q, placed(order)) });
    } else if (roll < 0.55) {
      const d = freshDeposit(w, p);
      if (depositExpect(p, d) !== true) continue;
      proved.push({ kind: "join", p, entry: { deposit: d }, out: await join(p, { deposit: d }) });
    } else if (roll < 0.7) {
      const shares = someShares(w, p, budget.get(p)!);
      if (shares === undefined) continue;
      budget.set(p, budget.get(p)! - shares);
      const x = freshWithdrawal(w, p, shares);
      proved.push(
        { kind: "join", p, entry: { withdrawal: x }, out: await join(p, { withdrawal: x }) },
      );
    } else if (roll < 0.85 && w.resting.size > 0) {
      // Into any pool of its tokens.
      const { entry } = rng.pick([...w.resting.values()]);
      const q = rng.pick(poolsFor(w, entry.order));
      if (requeueExpect(w, q, entry) === true) proved.push(
        { kind: "requeue", p: q, entry, out: await proveRequeue(w, q, entry) },
      );
    } else {
      const entries = knownEntries(w);
      if (entries.length === 0) continue;
      const entry = rng.pick(entries);
      // Naming a pool it's queued on, or any.
      const queuedOn = w.all().filter((q) => isQueued(q, entry));
      const named = queuedOn.length > 0 && rng.chance(0.5) ? rng.pick(queuedOn) : p;
      const isOwner = rng.chance(0.7);
      const what = cancelExpect(w, named, entry, isOwner);
      if (what instanceof RegExp) continue;
      const nonce = rng.big(0n, MAX);
      const secret = isOwner ? w.secrets.get(entry.order.cancelHash)! : rng.secret();
      proved.push({
        kind: "cancel",
        p: named,
        entry,
        isOwner,
        what,
        nonce,
        out: await proveCancel(w, named, entry, secret, nonce),
      });
    }
  }
  // Rival settlements of what's next on a pool, and one proved on the first of them.
  const ready = w.all().filter((p) => p.queue.length > 0);
  // The orders a settlement of a pool takes next, and the pools whose next share one.
  const heads = (q: Pool) => new Set(q.queue.slice(0, 3).flatMap((e) => ("order" in e ? [orderId(e.order)] : [])));
  const sharing = (q: Pool) => ready.filter((r) => r !== q && [...heads(r)].some((id) => heads(q).has(id)));
  if (ready.length > 0 && rng.chance(0.6)) {
    const racing = ready.filter((q) => sharing(q).length > 0);
    const p = racing.length > 0 && rng.chance(0.5) ? rng.pick(racing) : rng.pick(ready);
    let first: { s: Plan; out: Out } | undefined;
    for (let i = 0; i < 1 + rng.int(2); i++) {
      const s = plan(w, p, viewOf(p));
      const out = await prove(w, s);
      first ??= { s, out };
      proved.push({ kind: "settle", s, out });
    }
    if (first!.s.post.queue.length > 0 && rng.chance(0.5)) {
      const s = plan(w, p, first!.s.post);
      proved.push({ kind: "settle", s, out: await prove(w, s, first!.out.state) });
    }
    // And another pool's, proved against the same state, often one whose next entries are copies
    // of the same orders. Each rests what it leaves under its own pool's origin, so they never
    // conflict.
    const others = ready.filter((q) => q !== p);
    if (others.length > 0 && rng.chance(0.5)) {
      const q = sharing(p).length > 0 && rng.chance(0.8) ? rng.pick(sharing(p)) : rng.pick(others);
      const s = plan(w, q, viewOf(q));
      // Sometimes with the first's nonce and tip address, as a careless settler might.
      if (rng.chance(0.3)) [s.nonce, s.tipsTo] = [first!.s.nonce, first!.s.tipsTo];
      if (sharing(p).includes(q)) w.count("rival settlements of copies proved");
      proved.push({ kind: "settle", s, out: await prove(w, s) });
    }
  }
  if (proved.length === 0) return false;
  w.time += BigInt(rng.int(3));
  for (const x of rng.shuffle(proved)) {
    let expect: boolean;
    if (x.kind === "join") {
      expect = "order" in x.entry
        ? joinExpect(x.p, x.entry.order) === true
        : !isQueued(x.p, x.entry);
    }
    // A split lands only if none of its orders is queued there by then.
    else if (x.kind === "split") expect = splitExpect(x.parts, totalOf(x.parts)) === true;
    else if (x.kind === "requeue") expect = requeueExpect(w, x.p, x.entry) === true;
    // A mark reads that the entry is queued; a refund that it's resting, and for a stranger that
    // its order is marked.
    else if (x.kind === "cancel") expect = cancelExpect(w, x.p, x.entry, x.isOwner) === x.what;
    // A settlement reads the market and its entries' numbers, so it lands only if the pool is
    // where it was proved. Joins don't move it, nor does anything another pool does.
    else expect = x.s.p.next === x.s.pre.next;
    let landed: ChargedState | undefined;
    try {
      landed = replay(x.out, w.state, w.time);
    } catch {
      landed = undefined;
    }
    assert.equal(
      landed !== undefined,
      expect,
      `a proved ${x.kind} ${landed ? "landed" : "was refused"}, against the model`,
    );
    if (landed === undefined) {
      w.count(`proved ${x.kind}s refused on landing`);
      continue;
    }
    const circuits = {
      order: "placeOrders",
      deposit: "addLiquidity",
      withdrawal: "removeLiquidity",
    } as const;
    const settles = {
      orders: "settle",
      deposit: "settleDeposit",
      withdrawal: "settleWithdrawal",
    } as const;
    const name =
      x.kind === "join"
        ? circuits[kindOf(x.entry)]
        : x.kind === "split"
          ? "placeOrders"
          : x.kind === "settle"
            ? settles[x.s.kind]
            : x.kind === "cancel"
              ? "cancelOrder"
              : "requeue";
    w.take(landed, x.out.calls, name);
    w.count(`proved ${x.kind}s landed`);
    if (x.kind === "join") {
      w.join(x.p, x.entry);
      if ("withdrawal" in x.entry) x.p.circulating -= x.entry.withdrawal.shares;
    } else if (x.kind === "split") {
      for (const part of x.parts) w.join(part.p, placed(part.order));
    } else if (x.kind === "requeue") applyRequeue(w, x.p, x.entry, x.out.calls);
    else if (x.kind === "cancel") applyCancel(w, x.p, x.entry, x.what, x.nonce, x.out.calls);
    else apply(w, x.s, x.out.calls, x.out.transcript.program);
    checkState(w);
  }
  return true;
};

// Settles every queue to the end, refunds every resting entry, and withdraws every share but the
// locked ones, so that nothing is left but those shares' reserves.
const drain = async (w: World) => {
  for (;;) {
    for (const p of w.all()) {
      while (p.queue.length > 0) {
        const s = plan(w, p, viewOf(p));
        const out = await prove(w, s);
        w.take(out.state, out.calls, `drained ${s.kind}`);
        apply(w, s, out.calls, out.transcript.program);
        checkState(w);
      }
    }
    for (const { entry } of [...w.resting.values()]) {
      // The trader's own cancel, or anyone's once it's marked, naming any pool: none has it queued.
      const isOwner = !w.cancelled.has(orderId(entry.order)) || w.rng.chance(0.5);
      const nonce = w.rng.big(0n, MAX);
      const secret = isOwner ? w.secrets.get(entry.order.cancelHash)! : w.rng.secret();
      const p = w.rng.pick(w.all());
      const out = await w.run("cancelOrder", p.id, entry.order, entry.left, entry.tip, entry.origin, secret, nonce);
      applyCancel(w, p, entry, "refund", nonce, out.calls);
      checkState(w);
    }
    // One withdrawal of every share, which a holder below the pool's least can't make.
    let more = false;
    for (const p of w.all()) {
      const least = p.terms.leastShares > 1n ? p.terms.leastShares : 1n;
      if (p.circulating < least) continue;
      const x = freshWithdrawal(w, p, p.circulating);
      await w.run("removeLiquidity", p.id, x, shareCoin(p.id, x.shares));
      p.circulating = 0n;
      w.join(p, { withdrawal: x });
      more = true;
    }
    if (!more) break;
  }
  assert.equal(w.resting.size, 0);
  assert.equal(w.life.size, 0, "an order's past outlived it");
  for (const p of w.all()) {
    assert.ok(p.queue.length === 0);
    assert.ok(p.reserves.shares === LOCKED + p.circulating, "shares are left over");
  }
};

const ACTIONS: [Action, number][] = [
  [createPool, 2],
  [placeOrders, 9],
  [addLiquidity, 4],
  [removeLiquidity, 3],
  [settle, 10],
  [requeue, 5],
  [cancelOrder, 3],
  [batch, 4],
];

function checkState(w: World) {
  const view = ledger(w.state);
  const expected = new Map<string, bigint>();
  const add = (token: Uint8Array, amount: bigint) => expected.set(
    hex(token),
    (expected.get(hex(token)) ?? 0n) + amount,
  );
  const sorted = (ids: Iterable<bigint>) => [...ids].sort((x, y) => (x < y ? -1 : 1));
  assert.equal(view.pools.size(), BigInt(w.pools.size), "the ledger's pools aren't the model's");
  let unpaid = 0;
  for (const p of w.pools.values()) {
    const t = p.terms;
    const market = view.markets.lookup(p.id);
    // 1. The reserves, shares, queue, numbers, resting set and marks are the model's.
    assert.deepEqual(
      { a: market.reserveA, b: market.reserveB, shares: market.shares },
      p.reserves,
      "the market differs from the model",
    );
    assert.equal(market.next, p.next, "the next number differs from the model");
    const queue = [...view.queues.lookup(p.id)].sort(([, x], [, y]) => (x < y ? -1 : 1));
    assert.deepEqual(
      queue,
      p.queue.map((e, i) => [idOf(e), p.next + BigInt(i)]),
      "the queue differs from the model",
    );
    // An entry can't be queued twice in one queue.
    assert.equal(new Set(p.queue.map(idOf)).size, p.queue.length, "a queue holds two copies");
    // 2. The exchange holds the reserves and what's left of what queued entries paid.
    add(t.tokenA, p.reserves.a);
    add(t.tokenB, p.reserves.b);
    let handedIn = 0n;
    for (const e of p.queue) {
      if ("order" in e) add(e.order.sells, e.left + e.tip);
      else if ("deposit" in e) {
        add(t.tokenA, e.deposit.amountA + e.deposit.tipA);
        add(t.tokenB, e.deposit.amountB + e.deposit.tipB);
      } else handedIn += e.withdrawal.shares;
    }
    unpaid += p.queue.length;
    // 3. The reserves hold at the shares, which keep the locked ones.
    const { a, b, shares } = p.reserves;
    assert.ok(rangeHolds(t, a, b, shares), "reserves fell below the curve");
    assert.ok(shares >= LOCKED && (a > 0n || b > 0n), "the pool was emptied");
    // 4. A share is worth no less.
    const value = shareValue(t, p.reserves);
    assert.ok(value.num * p.value.den >= p.value.num * value.den, "a share's worth fell");
    p.value = value;
    // 5. Every share is in circulation, handed in or locked.
    assert.equal(p.circulating + handedIn + LOCKED, shares, "shares minted and burnt don't add up");
  }
  // The resting entries and marks are the exchange's, and what's left of each resting entry and of
  // its tip is held.
  assert.deepEqual(sorted(view.resting), sorted(w.resting.keys()), "the resting set differs from the model");
  assert.deepEqual(sorted(view.cancelled), sorted(w.cancelled), "the marks differ from the model");
  for (const { entry } of w.resting.values()) add(entry.order.sells, entry.left + entry.tip);
  unpaid += w.resting.size;
  for (const token of new Set([...expected.keys(), ...w.held.keys()])) {
    assert.equal(
      w.held.get(token) ?? 0n,
      expected.get(token) ?? 0n,
      `balance identity for ${token.slice(0, 8)}`,
    );
  }
  // 6. Nothing is ever stored where entries and nonces are published.
  assert.deepEqual(published(w.state), { orders: 0, nonces: 0, rests: 0, deposits: 0, withdrawals: 0 });
  // 7. Every unpaid entry is queued or resting.
  const counted = [...w.unpaid.values()].reduce((sum, n) => sum + n, 0);
  assert.equal(counted, unpaid, "an entry was lost, or paid without leaving its set");
}

// A copy of the world to try things on.
const copyOf = (w: World) => {
  const copy = new World(w.rng);
  Object.assign(copy, { state: w.state, time: w.time, held: new Map(w.held) });
  for (const [key, n] of w.unpaid) copy.unpaid.set(key, n);
  for (const [hash, secret] of w.secrets) copy.secrets.set(hash, secret);
  for (const p of w.all()) copy.pools.set(hex(p.id), { ...p, queue: [...p.queue] });
  for (const [id, { entry, pool }] of w.resting) copy.resting.set(id, { entry, pool: copy.pools.get(hex(pool.id))! });
  for (const [id, life] of w.life) copy.life.set(id, life);
  for (const id of w.cancelled) copy.cancelled.add(id);
  return copy;
};

// The paths each seed must take, so a run is known to have exercised them.
const MUST = [
  "pools created",
  "pools sharing a token",
  "fills whole",
  "fills in part",
  "cancels refunding what's left after a fill",
  "rests unfilled",
  "refunds at their turn",
  "requeues",
  "marks",
  "cancels refunded",
  "deposits minted",
  "deposits minted with change",
  "deposits refunded: too few",
  "withdrawals paid",
  "settlements of 1",
  "settlements of 2",
  "settlements of 3",
  "settlements paying tips",
  "proved settles landed",
  "proved joins landed",
  "split orders placed",
  "broken calls refused",
  "payouts up to 2^32",
  "payouts past 2^32",
  "copies placed on another pool",
  "copies settled while another is queued or rests",
  "cancels naming another pool",
  "entries refused a whole fill they don't accept",
];

const RARE = [
  "proved settles refused on landing",
  "deposits refunded: too full",
  "deposits refunded: too many shares",
  "deposits refunded paying tips",
  "deposits tipping one side or none",
  "settlements split to stay within 2^64 - 1 out",
  "pools refused for too many shares",
  "pairs of whale orders placed",
  "payouts past 2^60",
  "fills of a whole reserve",
  "settlements leaving a reserve at 0",
  "withdrawals paid in one token or none",
  "withdrawals tipping all of a side",
  "marked entries refunded",
  "marks made twice",
  "proved cancels landed",
  "proved requeues landed",
  "split orders of 2",
  "split orders of 3",
  "split orders trading both ways round",
  "proved splits landed",
  "proved splits refused on landing",
  "split orders with several on one pool",
  "split orders with an unused leg between",
  "split orders refused for a total past 2^64 - 1",
  "requeues into another pool",
  "requeues into a pool the other way round",
  "requeues while a copy is queued",
  "requeues keeping a tip",
  "requeues refused: order cancelled",
  "requeued entries: whole",
  "requeued entries: part",
  "requeued entries: missed",
  "orders filled whole over several turns",
  "unfilled entries resting under the same id",
  "first turns taking all of a tip",
  "tip shares rounded down",
  "parts refused one unit more",
  "copies placed while one rests",
  "marks while an entry rests",
  "cancels refunded while a copy is queued",
  "rival settlements of copies proved",
];

describe("invariant fuzzing", () => {
  const totals = new Map<string, number>();
  for (const seed of SEEDS) {
    it(`keeps every invariant through ${STEPS} random steps, seed ${seed}`, async () => {
      const rng = new Rng(seed);
      const w = new World(rng);
      const total = ACTIONS.reduce((s, [, weight]) => s + weight, 0);
      for (let step = 0; step < STEPS; step++) {
        w.time += BigInt(rng.int(4));
        // The first pools come first.
        let roll = rng.int(total);
        const pick = () => ACTIONS.find(([, weight]) => (roll -= weight) < 0)!;
        const [action] = w.pools.size < 2 ? [createPool] : pick();
        try {
          if (!(await action(w, rng.chance(0.2)))) w.count("idle steps");
          checkState(w);
          // No entry blocks its queue, and every one can be paid: on a copy, everything drains.
          if (step % 25 === 24) await drain(copyOf(w));
        } catch (error) {
          throw new Error(
            `seed ${seed}, step ${step} (${action.name}): ` +
              `${error instanceof Error ? error.message : String(error)}`,
            { cause: error },
          );
        }
      }
      // At the end, everything settles, every order is paid, and every share leaves but the
      // locked ones, whose reserves are all the exchange still holds.
      await drain(w);
      assert.equal(w.unpaid.size, 0, "entries left unpaid");

      const counts = [...w.counts].toSorted(([x], [y]) => x.localeCompare(y));
      for (const [what, n] of counts) totals.set(what, (totals.get(what) ?? 0) + n);
      const covered = [...w.covered].toSorted(
        ([x], [y]) => x.localeCompare(y),
      ).map(([c, n]) => `${c} ${n}`).join(", ");
      const refusals = [...w.refusals].toSorted(([, x], [, y]) => y - x).map(
        ([m, n]) => `${n}x ${m}`,
      ).join("; ");
      console.log(
        `seed ${seed}:\n  ${counts.map(([c, n]) => `${c} ${n}`).join(", ")}\n` +
          `  calls: ${covered}\n  refused: ${refusals}`,
      );
      const circuits = [
        "createPool",
        "placeOrders",
        "addLiquidity",
        "removeLiquidity",
        "settle",
        "settleDeposit",
        "settleWithdrawal",
        "requeue",
        "cancelOrder",
      ];
      if (STEPS >= 200) for (const circuit of circuits) assert.ok(
        w.covered.has(circuit),
        `${circuit} never ran`,
      );
      // Every failed lookup was one the fuzzer checked named an entry that isn't queued.
      assert.equal(w.counts.get("cell lookups refused") ?? 0, w.counts.get("lookups refused for entries not queued") ?? 0, "a lookup failed unaudited");
      // A run where most steps fail isn't exploring anything.
      const failed = w.counts.get("failed as the model said") ?? 0;
      assert.ok(failed < STEPS / 4, `${failed} steps failed as the model said`);
      // Filling in part is what most needs exploring, so a long run must do it often.
      const parts = w.counts.get("fills in part") ?? 0;
      if (STEPS >= 400) assert.ok(parts >= STEPS / 80, `seed ${seed} filled in part only ${parts} times`);
      if (STEPS >= 200) for (const what of MUST) assert.ok(
        w.counts.has(what),
        `seed ${seed} never had ${what}`,
      );
    });
  }
  // Rarer paths, which the default seeds take between them.
  it("took every rare path over all the seeds", () => {
    const all = [...totals].toSorted(
      ([x], [y]) => x.localeCompare(y),
    ).map(([c, n]) => `${c} ${n}`).join(", ");
    console.log(`all seeds: ${all}`);
    if (SEEDS.length < 3 || STEPS < 200) return;
    for (const what of RARE) assert.ok(totals.has(what), `no seed had ${what}`);
  });
});
