// What a client computes to create a pool and trade, deposit and withdraw on one. Everything is
// exact bigint arithmetic, and each check mirrors the contract's, so a test can hold the two to
// each other.
//
// A range's bounds are the square roots of its prices, in units of 1 / RANGE_UNIT. With reserves x
// and y in base units and s shares, a pool trades as a constant-product pool on
// XS = x * sqrtHigh + s * Q and YS = y * Q + s * sqrtLow, with Q = RANGE_UNIT.

export const RANGE_UNIT = 65_536n;
const Q = RANGE_UNIT;

export type Range = { sqrtLow: bigint; sqrtHigh: bigint };
/** A pool's terms, as createPool takes them. */
export type Terms = Range & {
  tokenA: Uint8Array;
  tokenB: Uint8Array;
  feeBps: bigint;
  leastA: bigint;
  leastB: bigint;
  leastShares: bigint;
  leastTipA: bigint;
  leastTipB: bigint;
};
/** A pool's reserves, in base units, and its shares, which are also its liquidity. */
export type Reserves = { a: bigint; b: bigint; shares: bigint };
/** An order, as placeOrders takes it in a leg. */
export type Order = { sells: Uint8Array; buys: Uint8Array; amountIn: bigint; tip: bigint; leastOut: bigint; waits: boolean; to: { bytes: Uint8Array }; cancelHash: bigint };
/** One of the orders placeOrders takes, and the pool it's for. */
export type Leg = { pool: Uint8Array; order: Order };
/**
 * An order as it stands in a queue or rests: what's `left` of it to sell, what's left of its `tip`,
 * and its `origin`, 0 as placed. The contract stores entryId of these four.
 */
export type Entry = { order: Order; left: bigint; tip: bigint; origin: bigint };
/** An order as placed: all of it and all of its tip left, origin 0. */
export const placed = (order: Order): Entry => ({ order, left: order.amountIn, tip: order.tip, origin: 0n });
/**
 * An entry being settled, as settle takes it: how much of `left` it sells, what that's paid, both
 * 0 if it can't be filled, and the share of its tip that part earns.
 */
export type Slot = Entry & { part: bigint; amountOut: bigint; tipShare: bigint };
/** A deposit, as addLiquidity takes it. */
export type Deposit = { amountA: bigint; amountB: bigint; tipA: bigint; tipB: bigint; leastShares: bigint; to: { bytes: Uint8Array }; salt: bigint };
/** A withdrawal, as removeLiquidity takes it. */
export type Withdrawal = { shares: bigint; tipA: bigint; tipB: bigint; to: { bytes: Uint8Array }; salt: bigint };
/** `num` base units of tokenB per `den` of tokenA. */
export type Price = { num: bigint; den: bigint };
export const price = (num: bigint, den = 1n): Price => ({ num, den });

/** Shares a pool's creation mints to nobody. */
export const LOCKED = 1_000n;
export const MAX = (1n << 64n) - 1n;

/** How many orders one settlement takes. */
export const SLOTS = 3;
const NO_ORDER: Order = { sells: new Uint8Array(32), buys: new Uint8Array(32), amountIn: 0n, tip: 0n, leastOut: 0n, waits: false, to: { bytes: new Uint8Array(32) }, cancelHash: 0n };
export const UNUSED: Slot = { order: NO_ORDER, left: 0n, tip: 0n, origin: 0n, part: 0n, amountOut: 0n, tipShare: 0n };
const same = (x: Uint8Array, y: Uint8Array) => x.length === y.length && x.every((b, i) => b === y[i]);
/** Whether a pool trades an order's tokens, either way round. */
export const tradesTokensOf = (terms: Terms, order: Order) =>
  (same(order.sells, terms.tokenA) && same(order.buys, terms.tokenB)) ||
  (same(order.sells, terms.tokenB) && same(order.buys, terms.tokenA));
/** Whether an order sells a pool's tokenA. Throws if the pool doesn't trade its tokens. */
export const forwardOf = (terms: Terms, order: Order) => {
  if (!tradesTokensOf(terms, order)) throw new Error("The pool doesn't trade the order's tokens");
  return same(order.sells, terms.tokenA);
};

/** How many orders one placement takes. */
export const LEGS = 3;
export const UNUSED_LEG: Leg = { pool: new Uint8Array(32), order: UNUSED.order };
/** These legs, with the ones left over unused. */
export const legs = (...used: Leg[]): Leg[] => {
  if (used.length > LEGS) throw new Error(`A placement takes at most ${LEGS} orders`);
  return [...used, ...Array<Leg>(LEGS - used.length).fill(UNUSED_LEG)];
};
/** These slots, with the ones left over unused. */
export const slots = (...used: Slot[]): Slot[] => {
  if (used.length > SLOTS) throw new Error(`A settlement takes at most ${SLOTS} orders`);
  return [...used, ...Array<Slot>(SLOTS - used.length).fill(UNUSED)];
};

export function isqrt(n: bigint): bigint {
  if (n < 0n) throw new Error("isqrt of a negative number");
  if (n < 2n) return n;
  let x = BigInt(Math.floor(Math.sqrt(Number(n))));
  for (;;) {
    const next = (x + n / x) >> 1n;
    if (next === x || next === x + 1n) break;
    x = next;
  }
  while (x * x > n) x--;
  while ((x + 1n) * (x + 1n) <= n) x++;
  return x;
}

/** The range from `low` to `high`, widened to whole units, so it covers both prices. */
export const rangeBetween = (low: Price, high: Price): Range => {
  const sqrtLow = isqrt((low.num * Q * Q) / low.den);
  const root = isqrt((high.num * Q * Q) / high.den);
  return { sqrtLow, sqrtHigh: root * root * high.den === high.num * Q * Q ? root : root + 1n };
};

/**
 * The narrowest range that sells for at least `limit`: its low end is the limit rounded up, so a
 * pool on it that holds only tokenA never sells it below the limit.
 */
export const limitRange = (limit: Price): Range => {
  const root = isqrt((limit.num * Q * Q) / limit.den);
  const sqrtLow = root * root * limit.den === limit.num * Q * Q ? root : root + 1n;
  return { sqrtLow, sqrtHigh: sqrtLow + 1n };
};

/** The contract's rangeHolds. */
export const rangeHolds = ({ sqrtLow, sqrtHigh }: Range, x: bigint, y: bigint, s: bigint) =>
  (x * sqrtHigh + s * Q) * (y * Q + s * sqrtLow) >= s * s * sqrtHigh * Q;

/** The shares a pool is created with: the most its range holds at for x and y base units. */
export const liquidityOf = (range: Range, x: bigint, y: bigint): bigint => {
  let low = 0n;
  let high = 1n;
  while (rangeHolds(range, x, y, high)) high *= 2n;
  while (high - low > 1n) {
    const middle = (low + high) / 2n;
    if (rangeHolds(range, x, y, middle)) low = middle;
    else high = middle;
  }
  return low;
};

/**
 * Whether a pool with `shares` may pay `amountOut` for `amountIn`: the product of its scaled
 * reserves may not fall, with only 10000 - feeBps of every 10000 of the input counted. The contract
 * states it differently, as offerFor and offers below.
 */
export const tradeAllowed = (terms: Terms, shares: bigint, forward: boolean, reserveIn: bigint, reserveOut: bigint, amountIn: bigint, amountOut: bigint) => {
  const { virtualIn, virtualOut, counted, scaleOut } = curve(terms, shares, forward, reserveIn, reserveOut, amountIn);
  return counted * virtualOut >= virtualIn * virtualOut * 10_000n + counted * amountOut * scaleOut;
};

export type Offer = { due: bigint; per: bigint };
/** The contract's offerFor. */
export const offerFor = (terms: Terms, shares: bigint, forward: boolean, reserveIn: bigint, reserveOut: bigint, amountIn: bigint): Offer => {
  const { virtualIn, virtualOut, scaleIn, scaleOut } = curve(terms, shares, forward, reserveIn, reserveOut, amountIn);
  const added = amountIn * scaleIn * (10_000n - terms.feeBps);
  return { due: added * virtualOut, per: (virtualIn * 10_000n + added) * scaleOut };
};
/** The contract's offers. */
export const offers = ({ due, per }: Offer, amountOut: bigint) => amountOut * per <= due;

const curve = (terms: Terms, shares: bigint, forward: boolean, reserveIn: bigint, reserveOut: bigint, amountIn: bigint) => {
  const [x, y] = forward ? [reserveIn, reserveOut] : [reserveOut, reserveIn];
  const xs = x * terms.sqrtHigh + shares * Q;
  const ys = y * Q + shares * terms.sqrtLow;
  const [virtualIn, virtualOut, scaleIn, scaleOut] = forward ? [xs, ys, terms.sqrtHigh, Q] : [ys, xs, Q, terms.sqrtHigh];
  return { virtualIn, virtualOut, scaleIn, scaleOut, counted: virtualIn * 10_000n + amountIn * scaleIn * (10_000n - terms.feeBps) };
};

/** The most a pool with `shares` pays for `amountIn` when its reserves are these. */
export const quote = (terms: Terms, shares: bigint, forward: boolean, amountIn: bigint, reserveIn: bigint, reserveOut: bigint): bigint => {
  const { virtualIn, virtualOut, counted, scaleOut } = curve(terms, shares, forward, reserveIn, reserveOut, amountIn);
  const out = ((counted - virtualIn * 10_000n) * virtualOut) / (counted * scaleOut);
  return out < reserveOut ? out : reserveOut;
};

/** A pool's reserves scaled onto its curve, the input's first: the contract's scaled. */
export type Scaled = { virtualIn: bigint; virtualOut: bigint; scaleIn: bigint; scaleOut: bigint };
export const scaled = (terms: Terms, shares: bigint, forward: boolean, reserveIn: bigint, reserveOut: bigint): Scaled => {
  const { virtualIn, virtualOut, scaleIn, scaleOut } = curve(terms, shares, forward, reserveIn, reserveOut, 0n);
  return { virtualIn, virtualOut, scaleIn, scaleOut };
};

/** Which way an order trades on a pool, and the reserves it trades against. */
const sides = (terms: Terms, held: Reserves, order: Order) => {
  const forward = forwardOf(terms, order);
  const [reserveIn, reserveOut] = forward ? [held.a, held.b] : [held.b, held.a];
  return { forward, reserveIn, reserveOut, least: forward ? terms.leastA : terms.leastB, leastTip: forward ? terms.leastTipA : terms.leastTipB };
};

/**
 * The contract's accepts: whether the pool would sell `amount` of `order` at no worse than the
 * order's own price, leastOut / amountIn, before rounding. It holds from 0 up to a largest amount,
 * and for none above it.
 */
export const accepts = (terms: Terms, held: Reserves, order: Order, amount: bigint) => {
  const { forward, reserveIn, reserveOut } = sides(terms, held, order);
  const s = scaled(terms, held.shares, forward, reserveIn, reserveOut);
  const net = 10_000n - terms.feeBps;
  return (
    reserveIn + amount <= MAX &&
    amount * order.leastOut <= reserveOut * order.amountIn &&
    order.leastOut * (s.virtualIn * 10_000n + amount * s.scaleIn * net) * s.scaleOut <= s.scaleIn * net * s.virtualOut * order.amountIn
  );
};

/** The largest amount up to `most` that the pool accepts of `order`, by bisection, or 0 if none. */
export const largestAccepted = (terms: Terms, held: Reserves, order: Order, most: bigint) => {
  if (accepts(terms, held, order, most)) return most;
  let [low, high] = [0n, most];
  while (high - low > 1n) {
    const middle = (low + high) / 2n;
    if (accepts(terms, held, order, middle)) low = middle;
    else high = middle;
  }
  return low;
};

/** Whether an entry may fill in part on a pool: only if its order waits, and every part is worth a unit. */
export const splits = (terms: Terms, entry: Entry) => {
  const least = forwardOf(terms, entry.order) ? terms.leastA : terms.leastB;
  return entry.order.waits && entry.left >= 2n * least && least * entry.order.leastOut >= entry.order.amountIn;
};

/**
 * How much of an entry fills at its turn at these reserves: all that's left if the pool accepts it,
 * or else, if it may split, the largest part the pool accepts, at least the pool's least and leaving
 * at least that, or else nothing.
 */
export const partOf = (terms: Terms, held: Reserves, entry: Entry): bigint => {
  const { order, left } = entry;
  if (accepts(terms, held, order, left)) return left;
  const least = forwardOf(terms, order) ? terms.leastA : terms.leastB;
  if (!splits(terms, entry) || !accepts(terms, held, order, least)) return 0n;
  const largest = largestAccepted(terms, held, order, left);
  return largest < left - least ? largest : left - least;
};

/** What an entry's turn does: the slot that settles it, and what it leaves. */
export type Turn = {
  slot: Slot;
  /** The reserves after it. */
  held: Reserves;
  /** What it tips the settler, in the token it sells. */
  tipped: bigint;
  /** Whether it pays `order.to` a refund of what's left, rather than a fill or nothing. */
  refunded: boolean;
  /**
   * What rests after it, if anything: what's left of the order and of its tip, and whether it has a
   * new origin, originOf the pool and the turn, or keeps the one it had.
   */
  rests?: { left: bigint; tip: bigint; renamed: boolean };
};

/**
 * The one way an entry can settle at its turn at these reserves. A fill pays exactly the pool's
 * offer for the part, or all of its reserve if that's less. The first turn of an order as placed
 * tips the pool's least tip for the token it sells, or all of its tip if that's less; then what's
 * left of the tip, the pot, pays pot * part / left, rounded down. An entry that leaves for good,
 * filled whole or refunded, tips all that's left of its tip.
 */
export const settleEntry = (terms: Terms, held: Reserves, entry: Entry): Turn => {
  const { order, left, tip, origin } = entry;
  const { forward, reserveIn, reserveOut, leastTip } = sides(terms, held, order);
  const part = partOf(terms, held, entry);
  const amountOut = part > 0n ? quote(terms, held.shares, forward, part, reserveIn, reserveOut) : 0n;
  const first = origin === 0n;
  const turnTip = first ? (tip < leastTip ? tip : leastTip) : 0n;
  const pot = tip - turnTip;
  const tipShare = (pot * part) / left;
  const slot: Slot = { ...entry, part, amountOut, tipShare };
  const after = forward
    ? { a: held.a + part, b: held.b - amountOut, shares: held.shares }
    : { a: held.a - amountOut, b: held.b + part, shares: held.shares };
  if (!order.waits || part === left) return { slot, held: after, tipped: tip, refunded: part === 0n };
  const tipLeft = pot - tipShare;
  return { slot, held: after, tipped: tip - tipLeft, refunded: false, rests: { left: left - part, tip: tipLeft, renamed: first || part > 0n } };
};

/** settleEntry for an order as placed: what it's paid, and the reserves it leaves. */
export const settleOrder = (terms: Terms, held: Reserves, order: Order): { amountOut: bigint; part: bigint; held: Reserves } => {
  const { slot, held: after } = settleEntry(terms, held, placed(order));
  return { amountOut: slot.amountOut, part: slot.part, held: after };
};

/** The slots that settle these entries, or orders as placed, in turn, from these reserves, and the reserves after. */
export const settleAll = (terms: Terms, held: Reserves, entries: (Entry | Order)[]): { slots: Slot[]; turns: Turn[]; held: Reserves } => {
  const turns: Turn[] = [];
  for (const e of entries) {
    const turn = settleEntry(terms, held, "order" in e ? e : placed(e));
    turns.push(turn);
    held = turn.held;
  }
  return { slots: turns.map((t) => t.slot), turns, held };
};

/**
 * The most shares a deposit's amounts both cover at these reserves: what settleDeposit must be
 * told. A reserve of 0 puts no bound on it, and at most one reserve is ever 0.
 */
export const sharesCovered = (held: Reserves, deposit: Deposit): bigint => {
  const bounds = [
    ...(held.a > 0n ? [(deposit.amountA * held.shares) / held.a] : []),
    ...(held.b > 0n ? [(deposit.amountB * held.shares) / held.b] : []),
  ];
  if (bounds.length === 0) throw new Error("A pool with both reserves at 0");
  return bounds.reduce((x, y) => (x < y ? x : y));
};

const ceilDiv = (n: bigint, d: bigint) => (n + d - 1n) / d;

/** How a deposit settles: what's stated, whether it mints, what each side pays back, and after. */
export type DepositOutcome = { shares: bigint; takeA: bigint; takeB: bigint; mints: boolean; refundA: bigint; refundB: bigint; held: Reserves };
/**
 * A deposit's one outcome at these reserves. It mints the shares both amounts cover and takes
 * what they need, rounded up, unless that's under its leastShares or would take a reserve or the
 * shares past 2^64 - 1, when it refunds both amounts. `takeA` and `takeB` are what the shares
 * need whenever they're enough and fit, as the contract checks them then even if a reserve would
 * overflow, and 0 otherwise.
 */
export const settleDeposit = (held: Reserves, deposit: Deposit): DepositOutcome => {
  const shares = sharesCovered(held, deposit);
  const refund = { shares, takeA: 0n, takeB: 0n, mints: false, refundA: deposit.amountA, refundB: deposit.amountB, held };
  if (shares < deposit.leastShares || held.shares + shares > MAX) return refund;
  const takeA = ceilDiv(shares * held.a, held.shares);
  const takeB = ceilDiv(shares * held.b, held.shares);
  if (held.a + takeA > MAX || held.b + takeB > MAX) return { ...refund, takeA, takeB };
  return {
    shares,
    takeA,
    takeB,
    mints: true,
    refundA: deposit.amountA - takeA,
    refundB: deposit.amountB - takeB,
    held: { a: held.a + takeA, b: held.b + takeB, shares: held.shares + shares },
  };
};

/**
 * A withdrawal's one outcome: its part of each reserve, rounded down, and the reserves after. Its
 * tips come out of those parts, as far as they go, and `to` is paid the rest.
 */
export const settleWithdrawal = (
  held: Reserves,
  withdrawal: Withdrawal,
): { outA: bigint; outB: bigint; tipA: bigint; tipB: bigint; toA: bigint; toB: bigint; held: Reserves } => {
  const outA = (withdrawal.shares * held.a) / held.shares;
  const outB = (withdrawal.shares * held.b) / held.shares;
  const tipA = outA < withdrawal.tipA ? outA : withdrawal.tipA;
  const tipB = outB < withdrawal.tipB ? outB : withdrawal.tipB;
  return { outA, outB, tipA, tipB, toA: outA - tipA, toB: outB - tipB, held: { a: held.a - outA, b: held.b - outB, shares: held.shares - withdrawal.shares } };
};

/** Anything a pool's queue holds. */
export type Queued = Entry | { deposit: Deposit } | { withdrawal: Withdrawal };
export type Outcome =
  | ({ entry: Entry } & Turn)
  | ({ deposit: Deposit } & DepositOutcome)
  | ({ withdrawal: Withdrawal } & ReturnType<typeof settleWithdrawal>);
/** The one outcome a queued entry can settle with at these reserves, and the reserves it leaves. */
export const outcomeOf = (terms: Terms, held: Reserves, queued: Queued): Outcome => {
  if ("order" in queued) return { entry: queued, ...settleEntry(terms, held, queued) };
  if ("deposit" in queued) return { deposit: queued.deposit, ...settleDeposit(held, queued.deposit) };
  return { withdrawal: queued.withdrawal, ...settleWithdrawal(held, queued.withdrawal) };
};

/**
 * What one share is worth on the pool's own curve, as a fraction: the product of its scaled
 * reserves over its shares squared. No trade, deposit or withdrawal may lower it.
 */
export const shareValue = (terms: Terms, held: Reserves) => ({
  num: (held.a * terms.sqrtHigh + held.shares * Q) * (held.b * Q + held.shares * terms.sqrtLow),
  den: held.shares * held.shares,
});
