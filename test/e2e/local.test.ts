// End to end: the released shielded-pools contract and the exchange, deployed to a ledger-v9
// LedgerState, with every transaction proved by a real proof server and checked and applied as a
// node does. See chain.ts for what that covers and what it leaves out (fees).
//
// Traders and providers prove only the call that queues their entry, paid to a key made for that
// entry alone. A settler who reads the entries from landed transactions, and knows nothing else,
// settles them, and each one's key finds its coins from the settlement's public data and the key's
// seed: see published.ts. An order that waits can fill in part over several turns, and its
// trader finds each coin from its order alone, following the entries it rests as. Each entry tips
// the settler, at its unshielded address.
//
// Needs a proof server on PROOF_SERVER (default 127.0.0.1:6300), such as shielded-pools'
// compose.yml starts, and the test token, which `npm run test:e2e` compiles first.
import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as path from "node:path";
import { before, describe, it } from "node:test";

import * as L from "@midnightntwrk/ledger-v9";
import * as pools from "@shieldedpools/contracts";
import * as dex from "@shieldedpools/swap";

import { exchangeArguments } from "../../scripts/deploy.ts";
import {
  type Deposit,
  type Entry as OrderEntry,
  type Leg,
  legs,
  liquidityOf,
  LOCKED,
  type Order,
  outcomeOf,
  placed,
  price,
  quote,
  type Range,
  rangeBetween,
  type Reserves,
  settleEntry,
  type Slot,
  slots,
  type Terms,
  type Withdrawal,
} from "../utils/pools.ts";
import {
  appliedTranscripts,
  type Landed,
  landedCalls,
  landedCommitments,
  LocalChain,
  type Prepared,
  PROOF_SERVER,
  type Run,
  type User,
} from "./chain.ts";
import {
  Book,
  type Entry,
  entriesJoined,
  idOf,
  type Next,
  ordersPublished,
  payoutOf,
  settleNonces,
} from "./published.ts";

const { poolId, orderId, entryId, originOf, depositId, withdrawalId, cancelHash } =
  dex.pureCircuits;
const root = path.resolve(import.meta.dirname, "../..");
const DIRS = {
  token: path.join(root, "test/e2e/managed/token"),
  pools: path.join(root, "node_modules/@shieldedpools/contracts/contract/managed/shielded-pools"),
  dex: path.join(root, "contract/managed/shielded-dex"),
};
// The pools below trade about 4 base units of the token per base unit of NIGHT.
const TOKEN_PER_NIGHT = 4n;
const FEE_BPS = 30n;
// The least a deposit or withdrawal moves on the pools here.
const LEAST_SHARES = 100n;

type Coin = { nonce: Uint8Array; color: Uint8Array; value: bigint };
type Module = Parameters<LocalChain["deploy"]>[0];
type Bound = L.Transaction<L.SignatureEnabled, L.Proof, L.Binding>;

const bytes = (hex: string) => new Uint8Array(Buffer.from(hex, "hex"));
const hex = (value: Uint8Array) => Buffer.from(value).toString("hex");
const fresh = () => new Uint8Array(crypto.randomBytes(32));
// A random field element: 248 bits, below the field's modulus.
const randomField = () => BigInt(`0x${crypto.randomBytes(31).toString("hex")}`);
const colour = (coin: Coin) => hex(coin.color);
const shieldTo = (user: User) => ({
  is_left: true,
  left: user.key,
  right: { bytes: new Uint8Array(32) },
});
const unshieldTo = (user: User) => ({
  is_left: false,
  left: { bytes: new Uint8Array(32) },
  right: user.userAddress,
});
const byValue = (x: { type: string; value: bigint }, y: { type: string; value: bigint }) =>
  x.type === y.type
    ? x.value < y.value
      ? -1
      : x.value > y.value
        ? 1
        : 0
    : x.type < y.type
      ? -1
      : 1;

let chain: LocalChain;
let addr: { token: string; pools: string; dex: string };
let NIGHT: string;
let TOKEN: string;
let alice: User;
let bob: User;
// Whoever settles. It holds nothing, and knows only what landed.
let settler: User;
let book: Book;

const state = () => dex.ledger(chain.contractState(addr.dex).data);
const terms = (id: Uint8Array): Terms => state().pools.lookup(id);
const held = (id: Uint8Array): Reserves => {
  const { reserveA, reserveB, shares } = state().markets.lookup(id);
  return { a: reserveA, b: reserveB, shares };
};
// The ids waiting on a pool, in the order they settle, and the orders resting and marked
// cancelled, which are the exchange's, not a pool's.
const waiting = (id: Uint8Array): bigint[] =>
  [...state().queues.lookup(id)].sort(([, x], [, y]) => (x < y ? -1 : 1)).map(([entry]) => entry);
const restingIds = (): bigint[] => [...state().resting].sort();
// The orders resting, by orderId, as the book has them: each order here has a key of its own.
const resting = (): bigint[] => restingIds().map((id) => orderId(book.order(id))).sort();
// A pool's queue with each order named by its orderId, and other entries by their id.
const queued = (id: Uint8Array): bigint[] =>
  waiting(id).map((e) => {
    const joined = book.joined(e);
    return "order" in joined ? orderId(joined.order) : e;
  });
// The id of an order's entry as placed.
const placedId = (order: Order) => entryId(order, order.amountIn, order.tip, 0n);
// The entry an order rests as now, from the book.
const restingEntry = (order: Order): OrderEntry => {
  const id = restingIds().find((e) => orderId(book.order(e)) === orderId(order));
  if (id === undefined) throw new Error("The order isn't resting");
  return book.entry(id);
};
// What an entry paid in and still has with the exchange: what's left of it and of its tip.
const heldFor = (e: OrderEntry) => e.left + e.tip;
const cancelled = (): bigint[] => [...state().cancelled].sort();
const wrappedOf = (raw: string) => L.rawTokenType(bytes(raw), addr.pools);
// The colour of a pool's share coins: the exchange's own, minted under the pool's id.
const shareColour = (id: Uint8Array) => L.rawTokenType(id, addr.dex);

// What the exchange's own effects say it holds of each token, from every transaction that landed.
const tally = new Map<string, bigint>();
// The seed of the key each entry pays, which only its trader or provider keeps, and the secret
// that cancels each order.
const seeds = new Map<bigint, Uint8Array>();
const secrets = new Map<bigint, Uint8Array>();
// After every transaction: the settler's book read it, the ledger moved exactly what the exchange's
// transcripts claimed, and the exchange holds exactly its pools' reserves and what the entries
// waiting and resting paid in, by the entries the book read from the chain.
const count = (landed: Landed[]) => {
  for (const item of landed) {
    book.read(landedCalls(item));
    for (const { effects } of appliedTranscripts(item, addr.dex)) {
      for (const [type, value] of effects.unshieldedInputs) {
        if (type.tag === "unshielded") tally.set(type.raw, (tally.get(type.raw) ?? 0n) + value);
      }
      for (const [type, value] of effects.unshieldedOutputs) {
        if (type.tag === "unshielded") tally.set(type.raw, (tally.get(type.raw) ?? 0n) - value);
      }
    }
  }
  const owed = new Map<string, bigint>([
    [NIGHT, 0n],
    [TOKEN, 0n],
  ]);
  const add = (raw: Uint8Array, value: bigint) =>
    owed.set(hex(raw), (owed.get(hex(raw)) ?? 0n) + value);
  const ledger = state();
  for (const [id, p] of ledger.pools) {
    const { reserveA, reserveB, shares } = ledger.markets.lookup(id);
    assert.ok(shares >= LOCKED, "a pool keeps its locked shares");
    add(p.tokenA, reserveA);
    add(p.tokenB, reserveB);
    for (const entry of waiting(id).map((e) => book.joined(e))) {
      if ("order" in entry) add(entry.order.sells, heldFor(entry));
      if ("deposit" in entry) {
        add(p.tokenA, entry.deposit.amountA + entry.deposit.tipA);
        add(p.tokenB, entry.deposit.amountB + entry.deposit.tipB);
      }
    }
  }
  for (const id of restingIds()) add(book.order(id).sells, heldFor(book.entry(id)));
  for (const raw of new Set([...owed.keys(), ...tally.keys()])) {
    const balance = chain.contractBalance(addr.dex, raw);
    assert.equal(balance, tally.get(raw) ?? 0n, `exchange balance of ${raw}, by its effects`);
    assert.equal(
      balance,
      owed.get(raw) ?? 0n,
      `exchange balance of ${raw}, by its pools and entries`,
    );
  }
  return landed;
};
// The first transaction of each label that called the exchange.
const costs = new Map<string, Prepared>();
const remember = (prepared: Prepared) => {
  const calls = prepared.runs.some((run) => run.address === addr.dex);
  if (!costs.has(prepared.label) && calls) costs.set(prepared.label, prepared);
  return prepared;
};
type PrepareOptions = Parameters<LocalChain["prepare"]>[3];
const prepare = async (
  label: string,
  runs: Run[],
  spend: Coin[][] = runs.map(() => []),
  options?: PrepareOptions,
) =>
  remember(
    await chain.prepare(
      label,
      runs,
      spend.map((coins) => ({ spend: coins })),
      options,
    ),
  );
const transact = async (label: string, runs: Run[], spend?: Coin[][]) =>
  count(await chain.land([await prepare(label, runs, spend)]))[0]!;
const land = async (prepared: Prepared[], options?: { tolerate: boolean }) =>
  count(await chain.land(prepared, options));
const outcomes = (landed: Landed[]) =>
  landed
    .map(
      ({ label, result }) => `${label}: ${result.type}${result.error ? ` (${result.error})` : ""}`,
    )
    .join("\n  ");
const types = (landed: Landed[]) => landed.map(({ result }) => result.type);

// A wallet with NIGHT, and the test token, as unshielded UTXOs.
const wallet = async (name: string, night = 10_000_000n, token = 10_000_000n) => {
  const user = chain.user(name, new Uint8Array(crypto.createHash("sha256").update(name).digest()));
  if (night > 0n) await chain.giveNight(user, night);
  if (token > 0n)
    await transact(`${name} mints`, [
      await chain.run(user, addr.token, "mint", token, user.userAddress),
    ]);
  return user;
};
// Wrapped coins for users, paid from `payer`'s UTXOs, in one transaction.
const shieldFor = async (
  payer: User,
  coins: { to: User; raw: string; value: bigint }[],
): Promise<Coin[]> => {
  const runs: Run[] = [];
  for (const { to, raw, value } of coins) {
    runs.push(
      await chain.runAfter(
        runs,
        payer,
        addr.pools,
        "shield",
        bytes(raw),
        value,
        fresh(),
        shieldTo(to),
      ),
    );
  }
  await transact(`${payer.name} shields ${coins.length}`, runs);
  return runs.map((run) => run.result as Coin);
};
const shield = async (user: User, raw: string, value: bigint) =>
  (await shieldFor(user, [{ to: user, raw, value }]))[0]!;

// Each pool here gets terms of its own, as a pool's id is its terms' hash.
let created = 0;
const termsFor = (
  tokenA: string,
  tokenB: string,
  range: Range,
  more: Partial<Terms> = {},
): Terms => ({
  tokenA: bytes(tokenA),
  tokenB: bytes(tokenB),
  ...range,
  feeBps: FEE_BPS,
  leastA: BigInt(++created),
  leastB: 1n,
  leastShares: LEAST_SHARES,
  leastTipA: 0n,
  leastTipB: 0n,
  ...more,
});
// Runs createPool for `owner`, with coins it shielded first, minting its shares to it.
const createRun = async (owner: User, t: Terms, a: bigint, b: bigint) => {
  const [coinA, coinB] = await shieldFor(owner, [
    { to: owner, raw: hex(t.tokenA), value: a },
    { to: owner, raw: hex(t.tokenB), value: b },
  ]);
  const shares = liquidityOf(t, a, b);
  const run = await chain.run(
    owner,
    addr.dex,
    "createPool",
    t,
    a,
    b,
    shares,
    coinA,
    coinB,
    fresh(),
    shieldTo(owner),
  );
  return { run, spend: [coinA!, coinB!], id: poolId(t), shares };
};
const create = async (owner: User, label: string, t: Terms, a: bigint, b: bigint) => {
  const creating = await createRun(owner, t, a, b);
  await transact(label, [creating.run], [creating.spend]);
  return { id: creating.id, shares: creating.shares, coin: creating.run.result as Coin };
};

// What's worth `night` base units of NIGHT, in `raw`, at about the pools' price.
const worth = (raw: string, night: bigint) => (raw === NIGHT ? night : night * TOKEN_PER_NIGHT);
const tokenIn = (order: Order) => hex(order.sells);
const tokenOut = (order: Order) => hex(order.buys);

// A key made for one entry alone, from a fresh seed only its trader or provider keeps.
const oneTime = () => {
  const seed = fresh();
  return {
    seed,
    to: { bytes: L.encodeCoinPublicKey(L.ZswapSecretKeys.fromSeed(seed).coinPublicKey) },
  };
};
/**
 * An order paid to a key made for it alone, selling `amountIn` of `raw` to the pool and tipping
 * `tip` on top, cancellable with a fresh secret the trader keeps too. It's refunded at its turn if
 * it can't be filled, unless it `waits`.
 */
const orderOf = (
  id: Uint8Array,
  raw: string,
  amountIn: bigint,
  leastOut = 1n,
  waits = false,
  tip = 0n,
): Order => {
  const { seed, to } = oneTime();
  const secret = fresh();
  const t = terms(id);
  const order = {
    sells: bytes(raw),
    buys: hex(t.tokenA) === raw ? t.tokenB : t.tokenA,
    amountIn,
    tip,
    leastOut,
    waits,
    to,
    cancelHash: cancelHash(secret),
  };
  seeds.set(orderId(order), seed);
  secrets.set(orderId(order), secret);
  return order;
};
// An order asking `percent` more than the pool pays for it now, so it can't be filled unless the
// price moves. It rests, unless `waits` is false.
const limitOf = (
  id: Uint8Array,
  raw: string,
  amountIn: bigint,
  percent: bigint,
  waits = true,
  tip = 0n,
) => {
  const t = terms(id);
  const forward = hex(t.tokenA) === raw;
  const h = held(id);
  const now = quote(t, h.shares, forward, amountIn, forward ? h.a : h.b, forward ? h.b : h.a);
  return orderOf(id, raw, amountIn, now + (now * percent) / 100n, waits, tip);
};
/**
 * A deposit of these amounts to a key made for it alone, minting at least `leastShares`, and
 * tipping `tipA` and `tipB` on top.
 */
const depositOf = (
  amountA: bigint,
  amountB: bigint,
  leastShares = LEAST_SHARES,
  { tipA = 0n, tipB = 0n } = {},
): Deposit => {
  const { seed, to } = oneTime();
  const deposit = { amountA, amountB, tipA, tipB, leastShares, to, salt: randomField() };
  seeds.set(depositId(deposit), seed);
  return deposit;
};
/** A withdrawal of `shares` to a key made for it alone, tipping `tipA` and `tipB` of what it's paid. */
const withdrawalOf = (shares: bigint, { tipA = 0n, tipB = 0n } = {}): Withdrawal => {
  const { seed, to } = oneTime();
  const withdrawal = { shares, tipA, tipB, to, salt: randomField() };
  seeds.set(withdrawalId(withdrawal), seed);
  return withdrawal;
};
// Places up to three orders in one call, each on its leg's pool, paid with one coin.
const splitRun = (trader: User, used: Leg[], coin: Coin) =>
  chain.run(trader, addr.dex, "placeOrders", legs(...used), coin);
const placeRun = (trader: User, id: Uint8Array, order: Order, coin: Coin) =>
  splitRun(trader, [{ pool: id, order }], coin);
const placing = async (label: string, trader: User, id: Uint8Array, order: Order, coin: Coin) =>
  prepare(label, [await placeRun(trader, id, order, coin)], [[coin]]);
// The rule every client here declares gas by, as the README's Costs gives it: 1.5 times the read
// and compute time a call cost when proved, the bytes it wrote then or a floor if that's more, and
// no credit for bytes deleted. What a write costs depends on the shape the maps have when it lands,
// and what a call deletes changes the same way, so a multiple isn't enough for either. See
// "measured on a ledger". A placement writes to each queue it joins, and createPool to maps every
// pool shares, so they declare more. Settling and requeueing also write the exchange-wide resting
// set, which other pools' traffic grows, so they declare a margin over what they wrote: about two
// more levels of its trie.
type Gas = { scale: number; floor: Exclude<LocalChain["gasFloor"], Partial<L.RunningCost>>; claimDeleted: boolean };
const LEAST_WRITTEN = 4_096n;
const LEAST_WRITTEN_FOR_LEGS = [LEAST_WRITTEN, LEAST_WRITTEN, 5_120n, 5_632n];
const LEAST_WRITTEN_FOR_POOLS = 8_192n;
const RESTING_MARGIN = 1_108n;
const WRITE_RESTING = new Set(["settle", "settleDeposit", "settleWithdrawal", "requeue"]);
const RULE: Gas = {
  scale: 1.5,
  floor: (call, written) => ({
    bytesWritten:
      call.circuitId === "placeOrders"
        ? LEAST_WRITTEN_FOR_LEGS[ordersPublished(call.publicTranscript)]!
        : call.circuitId === "createPool"
          ? LEAST_WRITTEN_FOR_POOLS
          : WRITE_RESTING.has(call.circuitId) && written + RESTING_MARGIN > LEAST_WRITTEN
            ? written + RESTING_MARGIN
            : LEAST_WRITTEN,
  }),
  claimDeleted: false,
};
// Places orders, each paid with a coin alice shields for its trader, proved against one state.
const placeAll = async (label: string, traders: User[], id: Uint8Array, orders: Order[]) => {
  const t = terms(id);
  const coins = await shieldFor(
    alice,
    orders.map((order, i) => ({
      to: traders[i]!,
      raw: tokenIn(order),
      value: order.amountIn + order.tip,
    })),
  );
  const name = (i: number) => (orders.length === 1 ? label : `${label} ${i}`);
  return Promise.all(orders.map((order, i) => placing(name(i), traders[i]!, id, order, coins[i]!)));
};
// Places one order on each of these pools in one call, selling `amountIn` of `raw` on each, paid
// with one coin worth the total that alice shields for `trader`.
const splitting = async (
  label: string,
  trader: User,
  ids: Uint8Array[],
  raw: string,
  amountIn: bigint,
  tip = 0n,
) => {
  const orders = ids.map((id) => orderOf(id, raw, amountIn, 1n, false, tip));
  const value = (amountIn + tip) * BigInt(ids.length);
  const [coin] = await shieldFor(alice, [{ to: trader, raw, value }]);
  const run = await splitRun(trader, ids.map((pool, i) => ({ pool, order: orders[i]! })), coin!);
  return { orders, run, coin: coin!, prepared: await prepare(label, [run], [[coin!]]) };
};
// Queues a deposit, paid with coins alice shields for `provider`.
const depositing = async (label: string, provider: User, id: Uint8Array, deposit: Deposit) => {
  const t = terms(id);
  const [coinA, coinB] = await shieldFor(alice, [
    { to: provider, raw: hex(t.tokenA), value: deposit.amountA + deposit.tipA },
    { to: provider, raw: hex(t.tokenB), value: deposit.amountB + deposit.tipB },
  ]);
  const run = await chain.run(provider, addr.dex, "addLiquidity", id, deposit, coinA, coinB);
  return prepare(label, [run], [[coinA!, coinB!]]);
};
// Queues a withdrawal of the whole of a share coin that `holder` holds.
const withdrawing = async (
  label: string,
  holder: User,
  id: Uint8Array,
  coin: Coin,
  w = withdrawalOf(coin.value),
) => prepare(label, [await chain.run(holder, addr.dex, "removeLiquidity", id, w, coin)], [[coin]]);

type After = { runs: Run[]; held: Reserves; waiting: bigint[] };
/**
 * Proves the next settlement of a pool as the settler: from the book, the pool's terms, and its
 * reserves and queue as `after` leaves them, or as they are. Whatever is at the front, it settles:
 * up to three orders, or a deposit, or a withdrawal. Built blind, so the outputs it makes are for
 * keys whose encryption keys it doesn't have.
 */
// The orders resting when each settlement was proved, which decide whether a waiting order that
// misses rests or is refunded.
// The turn number of the first entry each settlement takes, which names what it leaves resting.
const firstTurn = new WeakMap<Next, bigint>();
const settling = async (
  label: string,
  id: Uint8Array,
  after?: After,
  nonce = randomField(),
  by = settler,
) => {
  const queue = after?.waiting ?? waiting(id);
  const next = book.next(terms(id), after?.held ?? held(id), queue);
  const settledBefore = waiting(id).length - queue.length;
  firstTurn.set(next, state().markets.lookup(id).next + BigInt(settledBefore));
  const previous = after?.runs ?? [];
  const run = await chain.runAfter(
    previous,
    by,
    addr.dex,
    ...argsOf(id, next, nonce, by.userAddress),
  );
  const prepared = await prepare(label, [run], [[]], { blind: true });
  const settled = next.kind === "settle" ? next.slots.length : 1;
  return {
    prepared,
    run,
    nonce,
    next,
    after: { runs: [...previous, run], held: next.held, waiting: queue.slice(settled) },
  };
};
// The circuit that settles `next`, and its arguments, its tips going to `tipsTo`.
const argsOf = (
  id: Uint8Array,
  next: Next,
  nonce: bigint,
  tipsTo: { bytes: Uint8Array },
): [string, ...unknown[]] => {
  if (next.kind === "settle") return ["settle", id, slots(...next.slots), nonce, tipsTo];
  if (next.kind === "deposit") {
    const { shares, takeA, takeB } = next.outcome;
    return ["settleDeposit", id, next.deposit, shares, takeA, takeB, nonce, tipsTo];
  }
  return ["settleWithdrawal", id, next.withdrawal, next.outA, next.outB, nonce, tipsTo];
};
// The entry of an order a requeue or cancel names: one given, or what it rests as now, or else
// the entry as placed, if it's queued.
const entryNamed = (e: Order | OrderEntry): OrderEntry => {
  if ("order" in e) return e;
  return restingIds().some((id) => orderId(book.order(id)) === orderId(e)) ? restingEntry(e) : placed(e);
};
// Anyone queues a resting order again, from the book.
const requeuing = async (label: string, caller: User, id: Uint8Array, e: Order | OrderEntry) => {
  const { order, left, tip, origin } = entryNamed(e);
  return prepare(label, [
    await chain.run(caller, addr.dex, "requeue", id, order, left, tip, origin),
  ]);
};
// Cancels an order's entry with `secret`, the trader's unless given, built blind like a
// settlement: a resting one is refunded, and a queued one marked.
const cancelling = async (
  label: string,
  caller: User,
  id: Uint8Array,
  e: Order | OrderEntry,
  secret?: Uint8Array,
) => {
  const { order, left, tip, origin } = entryNamed(e);
  const s = secret ?? secrets.get(orderId(order))!;
  const args = [order, left, tip, origin, s, randomField()];
  return prepare(label, [await chain.run(caller, addr.dex, "cancelOrder", id, ...args)], [[]], {
    blind: true,
  });
};

const keyOf = (entry: Entry) =>
  "order" in entry ? entry.order.to : "deposit" in entry ? entry.deposit.to : entry.withdrawal.to;
type Paid = { type: string; value: bigint; coin: Coin };
/**
 * What a trader or provider does to be paid, knowing only its entry and its key's seed: finds its
 * coins in the settlement's or cancellation's public data, checks each one's commitment is one the
 * transaction added to the chain, and syncs a wallet for the key, from the first block, that
 * watches for them.
 */
const collect = (landed: Landed, entry: Entry) => {
  const found = payoutOf(landedCalls(landed), addr.dex, addr.pools, entry);
  const key = L.decodeCoinPublicKey(keyOf(entry).bytes);
  const commitments = landedCommitments(landed);
  for (const coin of found)
    assert.ok(commitments.includes(L.coinCommitment(coin, key)), `${landed.label} added the coin`);
  // An order's key is its own, whichever of its entries was paid.
  const seedId = "order" in entry ? orderId(entry.order) : idOf(entry);
  const payee = chain.user(
    `payee of ${String(idOf(entry)).slice(0, 8)}`,
    seeds.get(seedId)!,
    found,
  );
  for (const type of new Set(found.map((c) => c.type))) {
    const due = found.filter((c) => c.type === type).reduce((s, c) => s + c.value, 0n);
    assert.equal(payee.balance(type), due, "the payee's wallet found its coins");
  }
  const coins: Paid[] = found.map((c) => ({
    type: c.type,
    value: c.value,
    coin: L.encodeShieldedCoinInfo(c) as Coin,
  }));
  return { coins: coins.sort(byValue), payee };
};
/**
 * What each entry a settlement took is due, by colour and value, and what it left resting, if
 * anything: an order's fill if any of it filled, or a refund if it doesn't wait, or nothing.
 */
const dueOf = (
  t: Terms,
  id: Uint8Array,
  next: Next,
): { entry: Entry; due: { type: string; value: bigint }[]; rests?: OrderEntry }[] => {
  const [a, b] = [wrappedOf(hex(t.tokenA)), wrappedOf(hex(t.tokenB))];
  const some = (type: string, value: bigint) => (value > 0n ? [{ type, value }] : []);
  if (next.kind === "deposit") {
    const { mints, shares, refundA, refundB } = next.outcome;
    return [
      {
        entry: { deposit: next.deposit },
        due: [
          ...(mints ? some(shareColour(id), shares) : []),
          ...some(a, refundA),
          ...some(b, refundB),
        ],
      },
    ];
  }
  if (next.kind === "withdrawal") {
    // Each side's tip comes out of what it pays, and only the rest is paid.
    const { tipA, tipB } = next.withdrawal;
    const net = (out: bigint, tip: bigint) => (out > tip ? out - tip : 0n);
    return [
      {
        entry: { withdrawal: next.withdrawal },
        due: [...some(a, net(next.outA, tipA)), ...some(b, net(next.outB, tipB))],
      },
    ];
  }
  const first = firstTurn.get(next);
  return next.turns.map((turn, i) => {
    const { order, left, tip, origin, part, amountOut } = turn.slot;
    const entry: OrderEntry = { order, left, tip, origin };
    const rests =
      turn.rests &&
      ({
        order,
        left: turn.rests.left,
        tip: turn.rests.tip,
        origin: turn.rests.renamed ? originOf(id, first! + BigInt(i)) : origin,
      } satisfies OrderEntry);
    const due =
      part > 0n
        ? [{ type: wrappedOf(tokenOut(order)), value: amountOut }]
        : turn.refunded
          ? [{ type: wrappedOf(tokenIn(order)), value: left }]
          : [];
    return { entry, due, ...(rests ? { rests } : {}) };
  });
};
// What a settlement tipped its settler, by raw token: what each entry's turn tipped, and for a
// deposit both its tips, and a withdrawal each side's, out of what it pays.
const tipsOfNext = (t: Terms, next: Next): Map<string, bigint> => {
  const tips = new Map<string, bigint>();
  const add = (raw: string, value: bigint) => {
    if (value > 0n) tips.set(raw, (tips.get(raw) ?? 0n) + value);
  };
  if (next.kind === "deposit") {
    add(hex(t.tokenA), next.deposit.tipA);
    add(hex(t.tokenB), next.deposit.tipB);
  } else if (next.kind === "withdrawal") {
    const least = (x: bigint, y: bigint) => (x < y ? x : y);
    add(hex(t.tokenA), least(next.outA, next.withdrawal.tipA));
    add(hex(t.tokenB), least(next.outB, next.withdrawal.tipB));
  } else for (const turn of next.turns) add(tokenIn(turn.slot.order), turn.tipped);
  return tips;
};
// Checks what a settlement did with each entry it took: paid an order its fill, or refunded it,
// and left what's left of it resting under the entry the book follows, paid a deposit its shares
// and what they didn't need, or refunded it, or paid a withdrawal both tokens less its tips, and
// tipped `by` what each entry tips; and that each key can collect what it was paid.
const assertSettled = (landed: Landed, id: Uint8Array, next: Next, by = settler) => {
  const results: { entry: Entry; coins: Paid[]; payee: User; rests?: OrderEntry }[] = [];
  const t = terms(id);
  for (const { entry, due, rests } of dueOf(t, id, next)) {
    if (rests !== undefined) {
      assert.ok(restingIds().includes(idOf(rests)), "what's left rests, as the book has it");
      assert.deepEqual(book.entry(idOf(rests)), rests);
    }
    if (due.length === 0) {
      assert.deepEqual(
        payoutOf(landedCalls(landed), addr.dex, addr.pools, entry),
        [],
        "an order that rests unfilled is paid nothing",
      );
      continue;
    }
    const { coins, payee } = collect(landed, entry);
    assert.deepEqual(
      coins.map(({ type, value }) => ({ type, value })),
      due.sort(byValue),
      `${landed.label}: what it paid`,
    );
    results.push({ entry, coins, payee, ...(rests ? { rests } : {}) });
  }
  // The tips, each token's in one claim, to the settler's unshielded address.
  const claimed = new Map<string, bigint>();
  for (const { effects } of appliedTranscripts(landed, addr.dex)) {
    for (const [[type, to], value] of effects.claimedUnshieldedSpends) {
      assert.equal(type.tag, "unshielded");
      assert.deepEqual(to, { tag: "user", address: hex(by.userAddress.bytes) }, "tips go to the settler");
      if (type.tag === "unshielded") claimed.set(type.raw, (claimed.get(type.raw) ?? 0n) + value);
    }
  }
  assert.deepEqual(claimed, tipsOfNext(t, next), `${landed.label}: what it tipped`);
  return results;
};
// Settles whatever is waiting on a pool, one settlement at a time, checking each.
const settleQueue = async (label: string, id: Uint8Array) => {
  const settled: { next: Next; landed: Landed }[] = [];
  while (waiting(id).length > 0) {
    const s = await settling(label, id);
    const [landed] = await land([s.prepared]);
    assertSettled(landed!, id, s.next);
    settled.push({ next: s.next, landed: landed! });
  }
  return settled;
};

// The budget a transaction declares for the exchange's transcript, and what the same transcript
// costs replayed against the state now, both in the ledger's cost model.
const budget = (prepared: Prepared) => {
  for (const intent of prepared.tx.intents?.values() ?? []) {
    for (const action of intent.actions) {
      if (!(action instanceof L.ContractCall) || action.address !== addr.dex) continue;
      const transcript = (action.guaranteedTranscript ?? action.fallibleTranscript)!;
      const context = new L.QueryContext(chain.state.index(addr.dex)!.data, addr.dex);
      context.block = { ...context.block, secondsSinceEpoch: chain.seconds };
      const ops = transcript.program.map((op) =>
        typeof op === "object" && "popeq" in op
          ? { popeq: { cached: op.popeq.cached, result: null } }
          : op,
      ) as L.Op<null>[];
      const now = context.query(ops, L.CostModel.initialCostModel()).gasCost;
      return {
        declared: transcript.gas,
        now,
        guaranteed: action.guaranteedTranscript !== undefined,
      };
    }
  }
  throw new Error("No exchange call in the transaction");
};
// Whether a transaction's calls fit in its guaranteed section: the work a node does before the fee
// is certain has to be cheap enough to dismiss for the transaction's size.
const fits: Record<string, string> = {};
const recordFit = async (
  name: string,
  runs: Run[],
  spend: Coin[][] = runs.map(() => []),
  blind = false,
) => {
  const funding = spend.map((coins) => ({ spend: coins }));
  const placed = budget(await chain.prepare("placement check", runs, funding, { blind })).guaranteed
    ? "guaranteed"
    : "fallible";
  chain.allGuaranteed = true;
  try {
    const prepared = await chain.prepare("fit check", runs, funding, { blind });
    (prepared.tx as Bound).cost(chain.state.parameters, true);
    fits[name] = `fits; partitionTranscripts put it in the ${placed} section`;
  } catch (error) {
    fits[name] =
      `${String(error).slice(0, 160)}; partitionTranscripts put it in the ${placed} section`;
  } finally {
    chain.allGuaranteed = false;
  }
};
// How far a transaction is from what a node refuses: checks that take longer than 2µs for each of
// its bytes, or 15ms if that's more, with the wallet's fee adding about 3.4ms and 3,300 bytes.
const headroomMs = (prepared: Prepared) => {
  const cost = (prepared.tx as Bound).cost(chain.state.parameters);
  const longest = cost.readTime > cost.computeTime ? cost.readTime : cost.computeTime;
  const allowed = Math.max(15e9, 2e6 * (prepared.bytes + 3_300));
  return (allowed - Number(longest) - 3.4e9) / 1e9;
};
const fields = ["readTime", "computeTime", "bytesWritten", "bytesDeleted"] as const;
const ratio = (declared: bigint, used: bigint) =>
  used === 0n ? "-" : (Number(declared) / Number(used)).toFixed(2);

let range: Range;
// The pool most tests trade on, and what its creator was minted.
let pool: { id: Uint8Array; shares: bigint; coin: Coin };
// Share coins collected and not yet handed back, each with the wallet that holds it.
const holders: { payee: User; coin: Coin; id: Uint8Array }[] = [];
const keepShares = (id: Uint8Array, results: { coins: Paid[]; payee: User }[]) => {
  for (const { coins, payee } of results) {
    for (const paid of coins)
      if (paid.type === shareColour(id)) holders.push({ payee, coin: paid.coin, id });
  }
};

before(async () => {
  const version = await fetch(new URL("/version", PROOF_SERVER)).then(
    (response) => response.text(),
    () => undefined,
  );
  if (version === undefined)
    throw new Error(
      `No proof server on ${PROOF_SERVER}: start one, such as shielded-pools' compose.yml runs`,
    );

  chain = new LocalChain();
  const token = (await import(path.join(DIRS.token, "contract/index.js"))) as Module;
  addr = {
    token: await chain.deploy(token, DIRS.token, []),
    pools: await chain.deploy(pools as unknown as Module, DIRS.pools, []),
    dex: "",
  };
  addr.dex = await chain.deploy(
    dex as unknown as Module,
    DIRS.dex,
    exchangeArguments({ wrapper: addr.pools }),
  );
  book = new Book(addr.dex);
  NIGHT = L.nativeToken().raw;
  alice = await wallet("alice", 1_000_000_000n, 1_000_000_000n);
  TOKEN = [...chain.state.utxo.filter(alice.address)].find((utxo) => utxo.type !== NIGHT)!.type;
  bob = await wallet("bob");
  settler = chain.user("settler", fresh());
  chain.gasScale = RULE.scale;
  chain.gasFloor = RULE.floor;
  chain.claimDeleted = RULE.claimDeleted;
  chain.scaleWritten = false;
  // About 4 of the token per NIGHT, in base units.
  range = rangeBetween(price(3n), price(5n));
});

describe("pools and the queue on a ledger", () => {
  it(
    "creates a pool, paying both coins in through the wrapper, and mints its creator all but " +
      "the locked shares",
    async () => {
      const [a, b] = [5_000_000n, 20_000_000n];
      const creating = await createRun(alice, termsFor(NIGHT, TOKEN, range), a, b);
      assert.deepEqual(
        creating.run.trace.map((data) => data.circuitId),
        ["unshield", "unshield", "createPool"],
      );
      await recordFit("createPool", [creating.run], [creating.spend]);
      await transact("createPool", [creating.run], [creating.spend]);
      pool = { id: creating.id, shares: creating.shares, coin: creating.run.result as Coin };
      assert.deepEqual(held(pool.id), { a, b, shares: creating.shares });
      // The creator's wallet found its share coin from the transaction, as it holds the key.
      assert.deepEqual(
        { colour: colour(pool.coin), value: pool.coin.value },
        { colour: shareColour(pool.id), value: creating.shares - LOCKED },
      );
      assert.equal(alice.balance(shareColour(pool.id)), creating.shares - LOCKED);
      await assert.rejects(createRun(alice, terms(pool.id), a, b), /shielded-dex: pool exists/);
    },
  );

  it("pays an order's one-time key from what a settler read on chain; it spends it", async () => {
    const order = orderOf(pool.id, NIGHT, 5_000n);
    const coin = await shield(bob, NIGHT, order.amountIn);
    const run = await placeRun(bob, pool.id, order, coin);
    assert.deepEqual(
      run.trace.map((data) => data.circuitId),
      ["unshield", "placeOrders"],
    );
    await recordFit("placeOrders", [run], [[coin]]);
    const [placed] = await land([await prepare("placeOrders", [run], [[coin]])]);
    assert.equal(bob.balance(colour(coin)), 0n);

    // The order, exactly, from the landed transaction alone, waiting under the id the queue keeps.
    assert.deepEqual(entriesJoined(landedCalls(placed!), addr.dex), [
      { order, left: order.amountIn, tip: order.tip, origin: 0n, pool: hex(pool.id), id: placedId(order) },
    ]);
    assert.deepEqual(waiting(pool.id), [placedId(order)]);

    const before = held(pool.id);
    const settlement = await settling("settle one", pool.id);
    assert.deepEqual(
      settlement.run.trace.map((data) => data.circuitId),
      ["shield", "settle"],
    );
    await recordFit("settle one", [settlement.run], [[]], true);
    const [settled] = await land([settlement.prepared]);
    assert.deepEqual(settleNonces(landedCalls(settled!), addr.dex), [settlement.nonce]);

    assert.equal(settlement.next.kind, "settle");
    const [slot] = (settlement.next as Extract<Next, { kind: "settle" }>).slots as [Slot];
    assert.ok(slot.amountOut > 0n);
    assert.deepEqual(held(pool.id), {
      a: before.a + order.amountIn,
      b: before.b - slot.amountOut,
      shares: before.shares,
    });
    assert.deepEqual(waiting(pool.id), []);
    const [
      {
        coins: [paid],
        payee,
      },
    ] = assertSettled(settled!, pool.id, settlement.next) as unknown as [
      { coins: [Paid]; payee: User },
    ];

    // The one-time key spends what it was paid, on an order of its own, paid to another such key.
    const again = orderOf(pool.id, TOKEN, paid.value);
    await transact(
      "placeOrders from a payout",
      [await placeRun(payee, pool.id, again, paid.coin)],
      [[paid.coin]],
    );
    assert.equal(payee.balance(paid.type), 0n);
    await settleQueue("settle a payout's order", pool.id);
  });

  it(
    "refuses a settlement that pays one base unit too much or too little, or leaves a fillable " +
      "order resting, before it reaches the ledger",
    async () => {
      const order = orderOf(pool.id, NIGHT, 1_000n);
      await land([
        await placing("placeOrders", bob, pool.id, order, await shield(bob, NIGHT, order.amountIn)),
      ]);
      const next = book.next(terms(pool.id), held(pool.id), waiting(pool.id)) as Extract<
        Next,
        { kind: "settle" }
      >;
      const [slot] = next.slots;
      const settle = (amountOut: bigint, part = slot!.part) =>
        chain.run(
          settler,
          addr.dex,
          "settle",
          pool.id,
          slots({ ...slot!, part, amountOut, tipShare: 0n }),
          randomField(),
          settler.userAddress,
        );
      await assert.rejects(settle(slot!.amountOut + 1n), /shielded-dex: too much out/);
      await assert.rejects(settle(slot!.amountOut - 1n), /shielded-dex: too little out/);
      await assert.rejects(settle(0n, 0n), /shielded-dex: order can be filled/);
      await settleQueue("settle", pool.id);
    },
  );
});

describe("providing liquidity", () => {
  it(
    "pays a deposit's key its shares, which it hands back in a withdrawal, whose key spends " +
      "both coins it's paid",
    async () => {
      const deposit = depositOf(1_000_000n, 4_000_000n);
      const [coinA, coinB] = await shieldFor(alice, [
        { to: bob, raw: NIGHT, value: deposit.amountA },
        { to: bob, raw: TOKEN, value: deposit.amountB },
      ]);
      const run = await chain.run(bob, addr.dex, "addLiquidity", pool.id, deposit, coinA, coinB);
      assert.deepEqual(
        run.trace.map((data) => data.circuitId),
        ["unshield", "unshield", "addLiquidity"],
      );
      await recordFit("addLiquidity", [run], [[coinA!, coinB!]]);
      const [joined] = await land([await prepare("addLiquidity", [run], [[coinA!, coinB!]])]);
      assert.deepEqual(entriesJoined(landedCalls(joined!), addr.dex), [
        { deposit, pool: hex(pool.id), id: depositId(deposit) },
      ]);
      assert.deepEqual(waiting(pool.id), [depositId(deposit)]);

      // A settler who read only the chain settles it, and the deposit's key finds its share coin.
      const before = held(pool.id);
      const settlement = await settling("settleDeposit", pool.id);
      assert.equal(settlement.next.kind, "deposit");
      const { outcome } = settlement.next as Extract<Next, { kind: "deposit" }>;
      assert.ok(outcome.mints && outcome.shares > 0n);
      await recordFit("settleDeposit", [settlement.run], [[]], true);
      const [settled] = await land([settlement.prepared]);
      assert.deepEqual(settleNonces(landedCalls(settled!), addr.dex), [settlement.nonce]);
      assert.deepEqual(held(pool.id), {
        a: before.a + outcome.takeA,
        b: before.b + outcome.takeB,
        shares: before.shares + outcome.shares,
      });
      const [paid] = assertSettled(settled!, pool.id, settlement.next);
      const share = paid!.coins.find((c) => c.type === shareColour(pool.id))!;
      assert.equal(share.value, outcome.shares);
      console.log(
        `a deposit of ${deposit.amountA} and ${deposit.amountB}: ${outcome.shares} shares, ` +
          `refunds ${outcome.refundA} and ${outcome.refundB}`,
      );

      // The key hands all its shares back, for a withdrawal to another key made for it.
      const withdrawal = withdrawalOf(share.value);
      const out = await chain.run(
        paid!.payee,
        addr.dex,
        "removeLiquidity",
        pool.id,
        withdrawal,
        share.coin,
      );
      assert.deepEqual(
        out.trace.map((data) => data.circuitId),
        ["removeLiquidity"],
      );
      await recordFit("removeLiquidity", [out], [[share.coin]]);
      const [handed] = await land([await prepare("removeLiquidity", [out], [[share.coin]])]);
      assert.equal(paid!.payee.balance(shareColour(pool.id)), 0n);
      assert.deepEqual(entriesJoined(landedCalls(handed!), addr.dex), [
        { withdrawal, pool: hex(pool.id), id: withdrawalId(withdrawal) },
      ]);
      // Until it settles, the pool's shares still count the ones handed in.
      assert.equal(held(pool.id).shares, before.shares + outcome.shares);

      const leaving = await settling("settleWithdrawal", pool.id);
      assert.equal(leaving.next.kind, "withdrawal");
      const { outA, outB } = leaving.next as Extract<Next, { kind: "withdrawal" }>;
      await recordFit("settleWithdrawal", [leaving.run], [[]], true);
      const [left] = await land([leaving.prepared]);
      assert.equal(held(pool.id).shares, before.shares);
      const [withdrawn] = assertSettled(left!, pool.id, leaving.next);
      assert.deepEqual(
        withdrawn!.coins.map((c) => c.type).sort(),
        [wrappedOf(NIGHT), wrappedOf(TOKEN)].sort(),
      );
      // Its part, rounded down, can't be more than the deposit took.
      assert.ok(
        outA <= outcome.takeA && outB <= outcome.takeB,
        `${outA} of ${outcome.takeA}, ${outB} of ${outcome.takeB}`,
      );

      // The withdrawal's key spends both coins at once, in a deposit of its own.
      const [a, b] = [
        withdrawn!.coins.find((c) => c.type === wrappedOf(NIGHT))!,
        withdrawn!.coins.find((c) => c.type === wrappedOf(TOKEN))!,
      ];
      const again = depositOf(a.value, b.value);
      const run2 = await chain.run(
        withdrawn!.payee,
        addr.dex,
        "addLiquidity",
        pool.id,
        again,
        a.coin,
        b.coin,
      );
      await transact("addLiquidity from a withdrawal", [run2], [[a.coin, b.coin]]);
      assert.equal(
        withdrawn!.payee.balance(wrappedOf(NIGHT)) + withdrawn!.payee.balance(wrappedOf(TOKEN)),
        0n,
      );
      for (const { landed, next } of await settleQueue("settle a withdrawal's deposit", pool.id))
        keepShares(pool.id, assertSettled(landed, pool.id, next));
    },
  );

  it(
    "refunds a deposit in full when it can't mint its least shares, and what a lopsided one's " +
      "shares don't need",
    async () => {
      const h = held(pool.id);
      // Asks for one more share than its amounts cover.
      const covered =
        (1_000_000n * h.shares) / h.a < (4_000_000n * h.shares) / h.b
          ? (1_000_000n * h.shares) / h.a
          : (4_000_000n * h.shares) / h.b;
      const greedy = depositOf(1_000_000n, 4_000_000n, covered + 1n);
      // Four times the token it needs.
      const lopsided = depositOf(1_000_000n, 16_000_000n);
      await land([
        await depositing("greedy deposit", bob, pool.id, greedy),
        await depositing("lopsided deposit", bob, pool.id, lopsided),
      ]);

      const [full, partial] = await settleQueue("settle a refunded deposit", pool.id);
      const fullOutcome = (full!.next as Extract<Next, { kind: "deposit" }>).outcome;
      assert.deepEqual(fullOutcome.mints, false);
      const [refunded] = assertSettled(full!.landed, pool.id, full!.next);
      assert.deepEqual(
        refunded!.coins.map(({ type, value }) => ({ type, value })),
        [
          { type: wrappedOf(NIGHT), value: greedy.amountA },
          { type: wrappedOf(TOKEN), value: greedy.amountB },
        ].sort(byValue),
      );

      const partialOutcome = (partial!.next as Extract<Next, { kind: "deposit" }>).outcome;
      assert.ok(
        partialOutcome.mints && partialOutcome.refundB > 10_000_000n,
        `refund ${partialOutcome.refundB}`,
      );
      const results = assertSettled(partial!.landed, pool.id, partial!.next);
      keepShares(pool.id, results);
      console.log(
        `a lopsided deposit of ${lopsided.amountA} and ${lopsided.amountB}: ` +
          `${partialOutcome.shares} shares, ` +
          `refunds ${partialOutcome.refundA} and ${partialOutcome.refundB}`,
      );
      // The refunds are spendable: the key queues an order with the token it got back.
      const back = results[0]!.coins.find((c) => c.type === wrappedOf(TOKEN))!;
      await transact(
        "placeOrders from a deposit's refund",
        [
          await placeRun(
            results[0]!.payee,
            pool.id,
            orderOf(pool.id, TOKEN, back.value),
            back.coin,
          ),
        ],
        [[back.coin]],
      );
      await settleQueue("settle a refund's order", pool.id);
    },
  );

  it(
    "settles a queue mixing trades, deposits and a withdrawal, proved against one state, in " +
      "the order they landed",
    async () => {
      // A provider with shares to withdraw.
      const shares = holders.pop()!;
      const traders = Array.from({ length: 5 }, (_, i) => chain.user(`mixed trader ${i}`, fresh()));
      const t = terms(pool.id);
      const orders = [
        orderOf(pool.id, NIGHT, 20_000n),
        orderOf(pool.id, TOKEN, 90_000n),
        orderOf(pool.id, NIGHT, 35_000n),
        limitOf(pool.id, TOKEN, 50_000n, 20n),
      ];
      const coins = await shieldFor(
        alice,
        orders.map((o, i) => ({ to: traders[i]!, raw: tokenIn(o), value: o.amountIn + o.tip })),
      );
      const deposits = [depositOf(300_000n, 1_200_000n), depositOf(10_000n, 2_000_000n)];
      const entries: Entry[] = [
        placed(orders[0]!),
        { deposit: deposits[0]! },
        placed(orders[1]!),
        { withdrawal: withdrawalOf(shares.coin.value) },
        placed(orders[2]!),
        { deposit: deposits[1]! },
        placed(orders[3]!),
      ];

      // All proved against the same state.
      const prepared: Prepared[] = [];
      let o = 0;
      let d = 0;
      for (const entry of entries) {
        if ("order" in entry)
          prepared.push(
            await placing(`mixed order ${o}`, traders[o]!, pool.id, entry.order, coins[o++]!),
          );
        if ("deposit" in entry)
          prepared.push(
            await depositing(`mixed deposit ${d++}`, traders[4]!, pool.id, entry.deposit),
          );
        if ("withdrawal" in entry)
          prepared.push(
            await withdrawing(
              "mixed withdrawal",
              shares.payee,
              pool.id,
              shares.coin,
              entry.withdrawal,
            ),
          );
      }
      const order = [2, 0, 3, 6, 1, 5, 4];
      const landed = await land(
        order.map((i) => prepared[i]!),
        { tolerate: true },
      );
      console.log(
        "trades, deposits and a withdrawal proved against one state, landed in one block:\n  " +
          outcomes(landed),
      );
      assert.deepEqual(
        types(landed),
        order.map(() => "success"),
      );
      assert.deepEqual(
        waiting(pool.id),
        order.map((i) => idOf(entries[i]!)),
      );

      // What each must come to, in landing order, at the reserves the one before it leaves.
      let reserves = held(pool.id);
      const expected = order.map((i) => {
        const outcome = outcomeOf(t, reserves, entries[i]!);
        reserves = outcome.held;
        return outcome;
      });
      const settled = await settleQueue("settle the mixed queue", pool.id);
      console.log(
        "settled as: " +
          settled
            .map(({ next }) => (next.kind === "settle" ? `settle ${next.slots.length}` : next.kind))
            .join(", "),
      );
      type Got = { id: bigint; amountOut?: bigint; next?: Next };
      const got = settled.flatMap(({ next }): Got[] =>
        next.kind === "settle"
          ? next.slots.map((s) => ({
              id: entryId(s.order, s.left, s.tip, s.origin),
              amountOut: s.amountOut,
            }))
          : [
              {
                id: idOf(
                  next.kind === "deposit"
                    ? { deposit: next.deposit }
                    : { withdrawal: next.withdrawal },
                ),
                next,
              },
            ],
      );
      assert.deepEqual(
        got.map((g) => g.id),
        order.map((i) => idOf(entries[i]!)),
      );
      for (const [k, outcome] of expected.entries()) {
        const g = got[k]!;
        if ("entry" in outcome)
          assert.equal((g as { amountOut: bigint }).amountOut, outcome.slot.amountOut);
        else if ("deposit" in outcome)
          assert.deepEqual(
            (g as { next: Extract<Next, { kind: "deposit" }> }).next.outcome,
            (({ deposit: _, ...rest }) => rest)(outcome),
          );
        else
          assert.deepEqual(
            [
              (g as { next: Extract<Next, { kind: "withdrawal" }> }).next.outA,
              (g as { next: Extract<Next, { kind: "withdrawal" }> }).next.outB,
            ],
            [outcome.outA, outcome.outB],
          );
      }
      assert.deepEqual(held(pool.id), reserves);
      assert.deepEqual([waiting(pool.id), resting()], [[], [orderId(orders[3]!)]]);
      for (const { landed: l, next } of settled)
        keepShares(pool.id, assertSettled(l, pool.id, next));
      // The resting one is cancelled by its trader, and refunded what's left and its tip.
      const rests = restingEntry(orders[3]!);
      const [refund] = await land([
        await cancelling("cancelOrder", traders[3]!, pool.id, orders[3]!),
      ]);
      assert.deepEqual(
        collect(refund!, rests).coins.map((c) => c.value),
        [heldFor(rests)],
      );
    },
  );

  it(
    "refuses a deposit or withdrawal settled with any other amounts, out of turn, or as an " +
      "order, before it reaches the ledger",
    async () => {
      const holder = holders.pop()!;
      const deposit = depositOf(100_000n, 400_000n);
      const withdrawal = withdrawalOf(holder.coin.value);
      const order = orderOf(pool.id, NIGHT, 1_000n);
      await land([
        await depositing("deposit to settle wrongly", bob, pool.id, deposit),
        await placing(
          "order behind it",
          bob,
          pool.id,
          order,
          await shield(bob, NIGHT, order.amountIn),
        ),
        await withdrawing(
          "withdrawal to settle wrongly",
          holder.payee,
          pool.id,
          holder.coin,
          withdrawal,
        ),
      ]);
      const next = book.next(terms(pool.id), held(pool.id), waiting(pool.id)) as Extract<
        Next,
        { kind: "deposit" }
      >;
      const { shares, takeA, takeB } = next.outcome;
      const settleDeposit = (s: bigint, a: bigint, b: bigint) =>
        chain.run(
          settler,
          addr.dex,
          "settleDeposit",
          pool.id,
          deposit,
          s,
          a,
          b,
          randomField(),
          settler.userAddress,
        );
      await assert.rejects(
        settleDeposit(shares + 1n, takeA, takeB),
        /shielded-dex: too many shares/,
      );
      await assert.rejects(
        settleDeposit(shares - 1n, takeA, takeB),
        /shielded-dex: too few shares/,
      );
      await assert.rejects(
        settleDeposit(shares, takeA - 1n, takeB),
        /shielded-dex: not what the shares need/,
      );
      await assert.rejects(
        settleDeposit(shares, takeA, takeB + 1n),
        /shielded-dex: not what the shares need/,
      );
      // The order behind it can't go first, nor the withdrawal.
      const [slot] = (
        book.next(terms(pool.id), next.held, waiting(pool.id).slice(1)) as Extract<
          Next,
          { kind: "settle" }
        >
      ).slots;
      await assert.rejects(
        chain.run(
          settler,
          addr.dex,
          "settle",
          pool.id,
          slots(slot!),
          randomField(),
          settler.userAddress,
        ),
        /shielded-dex: not the next order/,
      );
      const h = held(pool.id);
      const [outA, outB] = [
        (withdrawal.shares * h.a) / h.shares,
        (withdrawal.shares * h.b) / h.shares,
      ];
      await assert.rejects(
        chain.run(
          settler,
          addr.dex,
          "settleWithdrawal",
          pool.id,
          withdrawal,
          outA,
          outB,
          randomField(),
          settler.userAddress,
        ),
        /shielded-dex: not the next entry/,
      );
      // A deposit can't be settled as an order, as it's queued under another tag.
      const asOrder = {
        sells: terms(pool.id).tokenA,
        buys: terms(pool.id).tokenB,
        amountIn: deposit.amountA,
        tip: deposit.tipA,
        leastOut: 1n,
        waits: false,
        to: deposit.to,
        cancelHash: deposit.salt,
      };
      await assert.rejects(
        chain.run(
          settler,
          addr.dex,
          "settle",
          pool.id,
          slots({ ...placed(asOrder), part: asOrder.amountIn, amountOut: 1n, tipShare: 0n }),
          randomField(),
          settler.userAddress,
        ),
      );

      // Once the deposit and the order have settled, the withdrawal is next, and must be exact.
      const results = await settleQueue("settle until the withdrawal", pool.id);
      keepShares(
        pool.id,
        results.flatMap(({ landed, next: n }) =>
          n.kind === "deposit" ? assertSettled(landed, pool.id, n) : [],
        ),
      );
    },
  );
});

describe("settlements with several payouts", () => {
  let traders: User[];
  before(() => {
    traders = Array.from({ length: 3 }, (_, i) => chain.user(`payout trader ${i}`, fresh()));
  });
  // Places three orders and settles them in one settlement, which must land.
  const settleThree = async (label: string, orders: Order[]) => {
    await land(await placeAll(`${label}: order`, traders, pool.id, orders));
    const settlement = await settling(label, pool.id);
    const next = settlement.next as Extract<Next, { kind: "settle" }>;
    assert.equal(next.slots.length, 3);
    const [landed] = await land([settlement.prepared], { tolerate: true });
    console.log(
      `${outcomes([landed!])}: ` +
        `${settlement.run.trace.filter((d) => d.circuitId === "shield").length} shield calls`,
    );
    assert.equal(landed!.result.type, "success");
    return { settlement, next, landed: landed!, paid: assertSettled(landed!, pool.id, next) };
  };

  it("lands a settlement paying the same token three times", async () => {
    const { next } = await settleThree(
      "three payouts of the token",
      [1, 2, 3].map((k) => orderOf(pool.id, NIGHT, 1_000n * BigInt(k))),
    );
    assert.ok(next.slots.every(({ amountOut }) => amountOut > 0n));
  });

  it("lands a settlement paying one token twice and the other once", async () => {
    await settleThree("two of one token, one of the other", [
      orderOf(pool.id, NIGHT, 2_000n),
      orderOf(pool.id, TOKEN, 8_000n),
      orderOf(pool.id, NIGHT, 3_000n),
    ]);
  });

  it(
    "lands a settlement in which one order rests, with fewer payouts than slots, and its " +
      "trader cancels it",
    async () => {
      const greedy = limitOf(pool.id, NIGHT, 2_000n, 10n);
      const { settlement } = await settleThree("one resting among three", [
        orderOf(pool.id, NIGHT, 2_000n),
        greedy,
        orderOf(pool.id, TOKEN, 8_000n),
      ]);
      assert.equal(settlement.run.trace.filter((d) => d.circuitId === "shield").length, 2);
      assert.deepEqual(resting(), [orderId(greedy)]);
      const rests = restingEntry(greedy);
      const cancel = await chain.run(
        traders[0]!,
        addr.dex,
        "cancelOrder",
        pool.id,
        rests.order,
        rests.left,
        rests.tip,
        rests.origin,
        secrets.get(orderId(greedy))!,
        randomField(),
      );
      await recordFit("cancelOrder", [cancel], [[]], true);
      const [cancelled] = await land([
        await cancelling("cancelOrder", traders[0]!, pool.id, greedy),
      ]);
      assert.deepEqual(resting(), []);
      const {
        coins: [coin],
        payee,
      } = collect(cancelled!, rests);
      assert.deepEqual(
        { type: coin!.type, value: coin!.value },
        { type: wrappedOf(NIGHT), value: heldFor(rests) },
      );
      await transact(
        "placeOrders from a refund",
        [await placeRun(payee, pool.id, orderOf(pool.id, NIGHT, coin!.value), coin!.coin)],
        [[coin!.coin]],
      );
      assert.equal(payee.balance(coin!.type), 0n);
      await settleQueue("settle a refund's order", pool.id);
    },
  );

  it(
    "refunds a missed order that doesn't wait in the settlement itself, and its one-time key " +
      "spends the refund",
    async () => {
      const missed = limitOf(pool.id, NIGHT, 2_000n, 10n, false);
      const { settlement, next, paid } = await settleThree("one refunded among three", [
        orderOf(pool.id, NIGHT, 2_000n),
        missed,
        orderOf(pool.id, TOKEN, 8_000n),
      ]);
      assert.equal(next.slots[1]!.amountOut, 0n);
      assert.equal(settlement.run.trace.filter((d) => d.circuitId === "shield").length, 3);
      assert.deepEqual(resting(), []);
      const {
        coins: [coin],
        payee,
      } = paid[1]!;
      assert.deepEqual(
        { type: coin!.type, value: coin!.value },
        { type: wrappedOf(NIGHT), value: missed.amountIn },
      );
      await transact(
        "placeOrders from a settlement's refund",
        [await placeRun(payee, pool.id, orderOf(pool.id, NIGHT, coin!.value), coin!.coin)],
        [[coin!.coin]],
      );
      await settleQueue("settle the refunded trader's next order", pool.id);
    },
  );
});

// payOut doesn't claim that the wrapper received what it sends, so what keeps a settlement's tokens
// going to the coins it pays is that its shield calls must land with it. Each transaction here is
// built by someone who'd like it otherwise, and the ledger must refuse it.
describe("a settlement without its own shield calls", () => {
  let traders: User[];
  let thief: User;
  const verdicts: string[] = [];
  type Settlement = Awaited<ReturnType<typeof settling>>;
  // Builds and lands a transaction of the settlement's calls as `trace` gives them, and returns how
  // the ledger refused it. The queue and the reserves must be as they were.
  const refused = async (
    settlement: Settlement,
    name: string,
    trace: Run["trace"],
    options: PrepareOptions = {},
  ) => {
    const before = { held: held(pool.id), waiting: waiting(pool.id) };
    let verdict: string;
    let strict = "not built";
    try {
      const prepared = await chain.prepare(name, [{ ...settlement.run, trace }], [{}], {
        blind: true,
        unbalanced: true,
        ...options,
      });
      strict = chain.verdict(prepared);
      const [landed] = await chain.land([prepared], { tolerate: true });
      verdict =
        landed!.result.type === "success"
          ? "success"
          : `${landed!.result.type}: ${landed!.result.error}`;
    } catch (error) {
      verdict = `refused: ${String(error).slice(0, 200)}`;
    }
    verdicts.push(
      `${name}:\n    landing: ${verdict}\n    checked with balancing: ${strict.slice(0, 200)}`,
    );
    assert.notEqual(verdict, "success", name);
    assert.ok(!verdict.startsWith("partialSuccess"), `${name}: ${verdict}`);
    assert.deepEqual({ held: held(pool.id), waiting: waiting(pool.id) }, before, name);
  };
  // What the exchange's call sends of each token, and so what a thief would keep.
  const keep = (
    effects: { unshieldedInputs?: Map<unknown, bigint>; unshieldedOutputs?: Map<unknown, bigint> },
    side: "unshieldedInputs" | "unshieldedOutputs",
  ) =>
    [...effects[side]!].map(([type, value]) => ({
      value,
      owner: thief.address,
      type: (type as { raw: string }).raw,
    }));
  const swap = async (token: string, amount: bigint, to: User) =>
    (await chain.run(thief, addr.pools, "shield", bytes(token), amount, fresh(), shieldTo(to)))
      .trace[0]!;

  before(async () => {
    traders = Array.from({ length: 3 }, (_, i) => chain.user(`attacked trader ${i}`, fresh()));
    thief = chain.user("thief", fresh());
  });

  it("refuses a settle without its shield calls, with one swapped, or split", async () => {
    await land(
      await placeAll("order to steal", traders, pool.id, [
        orderOf(pool.id, NIGHT, 1_000n),
        orderOf(pool.id, NIGHT, 1_500n),
        orderOf(pool.id, TOKEN, 6_000n),
      ]),
    );
    const settlement = await settling("settlement to tamper with", pool.id);
    const trace = settlement.run.trace;
    assert.deepEqual(
      trace.map((d) => d.circuitId),
      ["shield", "shield", "shield", "settle"],
    );
    const own = trace.at(-1)!;
    await refused(settlement, "settle without its shield calls", [own]);
    await refused(settlement, "settle without its shield calls, its tokens kept", [own], {
      extraOutputs: keep(own.finalQueryContext.effects, "unshieldedOutputs"),
    });
    await refused(
      settlement,
      "settle with its first shield dropped, its amount kept",
      [trace[1]!, trace[2]!, own],
      {
        extraOutputs: keep(trace[0]!.finalQueryContext.effects, "unshieldedInputs"),
      },
    );
    const [first] = (settlement.next as Extract<Next, { kind: "settle" }>).slots;
    const token = tokenOut(first!.order);
    await refused(settlement, "settle with a shield to the thief", [
      await swap(token, first!.amountOut, thief),
      trace[1]!,
      trace[2]!,
      own,
    ]);
    await refused(
      settlement,
      "settle with a shield of one base unit less, which the thief keeps",
      [await swap(token, first!.amountOut - 1n, traders[0]!), trace[1]!, trace[2]!, own],
      {
        extraOutputs: [{ value: 1n, owner: thief.address, type: token }],
      },
    );
    await refused(settlement, "settle guaranteed, its first shield fallible", trace, {
      callSides: ["fallible", "guaranteed", "guaranteed", "guaranteed"],
    });
    await refused(settlement, "settle fallible, its shields guaranteed", trace, {
      callSides: ["guaranteed", "guaranteed", "guaranteed", "fallible"],
    });
    // The settlement itself still lands, so nothing above was refused for being stale.
    const [landed] = await land([settlement.prepared]);
    assertSettled(landed!, pool.id, settlement.next);
  });

  it(
    "refuses a withdrawal's settlement without its shield calls, or with one to the thief, and " +
      "a deposit's without its refund",
    async () => {
      const holder = holders.pop()!;
      await land([await withdrawing("withdrawal to steal", holder.payee, pool.id, holder.coin)]);
      const leaving = await settling("withdrawal to tamper with", pool.id);
      const trace = leaving.run.trace;
      assert.deepEqual(
        trace.map((d) => d.circuitId),
        ["shield", "shield", "settleWithdrawal"],
      );
      const own = trace.at(-1)!;
      await refused(leaving, "settleWithdrawal without its shield calls, its tokens kept", [own], {
        extraOutputs: keep(own.finalQueryContext.effects, "unshieldedOutputs"),
      });
      await refused(leaving, "settleWithdrawal with its second shield dropped", [trace[0]!, own]);
      const { withdrawal, outA } = leaving.next as Extract<Next, { kind: "withdrawal" }>;
      void withdrawal;
      await refused(leaving, "settleWithdrawal with its first shield to the thief", [
        await swap(NIGHT, outA, thief),
        trace[1]!,
        own,
      ]);
      const [landed] = await land([leaving.prepared]);
      assertSettled(landed!, pool.id, leaving.next);

      // A deposit refunded what its shares don't need: its share coin and refund go together.
      await land([
        await depositing(
          "lopsided deposit to tamper with",
          bob,
          pool.id,
          depositOf(100_000n, 1_600_000n),
        ),
      ]);
      const depositing2 = await settling("deposit to tamper with", pool.id);
      const dtrace = depositing2.run.trace;
      assert.deepEqual(dtrace.map((d) => d.circuitId).at(-1), "settleDeposit");
      const downs = dtrace.at(-1)!;
      await refused(depositing2, "settleDeposit without its refunds, their tokens kept", [downs], {
        extraOutputs: keep(downs.finalQueryContext.effects, "unshieldedOutputs"),
      });
      const [deposited] = await land([depositing2.prepared]);
      keepShares(pool.id, assertSettled(deposited!, pool.id, depositing2.next));
      verdicts.push(
        "the settlements themselves, checked with balancing: " +
          chain.verdict(leaving.prepared).slice(0, 200),
      );
      console.log(`tampered settlements:\n  ${verdicts.join("\n  ")}`);
    },
  );
});

describe("resting orders", () => {
  let traders: User[];
  before(() => {
    traders = Array.from({ length: 4 }, (_, i) => chain.user(`limit trader ${i}`, fresh()));
  });

  it(
    "rests an order that can't fill, queues it again once the price moves, and fills it at its " +
      "limit or better",
    async () => {
      const limit = limitOf(pool.id, NIGHT, 50_000n, 2n);
      await land(await placeAll("limit order", traders, pool.id, [limit]));
      await settleQueue("settle a limit order", pool.id);
      assert.deepEqual(resting(), [orderId(limit)]);
      const rests = restingEntry(limit);
      // It rests whole, renamed by its turn, with what its first turn didn't tip.
      assert.deepEqual([rests.left, rests.tip], [limit.amountIn, limit.tip]);
      assert.notEqual(rests.origin, 0n);
      for (const wrong of [
        { ...rests, order: { ...limit, amountIn: limit.amountIn + 1n } },
        { ...rests, left: rests.left - 1n },
        placed(limit),
      ])
        await assert.rejects(
          chain.run(settler, addr.dex, "requeue", pool.id, wrong.order, wrong.left, wrong.tip, wrong.origin),
          /shielded-dex: order isn't resting/,
        );

      // Others sell the token for NIGHT, which raises what NIGHT buys.
      await land(
        await placeAll("order moving the price", traders.slice(1), pool.id, [
          orderOf(pool.id, TOKEN, 3_000_000n),
        ]),
      );
      await settleQueue("settle the move", pool.id);
      const after = held(pool.id);
      const now = quote(terms(pool.id), after.shares, true, limit.amountIn, after.a, after.b);
      assert.ok(now >= limit.leastOut, `the price moved enough: ${now} for ${limit.leastOut}`);

      // Anyone queues it again: here the settler, from the book.
      const { order: o, left, tip, origin } = restingEntry(limit);
      const requeue = await chain.run(settler, addr.dex, "requeue", pool.id, o, left, tip, origin);
      await recordFit("requeue", [requeue]);
      await land([await prepare("requeue", [requeue])]);
      // It keeps its entry's id.
      assert.deepEqual([resting(), waiting(pool.id)], [[], [idOf(rests)]]);
      const [filled] = await settleQueue("settle the limit order again", pool.id);
      assert.ok(
        (filled!.next as Extract<Next, { kind: "settle" }>).slots[0]!.amountOut >= limit.leastOut,
      );
    },
  );

  it("refuses a stranger's cancel of a resting or a queued order", async () => {
    const [a, queued] = [
      limitOf(pool.id, NIGHT, 2_000n, 10n),
      limitOf(pool.id, NIGHT, 1_000n, 10n),
    ];
    await land(await placeAll("resting order", traders, pool.id, [a]));
    await settleQueue("settle one that rests", pool.id);
    await land(await placeAll("queued order", traders.slice(1), pool.id, [queued]));
    const cancel = (order: Order, by: Uint8Array) => {
      const e = entryNamed(order);
      return chain.run(bob, addr.dex, "cancelOrder", pool.id, e.order, e.left, e.tip, e.origin, by, randomField());
    };
    await assert.rejects(cancel(a, fresh()), /shielded-dex: not the order's secret/);
    await assert.rejects(cancel(queued, fresh()), /shielded-dex: not the order's secret/);
    await settleQueue("settle the queued one", pool.id);
    for (const order of [a, queued]) {
      const rests = restingEntry(order);
      const [refund] = await land([
        await cancelling("cancelOrder by its trader", traders[0]!, pool.id, order),
      ]);
      assert.deepEqual(
        collect(refund!, rests).coins.map((c) => c.value),
        [heldFor(rests)],
      );
    }
    assert.deepEqual(resting(), []);
  });
});

describe("cancelling a queued order", () => {
  let traders: User[];
  before(() => {
    traders = Array.from({ length: 4 }, (_, i) => chain.user(`cancelling trader ${i}`, fresh()));
  });

  it(
    "marks a queued order while a settlement of it is in flight, which still lands, and then " +
      "it can't queue again and anyone refunds it",
    async () => {
      const limit = limitOf(pool.id, NIGHT, 20_000n, 10n);
      await land(await placeAll("limit order to cancel", traders, pool.id, [limit]));
      const settlement = await settling("settle a marked order", pool.id);
      const mark = await cancelling("cancelOrder of a queued order", traders[0]!, pool.id, limit);
      const landed = await land([mark, settlement.prepared], { tolerate: true });
      console.log(
        "a mark landing before a settlement of the same order proved without it:\n  " +
          outcomes(landed),
      );
      assert.deepEqual(types(landed), ["success", "success"]);
      assert.deepEqual(
        payoutOf(landedCalls(landed[0]!), addr.dex, addr.pools, placed(limit)),
        [],
        "a mark pays nothing",
      );
      assert.deepEqual(
        [resting(), cancelled()],
        [[orderId(limit)], [orderId(limit)]],
      );
      const rests = restingEntry(limit);
      await assert.rejects(
        chain.run(settler, addr.dex, "requeue", pool.id, rests.order, rests.left, rests.tip, rests.origin),
        /shielded-dex: order cancelled/,
      );

      // A stranger completes the refund, which still pays the order's key.
      const [refund] = await land([
        await cancelling(
          "cancelOrder of a marked order by a stranger",
          bob,
          pool.id,
          limit,
          fresh(),
        ),
      ]);
      const {
        coins: [coin],
        payee,
      } = collect(refund!, rests);
      assert.deepEqual(
        { type: coin!.type, value: coin!.value },
        { type: wrappedOf(NIGHT), value: heldFor(rests) },
      );
      // The mark is for good, so nothing left of the order, or of a copy, can queue again.
      assert.deepEqual([resting(), cancelled()], [[], [orderId(limit)]]);
      assert.equal(payee.balance(coin!.type), coin!.value);
    },
  );

  it("fills a marked order whose turn comes at a price it accepts", async () => {
    const order = orderOf(pool.id, TOKEN, 8_000n);
    await land(await placeAll("order to mark", traders.slice(1), pool.id, [order]));
    const settlement = await settling("settle a marked order that fills", pool.id);
    const landed = await land(
      [
        await cancelling("cancelOrder of a queued order", traders[1]!, pool.id, order),
        settlement.prepared,
      ],
      { tolerate: true },
    );
    assert.deepEqual(types(landed), ["success", "success"]);
    assertSettled(landed[1]!, pool.id, settlement.next);
    console.log(
      `after a marked order fills: cancelled holds ${cancelled().length} id(s), ` +
        `its own ${cancelled().includes(orderId(order))}`,
    );
  });

  it("refuses a mark that lands after its order settled, and the settlement stands", async () => {
    const order = orderOf(pool.id, NIGHT, 2_000n);
    await land(await placeAll("order to mark late", traders.slice(2), pool.id, [order]));
    const settlement = await settling("settle before a mark", pool.id);
    const mark = await cancelling("late cancelOrder", traders[2]!, pool.id, order);
    const landed = await land([settlement.prepared, mark], { tolerate: true });
    console.log(`a mark landing after its order settled:\n  ${outcomes(landed)}`);
    assert.deepEqual(types(landed), ["success", "failure"]);
    assertSettled(landed[0]!, pool.id, settlement.next);
  });
});

describe("orders proved against one state", () => {
  let traders: User[];
  before(() => {
    traders = Array.from({ length: 8 }, (_, i) => chain.user(`trader ${i}`, fresh()));
  });

  it(
    "lands orders from different wallets in one block, then settles them in landing order, one " +
      "resting, in chained settlements",
    async () => {
      // Both ways, each worth 2,000 to 6,200 base units of NIGHT, and one asking far more than it
      // gets.
      const orders = traders.slice(0, 7).map((_, i) => {
        const raw = i % 2 === 0 ? NIGHT : TOKEN;
        return i === 4
          ? limitOf(pool.id, raw, worth(raw, 4_800n), 50n)
          : orderOf(pool.id, raw, worth(raw, BigInt(2_000 + 700 * i)));
      });
      const coins = await shieldFor(
        alice,
        orders.map((order, i) => ({
          to: traders[i]!,
          raw: tokenIn(order),
          value: order.amountIn + order.tip,
        })),
      );
      const before = held(pool.id);
      const prepared = await Promise.all(
        orders.map((order, i) =>
          placing(`trader ${i} places`, traders[i]!, pool.id, order, coins[i]!),
        ),
      );
      const order = [3, 0, 6, 1, 5, 2, 4];
      const landed = await land(
        order.map((i) => prepared[i]!),
        { tolerate: true },
      );
      console.log(
        `${landed.length} orders proved against one state, landed in one block:\n  ` +
          outcomes(landed),
      );
      assert.deepEqual(
        types(landed),
        order.map(() => "success"),
      );
      assert.deepEqual(
        waiting(pool.id),
        order.map((i) => placedId(orders[i]!)),
      );

      // The second settlement is proved before the first lands, against the state it leaves, and an
      // order proved before either lands between them.
      const first = await settling("settle three", pool.id);
      const second = await settling("chained settlement", pool.id, first.after);
      const between = orderOf(pool.id, NIGHT, 3_000n);
      const late = (await placeAll("trader 7 places", traders.slice(7), pool.id, [between]))[0]!;
      const settled = await land([first.prepared, late, second.prepared], { tolerate: true });
      console.log(
        `two chained settlements and an order between them, in one block:\n  ${outcomes(settled)}`,
      );
      assert.deepEqual(types(settled), ["success", "success", "success"]);
      const third = await settling("settle the rest", pool.id);
      const [rest] = await land([third.prepared]);

      // Every order was settled as settleAll says, in the order they landed, and only the greedy
      // one rests.
      const all = [first, second, third].map((s) => s.next as Extract<Next, { kind: "settle" }>);
      assert.equal(all[2]!.slots.length, 2);
      const used = all.flatMap((n) => n.slots);
      assert.deepEqual(
        used.map(({ order: o }) => orderId(o)),
        [...order.map((i) => orderId(orders[i]!)), orderId(between)],
      );
      assert.deepEqual(
        used.map(({ amountOut }) => amountOut === 0n),
        [...order.map((i) => i === 4), false],
      );
      assertSettled(settled[0]!, pool.id, first.next);
      assertSettled(settled[2]!, pool.id, second.next);
      assertSettled(rest!, pool.id, third.next);
      assert.deepEqual(held(pool.id), third.after.held);
      const t = terms(pool.id);
      const filled = used.filter(({ amountOut }) => amountOut > 0n);
      const sum = (raw: string, side: "in" | "out") =>
        filled.reduce(
          (s, { order: o, part, amountOut }) =>
            s +
            (side === "in"
              ? tokenIn(o) === raw
                ? part
                : 0n
              : tokenOut(o) === raw
                ? amountOut
                : 0n),
          0n,
        );
      assert.deepEqual(held(pool.id), {
        a: before.a + sum(NIGHT, "in") - sum(NIGHT, "out"),
        b: before.b + sum(TOKEN, "in") - sum(TOKEN, "out"),
        shares: before.shares,
      });
      assert.deepEqual([waiting(pool.id), resting()], [[], [orderId(orders[4]!)]]);
      const rests = restingEntry(orders[4]!);
      const [refund] = await land([
        await cancelling("cancelOrder of the greedy one", traders[4]!, pool.id, orders[4]!),
      ]);
      collect(refund!, rests);
    },
  );
});

describe("large amounts", () => {
  // A reserve and an order are any 64-bit amounts, so a pool can hold all of NIGHT's supply and
  // one order can move more than 2^32 base units.
  const SUPPLY = 24_000_000_000_000_000n;
  // What's left in the ledger's reserve pool for the wallets made after this.
  const KEPT = 1_000_000_000_000n;
  const LARGE = 1n << 32n;
  let owner: User;
  let traders: User[];
  let whole: { id: Uint8Array; shares: bigint; coin: Coin };
  let opened: { a: bigint; b: bigint };

  before(async () => {
    traders = [];
    for (let i = 0; i < 3; i++)
      traders.push(await wallet(`large trader ${i}`, 20_000_000_000_000n, 40_000_000_000_000n));
    // The rest of NIGHT's supply, which every wallet here was given from.
    const night = chain.state.reservePool - KEPT;
    owner = await wallet("large owner", night, night * TOKEN_PER_NIGHT);
    opened = { a: night, b: night * TOKEN_PER_NIGHT };
  });

  it("creates a pool with nearly all of NIGHT's supply", async () => {
    assert.ok(opened.a > (SUPPLY * 99n) / 100n, `${opened.a} of ${SUPPLY}`);
    const before = chain.contractBalance(addr.dex, NIGHT);
    whole = await create(
      owner,
      "large createPool",
      termsFor(NIGHT, TOKEN, range),
      opened.a,
      opened.b,
    );
    assert.deepEqual(held(whole.id), { ...opened, shares: whole.shares });
    assert.equal(chain.contractBalance(addr.dex, NIGHT) - before, opened.a);
    console.log(`a pool of ${opened.a} and ${opened.b} has ${whole.shares} shares`);
  });

  it(
    "lands orders of more than 2^32 base units each, proved against one state, in one block, " +
      "and settles them in one",
    async () => {
      const orders = [
        orderOf(whole.id, NIGHT, 5_000_000_000_000n),
        orderOf(whole.id, NIGHT, 7_000_000_000_000n),
        orderOf(whole.id, TOKEN, 30_000_000_000_000n),
      ];
      const coins: Coin[] = [];
      for (const [i, order] of orders.entries())
        coins.push(await shield(traders[i]!, tokenIn(order), order.amountIn));
      const landed = await land(
        await Promise.all(
          orders.map((order, i) =>
            placing(`large order ${i}`, traders[i]!, whole.id, order, coins[i]!),
          ),
        ),
        { tolerate: true },
      );
      assert.deepEqual(
        types(landed),
        orders.map(() => "success"),
      );
      const settlement = await settling("large settlement", whole.id);
      const [settled] = await land([settlement.prepared]);
      const next = settlement.next as Extract<Next, { kind: "settle" }>;
      console.log(
        "orders of more than 2^32 base units, settled in one:\n  " +
          next.slots
            .map(({ order, amountOut }) => `${order.amountIn} for ${amountOut}`)
            .join("\n  "),
      );
      for (const slot of next.slots)
        assert.ok(slot.amountOut > LARGE, `${slot.order.amountIn} for ${slot.amountOut}`);
      assertSettled(settled!, whole.id, next);
      assert.deepEqual(held(whole.id), settlement.after.held);
    },
  );

  it("withdraws all but the locked shares, then unshields what it's paid", async () => {
    const before = held(whole.id);
    const w = withdrawalOf(whole.coin.value);
    await land([await withdrawing("large removeLiquidity", owner, whole.id, whole.coin, w)]);
    const [left] = await settleQueue("large settleWithdrawal", whole.id);
    const { outA, outB } = left!.next as Extract<Next, { kind: "withdrawal" }>;
    assert.deepEqual(held(whole.id), { a: before.a - outA, b: before.b - outB, shares: LOCKED });
    // What the locked shares keep is their part, rounded up.
    assert.ok(before.a - outA <= (before.a * LOCKED) / before.shares + 1n);
    const [paid] = assertSettled(left!.landed, whole.id, left!.next);
    const coin = paid!.coins.find((c) => c.type === wrappedOf(NIGHT))!;
    // The wrapper pays it back out as a UTXO, to whoever holds the key.
    const utxos = chain.unshielded(paid!.payee, NIGHT);
    await transact(
      "large unshield",
      [
        await chain.run(
          paid!.payee,
          addr.pools,
          "unshield",
          bytes(NIGHT),
          coin.coin,
          unshieldTo(paid!.payee),
        ),
      ],
      [[coin.coin]],
    );
    assert.equal(chain.unshielded(paid!.payee, NIGHT) - utxos, outA);
  });
});

describe("leaving", () => {
  // Every provider of the main pool hands its shares back here, the creator last, so the pool ends
  // with only its locked shares.
  it(
    "pays every provider, the creator spending its share coin, until only the locked shares " +
      "are left",
    async () => {
      assert.deepEqual([waiting(pool.id), resting()], [[], []]);
      const mine = holders.filter((h) => hex(h.id) === hex(pool.id));
      const prepared: Prepared[] = [];
      for (const [i, h] of mine.entries())
        prepared.push(await withdrawing(`provider ${i} leaves`, h.payee, pool.id, h.coin));
      const coin = alice.coins(shareColour(pool.id))[0]!;
      assert.equal(coin.value, pool.shares - LOCKED);
      prepared.push(
        await withdrawing(
          "the creator leaves",
          alice,
          pool.id,
          L.encodeShieldedCoinInfo(coin) as Coin,
        ),
      );
      await land(prepared);
      assert.equal(alice.balance(shareColour(pool.id)), 0n);
      const before = held(pool.id);
      const left = await settleQueue("settle a provider leaving", pool.id);
      const paid = left.flatMap(({ landed, next }) => assertSettled(landed, pool.id, next));
      assert.equal(held(pool.id).shares, LOCKED);
      const out = paid
        .flatMap((p) => p.coins)
        .reduce((s, c) => (c.type === wrappedOf(NIGHT) ? s + c.value : s), 0n);
      assert.equal(before.a - held(pool.id).a, out);
      console.log(
        "the main pool ends with " +
          JSON.stringify(held(pool.id), (_, v) => (typeof v === "bigint" ? String(v) : v)),
      );
    },
  );
});

// What clients rely on, measured on the ledger.
describe("orders split over several pools", () => {
  // Three pools that buy NIGHT, the second with it as tokenB, so its order trades the other way.
  let P: Uint8Array[];
  const fee = (prepared: Prepared) => (prepared.tx as Bound).fees(chain.state.parameters);
  const dust = (speck: bigint) => (Number(speck) / 1e15).toFixed(3);
  // What a placement declares for the exchange's bytes written.
  const declaredWritten = (prepared: Prepared) => budget(prepared).declared.bytesWritten;
  before(async () => {
    P = [];
    for (const [a, b] of [[NIGHT, TOKEN], [TOKEN, NIGHT], [NIGHT, TOKEN]] as const) {
      const amounts: [bigint, bigint] = a === NIGHT ? [1_000_000n, 4_000_000n] : [4_000_000n, 1_000_000n];
      P.push((await create(alice, "createPool to split over", termsFor(a, b, range), ...amounts)).id);
    }
  });

  it(
    "places an order on each of three pools in one transaction, settles each in its own pool, " +
      "and pays each its own key",
    async () => {
      const trader = chain.user("splitting trader", fresh());
      const { orders, run, coin, prepared } = await splitting("placeOrders, 3 pools", trader, P, NIGHT, 2_000n);
      assert.deepEqual(orders.map((o, i) => hex(o.sells) === hex(terms(P[i]!).tokenA)), [true, false, true]);
      assert.deepEqual(run.trace.map((data) => data.circuitId), ["unshield", "placeOrders"]);
      await recordFit("placeOrders, 3 legs", [run], [[coin]]);
      const [placed] = await land([prepared]);
      assert.equal(trader.balance(colour(coin)), 0n);
      // The settler reads each order and its pool from the landed transaction alone.
      assert.deepEqual(
        entriesJoined(landedCalls(placed!), addr.dex),
        orders.map((order, i) => ({
          order,
          left: order.amountIn,
          tip: order.tip,
          origin: 0n,
          pool: hex(P[i]!),
          id: placedId(order),
        })),
      );
      const settleFees: bigint[] = [];
      const payees = new Set<string>();
      for (const [i, id] of P.entries()) {
        assert.deepEqual(waiting(id), [placedId(orders[i]!)]);
        const s = await settling(`settle split leg ${i + 1}`, id);
        settleFees.push(fee(s.prepared));
        const [landed] = await land([s.prepared]);
        const [paid] = assertSettled(landed!, id, s.next);
        // Paid what its own pool bought: the token, and the leg's key alone found it.
        assert.equal(paid!.coins.length, 1);
        assert.equal(paid!.coins[0]!.type, wrappedOf(TOKEN));
        payees.add(hex(orders[i]!.to.bytes));
        assert.deepEqual(waiting(id), []);
        for (const later of P.slice(i + 1)) assert.equal(waiting(later).length, 1);
      }
      assert.equal(payees.size, 3);

      // The same three orders on one pool settle together.
      const together = await splitting("placeOrders, 3 on one pool", trader, [P[0]!, P[0]!, P[0]!], NIGHT, 2_000n);
      await land([together.prepared]);
      assert.deepEqual(waiting(P[0]!), together.orders.map((o) => placedId(o)));
      const s = await settling("settle 3 on one pool", P[0]!);
      assert.equal((s.next as Extract<Next, { kind: "settle" }>).slots.length, 3);
      const [landed] = await land([s.prepared]);
      assertSettled(landed!, P[0]!, s.next);
      const sum = settleFees.reduce((x, y) => x + y, 0n);
      console.log(
        `settling 3 orders in 3 pools: ${dust(sum)} DUST (${settleFees.map(dust).join(" + ")}); ` +
          `in one pool: ${dust(fee(s.prepared))} DUST`,
      );
    },
  );

  it("declares more bytes written for more legs, and every placement fits a node's check", async () => {
    const lines: string[] = [];
    for (const n of [1, 2, 3]) {
      const { prepared } = await splitting(`placeOrders, ${n} of 3 pools`, chain.user(`legs ${n}`, fresh()), P.slice(0, n), NIGHT, 1_000n);
      const room = headroomMs(prepared);
      const declared = declaredWritten(prepared);
      lines.push(
        `${n} leg${n > 1 ? "s" : ""}: fee ${dust(fee(prepared))} DUST, ${prepared.bytes} bytes, ` +
          `declares ${declared} bytes written, ${room.toFixed(2)}ms to spare before a node refuses it`,
      );
      assert.equal(declared >= LEAST_WRITTEN_FOR_LEGS[n]!, true);
      assert.ok(room > 0, `${n} legs take too long to check for the transaction's size`);
      (prepared.tx as Bound).cost(chain.state.parameters, true);
      await land([prepared]);
    }
    for (const id of P) await settleQueue("settle the placements measured", id);
    console.log(`placeOrders by legs:\n  ${lines.join("\n  ")}`);
  });

  it("lands a 3-leg placement proved on short queues after 12 more 3-leg placements on its pools", async () => {
    for (const id of P) await settleQueue("clear the queues", id);
    const early = await splitting("placeOrders, 3 legs, proved early", chain.user("early", fresh()), P, NIGHT, 1_000n);
    const atProof = budget(early.prepared);
    for (let i = 0; i < 12; i++) {
      const between = await splitting(`3 legs between ${i}`, chain.user(`between ${i}`, fresh()), P, NIGHT, 1_000n);
      await land([between.prepared]);
    }
    const atLanding = budget(early.prepared);
    const [landed] = await land([early.prepared], { tolerate: true });
    console.log(
      `a 3-leg placement proved on empty queues, landed behind 12 more on each: ` +
        `${landed!.result.type}; bytes written declared ${atProof.declared.bytesWritten}, ` +
        `cost when proved ${atProof.now.bytesWritten}, at landing ${atLanding.now.bytesWritten}`,
    );
    assert.equal(landed!.result.type, "success", String(landed!.result.error));
    assert.ok(atLanding.now.bytesWritten <= atProof.declared.bytesWritten);
    assert.deepEqual(P.map((id) => waiting(id).length), [13, 13, 13]);
    for (const id of P) await settleQueue("settle the grown queues", id);
  });
});

describe("measured on a ledger", () => {
  let traders: User[];
  let next = 0;
  const tradersFor = (n: number) => traders.slice(next, (next += n));
  // The pools measured: one for orders and joining, one with a deposit next, one with a withdrawal.
  let main: Uint8Array;
  let deposits: Uint8Array;
  let withdrawals: Uint8Array;
  const many = async (id: Uint8Array, n: number, label: string) => {
    const orders = Array.from({ length: n }, (_, i) =>
      orderOf(id, i % 2 === 0 ? NIGHT : TOKEN, worth(i % 2 === 0 ? NIGHT : TOKEN, 1_000n)),
    );
    return { orders, prepared: await placeAll(label, tradersFor(n), id, orders) };
  };
  const shareHolder = async (id: Uint8Array, label: string) => {
    await land([await depositing(label, bob, id, depositOf(100_000n, 400_000n))]);
    const [s] = await settleQueue(`${label} settled`, id);
    const [paid] = assertSettled(s!.landed, id, s!.next);
    return { payee: paid!.payee, coin: paid!.coins.find((c) => c.type === shareColour(id))!.coin };
  };

  // Proves each circuit by the rule against the state now, lets `grow` change the state, and lands
  // them, reporting what each declared against what it cost when proved and when it landed.
  const round = async (title: string, grow: () => Promise<string>) => {
    for (const id of [main, deposits, withdrawals]) await settleQueue("clear the queue", id);
    const holder = await shareHolder(main, "deposit for shares");
    const leaver = await shareHolder(withdrawals, "deposit to withdraw");
    const toRest = [limitOf(main, NIGHT, 1_000n, 50n), limitOf(main, TOKEN, 4_000n, 50n)];
    await land(await placeAll("order to rest", tradersFor(2), main, toRest));
    await settleQueue("settle to rest", main);
    await land((await many(main, 3, "order ahead")).prepared);
    await land([await depositing("deposit ahead", bob, deposits, depositOf(100_000n, 400_000n))]);
    await land([await withdrawing("withdrawal ahead", leaver.payee, withdrawals, leaver.coin)]);
    const t = termsFor(NIGHT, TOKEN, range);
    const creating = await createRun(alice, t, 100_000n, 400_000n);

    const proved: Record<string, Prepared> = {
      createPool: await prepare("createPool, measured", [creating.run], [creating.spend]),
      "placeOrders, 1 leg": (await many(main, 1, "placeOrders, 1 leg, measured")).prepared[0]!,
      "placeOrders, 2 legs": (
        await splitting("placeOrders, 2 legs, measured", tradersFor(1)[0]!, [main, deposits], NIGHT, 1_000n)
      ).prepared,
      "placeOrders, 3 legs": (
        await splitting(
          "placeOrders, 3 legs, measured",
          tradersFor(1)[0]!,
          [main, deposits, withdrawals],
          NIGHT,
          1_000n,
        )
      ).prepared,
      addLiquidity: await depositing(
        "addLiquidity, measured",
        bob,
        main,
        depositOf(100_000n, 400_000n),
      ),
      removeLiquidity: await withdrawing(
        "removeLiquidity, measured",
        holder.payee,
        main,
        holder.coin,
      ),
      settle: (await settling("settle, measured", main)).prepared,
      settleDeposit: (await settling("settleDeposit, measured", deposits)).prepared,
      settleWithdrawal: (await settling("settleWithdrawal, measured", withdrawals)).prepared,
      requeue: await requeuing("requeue, measured", settler, main, toRest[0]!),
      cancelOrder: await cancelling("cancelOrder, measured", settler, main, toRest[1]!),
    };
    const atProof = Object.fromEntries(Object.entries(proved).map(([k, v]) => [k, budget(v)]));
    const grown = await grow();
    const atLanding = Object.fromEntries(Object.entries(proved).map(([k, v]) => [k, budget(v)]));
    const lines: string[] = [];
    for (const [name, item] of Object.entries(proved)) {
      const [landed] = await land([item], { tolerate: true });
      lines.push(
        `${name}: ${landed!.result.type}` +
          (landed!.result.error ? ` (${landed!.result.error})` : ""),
      );
      for (const f of fields) {
        const [declared, proof, now] = [
          atProof[name]!.declared[f],
          atProof[name]!.now[f],
          atLanding[name]!.now[f],
        ];
        lines.push(
          `  ${f}: declared ${declared}, cost when proved ${proof}, at landing ${now} ` +
            `(${ratio(now, proof)}x of proved, declared ${ratio(declared, now)}x of landing)`,
        );
      }
      assert.equal(
        landed!.result.type,
        "success",
        `${name} landed by the rule: ${landed!.result.error}`,
      );
      // What it declares a node can still check in the time its size allows.
      const room = headroomMs(item);
      lines.push(`  ${item.bytes} bytes, ${room.toFixed(2)}ms to spare before a node refuses it`);
      if (name.startsWith("placeOrders"))
        assert.ok(room > 0, `${name} takes too long to check for its size`);
    }
    console.log(`${title}, ${grown}:\n  ${lines.join("\n  ")}`);
  };

  before(async () => {
    traders = Array.from({ length: 160 }, (_, i) => chain.user(`measured trader ${i}`, fresh()));
    main = (
      await create(
        alice,
        "createPool to measure",
        termsFor(NIGHT, TOKEN, range),
        10_000_000n,
        40_000_000n,
      )
    ).id;
    deposits = (
      await create(
        alice,
        "createPool for deposits",
        termsFor(NIGHT, TOKEN, range),
        1_000_000n,
        4_000_000n,
      )
    ).id;
    withdrawals = (
      await create(
        alice,
        "createPool for withdrawals",
        termsFor(NIGHT, TOKEN, range),
        1_000_000n,
        4_000_000n,
      )
    ).id;
  });

  it(
    "measures each circuit proved with short queues, landing after 12 more entries on each " +
      "pool",
    async () => {
      await round("proved with short queues", async () => {
        for (const id of [main, deposits, withdrawals]) {
          const between = await land((await many(id, 12, "order between")).prepared, {
            tolerate: true,
          });
          assert.deepEqual(
            types(between),
            between.map(() => "success"),
            outcomes(between),
          );
        }
        return `landing after 12 more orders on each, ${waiting(main).length} waiting on the main`;
      });
    },
  );

  it("measures each circuit proved with few pools, landing once there are 30", async () => {
    await round(`proved with ${state().pools.size()} pools`, async () => {
      while (state().pools.size() < 30n)
        await create(bob, "small createPool", termsFor(TOKEN, NIGHT, range), 1_000n, 4_000n);
      return `landing with ${state().pools.size()}`;
    });
  });

  it("says what each transaction cost, and which circuits fit in the guaranteed section", () => {
    const params = chain.state.parameters;
    const lines = [...costs].map(([label, c]) => {
      const tx = c.tx as Bound;
      const share = params.normalizeFullness(tx.cost(params));
      const most = Object.entries(share).reduce((w, x) => (x[1] > w[1] ? x : w));
      return (
        `${label}: ${c.bytes} bytes, fee ${tx.fees(params)} SPECKs, proved in ${c.provingMs} ms, ` +
        `most of a block's ${most[0]}: ${(most[1] * 100).toFixed(2)}%`
      );
    });
    console.log(`size, fee and proving time, the first of each:\n  ${lines.join("\n  ")}`);
    console.log(
      `guaranteed section:\n  ${Object.entries(fits)
        .map(([name, fit]) => `${name}: ${fit}`)
        .join("\n  ")}`,
    );
  });
});

// One order can be queued in every pool that trades its tokens at once, as copies paid for each
// time. Each settles in its own pool's turn; a resting order is queued again into any of them.
describe("an order on any pool of its tokens", () => {
  let traders: User[];
  before(() => {
    traders = Array.from({ length: 4 }, (_, i) => chain.user(`any-pool trader ${i}`, fresh()));
  });
  // Fresh pools of NIGHT and the token, so their queues are at the same turn.
  const pools = async (label: string, n: number) => {
    const ids: Uint8Array[] = [];
    for (let i = 0; i < n; i++)
      ids.push((await create(alice, label, termsFor(NIGHT, TOKEN, range), 1_000_000n, 4_000_000n)).id);
    return ids;
  };
  // Places `order` on each of `ids` in one call, paid with one coin worth all the copies.
  const copies = async (label: string, trader: User, ids: Uint8Array[], order: Order) => {
    const [coin] = await shieldFor(alice, [
      { to: trader, raw: tokenIn(order), value: (order.amountIn + order.tip) * BigInt(ids.length) },
    ]);
    const run = await splitRun(trader, ids.map((pool) => ({ pool, order })), coin!);
    return land([await prepare(label, [run], [[coin!]])]);
  };
  // Whether the order rests. Others may, left by earlier tests.
  const rests = (order: Order) => resting().includes(orderId(order));
  // What a pool pays now for `amountIn` of `raw`.
  const quoteOf = (id: Uint8Array, raw: string, amountIn: bigint) => {
    const t = terms(id);
    const forward = hex(t.tokenA) === raw;
    const h = held(id);
    return quote(t, h.shares, forward, amountIn, forward ? h.a : h.b, forward ? h.b : h.a);
  };

  it(
    "refuses a settlement whose refund is a coin already on the chain, when a settler reuses a " +
      "nonce on two pools where a copy's turn is the same, and pays both copies once it doesn't",
    async () => {
      const [x, y] = await pools("createPool for copies", 2);
      const order = orderOf(x!, NIGHT, 2_000n, 10n ** 12n);
      await copies("placeOrders, a copy on each of 2 pools", traders[0]!, [x!, y!], order);
      // Copies as placed share an id, one in each queue.
      assert.deepEqual([waiting(x!), waiting(y!)], [[placedId(order)], [placedId(order)]]);
      const nonce = randomField();
      const first = await settling("settle the first copy", x!, undefined, nonce);
      const [landed] = await land([first.prepared]);
      const [refund] = assertSettled(landed!, x!, first.next);
      assert.deepEqual(refund!.coins.map((c) => c.value), [order.amountIn]);

      // The same nonce, entry and turn make the same coin: the ledger refuses it, and the copy
      // still waits, its money still held.
      const reused = await settling("settle the second copy with the same nonce", y!, undefined, nonce);
      const before = chain.contractBalance(addr.dex, NIGHT);
      const outcome = await chain.land([reused.prepared], { tolerate: true }).then(
        ([l]) => `${l!.result.type}${l!.result.error ? `: ${l!.result.error}` : ""}`,
        (e: Error) => `refused: ${e.message}`,
      );
      console.log(`a settlement paying a coin already on the chain: ${outcome}`);
      assert.ok(!outcome.startsWith("success"), outcome);
      assert.ok(!outcome.startsWith("partialSuccess"), outcome);
      assert.deepEqual(waiting(y!), [placedId(order)]);
      assert.equal(chain.contractBalance(addr.dex, NIGHT), before);
      count([]);

      // With a nonce of its own it lands, and each refund's key spends its coin.
      const second = await settling("settle the second copy", y!);
      const [again] = await land([second.prepared]);
      const [other] = assertSettled(again!, y!, second.next);
      assert.deepEqual(other!.coins.map((c) => c.value), [order.amountIn]);
      assert.notDeepEqual(other!.coins[0]!.coin, refund!.coins[0]!.coin);
      // One wallet of the order's key holds both, and spends each on an order of its own.
      const found = [landed!, again!].flatMap((l) => payoutOf(landedCalls(l), addr.dex, addr.pools, placed(order)));
      const payee = chain.user("payee of two copies", seeds.get(orderId(order))!, found);
      assert.equal(payee.balance(wrappedOf(NIGHT)), 2n * order.amountIn);
      for (const [i, paid] of [refund!.coins[0]!, other!.coins[0]!].entries())
        await transact(`placeOrders from refund ${i + 1}`, [await placeRun(payee, x!, orderOf(x!, NIGHT, paid.value), paid.coin)], [[paid.coin]]);
      assert.equal(payee.balance(wrappedOf(NIGHT)), 0n);
    },
  );

  it(
    "rests both waiting copies, proved against the same state, as entries of their own, which " +
      "each refund on cancel",
    async () => {
      const [x, y] = await pools("createPool for waiting copies", 2);
      const order = limitOf(x!, NIGHT, 3_000n, 20n);
      await copies("placeOrders, a waiting copy on each of 2 pools", traders[1]!, [x!, y!], order);
      const [one, two] = [await settling("settle one copy", x!), await settling("settle the other copy", y!)];
      const landed = await land([one.prepared, two.prepared], { tolerate: true });
      console.log(`two copies' settlements proved against one state:\n  ${outcomes(landed)}`);
      assert.deepEqual(types(landed), ["success", "success"]);
      assertSettled(landed[0]!, x!, one.next);
      assertSettled(landed[1]!, y!, two.next);
      // Each rests under its own pool's turn, so the two never share an id.
      const copiesResting = restingIds().filter((id) => orderId(book.order(id)) === orderId(order));
      assert.equal(copiesResting.length, 2);
      assert.deepEqual(waiting(y!), []);
      for (const id of copiesResting) {
        const rest = book.entry(id);
        const [byOwner] = await land([await cancelling("cancelOrder of a resting copy", traders[1]!, y!, rest)]);
        assert.deepEqual(collect(byOwner!, rest).coins.map((c) => c.value), [heldFor(rest)]);
      }
      assert.equal(rests(order), false);
    },
  );

  it(
    "queues a resting order again into another pool, the same way round or the other, which " +
      "fills it at least at its limit and pays its own key",
    async () => {
      // Where it rests: a pool paying less for NIGHT than the others.
      const cheap = (await create(alice, "createPool paying less", termsFor(NIGHT, TOKEN, range), 1_000_000n, 3_500_000n)).id;
      const [same] = await pools("createPool to requeue into", 1);
      const inverse = rangeBetween(price(1n, 5n), price(1n, 3n));
      const flippedPool = (await create(alice, "createPool the other way round", termsFor(TOKEN, NIGHT, inverse), 4_000_000n, 1_000_000n)).id;
      console.log(`2,000 NIGHT buys ${[cheap, same!, flippedPool].map((id) => quoteOf(id, NIGHT, 2_000n)).join(", ")}`);
      for (const into of [same!, flippedPool]) {
        // It asks for more than where it's placed pays, and no more than where it's queued again.
        const [here, there] = [quoteOf(cheap, NIGHT, 2_000n), quoteOf(into, NIGHT, 2_000n)];
        assert.ok(there > here + 1n, `${there} against ${here}`);
        const order = orderOf(cheap, NIGHT, 2_000n, (here + there) / 2n, true);
        await land(await placeAll("order resting on the cheap pool", traders.slice(2), cheap, [order]));
        await settleQueue("settle it to rest", cheap);
        assert.equal(rests(order), true);
        const rest = restingEntry(order);
        await assert.rejects(
          chain.run(settler, addr.dex, "requeue", cheap, { ...order, buys: bytes(NIGHT) }, rest.left, rest.tip, rest.origin),
          /shielded-dex: not the pool's tokens/,
        );
        await land([await requeuing("requeue into another pool", settler, into, order)]);
        assert.deepEqual([rests(order), waiting(into)], [false, [idOf(rest)]]);
        const [filled] = await settleQueue("settle it in the other pool", into);
        const [paid] = assertSettled(filled!.landed, into, filled!.next);
        assert.equal(paid!.coins.length, 1);
        assert.equal(paid!.coins[0]!.type, wrappedOf(TOKEN));
        assert.ok(paid!.coins[0]!.value >= order.leastOut, `${paid!.coins[0]!.value} for ${order.leastOut}`);
      }
    },
  );
});

// An order that waits fills in part when its pool pays its price for only some of it: each turn
// that fills any pays its key a coin, tips its settler a share of its tip, and leaves the rest
// resting as a new entry, which its trader follows from published data alone.
describe("an order filled in part", () => {
  let traders: User[];
  let tipper: User;
  before(() => {
    traders = Array.from({ length: 3 }, (_, i) => chain.user(`part trader ${i}`, fresh()));
    tipper = chain.user("settler paid in tips", fresh());
  });

  it("fills part of an order over two turns, tipping each one's settler, and refunds the rest on cancel", async () => {
    const t = termsFor(NIGHT, TOKEN, range, { leastTipA: 10n, leastTipB: 40n });
    const { id } = await create(alice, "createPool with least tips", t, 1_000_000n, 4_000_000n);
    // A price the pool pays for some of it but not all.
    const amountIn = 200_000n;
    const h = held(id);
    const whole = quote(t, h.shares, true, amountIn, h.a, h.b);
    let order: Order | undefined;
    for (let k = 1n; k <= 300n && order === undefined; k++) {
      const leastOut = (whole * (1_000n + k)) / 1_000n;
      const probe = { ...orderOf(id, NIGHT, amountIn, leastOut, true, 100n) };
      const { part } = settleEntry(t, h, placed(probe)).slot;
      if (part > 0n && part < amountIn) order = probe;
    }
    assert.ok(order, "a price that fills in part");
    await land(await placeAll("place an order to fill in part", traders, id, [order]));

    // Its first turn: a part fills, the least tip and a share of the rest go to the settler.
    const first = await settling("settle part of an order", id, undefined, randomField(), tipper);
    const [one] = await land([first.prepared]);
    const [paidOnce] = assertSettled(one!, id, first.next, tipper);
    const turn1 = (first.next as Extract<Next, { kind: "settle" }>).turns[0]!;
    assert.ok(paidOnce!.rests, "what's left rests");
    assert.equal(paidOnce!.coins.length, 1);
    assert.equal(paidOnce!.coins[0]!.value, turn1.slot.amountOut);
    assert.equal(turn1.tipped, 10n + turn1.slot.tipShare);
    assert.equal(chain.unshielded(tipper, NIGHT), turn1.tipped);
    const rest1 = paidOnce!.rests!;
    assert.deepEqual(restingEntry(order), rest1);
    assert.equal(rest1.left, amountIn - turn1.slot.part);

    // Someone sells the token, which raises what NIGHT buys, and it's queued again.
    await land(await placeAll("move the price", traders.slice(1), id, [orderOf(id, TOKEN, 2_000_000n, 1n, false, 40n)]));
    await settleQueue("settle the move", id);
    await land([await requeuing("requeue what's left", settler, id, order)]);
    assert.deepEqual(waiting(id), [idOf(rest1)]);
    const second = await settling("settle what's left", id, undefined, randomField(), tipper);
    const [two] = await land([second.prepared]);
    const [paidTwice] = assertSettled(two!, id, second.next, tipper);
    const turn2 = (second.next as Extract<Next, { kind: "settle" }>).turns[0]!;
    assert.ok(turn2.slot.part > 0n, "it fills more");
    // A later turn tips only its share, no least.
    const tipped = turn1.tipped + turn2.tipped;
    assert.equal(chain.unshielded(tipper, NIGHT), tipped);

    // Every coin it was paid, found from its order and the published rests alone.
    const coins = [one!, two!].flatMap((l, i) =>
      payoutOf(landedCalls(l), addr.dex, addr.pools, i === 0 ? placed(order!) : rest1),
    );
    assert.deepEqual(
      coins.map((c) => c.value),
      [turn1.slot.amountOut, turn2.slot.amountOut],
    );
    if (paidTwice!.rests === undefined) {
      assert.equal(turn2.slot.part, rest1.left);
      assert.equal(tipped, order.tip, "filled whole, it tipped all of its tip");
      return;
    }
    // Cancelled with some left: that and the rest of its tip come back in one coin.
    const rest2 = paidTwice!.rests;
    const [refund] = await land([await cancelling("cancel what's left", traders[0]!, id, order)]);
    assert.deepEqual(collect(refund!, rest2).coins.map((c) => c.value), [heldFor(rest2)]);
    assert.equal(turn1.slot.part + turn2.slot.part + rest2.left, amountIn);
    assert.equal(tipped + rest2.tip, order.tip);
    assert.equal(resting().includes(orderId(order)), false);
  });
});
