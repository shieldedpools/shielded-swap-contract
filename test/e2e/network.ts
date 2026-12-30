// The end-to-end driver for a real network: a node, an indexer and a proof server, such as
// shielded-pools' compose.yml runs locally.
//
// Circuits run in the real runtime against contract state from the indexer, and their calls become
// a transaction as in chain.ts, proved by the proof server. The wallet SDK then does what a user's
// wallet would: balances the transaction with the coins it pays in, UTXOs and the DUST fee,
// signs it, proves its own parts, and submits it to the node. The indexer reports how it landed.
import { setTimeout as delay } from "node:timers/promises";

import type * as R from "@midnightntwrk/compact-runtime-v1";
import * as L from "@midnightntwrk/ledger-v9";
import { WalletTransaction } from "@midnightntwrk/wallet-sdk-abstractions";
import { DefaultForkSchedule, type WalletFacade } from "@midnightntwrk/wallet-sdk-facade";
import { WalletSeeds } from "@midnightntwrk/wallet-sdk-hd";
import { createKeystore, type UnshieldedKeystore } from "@midnightntwrk/wallet-sdk-unshielded-wallet";

import { chainParameters, deployedState, immutableDeployment, indexer, NETWORKS, openWallet, settledState } from "../../scripts/deploy.ts";
import {
  assemble,
  type Caller,
  type Coin,
  type Module,
  NETWORK,
  provider,
  type Run as AnyRun,
  runCircuit,
  setUnshieldedOffers,
  stateAfter,
  toRuntimeState,
} from "./assemble.ts";
import { type PublicCall, publicCalls } from "./published.ts";

const URLS = NETWORKS[NETWORK]!;
const V9 = DefaultForkSchedule.v9;
const TTL_MS = 30 * 60 * 1000;
const LANDING_TIMEOUT_MS = 5 * 60 * 1000;

/** A user with a real wallet, synced from the indexer. */
export class Wallet implements Caller {
  readonly name: string;
  readonly facade: WalletFacade;
  readonly keystore: UnshieldedKeystore;
  readonly keys: L.ZswapSecretKeys;

  private constructor(name: string, facade: WalletFacade, keystore: UnshieldedKeystore, keys: L.ZswapSecretKeys) {
    this.name = name;
    this.facade = facade;
    this.keystore = keystore;
    this.keys = keys;
  }

  static async open(name: string, seed: Uint8Array, params: L.LedgerParameters): Promise<Wallet> {
    const facade = await openWallet(NETWORK, URLS, seed, params);
    const seeds = WalletSeeds.fromMasterSeed(seed);
    const wallet = new Wallet(name, facade, createKeystore({ kind: "schnorr", secret: seeds.unshielded }, NETWORK), L.ZswapSecretKeys.fromSeed(seeds.shielded));
    const state = await settledState(facade);
    // Circuits mint to the key derived here, so it has to be the one the wallet watches.
    if (state.shielded.coinPublicKey.toHexString() !== wallet.coinPublicKey) throw new Error(`${name}'s shielded keys don't match its wallet's`);
    return wallet;
  }

  get coinPublicKey(): L.CoinPublicKey {
    return this.keys.coinPublicKey;
  }
  get address(): L.UserAddress {
    return this.keystore.getAddress();
  }
  /** As circuits take a user's key. */
  get key() {
    return { bytes: L.encodeCoinPublicKey(this.coinPublicKey) };
  }
  /** As circuits take a user's address. */
  get userAddress() {
    return { bytes: L.encodeUserAddress(this.address) };
  }

  /** The wallet's state once its own transactions have come back from the chain. */
  settled() {
    return settledState(this.facade);
  }
  async shielded(color: string): Promise<bigint> {
    return (await this.settled()).shielded.balances[color] ?? 0n;
  }
}

export type Run = AnyRun<Wallet>;

/** A transaction balanced, signed and proved by its payer's wallet, ready to submit. */
export type Prepared = { label: string; payer: Wallet; tx: ReturnType<WalletFacade["finalizeRecipe"]> extends Promise<infer T> ? T : never; runs: Run[] };

/** How a transaction landed, as the indexer reports it. */
export type Outcome = {
  label: string;
  /** DROPPED: no block included it before the timeout. REJECTED: the node refused it on submission. */
  status: "SUCCESS" | "PARTIAL_SUCCESS" | "FAILURE" | "DROPPED" | "REJECTED";
  /** Why the node refused it, when it did. */
  reason?: string;
  segments: { id: number; success: boolean }[];
  fee: bigint;
  height: number;
  /** The transaction's hash, by which the indexer serves it. */
  hash?: string;
  runs: Run[];
};

type IndexedTransaction = {
  hash: string;
  transactionResult: { status: Outcome["status"]; segments: { id: number; success: boolean }[] | null };
  fee: string;
  block: { height: number };
};

export class NetworkChain {
  readonly params: L.LedgerParameters;
  private readonly contracts = new Map<string, { module: Module; dir: string }>();
  private readonly wallets = new Map<string, Wallet>();
  /** How much more gas than partitionTranscripts declares each transcript declares: see assemble. */
  gasScale = 1;
  scaleDeleted = false;
  gasFloor: Partial<L.RunningCost> = {};
  claimDeleted = true;

  private constructor(params: L.LedgerParameters) {
    this.params = params;
  }

  static async connect(): Promise<NetworkChain> {
    return new NetworkChain(await chainParameters(URLS.indexerHttp));
  }

  async wallet(name: string, seed: Uint8Array): Promise<Wallet> {
    const wallet = await Wallet.open(name, seed, this.params);
    this.wallets.set(wallet.coinPublicKey, wallet);
    return wallet;
  }

  async stop() {
    await Promise.all([...this.wallets.values()].map((wallet) => wallet.facade.stop()));
  }

  /** A contract's latest state, from the indexer. */
  async ledgerState(address: string): Promise<L.ContractState> {
    return deployedState(URLS.indexerHttp, address);
  }
  async contractState(address: string): Promise<R.ContractState> {
    return toRuntimeState(await this.ledgerState(address));
  }
  async contractBalance(address: string, raw: string): Promise<bigint> {
    for (const [type, value] of (await this.ledgerState(address)).balance) if (type.tag === "unshielded" && type.raw === raw) return value;
    return 0n;
  }

  /** Deploys a compiled contract with no maintenance authority, paid by `payer`, and returns its address. */
  async deploy(payer: Wallet, module: Module, dir: string, args: unknown[]): Promise<string> {
    const deployment = await immutableDeployment(payer.coinPublicKey, dir, args);
    const tx = L.Transaction.fromParts(NETWORK, undefined, undefined, L.Intent.new(this.ttl()).addDeploy(deployment));
    const recipe = await payer.facade.balanceUnprovenTransaction(WalletTransaction.adopt("Unproven", tx, V9), { ttl: this.ttl() });
    await this.submitAndWait({ label: "deploy", payer, tx: await payer.facade.finalizeRecipe(recipe), runs: [] });
    await deployedState(URLS.indexerHttp, deployment.address);
    this.contracts.set(deployment.address, { module, dir });
    return deployment.address;
  }

  /** Runs a circuit as `user` would to build a transaction, against the latest state, now. */
  run(user: Wallet, address: string, circuit: string, ...args: unknown[]): Promise<Run> {
    return this.runAfter([], user, address, circuit, ...args);
  }

  /** Runs a circuit against the state `previous` runs leave, to go in the same transaction after them. */
  runAfter(previous: Run[], user: Wallet, address: string, circuit: string, ...args: unknown[]): Promise<Run> {
    const now = BigInt(Math.floor(Date.now() / 1000));
    const stateOf = async (at: string) => stateAfter(previous, at, await this.contractState(at));
    return runCircuit((at) => this.contracts.get(at)?.module, stateOf, now, user, address, circuit, args);
  }

  /**
   * Builds and proves one transaction holding every run given, then has the first run's user's
   * wallet balance it, sign it and prove its own parts. Coins a circuit takes in are fresh
   * descriptions of what's paid, which the wallet covers from whatever coins it holds, except a
   * coin minted earlier in the same transaction, which `spends` names and is spent as a transient.
   */
  async prepare(label: string, runs: Run[], spends: Coin[][] = runs.map(() => []), { blind = false }: { blind?: boolean } = {}): Promise<Prepared> {
    const payer = runs[0]!.user;
    const operations = await this.operations(runs);
    const { tx, segment, payouts } = assemble(runs, {
      params: this.params,
      ttl: this.ttl(),
      gasScale: this.gasScale,
      scaleDeleted: this.scaleDeleted,
      gasFloor: this.gasFloor,
      claimDeleted: this.claimDeleted,
      operation: (address, circuit) => operations.get(`${address}/${circuit}`)!,
      owner: (key) => {
        const wallet = blind ? undefined : this.wallets.get(key);
        if (wallet === undefined) return undefined;
        return {
          encryptionPublicKey: wallet.keys.encryptionPublicKey,
          spendMinted: (coin, section, output) => new L.ZswapLocalState().spendFromOutput(wallet.keys, coin, section, output)[1],
        };
      },
      spendHeld: () => undefined,
      spends,
    });
    // Payouts to users are outputs the wallet doesn't know to add. Whatever else the transaction
    // lacks, the wallet balances.
    const offer = (outputs: L.UtxoOutput[]) => (outputs.length === 0 ? undefined : L.UnshieldedOffer.new([], outputs, []));
    setUnshieldedOffers(tx, segment, { guaranteed: offer(payouts.guaranteed), fallible: offer(payouts.fallible) });
    const proven = await tx.prove(provider((address) => this.contracts.get(address)?.dir), L.CostModel.initialCostModel());
    const recipe = await payer.facade.balanceUnboundTransaction(WalletTransaction.adopt("Unbound", proven, V9), { ttl: this.ttl() });
    const signed = await payer.facade.signRecipe(recipe, payer.keystore.signDataAsync);
    try {
      return { label, payer, tx: await this.finalize(payer, signed), runs };
    } catch (error) {
      // The SDK wraps the cause a few levels down, so name the whole chain.
      const chain: string[] = [];
      for (let e: unknown = error; e !== undefined && chain.length < 6; e = (e as { cause?: unknown }).cause) {
        chain.push(e instanceof Error ? `${e.name}: ${e.message}` : JSON.stringify(e));
      }
      throw new Error(`${label}: the wallet couldn't finish the transaction: ${chain.join(" <- ")}`, { cause: error });
    }
  }

  /** Submits a prepared transaction, and returns its identifier once the node has taken it. */
  submit({ payer, tx }: Prepared): Promise<string> {
    return payer.facade.submitTransaction(tx);
  }

  /** Waits for a submitted transaction to land, and returns how it did, as the indexer reports it. */
  async outcome(prepared: Prepared, id: string, timeoutMs = LANDING_TIMEOUT_MS): Promise<Outcome> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const data = await indexer<{ transactions: IndexedTransaction[] }>(
        URLS.indexerHttp,
        `{transactions(offset:{identifier:"${id}"}){hash ... on RegularTransaction{transactionResult{status segments{id success}} fee block{height}}}}`,
      );
      const found = data?.transactions?.find((tx) => tx.transactionResult !== undefined);
      if (found) {
        // Wait for the payer's wallet to see its own spends, so its next transaction balances.
        await prepared.payer.settled();
        return {
          label: prepared.label,
          status: found.transactionResult.status,
          segments: found.transactionResult.segments ?? [],
          fee: BigInt(found.fee),
          height: found.block.height,
          hash: found.hash,
          runs: prepared.runs,
        };
      }
      await delay(1_000);
    }
    // The wallet holds what the transaction spent as pending until its TTL, so give it back now.
    await prepared.payer.facade.revert(prepared.tx, "never landed");
    return { label: prepared.label, status: "DROPPED", segments: [], fee: 0n, height: -1, runs: prepared.runs };
  }

  /**
   * A landed transaction as anyone can read it: its bytes from the indexer, and the contract calls
   * that applied, by the segments the indexer says succeeded.
   */
  async landed(outcome: Outcome): Promise<{ tx: L.Transaction<L.SignatureEnabled, L.Proof, L.Binding>; calls: PublicCall[] }> {
    const data = await indexer<{ transactions: { raw: string }[] }>(URLS.indexerHttp, `{transactions(offset:{hash:"${outcome.hash}"}){raw}}`);
    const raw = data?.transactions?.[0]?.raw;
    if (raw === undefined) throw new Error(`The indexer has no transaction ${outcome.hash}`);
    const tx = L.Transaction.deserialize<L.SignatureEnabled, L.Proof, L.Binding>("signature", "proof", "binding", Buffer.from(raw, "hex"));
    const failed = new Set(outcome.segments.filter((s) => !s.success).map((s) => s.id));
    return { tx, calls: outcome.status === "FAILURE" ? [] : publicCalls(tx, (segment) => !failed.has(segment)) };
  }

  async submitAndWait(prepared: Prepared): Promise<Outcome> {
    return this.outcome(prepared, await this.submit(prepared));
  }

  /**
   * Submits and waits, and reports a transaction the node refuses as REJECTED instead of
   * throwing, giving back to the wallet what it had set aside for it.
   */
  async attempt(prepared: Prepared, timeoutMs?: number): Promise<Outcome> {
    let id: string;
    try {
      id = await this.submit(prepared);
    } catch (error) {
      const reasons: string[] = [];
      for (let e: unknown = error; e !== undefined && reasons.length < 6; e = (e as { cause?: unknown }).cause) {
        reasons.push(e instanceof Error ? e.message : JSON.stringify(e));
      }
      await prepared.payer.facade.revert(prepared.tx, "refused on submission");
      return { label: prepared.label, status: "REJECTED", reason: reasons.join(" <- "), segments: [], fee: 0n, height: -1, runs: prepared.runs };
    }
    return this.outcome(prepared, id, timeoutMs);
  }

  /** Sends each wallet `amounts` of unshielded tokens from `from`, in one transaction. */
  async fund(from: Wallet, to: Wallet[], amounts: Record<string, bigint>) {
    const outputs = [];
    for (const wallet of to) {
      const address = (await wallet.settled()).unshielded.address;
      for (const [type, amount] of Object.entries(amounts)) outputs.push({ type, receiverAddress: address, amount });
    }
    const recipe = await from.facade.transferTransaction([{ type: "unshielded", outputs }], { ttl: this.ttl() });
    const signed = await from.facade.signRecipe(recipe, from.keystore.signDataAsync);
    const outcome = await this.submitAndWait({ label: "fund", payer: from, tx: await from.facade.finalizeRecipe(signed), runs: [] });
    if (outcome.status !== "SUCCESS") throw new Error(`Funding failed: ${outcome.status}`);
    for (const wallet of to) await wallet.settled();
  }

  /** Registers a wallet's NIGHT to generate the DUST that pays its fees, waiting out the first fee. */
  async registerDust(wallet: Wallet) {
    const night = L.nativeToken().raw;
    const coins = (await wallet.settled()).unshielded.availableCoins.filter(({ utxo }) => utxo.type === night);
    // Once a wallet's key is registered, its new NIGHT generates DUST without registering again.
    if (coins.some(({ meta }) => meta.registeredForDustGeneration)) return;
    const utxos = coins;
    const register = () => wallet.facade.registerNightUtxosForDustGeneration(utxos, wallet.keystore.getPublicKey(), wallet.keystore.signDataAsync);
    let recipe;
    try {
      recipe = await register();
    } catch (error) {
      const { fee, estimate } = error as { fee?: bigint; estimate?: { _tag: string; seconds?: bigint } };
      if (fee === undefined || estimate?._tag !== "Reachable") throw error;
      await wallet.facade.waitForGeneratedDust(utxos, fee, { timeoutMs: Number(estimate.seconds ?? 0n) * 1000 + 60_000 });
      recipe = await register();
    }
    const outcome = await this.submitAndWait({ label: `${wallet.name} registers for DUST`, payer: wallet, tx: await wallet.facade.finalizeRecipe(recipe), runs: [] });
    if (outcome.status !== "SUCCESS") throw new Error(`${wallet.name}'s DUST registration failed: ${outcome.status}`);
  }

  /** Builds, proves, balances, submits and waits for one transaction, which must fully succeed. */
  async transact(label: string, runs: Run[], spends?: Coin[][]): Promise<Outcome> {
    const outcome = await this.submitAndWait(await this.prepare(label, runs, spends));
    if (outcome.status === "DROPPED") throw new Error(`${label} never landed`);
    if (outcome.status !== "SUCCESS") throw new Error(`${label}: ${outcome.status}`);
    return outcome;
  }

  // The wallet SDK's prover doesn't retry when the proof server's queue is full, so wallets prove
  // their parts one at a time, and a proving failure is retried a few times.
  private proving: Promise<unknown> = Promise.resolve();
  private finalize(payer: Wallet, recipe: Parameters<WalletFacade["finalizeRecipe"]>[0]): ReturnType<WalletFacade["finalizeRecipe"]> {
    const attempt = async () => {
      for (let tries = 1; ; tries++) {
        try {
          return await payer.facade.finalizeRecipe(recipe);
        } catch (error) {
          if (tries >= 3 || !/Proving/.test(String((error as Error)?.name ?? error))) throw error;
          await delay(5_000 * tries);
        }
      }
    };
    const result = this.proving.then(attempt, attempt);
    this.proving = result.catch(() => undefined);
    return result;
  }

  // Every circuit a set of runs calls, with its verifier key as deployed.
  private async operations(runs: Run[]) {
    const operations = new Map<string, L.ContractOperation>();
    for (const data of runs.flatMap((run) => run.trace)) {
      const id = `${data.contractAddress}/${data.circuitId}`;
      if (operations.has(id)) continue;
      const operation = (await this.ledgerState(data.contractAddress)).operation(data.circuitId);
      if (operation === undefined) throw new Error(`No circuit ${data.circuitId} at ${data.contractAddress}`);
      operations.set(id, operation);
    }
    return operations;
  }

  private ttl() {
    return new Date(Date.now() + TTL_MS);
  }
}
