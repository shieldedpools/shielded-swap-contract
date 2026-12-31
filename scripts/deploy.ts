// Deploys the exchange with no maintenance authority, so nobody can ever change it. Build first,
// because this deploys the compiled contract in contract/managed/shielded-dex, or the one that
// CONTRACT_DIR names.
//
// The exchange calls shielded-pools, so it takes that contract's address from
// SHIELDED_POOLS_ADDRESS. That address must hold an immutable shielded-pools contract with the
// verifier keys of the release this package depends on, or nothing is deployed.
//
// With MIDNIGHT_WALLET_STATE naming a file, a sync that runs out of time saves its progress there
// and exits with code 75, and the next run resumes from it. `--sync-only` stops once the wallet has
// synced, and saves it for the run that deploys.
import { Buffer } from "node:buffer";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

import { createConstructorContext } from "@midnightntwrk/compact-runtime-v1";
import * as ledger from "@midnightntwrk/ledger-v9";
import * as bip39 from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { NoOpTransactionHistoryStorage, WalletTransaction } from "@midnightntwrk/wallet-sdk-abstractions";
import { DustWallet } from "@midnightntwrk/wallet-sdk-dust-wallet";
import { DefaultForkSchedule, WalletFacade } from "@midnightntwrk/wallet-sdk-facade";
import { WalletSeeds } from "@midnightntwrk/wallet-sdk-hd";
import { ShieldedWallet } from "@midnightntwrk/wallet-sdk-shielded";
import {
  createKeystore,
  PublicKey,
  UnshieldedWallet,
} from "@midnightntwrk/wallet-sdk-unshielded-wallet";
import * as Rx from "rxjs";
import { WebSocket } from "ws";

const CONTRACT_DIR = path.resolve(import.meta.dirname, "../contract/managed/shielded-dex");
// The released shielded-pools build the exchange is meant to call, from this package's dependency.
const WRAPPER_DIR = path.resolve(
  import.meta.dirname,
  "../node_modules/@shieldedpools/contracts/contract/managed/shielded-pools",
);
const PROOF_SERVER = process.env.PROOF_SERVER ?? "http://127.0.0.1:6300";
const TX_TTL_MS = 30 * 60 * 1000;
const TIMEOUT_MS = 10 * 60 * 1000;
// A new wallet replays the chain from genesis: over 1.6 million shielded and DUST events each on
// mainnet, and 1.86 million on preprod, in November 2026. Mainnet took 57 minutes. Preprod's DUST
// events came at half mainnet's rate or less, with frequent dropped connections, and had reached only
// 65% after 150 minutes.
const SYNC_TIMEOUT_MS = Number(process.env.MIDNIGHT_SYNC_MINUTES || 300) * 60 * 1000;
// The exit code when the sync ran out of time, and its progress was saved to resume from.
const SYNC_UNFINISHED = 75;
const V9 = DefaultForkSchedule.v9;
const DEFLATE_PROTOCOL = "graphql-transport-ws+deflate";

export interface Network {
  node: string;
  indexerHttp: string;
  indexerWs: string;
  /** Demeter serves the network, and each host starts with a key: see `endpoints`. */
  demeter?: true;
}

// From docs.midnight.network/guides/networks-and-environments. Midnight retired its own preprod and
// mainnet endpoints on 9 October 2026, so both go through Demeter, with keys for each network.
// Preprod moved to ledger 9 on 9 November 2026 (docs.midnight.network/relnotes/ledger-9).
export const NETWORKS: Record<string, Network> = {
  undeployed: {
    node: process.env.MIDNIGHT_NODE ?? "http://127.0.0.1:9944",
    indexerHttp: process.env.MIDNIGHT_INDEXER ?? "http://127.0.0.1:8088/api/v4/graphql",
    indexerWs: process.env.MIDNIGHT_INDEXER_WS ?? "ws://127.0.0.1:8088/api/v4/graphql/ws",
  },
  preview: {
    node: "https://rpc.preview.midnight.network",
    indexerHttp: "https://indexer.preview.midnight.network/api/v4/graphql",
    indexerWs: "wss://indexer.preview.midnight.network/api/v4/graphql/ws",
  },
  preprod: {
    node: "https://midnight-preprod.midnight-rpc-m1.dmtr.host",
    indexerHttp: "https://midnight-preprod.midnight-graphql-m1.dmtr.host/api/v4/graphql",
    indexerWs: "wss://midnight-preprod.midnight-graphql-m1.dmtr.host/api/v4/graphql/ws",
    demeter: true,
  },
  mainnet: {
    node: "https://midnight-mainnet.midnight-rpc-m1.dmtr.host",
    indexerHttp: "https://midnight-mainnet.midnight-graphql-m1.dmtr.host/api/v4/graphql",
    indexerWs: "wss://midnight-mainnet.midnight-graphql-m1.dmtr.host/api/v4/graphql/ws",
    demeter: true,
  },
};

type Authority = Pick<ledger.ContractMaintenanceAuthority, "committee" | "threshold">;

// An update needs `threshold` signatures from different committee positions, so a threshold above
// the committee's size can never be met. An empty committee isn't enough: the ledger accepts a
// threshold of 0, and then anyone can change the contract without signing.
export function isImmutable({ committee, threshold }: Authority): boolean {
  return threshold > committee.length;
}

/** Whether the compiled contract makes cross-contract calls to shielded-pools. */
export function callsShieldedPools(contractDir: string): boolean {
  const info = JSON.parse(fs.readFileSync(path.join(contractDir, "compiler/contract-info.json"), "utf8"));
  return (info.contracts ?? []).some(({ name }: { name: string }) => name === "ShieldedPools");
}

/** What deploying the exchange needs, as its environment variables give it. */
export type ExchangeSettings = {
  /** SHIELDED_POOLS_ADDRESS: the shielded-pools contract it calls. */
  wrapper: string | undefined;
};

const HEX_32 = /^[0-9a-f]{64}$/i;

/** The exchange's constructor arguments: the wrapper it calls and pays. */
export function exchangeArguments({ wrapper }: ExchangeSettings): unknown[] {
  if (!wrapper || !HEX_32.test(wrapper)) {
    throw new Error("This contract calls shielded-pools, so set SHIELDED_POOLS_ADDRESS to its address in hex");
  }
  return [{ bytes: Buffer.from(wrapper, "hex") }];
}

export async function immutableDeployment(
  coinPublicKey: string,
  contractDir = CONTRACT_DIR,
  constructorArguments: unknown[] = [],
): Promise<ledger.ContractDeploy> {
  const { Contract } = await import(pathToFileURL(path.join(contractDir, "contract/index.js")).href);
  const context = createConstructorContext({}, coinPublicKey);
  const { currentContractState } = await new Contract({}).initialState(context, ...constructorArguments);
  const state = ledger.ContractState.deserialize(currentContractState.serialize());
  for (const circuit of state.operations()) {
    const operation = state.operation(circuit)!;
    operation.verifierKey = fs.readFileSync(path.join(contractDir, "keys", `${String(circuit)}.verifier`));
    state.setOperation(circuit, operation);
  }
  state.maintenanceAuthority = new ledger.ContractMaintenanceAuthority([], 1, 0n);
  return new ledger.ContractDeploy(state);
}

/** Why the deployed contract isn't what was meant to be deployed, if it isn't. */
export function deploymentProblems(deployed: ledger.ContractState, intended: ledger.ContractState): string[] {
  const problems: string[] = [];
  if (!isImmutable(deployed.maintenanceAuthority)) problems.push("it has a maintenance authority");
  const names = (state: ledger.ContractState) => state.operations().map(String).toSorted();
  if (names(deployed).join() !== names(intended).join()) {
    problems.push(`its circuits are ${names(deployed).join(", ")}, not ${names(intended).join(", ")}`);
  }
  for (const circuit of intended.operations()) {
    const onChain = deployed.operation(circuit)?.verifierKey;
    const expected = intended.operation(circuit)!.verifierKey;
    if (onChain === undefined || !Buffer.from(onChain).equals(Buffer.from(expected))) {
      problems.push(`the verifier key of ${String(circuit)} differs from the build`);
    }
  }
  return problems;
}

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

/**
 * The wallet's master seed, from hex or from a BIP39 phrase. A phrase becomes its full 64-byte
 * BIP39 seed with no passphrase, which gives the same wallet as 1AM. Errors never repeat the secret.
 */
export function masterSeed(secret: string): Uint8Array {
  const value = secret.trim();
  if (/^(?:[0-9a-f]{2}){16,64}$/i.test(value)) return Buffer.from(value, "hex");
  const phrase = value.toLowerCase().split(/\s+/).join(" ");
  if (!bip39.validateMnemonic(phrase, wordlist)) {
    throw new Error("MIDNIGHT_SEED is neither a hex seed nor a valid BIP39 phrase");
  }
  return bip39.mnemonicToSeedSync(phrase);
}

// Demeter takes the key as the first label of the host, which the wallet's WebSocket clients can send.
// It gives the node and the indexer a key each.
export function endpoints(network: Network): Omit<Network, "demeter"> {
  if (!network.demeter) return network;
  const withKey = (url: string, variable: string) => {
    const key = requireEnv(variable);
    // Not shown when it's wrong: a deploy's log can be public.
    if (!/^[a-z0-9_-]+$/i.test(key)) throw new Error(`${variable} has to be the key alone, not an address`);
    return url.replace("://", `://${key}.`);
  };
  return {
    node: withKey(network.node, "DEMETER_NODE_KEY"),
    indexerHttp: withKey(network.indexerHttp, "DEMETER_INDEXER_KEY"),
    indexerWs: withKey(network.indexerWs, "DEMETER_INDEXER_KEY"),
  };
}

export async function indexer<T>(indexerHttp: string, query: string): Promise<T | undefined> {
  const response = await fetch(indexerHttp, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query }),
  });
  if (!response.ok) throw new Error(`The indexer answered ${response.status} ${response.statusText}`);
  const { data } = (await response.json()) as { data?: T };
  return data;
}

// This builds ledger 9 transactions, and the wallet needs the chain's own DUST parameters, which a
// public network can change from the ledger's initial ones.
export async function chainParameters(indexerHttp: string): Promise<ledger.LedgerParameters> {
  const data = await indexer<{ block: { protocolVersion: number; ledgerParameters: string } }>(
    indexerHttp,
    "{block{protocolVersion ledgerParameters}}",
  );
  if (!data?.block) throw new Error("The indexer has no block yet");
  if (BigInt(data.block.protocolVersion) < V9) {
    throw new Error(`The chain is at protocol version ${data.block.protocolVersion}, before ledger 9`);
  }
  return ledger.LedgerParameters.deserialize(Buffer.from(data.block.ledgerParameters, "hex"));
}

/**
 * The subprotocols to offer, without the indexer's deflate variant. The wallet SDK always offers it, and
 * a host can accept it, then close the subscription (1011) as soon as it starts, as Blockfrost did. The
 * standard protocol works everywhere; the SDK's wrapper passes its text frames straight through.
 */
export function withoutDeflate(protocols?: string | string[]): string | string[] | undefined {
  return Array.isArray(protocols) ? protocols.filter((protocol) => protocol !== DEFLATE_PROTOCOL) : protocols;
}

/** What the wallet has synced so far, which a later run can resume from. */
export interface SavedWallet {
  network: string;
  shielded: string;
  unshielded: string;
  dust: string;
}

// The saved state holds no keys, but it does list the wallet's coins, so it's encrypted to the seed.
const stateKey = (seed: Uint8Array) =>
  Buffer.from(crypto.hkdfSync("sha256", seed, Buffer.alloc(0), "shielded-pool deploy wallet state", 32));

export function sealWallet(saved: SavedWallet, seed: Uint8Array): Buffer {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", stateKey(seed), iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(saved), "utf8"), cipher.final()]);
  return Buffer.concat([iv, body, cipher.getAuthTag()]);
}

export function openWalletState(sealed: Buffer, seed: Uint8Array, network: string): SavedWallet {
  const decipher = crypto.createDecipheriv("aes-256-gcm", stateKey(seed), sealed.subarray(0, 12));
  decipher.setAuthTag(sealed.subarray(-16));
  let saved: SavedWallet;
  try {
    saved = JSON.parse(Buffer.concat([decipher.update(sealed.subarray(12, -16)), decipher.final()]).toString("utf8"));
  } catch {
    throw new Error("The saved wallet state isn't from this wallet, or has been changed");
  }
  if (saved.network !== network) throw new Error(`The saved wallet state is for ${saved.network}, not ${network}`);
  return saved;
}

class StandardWebSocket extends WebSocket {
  constructor(address: string | URL, protocols?: string | string[], options?: WebSocket.ClientOptions) {
    super(address, withoutDeflate(protocols), options);
  }
}

export async function openWallet(
  id: string,
  network: Omit<Network, "demeter">,
  seed: Uint8Array,
  parameters: ledger.LedgerParameters,
  saved?: SavedWallet,
) {
  // @ts-expect-error the wallet syncs over GraphQL subscriptions, which need a global WebSocket
  globalThis.WebSocket = StandardWebSocket;
  const seeds = WalletSeeds.fromMasterSeed(seed);
  const keystore = createKeystore({ kind: "schnorr", secret: seeds.unshielded }, id);
  const facade = await WalletFacade.init({
    configuration: {
      networkId: id,
      indexerClientConnection: {
        indexerHttpUrl: network.indexerHttp,
        indexerWsUrl: network.indexerWs,
      },
      provingServerUrl: new URL(PROOF_SERVER),
      relayURL: new URL(network.node.replace(/^http/, "ws")),
      // The local chainspec needs a wider margin to avoid fee changes between
      // balancing and submission.
      costParameters: { feeBlocksMargin: id === "undeployed" ? 100 : 5 },
      txHistoryStorage: new NoOpTransactionHistoryStorage(),
    },
    // A saved state holds no keys, so a restored wallet gets them from facade.start below, as seeds,
    // which answer for every ledger version.
    shielded: (cfg) =>
      saved === undefined
        ? ShieldedWallet(cfg).startWithSeed(seeds.shielded)
        : ShieldedWallet(cfg).restore(saved.shielded),
    unshielded: (cfg) =>
      saved === undefined
        ? UnshieldedWallet(cfg).startWithPublicKey(PublicKey.fromKeyStore(keystore))
        : UnshieldedWallet(cfg).restore(saved.unshielded),
    dust: (cfg) =>
      saved === undefined
        ? DustWallet(cfg).startWithSeed(seeds.dust, parameters.dust)
        : DustWallet(cfg).restore(saved.dust),
  });
  await facade.start(seeds);
  return facade;
}

export type WalletState = Rx.ObservedValueOf<ReturnType<WalletFacade["state"]>>;

export function firstState(facade: WalletFacade, ready: (state: WalletState) => boolean): Promise<WalletState> {
  return Rx.firstValueFrom(
    facade.state().pipe(
      Rx.filter(ready),
      Rx.timeout({
        first: TIMEOUT_MS,
        with: () => Rx.throwError(() => new Error("Timed out waiting for the wallet to settle")),
      }),
    ),
  );
}

type Progress = { appliedIndex?: bigint; highestRelevantWalletIndex?: bigint } | undefined;

const percent = (progress: Progress) => {
  const done = Number(progress?.appliedIndex ?? 0n);
  const total = Number(progress?.highestRelevantWalletIndex ?? 0n);
  return total === 0 ? "starting" : `${Math.floor((100 * done) / total)}% (${done.toLocaleString("en")} of ${total.toLocaleString("en")})`;
};

class SyncTimeout extends Error {}

async function saveWallet(facade: WalletFacade, network: string, seed: Uint8Array, file: string): Promise<void> {
  const saved: SavedWallet = {
    network,
    shielded: await facade.shielded.serializeState(),
    unshielded: await facade.unshielded.serializeState(),
    dust: await facade.dust.serializeState(),
  };
  fs.writeFileSync(file, sealWallet(saved, seed));
}

// Syncing from genesis is slow on a long chain, so this reports progress every minute.
async function syncedState(facade: WalletFacade): Promise<WalletState> {
  const started = Date.now();
  let latest: WalletState | undefined;
  const ticker = setInterval(() => {
    if (latest === undefined) return;
    const minutes = Math.round((Date.now() - started) / 60_000);
    const shielded = (latest.shielded as { progress?: Progress }).progress;
    const dust = (latest.dust as { progress?: Progress }).progress;
    console.error(`Syncing the wallet, ${minutes} min: shielded ${percent(shielded)}, DUST ${percent(dust)}`);
  }, 60_000);
  try {
    return await Rx.firstValueFrom(
      facade.state().pipe(
        Rx.tap((state) => (latest = state)),
        Rx.filter((state) => state.isSynced),
        Rx.timeout({
          first: SYNC_TIMEOUT_MS,
          with: () => Rx.throwError(() => new SyncTimeout(`The wallet hadn't synced after ${SYNC_TIMEOUT_MS / 60_000} minutes`)),
        }),
      ),
    );
  } finally {
    clearInterval(ticker);
  }
}

// Until its own spends come back from the chain, the wallet's view of its coins is out of date.
export function settledState(facade: WalletFacade): Promise<WalletState> {
  return firstState(
    facade,
    ({ isSynced, shielded, unshielded, dust }) =>
      isSynced &&
      shielded.pendingCoins.length === 0 &&
      unshielded.pendingCoins.length === 0 &&
      dust.pendingCoins.length === 0,
  );
}

// DUST accrues over time, so a wallet that is short can simply wait for the fee.
export async function waitForFeeBudget(
  facade: WalletFacade,
  tx: Parameters<WalletFacade["estimateTransactionFee"]>[0],
  ttl: Date,
): Promise<void> {
  const deadline = Date.now() + TIMEOUT_MS;
  for (;;) {
    try {
      await facade.estimateTransactionFee(tx, { ttl });
      return;
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      if (!/insufficient funds|could not balance dust/i.test(text)) throw error;
      if (Date.now() >= deadline) throw new Error("Timed out waiting for DUST to pay the fee");
      console.error("Waiting for enough DUST to pay the fee...");
    }
    await delay(5_000);
  }
}

// The contract appears here once its deployment has succeeded on-chain, so this is what confirms it.
export async function deployedState(indexerHttp: string, address: string): Promise<ledger.ContractState> {
  const deadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < deadline) {
    const data = await indexer<{ contractAction?: { state: string } }>(
      indexerHttp,
      `{contractAction(address:"${address}"){state}}`,
    );
    if (data?.contractAction) {
      return ledger.ContractState.deserialize(Buffer.from(data.contractAction.state, "hex"));
    }
    await delay(1_000);
  }
  throw new Error(`The indexer never saw a contract at ${address}`);
}

async function main(): Promise<number> {
  const id = process.env.MIDNIGHT_NETWORK ?? "undeployed";
  const network = NETWORKS[id];
  if (network === undefined) {
    throw new Error(`Unknown MIDNIGHT_NETWORK "${id}". Use: ${Object.keys(NETWORKS).join(", ")}`);
  }
  const urls = endpoints(network);
  const contractDir = path.resolve(process.env.CONTRACT_DIR ?? CONTRACT_DIR);
  // Checked before the long sync, so a missing address fails at once.
  const wrapper = callsShieldedPools(contractDir) ? (process.env.SHIELDED_POOLS_ADDRESS ?? "") : undefined;
  const constructorArguments = wrapper === undefined ? [] : exchangeArguments({ wrapper });
  const parameters = await chainParameters(urls.indexerHttp);
  const syncOnly = process.argv.includes("--sync-only");
  const stateFile = process.env.MIDNIGHT_WALLET_STATE;
  if (syncOnly && !stateFile) throw new Error("--sync-only needs MIDNIGHT_WALLET_STATE");
  const seed = masterSeed(requireEnv("MIDNIGHT_SEED"));
  const saved =
    stateFile && fs.existsSync(stateFile) ? openWalletState(fs.readFileSync(stateFile), seed, id) : undefined;

  const facade = await openWallet(id, urls, seed, parameters, saved);
  try {
    console.error(saved === undefined ? "Syncing the wallet from genesis" : "Resuming the wallet's sync");
    try {
      await syncedState(facade);
    } catch (error) {
      if (!(error instanceof SyncTimeout) || !stateFile) throw error;
      await saveWallet(facade, id, seed, stateFile);
      console.error(`${error.message}, so saved its progress to resume from`);
      return SYNC_UNFINISHED;
    }
    console.error("Synced");
    if (syncOnly) {
      await saveWallet(facade, id, seed, stateFile!);
      return 0;
    }
    const { shielded } = await settledState(facade);
    const coinPublicKey = shielded.coinPublicKey.toHexString();
    if (wrapper !== undefined) {
      // A wrapper someone could change, or one built from other source, could take the tokens.
      const built = await immutableDeployment(coinPublicKey, WRAPPER_DIR);
      const problems = deploymentProblems(await deployedState(urls.indexerHttp, wrapper), built.initialState);
      if (problems.length > 0) throw new Error(`Won't call shielded-pools at ${wrapper}: ${problems.join("; ")}`);
    }
    const deploy = await immutableDeployment(coinPublicKey, contractDir, constructorArguments);
    const ttl = new Date(Date.now() + TX_TTL_MS);
    const intent = ledger.Intent.new(ttl).addDeploy(deploy);
    const tx = ledger.Transaction.fromParts(id, undefined, undefined, intent);
    const handle = WalletTransaction.adopt("Unproven", tx, V9);
    await waitForFeeBudget(facade, handle, ttl);
    const recipe = await facade.balanceUnprovenTransaction(handle, { ttl });
    const txId = await facade.submitTransaction(await facade.finalizeRecipe(recipe));

    const problems = deploymentProblems(await deployedState(urls.indexerHttp, deploy.address), deploy.initialState);
    if (problems.length > 0) {
      throw new Error(`Don't use ${deploy.address}: ${problems.join("; ")}`);
    }
    console.log(`network:     ${id}`);
    console.log(`contract:    ${deploy.address}`);
    console.log(`transaction: ${txId}`);
    console.log("control:     nobody, its circuits can't be changed");
    if (wrapper !== undefined) console.log(`calls:       shielded-pools at ${wrapper}`);
    console.log(`circuits:    ${deploy.initialState.operations().map(String).toSorted().join(", ")}, keys as built`);
    // The next process syncs from the indexer, so don't leave before this wallet's spends show there.
    await settledState(facade);
    return 0;
  } finally {
    await facade.stop();
  }
}

if (import.meta.main) {
  main().then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      process.exit(1);
    },
  );
}
