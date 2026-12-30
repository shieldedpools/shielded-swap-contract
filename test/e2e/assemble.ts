// What both end-to-end drivers share: running a circuit with real cross-contract calls, turning
// the calls it made into a ledger-v9 transaction, and a proving provider for contract circuits.
// chain.ts lands the transactions on an in-process ledger, and network.ts on a node, through the
// wallet SDK.
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import * as R from "@midnightntwrk/compact-runtime-v1";
import * as L from "@midnightntwrk/ledger-v9";

export const PROOF_SERVER = process.env.PROOF_SERVER ?? "http://127.0.0.1:6300";
const PARENT_BLOCK = "00".repeat(32);

// The runtime and the ledger each have their own copy of the onchain types, with the same
// serialization, so values cross between them as bytes.
export const toLedgerState = (state: R.ContractState) => L.ContractState.deserialize(state.serialize());
export const toRuntimeState = (state: L.ContractState) => R.ContractState.deserialize(state.serialize());
const toLedgerQuery = (query: R.QueryContext): L.QueryContext => {
  const holder = new R.ContractState();
  holder.data = query.state;
  const context = new L.QueryContext(toLedgerState(holder).data, query.address);
  context.block = query.block as unknown as L.CallContext;
  return context;
};
const preTranscript = (data: R.CallProofData) =>
  new L.PreTranscript(toLedgerQuery(data.initialQueryContext), data.publicTranscript as L.Op<L.AlignedValue>[], data.commCommData?.commComm);

export type Module = {
  Contract: new (witnesses: object) => { circuits: Record<string, (...args: unknown[]) => Promise<{ result: unknown; context: R.CircuitContext }>> };
};

/** Whoever runs a circuit: what the drivers need of a user. */
export interface Caller {
  readonly name: string;
  readonly coinPublicKey: L.CoinPublicKey;
}

/** A circuit run, before it becomes part of a transaction. */
export type Run<U extends Caller = Caller> = {
  user: U;
  address: string;
  circuit: string;
  result: unknown;
  trace: R.CallProofDataTrace;
  /** What the run cost each contract, as the runtime measured it against the state it ran on. */
  gas: Record<string, R.RunningCost>;
};

/**
 * The state of `address` as earlier runs in a transaction leave it, if any of them touched it, so
 * a later run in the same transaction can build on it.
 */
export function stateAfter(previous: Run[], address: string, base: R.ContractState): R.ContractState {
  const last = previous.flatMap((run) => run.trace).filter((data) => data.contractAddress === address).at(-1);
  if (last !== undefined) base.data = last.finalQueryContext.state;
  return base;
}

/** Runs a circuit as `user` would to build a transaction, against the states `stateOf` gives. */
export async function runCircuit<U extends Caller>(
  modules: (address: string) => Module | undefined,
  stateOf: (address: string) => R.ContractState | Promise<R.ContractState>,
  time: bigint,
  user: U,
  address: string,
  circuit: string,
  args: unknown[],
): Promise<Run<U>> {
  const module = modules(address);
  if (module === undefined) throw new Error(`No contract at ${address}`);
  const context = R.createCircuitContext({
    circuitId: circuit,
    contractAddress: address,
    coinPublicKeyOrZswapState: user.coinPublicKey,
    contractState: await stateOf(address),
    privateState: {},
    time: Number(time),
    parentBlockHash: PARENT_BLOCK,
    crossContract: {
      stateProvider: { getContractState: async (_block: string, callee: string) => stateOf(callee) },
      moduleProvider: {
        resolve: (callee: string) => {
          const found = modules(callee);
          return found === undefined ? undefined : async () => found;
        },
      },
    } as unknown as R.CrossContractInputs,
  });
  const { result, context: after } = await new module.Contract({}).circuits[circuit]!(context, ...args);
  return { user, address, circuit, result, trace: after.callProofDataTrace, gas: after.gasCosts };
}

export type Coin = { nonce: Uint8Array; color: Uint8Array; value: bigint };
export type Side = "guaranteed" | "fallible";

export type AssembleOptions<U extends Caller> = {
  params: L.LedgerParameters;
  ttl: Date;
  /**
   * How much more gas than partitionTranscripts declares each transcript declares, and whether
   * bytes deleted are scaled with the rest. partitionTranscripts declares 1.2 times what a
   * transcript cost against the state it was built on, and no more bytes deleted than it deleted.
   * Bytes deleted are a credit, so scaling them claims more than a call frees, which can make a
   * call run out of gas: see local.test.ts.
   */
  gasScale: number;
  scaleDeleted: boolean;
  /**
   * The least each transcript declares, after scaling. What a write costs depends on the shape of
   * the map it writes when it lands, which can cost ten times what it did when proved, so a
   * multiple of the cost then isn't enough: see local.test.ts. A function gives each call its own,
   * from the call and the bytes its transcript wrote when proved, as a placement of several orders
   * writes to several maps, and a settlement to a set that other pools' traffic grows.
   */
  gasFloor?: Partial<L.RunningCost> | ((call: R.CallProofData, written: bigint) => Partial<L.RunningCost>);
  /** Whether bytes written are scaled with the time, or declared as written, before the floor. */
  scaleWritten?: boolean;
  /**
   * Whether to declare the bytes a call deleted when proved, as partitionTranscripts does. They're
   * a credit the call must earn: one that deletes less when it lands, because the map it deletes
   * from has another shape by then, runs out of gas whatever else it declares. So clients claim
   * none, and pay for the gross bytes written.
   */
  claimDeleted?: boolean;
  /**
   * Puts every call wholly in the guaranteed section, whatever partitionTranscripts chose, so a
   * call that fails takes the whole transaction, and its fee, with it.
   */
  allGuaranteed?: boolean;
  /**
   * The section each run's calls must go in, overriding the above where given. A run that reads
   * what an earlier run in the transaction writes has to go in the same section, after it, since
   * the guaranteed section runs before any fallible one.
   */
  sides?: (Side | undefined)[];
  /**
   * The section of each call, over every run's calls in order, overriding all the above where
   * given. Only for building transactions the ledger must refuse.
   */
  callSides?: (Side | undefined)[];
  operation: (address: string, circuit: string) => L.ContractOperation;
  /**
   * The user a coin minted to `key` belongs to, if the transaction's builder knows them. One who
   * knows only the key, as a settler knows an order's, can still make the output: see assemble.
   */
  owner: (key: L.CoinPublicKey) => { encryptionPublicKey: L.EncPublicKey; spendMinted: (coin: L.QualifiedShieldedCoinInfo, segment: number, output: L.UnprovenOutput) => L.UnprovenTransient } | undefined;
  /**
   * Spends a coin the user holds, into `segment`, or returns nothing for the wallet to balance
   * instead. The coins each run pays in are `spends[i]`.
   */
  spendHeld: (run: Run<U>, coin: L.ShieldedCoinInfo, segment: number) => L.UnprovenOffer | undefined;
  spends: Coin[][];
};

/** An unproven transaction holding every run given, before any unshielded spends. */
export type Assembly = {
  tx: L.UnprovenTransaction;
  /** The segment of the transaction's intent, and of its fallible section. */
  segment: number;
  /** Tokens contracts send to users, which must become their UTXOs, in each section. */
  payouts: Record<Side, L.UtxoOutput[]>;
  /** The section each run's call tree went in. */
  sides: Side[];
};

/**
 * Turns runs into one unproven transaction: every call they made, with its transcripts, and the
 * Zswap outputs, inputs and transients each needs, in the section its call went in.
 *
 * partitionTranscripts puts each call tree wholly in the guaranteed section or wholly in the
 * fallible one, since no circuit here has a checkpoint, as its cost fits a budget the transaction
 * shares. Each run's coins and payouts go in the section its call tree went to.
 */
export function assemble<U extends Caller>(runs: Run<U>[], options: AssembleOptions<U>): Assembly {
  if (runs.length === 0) throw new Error("Nothing to transact");
  const partitioned = L.partitionTranscripts(runs.flatMap((run) => run.trace).map(preTranscript), options.params);
  // No circuit here has a checkpoint, so each call is wholly in one section, and moving it is safe.
  const parts = options.allGuaranteed ? partitioned.map(([g, f]): L.PartitionedTranscript => [g ?? f, undefined]) : partitioned;
  let at = 0;
  for (const [index, run] of runs.entries()) {
    const side = options.sides?.[index];
    for (let i = at; i < at + run.trace.length; i++) {
      const [g, f] = parts[i]!;
      if (side === "guaranteed") parts[i] = [g ?? f, undefined];
      if (side === "fallible") parts[i] = [undefined, f ?? g];
    }
    at += run.trace.length;
  }
  for (const [i, side] of (options.callSides ?? []).entries()) {
    const [g, f] = parts[i]!;
    if (side === "guaranteed") parts[i] = [g ?? f, undefined];
    if (side === "fallible") parts[i] = [undefined, f ?? g];
  }
  const segment = 1 + crypto.randomInt(0xfffe);
  const offers: Record<Side, L.UnprovenOffer | undefined> = { guaranteed: undefined, fallible: undefined };
  const add = (side: Side, offer: L.UnprovenOffer) => {
    offers[side] = offers[side] === undefined ? offer : offers[side].merge(offer);
  };
  const payouts: Record<Side, L.UtxoOutput[]> = { guaranteed: [], fallible: [] };
  // Coins minted to a user in this transaction, which a later run may spend at once.
  const minted: { coin: L.ShieldedCoinInfo; key: L.CoinPublicKey; output: L.UnprovenOutput; side: Side }[] = [];
  const sides: Side[] = [];
  let intent = L.Intent.new(options.ttl);

  let end = 0;
  for (const [index, run] of runs.entries()) {
    const first = end;
    end += run.trace.length;
    // A run's root call finishes last, so it's the last of its trace.
    const side: Side = parts[end - 1]![0] === undefined ? "fallible" : "guaranteed";
    sides.push(side);
    const section = side === "fallible" ? segment : 0;
    // The runtime keeps one Zswap state per contract for a whole call tree, so a contract's
    // second call repeats its first call's coins. Take only what each call adds.
    const seen = new Map<string, number>();
    for (const [offset, data] of run.trace.entries()) {
      const [guaranteed, fallible] = parts[first + offset]!;
      intent = intent.addCall(
        new L.ContractCallPrototype(
          data.contractAddress,
          data.circuitId,
          options.operation(data.contractAddress, data.circuitId),
          guaranteed && scaled(guaranteed, { ...options, gasFloor: floorOf(options, data, guaranteed) }),
          fallible && scaled(fallible, { ...options, gasFloor: floorOf(options, data, fallible) }),
          data.privateTranscriptOutputs,
          data.input,
          data.output,
          data.commCommData?.commCommRand ?? L.communicationCommitmentRandomness(),
          keyLocation(data.contractAddress, data.circuitId),
        ),
      );
      // A call's coins go in its own section, which is the run's unless callSides split it.
      const callSide: Side = guaranteed === undefined ? "fallible" : "guaranteed";
      const callSection = callSide === "fallible" ? segment : 0;
      const known = seen.get(data.contractAddress) ?? 0;
      seen.set(data.contractAddress, data.zswapLocalState.outputs.length);
      for (const { coinInfo, recipient } of data.zswapLocalState.outputs.slice(known)) {
        const coin = L.decodeShieldedCoinInfo(coinInfo);
        if (recipient.is_left) {
          const key = L.decodeCoinPublicKey(recipient.left.bytes);
          // An output needs a ciphertext, but nothing checks who can read it. Without the owner's
          // encryption key it goes to a key nobody holds, and the owner finds the coin from the
          // call's public data instead: see published.ts.
          const output = L.ZswapOutput.new(coin, callSection, key, options.owner(key)?.encryptionPublicKey ?? L.sampleEncryptionPublicKey());
          minted.push({ coin, key, output, side: callSide });
        } else {
          const output = L.ZswapOutput.newContractOwned(coin, callSection, L.decodeContractAddress(recipient.right.bytes));
          add(callSide, L.ZswapOffer.fromOutput(output, coin.type, coin.value));
        }
      }
      if (data.zswapLocalState.inputs.length > 0) throw new Error("A contract spends its own coin, which these tests don't expect");
      for (const [[type, to], value] of data.finalQueryContext.effects.claimedUnshieldedSpends) {
        if (type.tag === "unshielded" && to.tag === "user") payouts[callSide].push({ value, owner: to.address, type: type.raw });
      }
    }
    // The coins this run pays in: minted earlier in this transaction, or held.
    for (const wanted of options.spends[index] ?? []) {
      const coin = L.decodeShieldedCoinInfo(wanted);
      const fresh = minted.findIndex((m) => m.coin.nonce === coin.nonce && m.coin.type === coin.type && m.coin.value === coin.value);
      if (fresh >= 0) {
        const [{ key, output, side: mintedIn }] = minted.splice(fresh, 1) as [(typeof minted)[number]];
        if (mintedIn !== side) throw new Error("A coin minted in one section is spent in the other, which these tests don't handle");
        // A coin created and spent in one transaction is a transient, whose spend proves
        // membership of its own output alone, at index 0, not of the chain's tree.
        const owner = options.owner(key);
        if (owner === undefined) throw new Error("A coin minted to a key nobody here holds is spent in the same transaction");
        add(side, L.ZswapOffer.fromTransient(owner.spendMinted({ ...coin, mt_index: 0n }, section, output)));
        continue;
      }
      const offer = options.spendHeld(run, coin, section);
      if (offer !== undefined) add(side, offer);
    }
  }
  for (const { output, coin, side } of minted) add(side, L.ZswapOffer.fromOutput(output, coin.type, coin.value));
  let tx = L.Transaction.fromParts(NETWORK, offers.guaranteed);
  tx = tx.addIntent({ tag: "specific", value: segment }, intent);
  if (offers.fallible !== undefined) tx = tx.addZswapOffer({ tag: "specific", value: segment }, offers.fallible);
  return { tx, segment, payouts, sides };
}

export const NETWORK = "undeployed";

// The least a call declares, by the options.
const floorOf = (
  { gasFloor = {} }: { gasFloor?: AssembleOptions<Caller>["gasFloor"] },
  data: R.CallProofData,
  transcript: L.Transcript<L.AlignedValue>,
): Partial<L.RunningCost> => (typeof gasFloor === "function" ? gasFloor(data, transcript.gas.bytesWritten) : gasFloor);

// A transcript with its declared budget scaled.
function scaled(
  transcript: L.Transcript<L.AlignedValue>,
  { gasScale, scaleDeleted, gasFloor = {}, claimDeleted = true, scaleWritten = true }: { gasScale: number; scaleDeleted: boolean; gasFloor?: Partial<L.RunningCost>; claimDeleted?: boolean; scaleWritten?: boolean },
) {
  if (gasScale === 1 && Object.keys(gasFloor).length === 0 && claimDeleted) return transcript;
  const max = (a: bigint, b: bigint | undefined) => (b !== undefined && b > a ? b : a);
  const scale = (value: bigint) => BigInt(Math.ceil(Number(value) * gasScale));
  const { readTime, computeTime, bytesWritten, bytesDeleted } = transcript.gas;
  return {
    ...transcript,
    gas: {
      readTime: max(scale(readTime), gasFloor.readTime),
      computeTime: max(scale(computeTime), gasFloor.computeTime),
      // A call that wrote nothing when proved writes nothing when it lands, as the wrapper's don't.
      bytesWritten: bytesWritten === 0n ? 0n : max(scaleWritten ? scale(bytesWritten) : bytesWritten, gasFloor.bytesWritten),
      bytesDeleted: !claimDeleted ? 0n : scaleDeleted ? scale(bytesDeleted) : bytesDeleted,
    },
  };
}

/** Sets a section's unshielded offer on an unbound transaction's intent, replacing what it had. */
export function setUnshieldedOffers(tx: L.UnprovenTransaction, segment: number, offers: Record<Side, L.UnshieldedOffer<L.SignatureEnabled> | undefined>) {
  const intents = new Map(tx.intents!);
  const intent = intents.get(segment)!;
  intent.guaranteedUnshieldedOffer = offers.guaranteed;
  intent.fallibleUnshieldedOffer = offers.fallible;
  intents.set(segment, intent);
  tx.intents = intents;
}

const keyLocation = (address: string, circuit: string) => `${address}/${circuit}`;

/**
 * A proving provider for the proof server on PROOF_SERVER. It holds Zswap's and DUST's keys
 * itself, and a contract's are sent with each request, from the build directory `dirOf` gives.
 */
export function provider(dirOf: (address: string) => string | undefined): L.ProvingProvider {
  const material = (location: string): L.ProvingKeyMaterial | undefined => {
    const [address, circuit] = location.split("/");
    const dir = address === undefined ? undefined : dirOf(address);
    if (dir === undefined || circuit === undefined) return undefined;
    return {
      proverKey: fs.readFileSync(path.join(dir, "keys", `${circuit}.prover`)),
      verifierKey: fs.readFileSync(path.join(dir, "keys", `${circuit}.verifier`)),
      ir: fs.readFileSync(path.join(dir, "zkir", `${circuit}.bzkir`)),
    };
  };
  const post = async (route: string, body: Uint8Array) => {
    let response: Response | undefined;
    // The proof server's job queue is bounded: it answers 429 when full, and under load it may
    // drop a connection. Both pass, so wait and retry, for up to about ten minutes.
    for (let attempt = 1; response === undefined; attempt++) {
      try {
        response = await fetch(new URL(route, PROOF_SERVER), { method: "POST", body });
        if (response.status === 429 || response.status === 503) response = undefined;
      } catch (error) {
        if (attempt >= 5) throw error;
      }
      if (response === undefined) {
        if (attempt >= 120) throw new Error(`The proof server's ${route} stayed busy`);
        await new Promise((resolve) => setTimeout(resolve, 5_000));
      }
    }
    if (!response.ok) throw new Error(`The proof server's ${route} answered ${response.status}: ${await response.text()}`);
    return new Uint8Array(await response.arrayBuffer());
  };
  return {
    check: async (preimage, location) => L.parseCheckResult(await post("/check", L.createCheckPayload(preimage, material(location)?.ir))),
    prove: async (preimage, location, binding) => post("/prove", L.createProvingPayload(preimage, binding, material(location))),
    lookupKey: async (location) => material(location),
  };
}
