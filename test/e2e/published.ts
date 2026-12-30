// What anyone can learn about the exchange's queues from landed transactions alone, with nobody's
// secret: the orders, deposits and withdrawals that joined a pool's queue, what each settlement
// left resting of the orders it took, the nonce each settlement used, and so the settlements
// anyone can prove and the coins they paid. Both drivers
// use it: chain.ts with the transactions it landed, and network.ts with the bytes the indexer
// serves.
//
// Joining a queue looks the entry up in a set that's always empty, and every settlement looks up
// its nonce in another, so each is in the call's public transcript as a cell pushed just before a
// `member`, under the set's field. So is the pool, which every call checks exists.
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";

import * as R from "@midnightntwrk/compact-runtime-v1";
import * as L from "@midnightntwrk/ledger-v9";
import * as dex from "@shieldedpools/swap";

import {
  type Deposit,
  type DepositOutcome,
  type Entry as OrderEntry,
  type Order,
  placed,
  type Queued,
  type Reserves,
  type Slot,
  settleAll,
  settleDeposit,
  settleWithdrawal,
  SLOTS,
  type Terms,
  type Turn,
  type Withdrawal,
} from "../utils/pools.ts";

const { entryId, originOf, depositId, withdrawalId, payoutNonce } = dex.pureCircuits;

// The exchange's ledger fields and entry types, as the compiler describes them, so the decoder
// follows the contract it was built with.
type TypeInfo = {
  "type-name": string;
  maxval?: number | bigint;
  length?: number;
  elements?: { name: string; type: TypeInfo }[];
};
// Uint bounds pass 2^53, so they're read from the source text: Node's reviver gets it.
type Reviver = (key: string, value: unknown, context: { source?: string }) => unknown;
const parse = JSON.parse as (text: string, reviver: Reviver) => unknown;
const INFO_FILE = fileURLToPath(import.meta.resolve("@shieldedpools/swap/contract-info.json"));
const INFO = parse(fs.readFileSync(INFO_FILE, "utf8"), (_, v, ctx) =>
  typeof v === "number" && !Number.isSafeInteger(v) ? BigInt(ctx.source!) : v,
) as { ledger: { name: string; index: number; type?: TypeInfo }[] };
const fieldOf = (name: string) => {
  const found = INFO.ledger.find((f) => f.name === name);
  if (found === undefined) throw new Error(`The exchange has no ledger field ${name}`);
  return found;
};
const FIELD = {
  pools: fieldOf("pools").index,
  publishedOrders: fieldOf("publishedOrders").index,
  publishedDeposits: fieldOf("publishedDeposits").index,
  publishedWithdrawals: fieldOf("publishedWithdrawals").index,
  publishedNonces: fieldOf("publishedNonces").index,
  publishedRests: fieldOf("publishedRests").index,
};

type AnyTx = L.Transaction<L.Signaturish, L.Proofish, L.Bindingish>;
type Transcript = L.Transcript<L.AlignedValue>;
type Op = L.Op<L.AlignedValue>;
/** A contract call in a transaction, with the transcripts of it that applied. */
export type PublicCall = {
  address: string;
  entryPoint: string;
  transcripts: Transcript[];
  segment: number;
};

/**
 * The contract calls of a transaction, in order, with only the transcripts that applied:
 * `fallibleApplied` says whether a segment's fallible section did.
 */
export function publicCalls(
  tx: AnyTx,
  fallibleApplied: (segment: number) => boolean = () => true,
): PublicCall[] {
  const calls: PublicCall[] = [];
  for (const [segment, intent] of tx.intents ?? []) {
    for (const action of intent.actions) {
      if (!(action instanceof L.ContractCall)) continue;
      const fallible = fallibleApplied(segment) ? action.fallibleTranscript : undefined;
      const transcripts = [action.guaranteedTranscript, fallible].filter((t) => t !== undefined);
      const entryPoint = String(action.entryPoint);
      calls.push({ address: action.address, entryPoint, transcripts, segment });
    }
  }
  return calls;
}

const fieldKey = (field: number) => (key: L.Key) => {
  if (key.tag !== "value" || key.value.value.length !== 1) return false;
  const atom = key.value.value[0]!;
  return (atom.length === 0 ? 0 : atom[0]!) === field;
};
const isOp = <K extends string>(
  op: Op | undefined,
  kind: K,
): op is Extract<Op, Record<K, unknown>> => typeof op === "object" && op !== null && kind in op;

// The cells a transcript pushes to test for membership of a top-level set, in order.
function membersTested(transcript: Transcript, field: number): L.AlignedValue[] {
  const found: L.AlignedValue[] = [];
  const ops = transcript.program;
  for (let i = 0; i + 3 < ops.length; i++) {
    const [dup, idx, push, member] = ops.slice(i, i + 4);
    if (!isOp(dup, "dup") || dup.dup.n !== 0) continue;
    if (!isOp(idx, "idx") || idx.idx.pushPath || idx.idx.path.length !== 1) continue;
    if (!fieldKey(field)(idx.idx.path[0]!)) continue;
    if (!isOp(push, "push") || push.push.value.tag !== "cell" || member !== "member") continue;
    found.push(push.push.value.content);
  }
  return found;
}

// Values are little-endian with trailing zeros dropped, so they decode with the runtime's types,
// built from the type the compiler describes.
const U64 = new R.CompactTypeUnsignedInteger((1n << 64n) - 1n, 8);
type Decoder = { fromValue(value: Uint8Array[]): unknown };
const decoderOf = (type: TypeInfo): Decoder => {
  switch (type["type-name"]) {
    case "Boolean":
      return R.CompactTypeBoolean;
    case "Field":
      return R.CompactTypeField;
    case "Bytes":
      return new R.CompactTypeBytes(type.length!);
    case "Uint": {
      const max = BigInt(type.maxval!);
      return new R.CompactTypeUnsignedInteger(max, Math.ceil(max.toString(2).length / 8));
    }
    case "Struct": {
      const elements = type.elements!.map(({ name, type: t }) => [name, decoderOf(t)] as const);
      return {
        fromValue: (v) => Object.fromEntries(elements.map(([name, d]) => [name, d.fromValue(v)])),
      };
    }
    default:
      throw new Error(`No decoder for ${type["type-name"]}`);
  }
};
const decoderFor = <T>(set: string) => {
  const decoder = decoderOf(fieldOf(set).type!);
  return (value: Uint8Array[]): T => {
    const v = [...value];
    const decoded = decoder.fromValue(v) as T;
    if (v.length !== 0)
      throw new Error(`An entry of ${set} with more fields than the contract has`);
    return decoded;
  };
};
const decodeOrder = decoderFor<Order>("publishedOrders");
const decodeDeposit = decoderFor<Deposit>("publishedDeposits");
const decodeWithdrawal = decoderFor<Withdrawal>("publishedWithdrawals");
const field = (value: L.AlignedValue) => R.CompactTypeField.fromValue([...value.value]);
const uint = (value: L.AlignedValue) => U64.fromValue([...value.value]);
const hex = (value: Uint8Array) => Buffer.from(value).toString("hex");

/**
 * Anything a pool's queue holds: an order's entry, what's left of it and of its tip and its origin,
 * or a deposit or a withdrawal.
 */
export type Entry = Queued;
/** The id the queue or the resting set keeps of an entry. */
export const idOf = (entry: Entry): bigint =>
  "order" in entry
    ? entryId(entry.order, entry.left, entry.tip, entry.origin)
    : "deposit" in entry
      ? depositId(entry.deposit)
      : withdrawalId(entry.withdrawal);
/** An entry as the call that queued it published it, and the pool it's on. */
export type Joined = Entry & { pool: string; id: bigint };

const JOINS = [
  {
    entryPoint: "placeOrders",
    set: FIELD.publishedOrders,
    entry: (v: Uint8Array[]): Entry => placed(decodeOrder(v)),
  },
  {
    entryPoint: "addLiquidity",
    set: FIELD.publishedDeposits,
    entry: (v: Uint8Array[]): Entry => ({ deposit: decodeDeposit(v) }),
  },
  {
    entryPoint: "removeLiquidity",
    set: FIELD.publishedWithdrawals,
    entry: (v: Uint8Array[]): Entry => ({ withdrawal: decodeWithdrawal(v) }),
  },
] as const;

/**
 * The orders, deposits and withdrawals a transaction queued on the exchange at `address`, as its
 * public transcripts show them.
 */
export function entriesJoined(calls: PublicCall[], address: string): Joined[] {
  const joined: Joined[] = [];
  for (const call of calls.filter((c) => c.address === address)) {
    const join = JOINS.find((j) => j.entryPoint === call.entryPoint);
    if (join === undefined) continue;
    for (const transcript of call.transcripts) {
      // Each entry is checked against its pool and then published, in turn: placeOrders does so
      // for each leg it uses, so the i-th entry is on the i-th pool.
      const pools = membersTested(transcript, FIELD.pools);
      for (const [i, cell] of membersTested(transcript, join.set).entries()) {
        const pool = pools[i];
        if (pool === undefined) continue;
        const entry: Entry = join.entry(cell.value);
        joined.push({ ...entry, pool: hex(pool.value[0]!), id: idOf(entry) });
      }
    }
  }
  return joined;
}

/** What a settlement left resting of an entry it took, as its transcript published it. */
export type Rest = { id: bigint; left: bigint; tip: bigint; origin: bigint };
/**
 * What each settle call in a transaction left resting, in slot order: the Rest each looks up in the
 * always-empty publishedRests, with the pool it settled and the turn it read for each entry it took.
 */
export function restsLeft(
  calls: PublicCall[],
  address: string,
): { pool: string; rests: Rest[]; turnOf: (id: bigint) => bigint | undefined }[] {
  const found = [];
  for (const call of calls.filter((c) => c.address === address && c.entryPoint === "settle")) {
    for (const transcript of call.transcripts) {
      const [pool] = membersTested(transcript, FIELD.pools);
      if (pool === undefined) continue;
      const rests = membersTested(transcript, FIELD.publishedRests).map((cell) => {
        const v = [...cell.value];
        const rest = {
          id: R.CompactTypeField.fromValue(v),
          left: U64.fromValue(v),
          tip: U64.fromValue(v),
          origin: R.CompactTypeField.fromValue(v),
        };
        if (v.length !== 0) throw new Error("A Rest with more fields than the contract has");
        return rest;
      });
      found.push({
        pool: hex(pool.value[0]!),
        rests,
        turnOf: (id: bigint) => turnRead(transcript, id),
      });
    }
  }
  return found;
}

/** How many orders a call's public transcript queues: one for each leg of placeOrders it uses. */
export const ordersPublished = (program: readonly unknown[]) =>
  membersTested({ program } as unknown as Transcript, FIELD.publishedOrders).length;

const SETTLING = ["settle", "settleDeposit", "settleWithdrawal", "cancelOrder"];
/** The nonce each settlement or cancellation in a transaction used, as its transcript shows it. */
export function settleNonces(calls: PublicCall[], address: string): bigint[] {
  return calls
    .filter((c) => c.address === address && SETTLING.includes(c.entryPoint))
    .flatMap((c) =>
      c.transcripts.flatMap((t) => membersTested(t, FIELD.publishedNonces).map(field)),
    );
}

// The number an entry had in its queue, as a settlement read it: the NumberedSet's entry for its
// id, at index 1 inside it, followed by the value read.
function turnRead(transcript: Transcript, id: bigint): bigint | undefined {
  const ops = transcript.program;
  for (let i = 0; i + 1 < ops.length; i++) {
    const idx = ops[i];
    const popeq = ops[i + 1];
    if (!isOp(idx, "idx") || idx.idx.path.length !== 2) continue;
    const [inner, key] = idx.idx.path as [L.Key, L.Key];
    if (!fieldKey(1)(inner) || key.tag !== "value") continue;
    const alignment = key.value.alignment[0];
    if (alignment?.tag !== "atom" || alignment.value.tag !== "field" || field(key.value) !== id)
      continue;
    if (!isOp(popeq, "popeq") || popeq.popeq.result === null) continue;
    return uint(popeq.popeq.result);
  }
  return undefined;
}

// The standard library's evolveNonce, which the contract uses for every coin after the first that
// one entry is paid.
const FIELD_MAX = 52435875175126190479447740508185965837690552500527637822603658699938581184512n;
const EVOLVE = R.convertBytesToUint(
  FIELD_MAX,
  28,
  new TextEncoder().encode("midnight:kernel:nonce_evolve"),
  "Field",
  "published",
);
const VECTOR3 = new R.CompactTypeVector(3, R.CompactTypeField);
export const evolveNonce = (index: number, nonce: Uint8Array) =>
  R.upgradeFromTransient(
    R.transientHash(VECTOR3, [EVOLVE, BigInt(index), R.degradeToTransient(nonce)]),
  );

/** A coin some call in a transaction minted: its colour, amount and commitment. */
export type Minted = { type: string; value: bigint; commitment: string };

/**
 * Every coin a transaction minted: each of the wrapper's shield calls mints one wrapped coin, of
 * what it took in, and the exchange mints share coins itself, under each pool's id.
 */
export function minted(calls: PublicCall[], exchange: string, wrapper: string): Minted[] {
  const coins: Minted[] = [];
  for (const call of calls) {
    for (const { effects } of call.transcripts) {
      if (call.address === wrapper && call.entryPoint === "shield") {
        const [[type, value]] = [...effects.unshieldedInputs] as [[L.TokenType, bigint]];
        if (type.tag !== "unshielded" || effects.claimedShieldedSpends.length !== 1) {
          throw new Error("A shield call that doesn't mint one coin");
        }
        const colour = L.rawTokenType(Buffer.from(type.raw, "hex"), wrapper);
        coins.push({ type: colour, value, commitment: effects.claimedShieldedSpends[0]! });
      }
      if (call.address === exchange) {
        const mints = [...effects.shieldedMints] as [string | Uint8Array, bigint][];
        if (
          mints.length > 1 ||
          (mints.length === 1) !== (effects.claimedShieldedSpends.length === 1)
        ) {
          throw new Error("An exchange call that mints other than one share coin");
        }
        for (const [domain, value] of mints) {
          const raw = typeof domain === "string" ? Buffer.from(domain, "hex") : domain;
          const type = L.rawTokenType(raw, exchange);
          coins.push({ type, value, commitment: effects.claimedShieldedSpends[0]! });
        }
      }
    }
  }
  return coins;
}

// The turn a refund of a resting order is paid under.
const RESTING_TURN = (1n << 64n) - 1n;
const SETTLED_BY = {
  order: ["settle", "cancelOrder"],
  deposit: ["settleDeposit"],
  withdrawal: ["settleWithdrawal"],
};
const keyOf = (entry: Entry) =>
  "order" in entry ? entry.order.to : "deposit" in entry ? entry.deposit.to : entry.withdrawal.to;

/**
 * The coins a settlement or a cancellation paid an entry, found from the transaction's public
 * data and the key the entry pays, and nothing else. The first coin's nonce is payoutNonce of the
 * call's nonce, the entry's id and its turn, and any others' are evolveNonce of that: an order is
 * paid one coin, a deposit its shares and what they don't need of each token, and a withdrawal
 * both tokens. A settlement read the turn from the queue, and a cancellation uses 2^64 - 1. Each
 * coin's amount and colour are what a call minted. Empty if the transaction paid it nothing.
 */
export function payoutOf(
  calls: PublicCall[],
  exchange: string,
  wrapper: string,
  entry: Entry,
): L.ShieldedCoinInfo[] {
  const id = idOf(entry);
  const key = L.decodeCoinPublicKey(keyOf(entry).bytes);
  const kind = "order" in entry ? "order" : "deposit" in entry ? "deposit" : "withdrawal";
  const coins = minted(calls, exchange, wrapper);
  const found: L.ShieldedCoinInfo[] = [];
  const settling = calls.filter(
    (c) => c.address === exchange && SETTLED_BY[kind].includes(c.entryPoint),
  );
  for (const call of settling) {
    for (const transcript of call.transcripts) {
      const turn = call.entryPoint === "cancelOrder" ? RESTING_TURN : turnRead(transcript, id);
      const [nonce] = membersTested(transcript, FIELD.publishedNonces).map(field);
      if (turn === undefined || nonce === undefined) continue;
      const first = payoutNonce(nonce, id, turn);
      const nonces = [first, evolveNonce(1, first), evolveNonce(2, first)].map(hex);
      for (const coinNonce of nonces) {
        for (const mint of coins) {
          const coin = { type: mint.type, nonce: coinNonce, value: mint.value };
          if (L.coinCommitment(coin, key) === mint.commitment) found.push(coin);
        }
      }
    }
  }
  return found;
}

/** The commitments of every Zswap output a transaction created that applied. */
export function outputCommitments(
  tx: AnyTx,
  fallibleApplied: (segment: number) => boolean = () => true,
): string[] {
  const fallible = [...(tx.fallibleOffer ?? [])].filter(([segment]) => fallibleApplied(segment));
  const offers = [tx.guaranteedOffer, ...fallible.map(([, offer]) => offer)];
  return offers.flatMap((offer) =>
    offer === undefined
      ? []
      : [...offer.outputs.map((o) => o.commitment), ...offer.transients.map((t) => t.commitment)],
  );
}

/** What settles next on a pool, and the reserves it leaves: for orders, each one's turn too. */
export type Next =
  | { kind: "settle"; slots: Slot[]; turns: Turn[]; held: Reserves }
  | { kind: "deposit"; deposit: Deposit; outcome: DepositOutcome; held: Reserves }
  | { kind: "withdrawal"; withdrawal: Withdrawal; outA: bigint; outB: bigint; held: Reserves };

/**
 * A settler's book: every entry queued, and every entry an order rests as, read from transactions
 * as they land, from which it works out the next settlement of any pool from the pool's public
 * state.
 */
export class Book {
  private readonly entries = new Map<bigint, Joined>();
  private readonly exchange: string;
  constructor(exchange: string) {
    this.exchange = exchange;
  }

  /**
   * Reads the entries a landed transaction queued, and what its settlements left resting: each
   * Rest names an entry the settlement took at a turn it read, and with that entry's order gives
   * the next, under the origin the contract gives it, which is checked.
   */
  read(calls: PublicCall[]) {
    const joined = entriesJoined(calls, this.exchange);
    for (const j of joined) this.entries.set(j.id, j);
    for (const { pool, rests, turnOf } of restsLeft(calls, this.exchange)) {
      for (const rest of rests) {
        const was = this.entries.get(rest.id);
        const turn = turnOf(rest.id);
        if (was === undefined || !("order" in was) || turn === undefined)
          throw new Error(`A settlement left resting an entry the book doesn't have: ${rest.id}`);
        const renamed = rest.origin === originOf(Buffer.from(pool, "hex"), turn);
        if (!renamed && !(rest.origin === was.origin && rest.left === was.left && rest.tip === was.tip))
          throw new Error(`A rest of ${rest.id} under an origin its turn can't give`);
        const next: OrderEntry = { order: was.order, left: rest.left, tip: rest.tip, origin: rest.origin };
        const id = idOf(next);
        this.entries.set(id, { ...next, pool, id });
      }
    }
    return joined;
  }

  /** An entry the book read, with its pool. */
  joined(id: bigint): Joined {
    const joined = this.entries.get(id);
    if (joined === undefined) throw new Error(`No landed transaction queued entry ${id}`);
    return joined;
  }
  order(id: bigint): Order {
    return this.entry(id).order;
  }
  /** An order's entry the book read, queued or resting. */
  entry(id: bigint): OrderEntry {
    const joined = this.joined(id);
    if (!("order" in joined)) throw new Error(`Entry ${id} isn't an order`);
    const { order, left, tip, origin } = joined;
    return { order, left, tip, origin };
  }

  /**
   * The next settlement of a pool, from its terms, its reserves and its queue, the ids waiting by
   * number: the orders at the front, at most `count`, up to the first deposit or withdrawal, or
   * that deposit or withdrawal alone.
   */
  next(terms: Terms, held: Reserves, waiting: bigint[], count = SLOTS): Next {
    if (waiting.length === 0) throw new Error("Nothing is waiting");
    const front = this.joined(waiting[0]!);
    if ("deposit" in front) {
      const outcome = settleDeposit(held, front.deposit);
      return { kind: "deposit", deposit: front.deposit, outcome, held: outcome.held };
    }
    if ("withdrawal" in front) {
      const { outA, outB, held: after } = settleWithdrawal(held, front.withdrawal);
      return { kind: "withdrawal", withdrawal: front.withdrawal, outA, outB, held: after };
    }
    const entries: OrderEntry[] = [];
    for (const id of waiting.slice(0, count)) {
      const joined = this.joined(id);
      if (!("order" in joined)) break;
      entries.push(this.entry(id));
    }
    return { kind: "settle", ...settleAll(terms, held, entries) };
  }
}
