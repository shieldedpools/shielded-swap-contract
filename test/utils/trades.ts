// What the unit tests and the fuzzer share: creating pools, placing and settling orders, deposits
// and withdrawals, landing calls proved against one state onto another, and what each call has the
// exchange take in and pay out.
import assert from "node:assert/strict";

import { communicationCommitment, entryPointHash, rawTokenType, type ChargedState } from "@midnightntwrk/compact-runtime-v1";
import { coinCommitment } from "@midnightntwrk/ledger-v9";

import { atom, type Call, callAt, cancelHash, evolveNonce, held, idOf, originOf, payoutNonce, poolId, POOLS, replay, shareCoin, shareColour, wrapped } from "./dex.ts";
import { bytes, hex, NIGHT, NONCE, OTHER_TOKEN, SHIELDED_RECIPIENT, shieldTo } from "./fixtures.ts";
import {
  type Deposit,
  type Entry,
  type Leg,
  legs,
  liquidityOf,
  MAX,
  type Order,
  placed,
  quote,
  type Range,
  type Slot,
  settleAll,
  type Turn,
  settleDeposit,
  settleWithdrawal,
  slots,
  type Terms,
  type Withdrawal,
} from "./pools.ts";

export { MAX };
// The turn in the nonce of a cancelled order's refund.
export const CANCELLED = MAX;
// The block time tests run at.
export const NOW = 1_800_000_000n;
export const to = shieldTo.user(SHIELDED_RECIPIENT);
export type Coin = { nonce: Uint8Array; color: Uint8Array; value: bigint };
export type Maybe = { is_some: boolean; value: Coin };

export const unshielded = (token: Uint8Array) => ({ tag: "unshielded", raw: hex(token) });
export const contract = (address: string) => ({ tag: "contract", address });
// The raw type of an unshielded token in a call's effects.
export const rawOf = (token: unknown) => (token as { raw: string }).raw;
export const names = (calls: Call[]) => calls.map(({ contract, circuit }) => `${contract}.${circuit}`);

/** Terms for a pool on `range`. */
export const termsOf = (tokenA: Uint8Array, tokenB: Uint8Array, range: Range, more: Partial<Terms> = {}): Terms => ({
  tokenA,
  tokenB,
  feeBps: 30n,
  leastA: 1n,
  leastB: 1n,
  leastShares: 1n,
  leastTipA: 0n,
  leastTipB: 0n,
  ...more,
  ...range,
});

/**
 * Creates the pool on `terms` with `a` and `b` base units, paid with coins worth exactly that,
 * stating exactly the range's shares unless told otherwise, and minting them to `to`.
 */
export const create = (state: ChargedState, terms: Terms, a: bigint, b: bigint, shares = liquidityOf(terms, a, b), recipient: unknown = to, time = NOW) =>
  callAt<Coin>(time, state, "createPool", terms, a, b, shares, wrapped(terms.tokenA, a), wrapped(terms.tokenB, b), NONCE, recipient);

let orders = 0;
const secrets = new Map<bigint, Uint8Array>();
/** The secret that cancels an order made by orderOf. */
export const secretOf = (order: Order) => secrets.get(order.cancelHash)!;
/**
 * An order for whatever it's due, which waits if it can't be filled, cancelled by a secret no other
 * order here has, unless `more` says otherwise. It sells the first of `on`'s tokens when `forward`,
 * and the second otherwise: NIGHT and OTHER_TOKEN unless given. This is the one place tests make
 * an order.
 */
export const orderOf = (
  forward: boolean,
  amountIn: bigint,
  more: Partial<Order> = {},
  on: Pick<Terms, "tokenA" | "tokenB"> = { tokenA: NIGHT, tokenB: OTHER_TOKEN },
): Order => {
  const secret = new Uint8Array(32);
  new DataView(secret.buffer).setUint32(0, ++orders);
  secret[31] = 0xc0;
  const hash = cancelHash(secret);
  secrets.set(hash, secret);
  const [sells, buys] = forward ? [on.tokenA, on.tokenB] : [on.tokenB, on.tokenA];
  return { sells, buys, amountIn, tip: 0n, leastOut: 1n, waits: true, to: SHIELDED_RECIPIENT, cancelHash: hash, ...more };
};

/** An order on a pool with these terms selling `amountIn` of `token`, as orderOf makes it. */
export const selling = (terms: Terms, token: Uint8Array, amountIn: bigint, more: Partial<Order> = {}) => {
  if (hex(token) !== hex(terms.tokenA) && hex(token) !== hex(terms.tokenB)) throw new Error("The pool doesn't trade that token");
  return orderOf(hex(token) === hex(terms.tokenA), amountIn, more, terms);
};
/** The same order the other way round: selling what it bought. */
export const flipped = (order: Order): Order => ({ ...order, sells: order.buys, buys: order.sells });

/** What an order pays when it's placed: what it sells and its tip. */
export const cost = (order: Order) => order.amountIn + order.tip;

/** Places an order on a pool with these terms, alone, paid with a coin worth exactly its amount and tip. */
export const place = (state: ChargedState, id: Uint8Array, terms: Terms, order: Order, time = NOW) =>
  placeLegs(state, [{ pool: id, order }], wrapped(order.sells, cost(order)), time);

/** Places up to three orders in one call, each on the pool its leg names, paid with `coin`. */
export const placeLegs = (state: ChargedState, used: Leg[], coin: Coin, time = NOW) => callAt(time, state, "placeOrders", legs(...used), coin);

/** One leg of a split order: an order on the pool with these terms. */
export type Part = { terms: Terms; order: Order };
/** The token a part sells. */
export const sold = ({ order }: Part) => order.sells;
/**
 * Places an order split over these parts in one call, paid with one coin of what the first sells,
 * worth exactly their total, tips included, unless `value` says otherwise.
 */
export const split = (state: ChargedState, parts: Part[], value = parts.reduce((sum, { order }) => sum + cost(order), 0n), time = NOW) =>
  placeLegs(
    state,
    parts.map(({ terms, order }) => ({ pool: poolId(terms), order })),
    wrapped(sold(parts[0]!), value),
    time,
  );

/** Where settlements' tips go here: a user address nobody here holds. */
export const TIPS_TO = { bytes: bytes(0x7e) };

/** Settles the next orders in a pool's queue, tipping TIPS_TO unless told otherwise. */
export const settle = (state: ChargedState, id: Uint8Array, used: Slot[], nonce = 8n, time = NOW, tipsTo = TIPS_TO) =>
  callAt(time, state, "settle", id, slots(...used), nonce, tipsTo);

const entryOf = (e: Entry | Order): Entry => ("order" in e ? e : placed(e));

/** Queues a resting entry again. */
export const requeue = (state: ChargedState, id: Uint8Array, e: Entry | Order, time = NOW) => {
  const { order, left, tip, origin } = entryOf(e);
  return callAt(time, state, "requeue", id, order, left, tip, origin);
};

/** Cancels an order by one of its entries, an order as placed if given one, with its own secret unless another is given. */
export const cancel = (state: ChargedState, id: Uint8Array, e: Entry | Order, secret = secretOf(entryOf(e).order), nonce = 9n, time = NOW) => {
  const { order, left, tip, origin } = entryOf(e);
  return callAt(time, state, "cancelOrder", id, order, left, tip, origin, secret, nonce);
};

/**
 * The entry that turn number `turn` in pool `id`'s queue leaves resting, if any: what the
 * reference maths says rests, under a new origin or the one it had.
 */
export const restsAs = (id: Uint8Array, turn: bigint, t: Turn): Entry | undefined =>
  t.rests && { order: t.slot.order, left: t.rests.left, tip: t.rests.tip, origin: t.rests.renamed ? originOf(id, turn) : t.slot.origin };

/** Places an order and settles it alone, for exactly what it's due. */
export const trade = async (state: ChargedState, id: Uint8Array, terms: Terms, order: Order, nonce = 8n) => {
  const placedNow = await place(state, id, terms, order);
  const [turn] = settleAll(terms, held(placedNow.state, id), [order]).turns;
  const settled = await settle(placedNow.state, id, [turn!.slot], nonce);
  return { ...settled, placed: placedNow, amountOut: turn!.slot.amountOut, turn: turn! };
};

let salts = 0n;
/** A deposit of these amounts to SHIELDED_RECIPIENT, with a salt no other here has. */
export const depositOf = (amountA: bigint, amountB: bigint, more: Partial<Deposit> = {}): Deposit => ({
  amountA,
  amountB,
  tipA: 0n,
  tipB: 0n,
  leastShares: 1n,
  to: SHIELDED_RECIPIENT,
  salt: ++salts,
  ...more,
});
/** A withdrawal of these shares to SHIELDED_RECIPIENT, with a salt no other here has. */
export const withdrawalOf = (shares: bigint, more: Partial<Withdrawal> = {}): Withdrawal => ({ shares, tipA: 0n, tipB: 0n, to: SHIELDED_RECIPIENT, salt: ++salts, ...more });

/** Queues a deposit, paid with coins worth exactly its amounts and tips. */
export const deposit = (state: ChargedState, id: Uint8Array, terms: Terms, d: Deposit, time = NOW) =>
  callAt(time, state, "addLiquidity", id, d, wrapped(terms.tokenA, d.amountA + d.tipA), wrapped(terms.tokenB, d.amountB + d.tipB));

/** Queues a withdrawal, handing in a share coin worth exactly its shares. */
export const withdraw = (state: ChargedState, id: Uint8Array, w: Withdrawal, time = NOW) =>
  callAt(time, state, "removeLiquidity", id, w, shareCoin(id, w.shares));

/** Settles a deposit that's next, with exactly its due at the pool's reserves unless told otherwise. */
export const settleDepositOf = (state: ChargedState, id: Uint8Array, d: Deposit, more: { shares?: bigint; takeA?: bigint; takeB?: bigint } = {}, nonce = 8n, time = NOW, tipsTo = TIPS_TO) => {
  const due = settleDeposit(held(state, id), d);
  return callAt(time, state, "settleDeposit", id, d, more.shares ?? due.shares, more.takeA ?? due.takeA, more.takeB ?? due.takeB, nonce, tipsTo);
};

/** Settles a withdrawal that's next, with exactly its due at the pool's reserves unless told otherwise. */
export const settleWithdrawalOf = (state: ChargedState, id: Uint8Array, w: Withdrawal, more: { outA?: bigint; outB?: bigint } = {}, nonce = 8n, time = NOW, tipsTo = TIPS_TO) => {
  const due = settleWithdrawal(held(state, id), w);
  return callAt(time, state, "settleWithdrawal", id, w, more.outA ?? due.outA, more.outB ?? due.outB, nonce, tipsTo);
};

/** The share coins the exchange minted over these calls, in order: pool id, value and commitment. */
export const sharesMinted = (calls: Call[]) =>
  calls
    .filter((c) => c.contract === "dex")
    .flatMap(({ effects }) => [...effects.shieldedMints].map(([domain, value]) => ({ domain: String(domain), value })));

/** The commitment of the share coin of pool `id` worth `value`, minted to `key` under `nonce`. */
export const shareCommitment = (id: Uint8Array, value: bigint, nonce: Uint8Array, key: Uint8Array) =>
  coinCommitment({ type: shareColour(id), nonce: hex(nonce), value }, hex(key));

/** The nonce of the coin number `index` that settling `id` as number `turn` pays, with `nonce`. */
export const entryNonce = (nonce: bigint, id: bigint, turn: bigint, index = 0) =>
  index === 0 ? payoutNonce(nonce, id, turn) : evolveNonce(index, payoutNonce(nonce, id, turn));

/** The commitment of a wrapped coin of `value` of `token` paid to `key` under `nonce`. */
export const wrappedCommitment = (key: Uint8Array, token: Uint8Array, value: bigint, nonce: Uint8Array) =>
  coinCommitment({ type: rawTokenType(token, POOLS), nonce: hex(nonce), value }, hex(key));
/** What paidThroughWrapper says a shield call of `value` of `token` to `key` under `nonce` takes. */
export const shieldWith = (key: Uint8Array, token: Uint8Array, value: bigint, nonce: Uint8Array) => ({
  token: atom(token),
  amount: atom(value),
  nonce: atom(nonce),
  isLeft: atom(true),
  key: atom(key),
});

/** The coins the wrapper minted over these calls, in order. */
export const minted = (calls: Call[]) =>
  calls
    .filter((c) => c.contract === "pools" && c.circuit === "shield")
    .map(({ effects }) => {
      const [token, value] = [...effects.shieldedMints][0]!;
      return { token, value, commitment: effects.claimedShieldedSpends[0] };
    });

/** The commitment of the coin that pays an entry, or an order as placed, `value` of `token`, as number `turn`, settled with `nonce`. */
export const payout = (e: Entry | Order, token: Uint8Array, value: bigint, nonce: bigint, turn: bigint) =>
  coinCommitment({ type: rawTokenType(token, POOLS), nonce: hex(payoutNonce(nonce, idOf(e), turn)), value }, hex(entryOf(e).order.to.bytes));

/**
 * The tips these calls paid a settler, by token: the unshielded spends the exchange claims, each
 * to a user's address. Throws if one goes to a contract.
 */
export const tipsOf = (calls: Call[]) => {
  const tips = new Map<string, bigint>();
  const to = new Set<string>();
  for (const c of calls.filter((c) => c.contract === "dex")) {
    for (const [[token, recipient], amount] of c.effects.claimedUnshieldedSpends) {
      const r = recipient as { tag: string; address: string };
      assert.equal(r.tag, "user", `${c.circuit} pays a tip to a contract`);
      to.add(r.address);
      tips.set(rawOf(token), (tips.get(rawOf(token)) ?? 0n) + amount);
    }
  }
  return { tips, to: [...to] };
};

/**
 * Checks how these calls paid out: the exchange claims no unshielded spend but its tips, to a
 * user, its outputs of each token are exactly what the wrapper's shield calls took in and those
 * tips, and it claimed each shield call with the exact arguments that call ran with. Returns the
 * wrapper's shield calls' arguments.
 */
export const paidThroughWrapper = (calls: Call[]) => {
  const own = calls.filter((c) => c.contract === "dex");
  const shields = calls.filter((c) => c.contract === "pools" && c.circuit === "shield");
  const sum = (pairs: Iterable<[unknown, bigint]>) => {
    const out = new Map<string, bigint>();
    for (const [token, amount] of pairs) out.set(rawOf(token), (out.get(rawOf(token)) ?? 0n) + amount);
    return out;
  };
  const shielded = sum(shields.flatMap((c) => [...c.effects.unshieldedInputs]));
  for (const [token, amount] of tipsOf(calls).tips) shielded.set(token, (shielded.get(token) ?? 0n) + amount);
  assert.deepEqual(sum(own.flatMap((c) => [...c.effects.unshieldedOutputs])), shielded);
  const claimed = own.flatMap((c) => c.effects.claimedContractCalls).filter(([, address, entry]) => address === POOLS && entry === entryPointHash("shield"));
  // Each claim commits to the input and output the shield call ran with.
  for (const c of shields) assert.equal(String(communicationCommitment(c.input, c.output, c.rand!)), c.commitment);
  assert.deepEqual(claimed.map(([, , , commitment]) => (typeof commitment === "string" ? commitment : hex(commitment as Uint8Array))).toSorted(), shields.map((c) => c.commitment!).toSorted());
  return shields.map((c) => {
    const [token, amount, nonce, isLeft, key] = c.input.value.map((v) => Buffer.from(v).toString("hex"));
    return { token, amount, nonce, isLeft, key };
  });
};
/** What paidThroughWrapper says a shield call of `value` of `token` to an entry's `order.to` takes, as atoms. */
export const shieldOf = (e: Entry | Order, token: Uint8Array, value: bigint, nonce: bigint, turn: bigint) => ({
  token: atom(token),
  amount: atom(value),
  nonce: atom(payoutNonce(nonce, idOf(e), turn)),
  isLeft: atom(true),
  key: atom(entryOf(e).order.to.bytes),
});

/** The exchange's own unshielded inputs less its outputs, per token, over these calls. */
export const netOf = (calls: Call[], into = new Map<string, bigint>()) => {
  for (const { effects } of calls.filter((c) => c.contract === "dex")) {
    for (const [token, amount] of effects.unshieldedInputs) into.set(rawOf(token), (into.get(rawOf(token)) ?? 0n) + amount);
    for (const [token, amount] of effects.unshieldedOutputs) into.set(rawOf(token), (into.get(rawOf(token)) ?? 0n) - amount);
  }
  return into;
};

/**
 * Lands calls proved against one state onto `state`, in this order, as a block would, and returns
 * the state after them, with which landed and which the ledger refused.
 */
export const land = <T extends { transcript: Parameters<typeof replay>[0]["transcript"] }>(state: ChargedState, proved: T[], time = NOW) => {
  const landed: T[] = [];
  const refused: T[] = [];
  for (const call of proved) {
    try {
      state = replay(call, state, time);
      landed.push(call);
    } catch {
      refused.push(call);
    }
  }
  return { state, landed, refused };
};

// A small reproducible random source (mulberry32).
export class Rng {
  private s: number;
  constructor(seed: number) {
    this.s = seed >>> 0;
  }
  next(): number {
    this.s = (this.s + 0x6d2b79f5) >>> 0;
    let t = this.s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  int(n: number) {
    return Math.floor(this.next() * n);
  }
  big(lo: bigint, hi: bigint) {
    const span = hi - lo + 1n;
    const r = (BigInt(Math.floor(this.next() * 2 ** 32)) << 32n) | BigInt(Math.floor(this.next() * 2 ** 32));
    return lo + (r % span);
  }
  chance(p: number) {
    return this.next() < p;
  }
  pick<T>(items: readonly T[]): T {
    return items[this.int(items.length)]!;
  }
  shuffle<T>(items: readonly T[]): T[] {
    const out = [...items];
    for (let i = out.length - 1; i > 0; i--) {
      const j = this.int(i + 1);
      [out[i], out[j]] = [out[j]!, out[i]!];
    }
    return out;
  }
  secret() {
    return new Uint8Array(Array.from({ length: 32 }, () => this.int(256)));
  }
}

/** The least in that buys `amountOut` from these reserves, if any 64-bit amount can. */
export const leastIn = (terms: Terms, shares: bigint, forward: boolean, amountOut: bigint, reserveIn: bigint, reserveOut: bigint) => {
  if (quote(terms, shares, forward, MAX, reserveIn, reserveOut) < amountOut) return undefined;
  let [low, high] = [0n, MAX];
  while (high - low > 1n) {
    const middle = (low + high) / 2n;
    if (quote(terms, shares, forward, middle, reserveIn, reserveOut) >= amountOut) high = middle;
    else low = middle;
  }
  return high;
};
