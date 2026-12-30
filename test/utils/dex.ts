import * as fs from "node:fs";
import { fileURLToPath } from "node:url";

import {
  CompactTypeField,
  CompactTypeVector,
  convertBytesToUint,
  createCircuitContext,
  createConstructorContext,
  degradeToTransient,
  transientHash,
  upgradeFromTransient,
  rawTokenType,
  sampleContractAddress,
  CostModel,
  QueryContext,
  type AlignedValue,
  type ChargedState,
  type ContractState,
  type RunningCost,
  type Transcript,
} from "@midnightntwrk/compact-runtime-v1";
import * as shieldedPools from "@shieldedpools/contracts";
import { Contract, ledger, pureCircuits } from "@shieldedpools/swap";

import { NONCE, WALLET } from "./fixtures.ts";
import { type Entry, type Order, placed, type Reserves, type Terms } from "./pools.ts";

export const { poolId, orderId, entryId, originOf, depositId, withdrawalId, cancelHash, payoutNonce } = pureCircuits;
/** The id the queues and the resting set store for an entry, or for an order as placed. */
export const idOf = (e: Entry | Order): bigint => {
  const { order, left, tip, origin } = "order" in e ? e : placed(e);
  return entryId(order, left, tip, origin);
};
// The standard library's evolveNonce, which the contract uses for every coin after the first that
// one entry is paid.
const FIELD_MAX = 52435875175126190479447740508185965837690552500527637822603658699938581184512n;
const EVOLVE = convertBytesToUint(FIELD_MAX, 28, new TextEncoder().encode("midnight:kernel:nonce_evolve"), "Field", "test");
export const evolveNonce = (index: number, nonce: Uint8Array) =>
  upgradeFromTransient(transientHash(new CompactTypeVector(3, CompactTypeField), [EVOLVE, BigInt(index), degradeToTransient(nonce)]));
export const dex = new Contract({});
export const DEX = sampleContractAddress();

// The shielded-pools contract the exchange calls, as it would be deployed: with the verifier keys
// built, which the runtime checks against the module it runs before every cross-contract call.
export const POOLS = sampleContractAddress();
const deployedPools = async (): Promise<ContractState> => {
  const { currentContractState: state } = await new shieldedPools.Contract({}).initialState(
    createConstructorContext({}, WALLET),
  );
  for (const circuit of state.operations()) {
    const operation = state.operation(circuit)!;
    const key = import.meta.resolve(`@shieldedpools/contracts/artifacts/keys/${String(circuit)}.verifier`);
    operation.verifierKey = fs.readFileSync(fileURLToPath(key));
    state.setOperation(circuit, operation);
  }
  return state;
};
const poolsState = await deployedPools();
const crossContract = {
  stateProvider: { getContractState: async (_: string, address: string) => (address === POOLS ? poolsState : undefined) },
  moduleProvider: { resolve: (address: string) => (address === POOLS ? () => import("@shieldedpools/contracts") : undefined) },
};

export const deployed = async (wrapper = POOLS) => {
  const bytes = (address: string) => ({ bytes: Buffer.from(address, "hex") });
  const { currentContractState } = await dex.initialState(createConstructorContext({}, WALLET), bytes(wrapper));
  return currentContractState.data;
};
export const EMPTY: ChargedState = await deployed();

type Circuit = keyof typeof dex.circuits;
type Context = ReturnType<typeof createCircuitContext>;
type Run = (context: Context, ...args: unknown[]) => Promise<{ result: unknown; context: Context }>;

export const at = (state: ChargedState, circuitId: Circuit, time?: bigint) =>
  createCircuitContext({
    circuitId,
    contractAddress: DEX,
    coinPublicKeyOrZswapState: WALLET,
    contractState: state,
    privateState: {},
    // The block a callee's state is fetched at. The provider above has only one state to give.
    parentBlockHash: "00".repeat(32),
    crossContract,
    ...(time === undefined ? {} : { time: Number(time) }),
  });

type Effects = Context["callContext"]["currentQueryContext"]["effects"];
// A call's input and output, and for a call into the wrapper the commitment its caller claimed.
export type Call = { circuit: string; contract: "dex" | "pools"; effects: Effects; input: AlignedValue; output: AlignedValue; commitment?: string; rand?: string };

// A transaction's gas budget is fixed when it's built, so a client leaves room for the state to
// have grown by the time it lands: here, twice what the run cost. What a write to a small map costs
// depends on its shape: an order proved with five waiting writes 724 bytes, and landing behind
// 55 more writes 1,783. So bytes written get at least BYTES_WRITTEN. Bytes deleted count as a
// credit against the budget, so this claims none.
export const BYTES_WRITTEN = 4_096n;
const withHeadroom = (cost: RunningCost): RunningCost => ({
  readTime: cost.readTime * 2n,
  computeTime: cost.computeTime * 2n,
  bytesWritten: cost.bytesWritten * 2n > BYTES_WRITTEN ? cost.bytesWritten * 2n : BYTES_WRITTEN,
  bytesDeleted: 0n,
});

// Runs a circuit against `state`, and returns the state it leaves for the next call, with every
// call it made, in the order they finished, and the effects each asks the ledger to apply.
export const call = <T = unknown>(state: ChargedState, circuit: Circuit, ...args: unknown[]) =>
  callAt<T>(undefined, state, circuit, ...args);

// Like call, in a block at `time`.
export const callAt = async <T = unknown>(time: bigint | undefined, state: ChargedState, circuit: Circuit, ...args: unknown[]) => {
  const run = dex.circuits[circuit] as unknown as Run;
  const { result, context } = await run(at(state, circuit, time), ...args);
  const calls: Call[] = context.callProofDataTrace.map((data) => ({
    circuit: data.circuitId,
    contract: data.contractAddress === DEX ? "dex" : data.contractAddress === POOLS ? "pools" : "unknown" as never,
    effects: data.finalQueryContext.effects,
    input: data.input,
    output: data.output,
    ...(data.commCommData ? { commitment: String(data.commCommData.commComm), rand: String(data.commCommData.commCommRand) } : {}),
  }));
  const own = context.callProofDataTrace.at(-1)!;
  return {
    result: result as T,
    state: context.callContext.currentQueryContext.state,
    effects: context.callContext.currentQueryContext.effects,
    calls,
    // What the ledger replays for this contract: the steps the proof fixed, and their effects.
    transcript: { program: own.publicTranscript, effects: own.finalQueryContext.effects, gas: withHeadroom(context.gasCosts[DEX]!) },
  };
};

// Replays a call proved against one state onto another, as the ledger does when other
// transactions landed first, in a block at `time`, and returns the state after it. Throws if the
// call no longer holds.
export const replay = (proved: { transcript: Transcript<AlignedValue> }, onto: ChargedState, time?: bigint) => {
  const context = new QueryContext(onto, DEX);
  if (time !== undefined) context.block = { ...context.block, secondsSinceEpoch: time };
  return context.runTranscript(proved.transcript, CostModel.initialCostModel()).state;
};

// A pool's terms, and its reserves and shares, as the ledger has them.
export const terms = (state: ChargedState, id: Uint8Array): Terms => ledger(state).pools.lookup(id);
export const held = (state: ChargedState, id: Uint8Array): Reserves => {
  const { reserveA, reserveB, shares } = ledger(state).markets.lookup(id);
  return { a: reserveA, b: reserveB, shares };
};
// The ids of the entries queued on a pool, in the order they'll settle.
export const waiting = (state: ChargedState, id: Uint8Array): bigint[] =>
  [...ledger(state).queues.lookup(id)].sort(([, x], [, y]) => (x < y ? -1 : 1)).map(([order]) => order);
// Resting entries and the marks of cancelled orders are the exchange's, not a pool's.
export const resting = (state: ChargedState): bigint[] => [...ledger(state).resting].sort((x, y) => (x < y ? -1 : 1));
// The ids of the orders cancelled while they were queued.
export const cancelled = (state: ChargedState): bigint[] => [...ledger(state).cancelled].sort((x, y) => (x < y ? -1 : 1));

// The cells a transcript pushes, each as the hex of its atoms: what anyone reading it sees.
export const pushed = (program: Transcript<AlignedValue>["program"]): string[][] =>
  program.flatMap((op) => {
    const value = (op as { push?: { value: { tag: string; content?: AlignedValue } } }).push?.value;
    return value?.tag === "cell" ? [value.content!.value.map((atom) => Buffer.from(atom).toString("hex"))] : [];
  });
// An atom as a transcript holds it: little-endian, with no trailing zero bytes.
export const atom = (value: bigint | boolean | Uint8Array) => {
  const bytes = typeof value === "boolean" ? [value ? 1 : 0] : typeof value === "bigint" ? leBytes(value) : [...value];
  while (bytes.at(-1) === 0) bytes.pop();
  return Buffer.from(bytes).toString("hex");
};
const leBytes = (n: bigint) => {
  const out: number[] = [];
  for (; n > 0n; n >>= 8n) out.push(Number(n & 0xffn));
  return out;
};
// How many values the sets that publish entries and settlers' nonces hold. The generated reader
// doesn't show them, so this reads the contract's state by field, numbered as the compiler says.
const INFO = JSON.parse(
  fs.readFileSync(fileURLToPath(import.meta.resolve("@shieldedpools/swap/contract-info.json")), "utf8"),
) as { ledger: { name: string; index: number }[] };
const fieldIndex = (name: string) => INFO.ledger.find((f) => f.name === name)!.index;
export const published = (state: ChargedState) => {
  const fields = state.state.asArray()!;
  const size = (name: string) => fields[fieldIndex(name)]!.asMap()!.keys().length;
  return {
    orders: size("publishedOrders"),
    nonces: size("publishedNonces"),
    rests: size("publishedRests"),
    deposits: size("publishedDeposits"),
    withdrawals: size("publishedWithdrawals"),
  };
};

// What a settlement says each entry it settled leaves resting: the settled entry's id, and the
// `left`, `tip` and `origin` of what rests, in the order its slots ran. A turn that rests nothing
// publishes nothing. It reads the lookups in publishedRests, which is always empty, from the
// transcript a settlement's proof fixes: a read of that field, a cell of the four values, and a
// membership test. With the order, entryId of these is the id the same turn puts in the resting
// set, so a follower needs nothing else.
export type Rest = { id: bigint; left: bigint; tip: bigint; origin: bigint };
const fromAtom = (hex: string) => {
  let n = 0n;
  for (let i = hex.length - 2; i >= 0; i -= 2) n = (n << 8n) | BigInt(parseInt(hex.slice(i, i + 2), 16));
  return n;
};
export const restsPublished = (program: Transcript<AlignedValue>["program"]): Rest[] => {
  const field = Buffer.from([fieldIndex("publishedRests")]).toString("hex");
  const out: Rest[] = [];
  type Op = { dup?: unknown; idx?: { path: { tag: string; value?: { value: Uint8Array[] } }[] }; push?: { value: { tag: string; content?: AlignedValue } } };
  const ops = program as unknown as (Op | string)[];
  for (let i = 1; i + 2 < ops.length; i++) {
    const [before, read, cell, test] = [ops[i - 1], ops[i], ops[i + 1], ops[i + 2]] as Op[];
    const path = typeof read === "object" ? read.idx?.path : undefined;
    if (typeof before !== "object" || !("dup" in before) || path?.length !== 1) continue;
    const key = path[0]!.tag === "value" ? path[0]!.value?.value : undefined;
    if (key?.length !== 1 || Buffer.from(key[0]!).toString("hex") !== field) continue;
    const value = typeof cell === "object" ? cell.push?.value : undefined;
    if (value?.tag !== "cell" || (test as unknown) !== "member") throw new Error("A read of publishedRests that isn't a lookup");
    const [id, left, tip, origin] = value.content!.value.map((atom) => fromAtom(Buffer.from(atom).toString("hex")));
    out.push({ id: id!, left: left!, tip: tip!, origin: origin! });
  }
  return out;
};

// The wrapper's coins, as traders and providers pay them in and are paid.
export const wrapped = (token: Uint8Array, value: bigint, nonce = NONCE) => ({
  nonce,
  color: new Uint8Array(Buffer.from(rawTokenType(token, POOLS), "hex")),
  value,
});
// The colour of a pool's share coins: the exchange's own, minted under the pool's id.
export const shareColour = (id: Uint8Array) => rawTokenType(id, DEX);
// A share coin of a pool, as a provider hands it in.
export const shareCoin = (id: Uint8Array, value: bigint, nonce = NONCE) => ({
  nonce,
  color: new Uint8Array(Buffer.from(shareColour(id), "hex")),
  value,
});
