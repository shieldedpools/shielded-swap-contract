// A Midnight ledger in-process, which builds, proves and applies real transactions.
//
// Circuits run in the real runtime, with real cross-contract calls. Every call they make becomes
// a contract call in a ledger-v9 transaction, with the Zswap outputs, inputs and transients and the
// unshielded offer it needs, and is proved by the proof server on PROOF_SERVER. The transaction is
// then checked by `wellFormed`, with contract and native proofs verified, and applied to a
// `LedgerState`, which runs every transcript and updates every contract's balance as a node does.
//
// What this leaves out is fees: there's no DUST here, so balancing is checked token by token
// instead, with `imbalances`, and DUST is ignored.
import type * as R from "@midnightntwrk/compact-runtime-v1";
import * as L from "@midnightntwrk/ledger-v9";

import { immutableDeployment } from "../../scripts/deploy.ts";
import {
  assemble,
  type Coin,
  type Module,
  NETWORK,
  provider,
  type Run as AnyRun,
  runCircuit,
  stateAfter,
  type AssembleOptions,
  setUnshieldedOffers,
  toRuntimeState,
} from "./assemble.ts";
import { outputCommitments, type PublicCall, publicCalls } from "./published.ts";

export { NETWORK, PROOF_SERVER } from "./assemble.ts";
const PARENT_BLOCK = "00".repeat(32);
const TTL_SECONDS = 3600;
// How far a block's time may be off, which the ledger allows for.
const TIME_ERROR_SECONDS = 30;

// Everything a node checks, except that fees are paid: there's no DUST here, so tokens are
// balanced by hand instead, by assertBalanced.
const strictness = () => {
  const strict = new L.WellFormedStrictness();
  strict.verifyContractProofs = true;
  strict.verifyNativeProofs = true;
  strict.verifySignatures = true;
  strict.enforceLimits = true;
  strict.enforceBalancing = false;
  return strict;
};

// Each section balances in every token but DUST, which would pay the fee.
const assertBalanced = (label: string, tx: Prepared["tx"]) => {
  const segments = tx.rewards ? [] : [0, ...(tx.intents?.keys() ?? [])];
  for (const segment of new Set(segments)) {
    for (const [type, value] of tx.imbalances(segment, 0n)) {
      if (type.tag !== "dust" && value !== 0n) {
        throw new Error(`${label}: segment ${segment} is unbalanced by ${value} of ${type.tag} ${"raw" in type ? type.raw : ""}\n${layout(tx)}`);
      }
    }
  }
};

/** Where a transaction's calls and Zswap parts sit, by section. */
export const layout = (tx: Prepared["tx"]) => {
  const lines: string[] = [];
  const offer = (name: string, o: L.ZswapOffer<L.Proof | L.PreProof> | undefined) =>
    o && lines.push(`  ${name}: ${o.inputs.length} inputs, ${o.outputs.length} outputs, ${o.transients.length} transients`);
  offer("guaranteed offer", tx.guaranteedOffer as never);
  for (const [segment, o] of tx.fallibleOffer ?? []) offer(`fallible offer ${segment}`, o as never);
  for (const [segment, intent] of tx.intents ?? []) {
    for (const action of intent.actions) {
      if (!(action instanceof L.ContractCall)) continue;
      lines.push(`  intent ${segment}: ${String(action.entryPoint)} at ${action.address.slice(0, 8)}: guaranteed ${action.guaranteedTranscript !== undefined}, fallible ${action.fallibleTranscript !== undefined}`);
    }
  }
  return lines.join("\n");
};

export class User {
  readonly name: string;
  readonly keys: L.ZswapSecretKeys;
  readonly signing: L.SigningKey;
  readonly verifying: L.SignatureVerifyingKey;
  readonly address: L.UserAddress;
  zswap = new L.ZswapLocalState();

  constructor(name: string, seed: Uint8Array, watched: L.ShieldedCoinInfo[] = []) {
    this.name = name;
    this.keys = L.ZswapSecretKeys.fromSeed(seed);
    for (const coin of watched) this.zswap = this.zswap.watchFor(this.keys.coinPublicKey, coin);
    this.signing = L.signingKeyFromBip340(seed);
    this.verifying = L.signatureVerifyingKey(this.signing);
    this.address = L.addressFromKey(this.verifying);
  }

  get coinPublicKey(): L.CoinPublicKey {
    return this.keys.coinPublicKey;
  }
  /** As circuits take a user's key. */
  get key() {
    return { bytes: L.encodeCoinPublicKey(this.coinPublicKey) };
  }
  /** As circuits take a user's address. */
  get userAddress() {
    return { bytes: L.encodeUserAddress(this.address) };
  }

  /** The shielded coins this user holds of `color`, a raw token type in hex. */
  coins(color: string): L.QualifiedShieldedCoinInfo[] {
    return [...this.zswap.coins].filter((coin) => coin.type === color);
  }
  balance(color: string): bigint {
    return this.coins(color).reduce((sum, coin) => sum + coin.value, 0n);
  }
}

type Bound = L.Transaction<L.SignatureEnabled, L.Proof, L.Binding>;
type Proven = L.Transaction<L.SignatureEnabled, L.Proof, L.PreBinding>;

/** A circuit run, before it becomes part of a transaction. */
export type Run = AnyRun<User>;

/** A transaction built, proved, signed and bound, ready to land. */
export type Prepared = { label: string; tx: Bound | L.Transaction<L.SignatureEnabled, L.PreProof, L.Binding>; runs: Run[]; bytes: number; provingMs: number };

/** How a transaction fared when it landed. */
export type Landed = Prepared & { result: L.TransactionResult };

// successfulSegments maps a segment that failed to true, despite its name: after a partial success
// it gives [[0, false], [n, true]] for a fallible segment n that didn't apply, as the chain's
// commitment tree shows. First seen in ledger-v9 1.0.0-rc.5, and 1.0.2 still does it: see
// local.test.ts. LocalChain.land catches it if that ever changes.
const fallibleApplied = (result: L.TransactionResult) => (segment: number) =>
  result.type === "success" || result.successfulSegments?.get(segment) === false;

/** The contract calls of a landed transaction, with the transcripts that applied, as anyone sees them. */
export const landedCalls = ({ tx, result }: Landed): PublicCall[] => (result.type === "failure" ? [] : publicCalls(tx, fallibleApplied(result)));
/** The commitments of the coins a landed transaction added to the chain. */
export const landedCommitments = ({ tx, result }: Landed): string[] => (result.type === "failure" ? [] : outputCommitments(tx, fallibleApplied(result)));

/** The transcripts of a contract that applied when a transaction landed. */
export const appliedTranscripts = ({ tx, result }: Landed, address: string): L.Transcript<L.AlignedValue>[] => {
  if (result.type === "failure") return [];
  const transcripts: L.Transcript<L.AlignedValue>[] = [];
  for (const [segment, intent] of tx.intents ?? []) {
    const applied = fallibleApplied(result)(segment);
    for (const action of intent.actions) {
      if (!(action instanceof L.ContractCall) || action.address !== address) continue;
      if (action.guaranteedTranscript) transcripts.push(action.guaranteedTranscript);
      if (action.fallibleTranscript && applied) transcripts.push(action.fallibleTranscript);
    }
  }
  return transcripts;
};

/** How a call's user pays and is paid, beyond what the circuits record. */
export type Funding = {
  /** Shielded coins the user pays in, as circuits take them. Each is spent from the user's wallet. */
  spend?: Coin[];
};

export class LocalChain {
  state = L.LedgerState.blank(NETWORK);
  /** Seconds since the epoch of the block being built. */
  seconds: bigint;
  private lastBlock: bigint;
  private readonly contracts = new Map<string, { module: Module; dir: string }>();
  private readonly users = new Map<string, User>();
  // Every Zswap offer that applied, for a wallet that starts later to rebuild the commitment tree.
  private readonly offers: L.ZswapOffer<L.Proof>[] = [];
  /** How much more gas than partitionTranscripts declares each transcript declares: see assemble. */
  gasScale = 1;
  scaleDeleted = false;
  /** The least gas each transcript declares: see assemble. */
  gasFloor: NonNullable<AssembleOptions<User>["gasFloor"]> = {};
  /** Whether transcripts claim the bytes they deleted when proved: see assemble. */
  claimDeleted = true;
  /** Whether bytes written are scaled with the time: see assemble. */
  scaleWritten = true;
  /** Puts every call in the guaranteed section: see assemble. */
  allGuaranteed = false;

  constructor(seconds = BigInt(Math.floor(Date.now() / 1000))) {
    this.seconds = seconds;
    this.lastBlock = seconds;
  }

  get time() {
    return new Date(Number(this.seconds) * 1000);
  }

  /**
   * A wallet for `seed`, synced from the first block. It finds the coins sent to it with a ciphertext
   * it can read, and the `watched` ones, which it has to be told of.
   */
  user(name: string, seed: Uint8Array, watched: L.ShieldedCoinInfo[] = []) {
    const user = new User(name, seed, watched);
    for (const offer of this.offers) user.zswap = user.zswap.apply(user.keys, offer);
    this.users.set(user.coinPublicKey, user);
    return user;
  }

  /** Gives `user` NIGHT as a block reward, and claims it into a UTXO, as a faucet would. */
  async giveNight(user: User, amount: bigint) {
    this.state = this.state.testingDistributeNight(user.address, amount, this.time);
    const claim = L.ClaimRewardsTransaction.new(NETWORK, amount, user.verifying, L.sampleCoinPublicKey(), "Reward");
    const signed = claim.addSignature(L.signData(user.signing, claim.dataToSign));
    await this.apply("claim NIGHT", L.Transaction.fromRewards(signed));
  }

  /** A user's unshielded UTXOs of `raw`, a raw token type in hex. */
  utxos(user: User, raw: string): L.Utxo[] {
    return [...this.state.utxo.filter(user.address)].filter((utxo) => utxo.type === raw);
  }
  unshielded(user: User, raw: string): bigint {
    return this.utxos(user, raw).reduce((sum, utxo) => sum + utxo.value, 0n);
  }

  /** A contract's state as the runtime reads it. */
  contractState(address: string): R.ContractState {
    const state = this.state.index(address);
    if (state === undefined) throw new Error(`No contract at ${address}`);
    return toRuntimeState(state);
  }
  /** A contract's unshielded balance of `raw`. */
  contractBalance(address: string, raw: string): bigint {
    const balance = this.state.index(address)?.balance ?? new Map();
    for (const [type, value] of balance) if (type.tag === "unshielded" && type.raw === raw) return value;
    return 0n;
  }

  /** Deploys a compiled contract with no maintenance authority, and returns its address. */
  async deploy(module: Module, dir: string, args: unknown[], label = "deploy"): Promise<string> {
    const deployment = await immutableDeployment(L.sampleCoinPublicKey(), dir, args);
    const intent = L.Intent.new(this.ttl()).addDeploy(deployment);
    const tx = L.Transaction.fromParts(NETWORK, undefined, undefined, intent);
    await this.land([await this.prove(label, tx, [])]);
    this.contracts.set(deployment.address, { module, dir });
    return deployment.address;
  }

  /** Runs a circuit as `user` would to build a transaction, against the current state. */
  run(user: User, address: string, circuit: string, ...args: unknown[]): Promise<Run> {
    return this.runAfter([], user, address, circuit, ...args);
  }

  /** Runs a circuit against the state `previous` runs leave, to go in the same transaction after them. */
  runAfter(previous: Run[], user: User, address: string, circuit: string, ...args: unknown[]): Promise<Run> {
    const stateOf = (at: string) => stateAfter(previous, at, this.contractState(at));
    return runCircuit((at) => this.contracts.get(at)?.module, stateOf, this.seconds, user, address, circuit, args);
  }

  /** Builds, proves and applies one transaction holding every run given, in order. */
  async transact(label: string, runs: Run[], funding: Funding[] = runs.map(() => ({}))): Promise<Landed> {
    const [landed] = await this.land([await this.prepare(label, runs, funding)]);
    return landed!;
  }

  /**
   * Builds, proves, signs and binds one transaction holding every run given, in order. `blind`
   * builds it as someone who knows only the keys coins are minted to, as a settler does: see
   * assemble.
   */
  async prepare(
    label: string,
    runs: Run[],
    funding: Funding[] = runs.map(() => ({})),
    { sides, callSides, blind = false, extraOutputs = [], unbalanced = false }: {
      sides?: AssembleOptions<User>["sides"];
      callSides?: AssembleOptions<User>["callSides"];
      blind?: boolean;
      /** UTXOs the guaranteed section also creates, as someone building a transaction may add. */
      extraOutputs?: L.UtxoOutput[];
      /** Leaves whatever the transaction lacks unpaid, for the ledger to judge. */
      unbalanced?: boolean;
    } = {},
  ): Promise<Prepared> {
    const { tx, segment, payouts } = assemble(runs, {
      params: this.state.parameters,
      ttl: this.ttl(),
      gasScale: this.gasScale,
      scaleDeleted: this.scaleDeleted,
      gasFloor: this.gasFloor,
      claimDeleted: this.claimDeleted,
      scaleWritten: this.scaleWritten,
      allGuaranteed: this.allGuaranteed,
      ...(sides ? { sides } : {}),
      ...(callSides ? { callSides } : {}),
      operation: (address, circuit) => {
        const operation = this.state.index(address)?.operation(circuit);
        if (operation === undefined) throw new Error(`No circuit ${circuit} at ${address}`);
        return operation;
      },
      owner: (key) => {
        const user = blind ? undefined : this.users.get(key);
        if (user === undefined) return undefined;
        return {
          encryptionPublicKey: user.keys.encryptionPublicKey,
          spendMinted: (coin, section, output) => {
            const [wallet, transient] = user.zswap.spendFromOutput(user.keys, coin, section, output);
            user.zswap = wallet;
            return transient;
          },
        };
      },
      spendHeld: (run, coin, section) => {
        const held = run.user.coins(coin.type).find((c) => c.nonce === coin.nonce && c.value === coin.value);
        if (held === undefined) throw new Error(`${run.user.name} holds no such coin to spend`);
        const [wallet, input] = run.user.zswap.spend(run.user.keys, held, section);
        run.user.zswap = wallet;
        return L.ZswapOffer.fromInput(input, held.type, held.value);
      },
      spends: funding.map(({ spend }) => spend ?? []),
    });

    // The unshielded offers: the payouts, and whatever each section still lacks of a token, which
    // the ledger works out, paid from the first run's user's UTXOs, with change. Segment 0 is the
    // guaranteed section, and the intent's own segment the fallible one.
    const payer = runs[0]!.user;
    type Offer = { spends: L.UtxoSpend[]; created: L.UtxoOutput[] };
    const guaranteedOffer: Offer = { spends: [], created: [...payouts.guaranteed, ...extraOutputs] };
    const fallibleOffer: Offer = { spends: [], created: [...payouts.fallible] };
    const setOffers = () => {
      const unsigned = ({ spends, created }: Offer) =>
        spends.length + created.length === 0 ? undefined : L.UnshieldedOffer.new(spends, created, []);
      setUnshieldedOffers(tx, segment, { guaranteed: unsigned(guaranteedOffer), fallible: unsigned(fallibleOffer) });
    };
    // The signatures cover the proved intent, so they're added after proving, before binding.
    const sign = (bound: Proven) => {
      if (guaranteedOffer.spends.length + fallibleOffer.spends.length === 0) return bound;
      const intents = new Map(bound.intents!);
      const intent = intents.get(segment)!;
      const signature = new L.SignatureEnabled(L.signData(payer.signing, intent.signatureData(segment)));
      if (intent.guaranteedUnshieldedOffer && guaranteedOffer.spends.length > 0) {
        intent.guaranteedUnshieldedOffer = intent.guaranteedUnshieldedOffer.addSignatures(guaranteedOffer.spends.map(() => signature));
      }
      if (intent.fallibleUnshieldedOffer && fallibleOffer.spends.length > 0) {
        intent.fallibleUnshieldedOffer = intent.fallibleUnshieldedOffer.addSignatures(fallibleOffer.spends.map(() => signature));
      }
      intents.set(segment, intent);
      bound.intents = intents;
      return bound;
    };
    setOffers();
    const used = new Set<string>();
    for (const [section, offer] of [[0, guaranteedOffer], [segment, fallibleOffer]] as const) {
      for (const [type, value] of tx.imbalances(section, 0n)) {
        if (type.tag !== "unshielded" || value >= 0n) continue;
        let gathered = 0n;
        for (const utxo of this.utxos(payer, type.raw)) {
          const id = `${utxo.intentHash}/${utxo.outputNo}`;
          if (gathered >= -value) break;
          if (used.has(id)) continue;
          used.add(id);
          offer.spends.push({ value: utxo.value, owner: payer.verifying, type: utxo.type, intentHash: utxo.intentHash, outputNo: utxo.outputNo });
          gathered += utxo.value;
        }
        if (unbalanced) continue;
        if (gathered < -value) throw new Error(`${payer.name} has ${gathered} of ${type.raw}, short of ${-value}`);
        if (gathered > -value) offer.created.push({ value: gathered + value, owner: payer.address, type: type.raw });
      }
    }
    setOffers();
    return this.prove(label, tx, runs, sign);
  }

  private async prove(label: string, unproven: L.UnprovenTransaction, runs: Run[], sign = (proven: Proven) => proven): Promise<Prepared> {
    const started = performance.now();
    const proven = await unproven.prove(provider((address) => this.contracts.get(address)?.dir), L.CostModel.initialCostModel());
    const provingMs = Math.round(performance.now() - started);
    const tx = sign(proven).bind();
    return { label, tx, runs, bytes: tx.serialize().length, provingMs };
  }

  /**
   * What the ledger says of a transaction, checked as a node checks it with balancing enforced:
   * with no DUST here, a balanced one is refused only for its fee.
   */
  verdict(prepared: Prepared): string {
    const strict = strictness();
    strict.enforceBalancing = true;
    try {
      prepared.tx.wellFormed(this.state, strict, this.time);
      return "well formed";
    } catch (error) {
      return String(error);
    }
  }

  /**
   * Lands transactions in one block, in order, each checked and applied to the state the ones
   * before it left, as a node would. Throws on the first that doesn't fully succeed, unless
   * `tolerate`, when its result is returned with the rest.
   */
  async land(prepared: Prepared[], { tolerate = false } = {}): Promise<Landed[]> {
    const block: L.BlockContext = {
      secondsSinceEpoch: this.seconds,
      secondsSinceEpochErr: TIME_ERROR_SECONDS,
      parentBlockHash: PARENT_BLOCK,
      lastBlockTime: this.lastBlock,
    };
    const landed: Landed[] = [];
    for (const item of prepared) {
      const { label, tx } = item;
      const verified = tx.wellFormed(this.state, strictness(), this.time);
      assertBalanced(label, tx);
      let [next, result] = this.state.apply(verified, new L.TransactionContext(this.state, block));
      if (result.type !== "success" && /gas/.test(result.error ?? "")) {
        const { type, successfulSegments } = result;
        result = { type, successfulSegments, error: `${result.error}: ${this.overspent(tx, block)}` } as L.TransactionResult;
      }
      if (result.type !== "success" && !tolerate) throw new Error(`${label}: ${result.type}: ${result.error}`);
      landed.push({ ...item, result });
      if (result.type === "failure") continue;
      this.state = next;
      // Every wallet sees every offer that applied, to keep its copy of the commitment tree in step.
      const applied = [
        ...(tx.guaranteedOffer ? [tx.guaranteedOffer] : []),
        ...[...(tx.fallibleOffer ?? [])]
          // See fallibleApplied. The check below catches it if what successfulSegments holds changes.
          .filter(([segment]) => fallibleApplied(result)(segment))
          .map(([, offer]) => offer),
      ] as L.ZswapOffer<L.Proof>[];
      this.offers.push(...applied);
      for (const user of this.users.values()) for (const offer of applied) user.zswap = user.zswap.apply(user.keys, offer);
      for (const user of this.users.values()) {
        if (user.zswap.firstFree !== this.state.zswap.firstFree) {
          throw new Error(`${label}: ${user.name}'s commitment tree is at ${user.zswap.firstFree}, the chain's at ${this.state.zswap.firstFree}, after ${result.type}`);
        }
      }
    }
    this.state = this.state.postBlockUpdate(this.time);
    this.lastBlock = this.seconds;
    // The ledger keeps past commitment tree roots by block time, so blocks need times of their own
    // or a later one replaces an earlier one's root, and proofs against it stop verifying.
    this.seconds += 1n;
    return landed;
  }

  // What each contract call of a transaction costs against the state now, in each dimension it
  // declared too little of: how a gas failure is explained.
  private overspent(tx: Prepared["tx"], block: L.BlockContext): string {
    const over: string[] = [];
    for (const intent of tx.intents?.values() ?? []) {
      for (const action of intent.actions) {
        if (!(action instanceof L.ContractCall)) continue;
        for (const transcript of [action.guaranteedTranscript, action.fallibleTranscript]) {
          if (transcript === undefined) continue;
          const context = new L.QueryContext(this.state.index(action.address)!.data, action.address);
          context.block = { ...context.block, secondsSinceEpoch: block.secondsSinceEpoch };
          const ops = transcript.program.map((op) => (typeof op === "object" && "popeq" in op ? { popeq: { cached: op.popeq.cached, result: null } } : op)) as L.Op<null>[];
          let cost: L.RunningCost;
          try {
            cost = context.query(ops, L.CostModel.initialCostModel()).gasCost;
          } catch {
            continue;
          }
          for (const field of ["readTime", "computeTime", "bytesWritten", "bytesDeleted"] as const) {
            over.push(`${String(action.entryPoint)} ${field} declared ${transcript.gas[field]} costs ${cost[field]}`);
          }
        }
      }
    }
    return over.join("; ");
  }

  /** Checks and applies a transaction that needs no proving, in a block of its own. */
  private async apply(label: string, tx: Prepared["tx"]) {
    return (await this.land([{ label, tx, runs: [], bytes: tx.serialize().length, provingMs: 0 }]))[0]!;
  }

  private ttl() {
    return new Date((Number(this.seconds) + TTL_SECONDS) * 1000);
  }

}
