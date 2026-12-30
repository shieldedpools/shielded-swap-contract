// End to end on a real network: shielded-pools, a test token and the exchange deployed to a node,
// with every transaction balanced, signed, paid for in DUST and submitted by the wallet SDK, and
// every outcome read back from the indexer.
//
// Traders place orders paid to keys made for each order, and a second provider deposits and
// withdraws while they trade. A settler reads every entry from the indexer's bytes of the
// transactions that queued it, and nothing else, and settles them in turn; each payout is then
// found from the settlement's bytes alone. The wallet SDK finds coins by their ciphertexts, which a
// settler can't make for a key it only knows the coin key of, so those payouts are checked against
// the chain's data instead of a wallet. The provider settles its own deposit and withdrawal, with
// its own encryption key, so that its wallet holds its share coin and what it's paid.
//
// Needs the local network shielded-pools' compose.yml runs: a node on 127.0.0.1:9944, an indexer
// on 127.0.0.1:8088 and a proof server on 127.0.0.1:6300. `npm run test:network` compiles the test
// token first.
import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";

import * as L from "@midnightntwrk/ledger-v9";
import * as pools from "@shieldedpools/contracts";
import * as dex from "@shieldedpools/swap";

import { exchangeArguments } from "../../scripts/deploy.ts";
import {
  type Deposit,
  legs,
  liquidityOf,
  LOCKED,
  type Order,
  placed,
  price,
  rangeBetween,
  type Reserves,
  slots,
  type Terms,
  type Withdrawal,
} from "../utils/pools.ts";
import type { Coin, Module } from "./assemble.ts";
import { NetworkChain, type Outcome, type Prepared, type Wallet } from "./network.ts";
import { Book, type Entry, idOf, type Next, outputCommitments, payoutOf } from "./published.ts";

const { poolId, cancelHash } = dex.pureCircuits;
const root = path.resolve(import.meta.dirname, "../..");
const DIRS = {
  token: path.join(root, "test/e2e/managed/token"),
  pools: path.join(root, "node_modules/@shieldedpools/contracts/contract/managed/shielded-pools"),
  dex: path.join(root, "contract/managed/shielded-dex"),
};
const NIGHT = L.nativeToken().raw;
// The pool below trades about 4 base units of the token per base unit of NIGHT.
const TOKEN_PER_NIGHT = 4n;
const TRADERS = 3;
const LEAST_SHARES = 100n;

const bytes = (hex: string) => new Uint8Array(Buffer.from(hex, "hex"));
const hex = (value: Uint8Array) => Buffer.from(value).toString("hex");
const fresh = () => new Uint8Array(crypto.randomBytes(32));
const randomField = () => BigInt(`0x${crypto.randomBytes(31).toString("hex")}`);
const seedOf = (name: string) =>
  new Uint8Array(crypto.createHash("sha256").update(`shielded-dex network test: ${name}`).digest());
const shieldTo = (wallet: Wallet) => ({
  is_left: true,
  left: wallet.key,
  right: { bytes: new Uint8Array(32) },
});
const started = Date.now();
const log = (message: string) =>
  console.log(`[${((Date.now() - started) / 1000).toFixed(0)}s] ${message}`);
const outcomes = (list: Outcome[]) =>
  list
    .map(
      (o) =>
        `${o.label}: ${o.status}${o.reason ? ` (${o.reason.slice(0, 160)})` : ""}, ` +
        `block ${o.height}, fee ${o.fee}`,
    )
    .join("\n  ");
// The blocks a step's transactions landed in.
const blocks = (list: Outcome[]) => {
  const heights = list.map((o) => o.height).filter((h) => h >= 0);
  const distinct = [...new Set(heights)].sort((x, y) => x - y);
  const span = distinct.length === 0 ? 0 : distinct.at(-1)! - distinct[0]! + 1;
  const shown = distinct.join(", ");
  return `${distinct.length} block(s) with transactions, ${span} from first to last (${shown})`;
};

let chain: NetworkChain;
let genesis: Wallet;
let addr: { token: string; pools: string; dex: string };
let TOKEN: string;
let book: Book;
let id: Uint8Array;
let terms: Terms;
// The wrapper's coin colours, and the pool's shares'.
const colour = (raw: string) => L.rawTokenType(bytes(raw), addr.pools);
const shareColour = () => L.rawTokenType(id, addr.dex);
// A coin a circuit takes in: a fresh description of what's paid, which the wallet covers.
const pay = (type: string, value: bigint): Coin => ({ nonce: fresh(), color: bytes(type), value });

const state = async () => dex.ledger((await chain.contractState(addr.dex)).data);
const held = async (): Promise<Reserves> => {
  const { reserveA, reserveB, shares } = (await state()).markets.lookup(id);
  return { a: reserveA, b: reserveB, shares };
};
const waiting = async (): Promise<bigint[]> =>
  [...(await state()).queues.lookup(id)]
    .sort(([, x], [, y]) => (x < y ? -1 : 1))
    .map(([entry]) => entry);
// The exchange holds exactly its pool's reserves and what the entries waiting paid in.
const assertHeld = async () => {
  const ledger = await state();
  const { reserveA, reserveB } = ledger.markets.lookup(id);
  const owed = new Map<string, bigint>([
    [NIGHT, reserveA],
    [TOKEN, reserveB],
  ]);
  const add = (raw: string, value: bigint) => owed.set(raw, owed.get(raw)! + value);
  for (const e of [
    ...[...ledger.queues.lookup(id)].map(([x]) => x),
    ...ledger.resting,
  ]) {
    const entry = book.joined(e);
    if ("order" in entry) add(hex(entry.order.sells), entry.order.amountIn);
    if ("deposit" in entry) {
      add(NIGHT, entry.deposit.amountA);
      add(TOKEN, entry.deposit.amountB);
    }
  }
  for (const [raw, value] of owed)
    assert.equal(await chain.contractBalance(addr.dex, raw), value, `exchange balance of ${raw}`);
};
// Reads what a landed transaction queued into the settler's book.
const read = async (outcome: Outcome) => {
  const { tx, calls } = await chain.landed(outcome);
  book.read(calls);
  return { tx, calls };
};

// Mints wrapped coins to wallets, paid from `payer`'s UTXOs, one shield each, in one transaction.
const shieldFor = async (payer: Wallet, coins: { to: Wallet; raw: string; value: bigint }[]) => {
  const runs = [];
  for (const { to, raw, value } of coins)
    runs.push(
      await chain.run(payer, addr.pools, "shield", bytes(raw), value, fresh(), shieldTo(to)),
    );
  const outcome = await chain.transact(`shield ${coins.length} coins`, runs);
  for (const to of new Set(coins.map((c) => c.to))) await to.settled();
  return outcome;
};

// An order paid to a key made for it alone, cancellable with a secret its trader keeps. It tips
// nothing, as the pools here ask for no tip.
const orderOf = (raw: string, amountIn: bigint): Order => ({
  sells: bytes(raw),
  buys: bytes(raw === NIGHT ? TOKEN : NIGHT),
  amountIn,
  tip: 0n,
  leastOut: 1n,
  waits: false,
  to: { bytes: L.encodeCoinPublicKey(L.ZswapSecretKeys.fromSeed(fresh()).coinPublicKey) },
  cancelHash: cancelHash(fresh()),
});
// What's worth `night` base units of NIGHT, in `raw`, at about the pool's price.
const worth = (raw: string, night: bigint) => (raw === NIGHT ? night : night * TOKEN_PER_NIGHT);

// The coins of a colour a wallet can spend now, and how a transaction's Zswap parts add up.
type Held = { value: bigint; nullifier: string };
const coinsOf = async (wallet: Wallet, type: string): Promise<Held[]> =>
  (await wallet.settled()).shielded.availableCoins
    .filter(({ coin }) => coin.type === type)
    .map(({ coin, nullifier }) => ({ value: coin.value, nullifier: String(nullifier) }));
// The Zswap parts of a landed transaction, as the indexer serves it.
const shapeOf = async (outcome: Outcome) => {
  const { tx } = await chain.landed(outcome);
  const offers = [tx.guaranteedOffer, ...[...(tx.fallibleOffer ?? [])].map(([, o]) => o)].filter(
    (o) => o !== undefined,
  );
  return offers
    .map(
      (o) =>
        `${o.inputs.length} inputs, ${o.outputs.length} outputs, ${o.transients.length} transients`,
    )
    .join("; ");
};
// How a wallet balanced a payment of `due` of `type`: which coins it spent, and what it holds
// after.
const balancing: string[] = [];
const recordBalancing = async (
  label: string,
  wallet: Wallet,
  type: string,
  due: bigint,
  before: Held[],
  outcome: Outcome,
) => {
  // Nothing else spends from or pays these wallets meanwhile, so a coin it held before and not
  // after is one this transaction spent, and one it holds only after is its change.
  const now = await coinsOf(wallet, type);
  const had = new Set(before.map((c) => c.nullifier));
  const has = new Set(now.map((c) => c.nullifier));
  const spent = before.filter((c) => !has.has(c.nullifier)).map((c) => c.value);
  const change = now.filter((c) => !had.has(c.nullifier)).map((c) => c.value);
  const after = now.map((c) => c.value);
  const line =
    `${label}: pays exactly ${due}, holding [${before.map((c) => c.value).join(", ")}]; ` +
    `the wallet spent [${spent.join(", ")}] (${await shapeOf(outcome)}), ` +
    `and holds [${after.join(", ")}] after`;
  balancing.push(line);
  assert.equal(
    spent.reduce((s, v) => s + v, 0n) - due,
    change.reduce((s, v) => s + v, 0n),
    `${label}: the change is what's left`,
  );
};

type After = { held: Reserves; waiting: bigint[] };
const argsOf = (next: Next, nonce: bigint, tipsTo: { bytes: Uint8Array }): [string, ...unknown[]] => {
  if (next.kind === "settle") return ["settle", id, slots(...next.slots), nonce, tipsTo];
  if (next.kind === "deposit") {
    const { shares, takeA, takeB } = next.outcome;
    return ["settleDeposit", id, next.deposit, shares, takeA, takeB, nonce, tipsTo];
  }
  return ["settleWithdrawal", id, next.withdrawal, next.outA, next.outB, nonce, tipsTo];
};
const keyOf = (entry: Entry) =>
  "order" in entry ? entry.order.to : "deposit" in entry ? entry.deposit.to : entry.withdrawal.to;
// What each entry a settlement took is due, by colour and value.
const dueOf = (next: Next): { entry: Entry; due: { type: string; value: bigint }[] }[] => {
  const some = (type: string, value: bigint) => (value > 0n ? [{ type, value }] : []);
  if (next.kind === "deposit") {
    const { mints, shares, refundA, refundB } = next.outcome;
    return [
      {
        entry: { deposit: next.deposit },
        due: [
          ...(mints ? some(shareColour(), shares) : []),
          ...some(colour(NIGHT), refundA),
          ...some(colour(TOKEN), refundB),
        ],
      },
    ];
  }
  if (next.kind === "withdrawal")
    return [
      {
        entry: { withdrawal: next.withdrawal },
        due: [...some(colour(NIGHT), next.outA), ...some(colour(TOKEN), next.outB)],
      },
    ];
  return next.slots.map(({ order, left, tip, origin, part, amountOut }) => {
    const entry = { order, left, tip, origin };
    if (part === 0n && order.waits) return { entry, due: [] };
    const filled = part > 0n;
    const raw = hex(filled ? order.buys : order.sells);
    return {
      entry,
      due: [{ type: colour(raw), value: filled ? amountOut : left }],
    };
  });
};
const sorted = (coins: { type: string; value: bigint }[]) =>
  coins
    .map(({ type, value }) => ({ type, value }))
    .sort((x, y) => (x.type === y.type ? (x.value < y.value ? -1 : 1) : x.type < y.type ? -1 : 1));

/**
 * Settles everything waiting on the pool, one settlement at a time, read from the indexer alone:
 * the settler builds blind, except that `self` settles its own deposits and withdrawals, so its
 * wallet finds what it's paid. Each payout is found from the settlement's bytes.
 */
const settleQueue = async (label: string, self?: Wallet) => {
  const settled: { outcome: Outcome; next: Next }[] = [];
  for (let queue = await waiting(); queue.length > 0; queue = await waiting()) {
    const next = book.next(terms, await held(), queue);
    const entry =
      next.kind === "deposit"
        ? { deposit: next.deposit }
        : next.kind === "withdrawal"
          ? { withdrawal: next.withdrawal }
          : undefined;
    const own =
      self !== undefined && entry !== undefined && hex(keyOf(entry).bytes) === hex(self.key.bytes);
    const by = own ? self! : genesis;
    const run = await chain.run(by, addr.dex, ...argsOf(next, randomField(), by.userAddress));
    const outcome = await chain.submitAndWait(
      await chain.prepare(`${label}: ${next.kind}`, [run], [[]], { blind: !own }),
    );
    log(
      `${label}: ${next.kind === "settle" ? `settle ${next.slots.length}` : next.kind} ` +
        `by ${by.name}: ${outcome.status}, block ${outcome.height}, fee ${outcome.fee}`,
    );
    assert.equal(outcome.status, "SUCCESS", `${label}: ${next.kind}`);
    assert.deepEqual(await held(), next.held);
    const { tx, calls } = await read(outcome);
    const commitments = outputCommitments(tx);
    for (const { entry: e, due } of dueOf(next)) {
      const coins = payoutOf(calls, addr.dex, addr.pools, e);
      assert.deepEqual(sorted(coins), sorted(due), `${label}: what entry ${idOf(e)} was paid`);
      for (const coin of coins)
        assert.ok(
          commitments.includes(L.coinCommitment(coin, L.decodeCoinPublicKey(keyOf(e).bytes))),
        );
    }
    settled.push({ outcome, next });
  }
  await assertHeld();
  return settled;
};

before(async () => {
  chain = await NetworkChain.connect();
  // The rule every client declares gas by: see local.test.ts.
  chain.gasScale = 1.5;
  chain.gasFloor = { bytesWritten: 4_096n };
  chain.claimDeleted = false;
  genesis = await chain.wallet(
    "genesis",
    (() => {
      const seed = new Uint8Array(32);
      seed[31] = 1;
      return seed;
    })(),
  );
  const token = (await import(path.join(DIRS.token, "contract/index.js"))) as Module;
  addr = { token: await chain.deploy(genesis, token, DIRS.token, []), pools: "", dex: "" };
  addr.pools = await chain.deploy(genesis, pools as unknown as Module, DIRS.pools, []);
  addr.dex = await chain.deploy(
    genesis,
    dex as unknown as Module,
    DIRS.dex,
    exchangeArguments({ wrapper: addr.pools }),
  );
  book = new Book(addr.dex);
  log(`deployed: token ${addr.token}, shielded-pools ${addr.pools}, exchange ${addr.dex}`);
  const before = new Set(Object.keys((await genesis.settled()).unshielded.balances));
  await chain.transact("mint", [
    await chain.run(genesis, addr.token, "mint", 1_000_000_000n, genesis.userAddress),
  ]);
  TOKEN = Object.keys((await genesis.settled()).unshielded.balances).find(
    (raw) => !before.has(raw),
  )!;
});

after(async () => {
  await chain?.stop();
});

describe("pools on a node, through the wallet SDK", () => {
  let traders: Wallet[];
  let provider: Wallet;

  it("creates a pool, the wallet paying both coins in; the creator holds its shares", async () => {
    const [a, b] = [5_000_000n, 20_000_000n];
    await shieldFor(genesis, [
      { to: genesis, raw: NIGHT, value: a },
      { to: genesis, raw: TOKEN, value: b },
    ]);
    const range = rangeBetween(price(3n), price(5n));
    terms = {
      tokenA: bytes(NIGHT),
      tokenB: bytes(TOKEN),
      ...range,
      feeBps: 30n,
      leastA: 1n,
      leastB: 1n,
      leastShares: LEAST_SHARES,
      leastTipA: 0n,
      leastTipB: 0n,
    };
    id = poolId(terms);
    const shares = liquidityOf(terms, a, b);
    const run = await chain.run(
      genesis,
      addr.dex,
      "createPool",
      terms,
      a,
      b,
      shares,
      pay(colour(NIGHT), a),
      pay(colour(TOKEN), b),
      fresh(),
      shieldTo(genesis),
    );
    const outcome = await chain.transact("createPool", [run]);
    assert.deepEqual(await held(), { a, b, shares });
    assert.equal(await genesis.shielded(shareColour()), shares - LOCKED);
    log(`createPool: block ${outcome.height}, fee ${outcome.fee}`);
  });

  // Proved against one state and submitted at once, then settled in turn from the indexer alone.
  it(`lands ${TRADERS} orders and a second provider's deposit, and settles them`, async () => {
    traders = await Promise.all(
      Array.from({ length: TRADERS }, (_, i) => chain.wallet(`trader ${i}`, seedOf(`trader ${i}`))),
    );
    provider = await chain.wallet("provider", seedOf("provider"));
    await chain.fund(genesis, [...traders, provider], { [NIGHT]: 1_000_000_000_000n });
    await Promise.all([...traders, provider].map((w) => chain.registerDust(w)));
    log("traders and provider funded and registered for DUST");

    const orders = traders.map((_, i) => {
      const raw = i % 2 === 0 ? NIGHT : TOKEN;
      return orderOf(raw, worth(raw, BigInt(2_000 + 500 * i)));
    });
    const deposit: Deposit = {
      amountA: 1_000_000n,
      amountB: 4_000_000n,
      tipA: 0n,
      tipB: 0n,
      leastShares: LEAST_SHARES,
      to: provider.key,
      salt: randomField(),
    };
    // Coins that don't match what's paid: trader 0 holds one coin twice its order, trader 1 two
    // coins that are each short of it, trader 2 one of the exact amount. The provider holds a
    // bigger coin of NIGHT and three small ones of the token.
    const rawOf = (o: Order) => hex(o.sells);
    await shieldFor(genesis, [
      { to: traders[0]!, raw: rawOf(orders[0]!), value: orders[0]!.amountIn * 2n },
      { to: traders[1]!, raw: rawOf(orders[1]!), value: (orders[1]!.amountIn * 6n) / 10n },
      { to: traders[1]!, raw: rawOf(orders[1]!), value: (orders[1]!.amountIn * 6n) / 10n },
      { to: traders[2]!, raw: rawOf(orders[2]!), value: orders[2]!.amountIn },
      { to: provider, raw: NIGHT, value: deposit.amountA + 123_456n },
      ...[0, 1, 2].map(() => ({ to: provider, raw: TOKEN, value: deposit.amountB / 3n + 1n })),
    ]);
    const before = await Promise.all(traders.map((t, i) => coinsOf(t, colour(rawOf(orders[i]!)))));
    const providerBefore = [
      await coinsOf(provider, colour(NIGHT)),
      await coinsOf(provider, colour(TOKEN)),
    ];

    const prepared: Prepared[] = await Promise.all([
      ...traders.map(async (trader, i) =>
        chain.prepare(`trader ${i} places`, [
          await chain.run(
            trader,
            addr.dex,
            "placeOrders",
            legs({ pool: id, order: orders[i]! }),
            pay(colour(rawOf(orders[i]!)), orders[i]!.amountIn),
          ),
        ]),
      ),
      (async () =>
        chain.prepare("provider deposits", [
          await chain.run(
            provider,
            addr.dex,
            "addLiquidity",
            id,
            deposit,
            pay(colour(NIGHT), deposit.amountA),
            pay(colour(TOKEN), deposit.amountB),
          ),
        ]))(),
    ]);
    const joined = await Promise.all(prepared.map((item) => chain.attempt(item)));
    log(`${TRADERS} orders and a deposit proved against one state:\n  ${outcomes(joined)}`);
    log(`joining: ${blocks(joined)}`);
    assert.deepEqual(
      joined.map((o) => o.status),
      joined.map(() => "SUCCESS"),
    );
    for (const [i, trader] of traders.entries()) {
      await recordBalancing(
        `trader ${i}'s placeOrders`,
        trader,
        colour(rawOf(orders[i]!)),
        orders[i]!.amountIn,
        before[i]!,
        joined[i]!,
      );
    }
    await recordBalancing(
      "the provider's addLiquidity, NIGHT",
      provider,
      colour(NIGHT),
      deposit.amountA,
      providerBefore[0]!,
      joined[TRADERS]!,
    );
    await recordBalancing(
      "the provider's addLiquidity, the token",
      provider,
      colour(TOKEN),
      deposit.amountB,
      providerBefore[1]!,
      joined[TRADERS]!,
    );

    // The settler knows only the chain: the entries from the indexer's bytes, the rest from the
    // state.
    for (const outcome of joined) await read(outcome);
    assert.deepEqual(
      new Set(await waiting()),
      new Set([...orders.map((o) => idOf(placed(o))), idOf({ deposit })]),
    );
    const settled = await settleQueue("first queue", provider);
    log(`settling: ${blocks(settled.map((s) => s.outcome))}`);
    const minted = settled.find((s) => s.next.kind === "deposit")!.next as Extract<
      Next,
      { kind: "deposit" }
    >;
    assert.ok(minted.outcome.mints);
    assert.equal(
      await provider.shielded(shareColour()),
      minted.outcome.shares,
      "the provider's wallet holds its shares",
    );
  });

  it("withdraws part of the provider's shares while more orders land and settle", async () => {
    const all = await coinsOf(provider, shareColour());
    const shares = all.reduce((s, c) => s + c.value, 0n);
    const withdrawal: Withdrawal = {
      shares: shares / 3n,
      tipA: 0n,
      tipB: 0n,
      to: provider.key,
      salt: randomField(),
    };
    const orders = traders
      .slice(0, 2)
      .map((_, i) => orderOf(i === 0 ? TOKEN : NIGHT, worth(i === 0 ? TOKEN : NIGHT, 3_000n)));
    await shieldFor(
      genesis,
      orders.map((o, i) => ({
        to: traders[i]!,
        raw: hex(o.sells),
        value: o.amountIn,
      })),
    );
    const balances = [
      await provider.shielded(colour(NIGHT)),
      await provider.shielded(colour(TOKEN)),
    ];

    const prepared = await Promise.all([
      ...orders.map(async (o, i) =>
        chain.prepare(`trader ${i} places again`, [
          await chain.run(
            traders[i]!,
            addr.dex,
            "placeOrders",
            legs({ pool: id, order: o }),
            pay(colour(hex(o.sells)), o.amountIn),
          ),
        ]),
      ),
      (async () =>
        chain.prepare("provider withdraws", [
          await chain.run(
            provider,
            addr.dex,
            "removeLiquidity",
            id,
            withdrawal,
            pay(shareColour(), withdrawal.shares),
          ),
        ]))(),
    ]);
    const joined = await Promise.all(prepared.map((item) => chain.attempt(item)));
    log(`two orders and a withdrawal proved against one state:\n  ${outcomes(joined)}`);
    log(`joining: ${blocks(joined)}`);
    assert.deepEqual(
      joined.map((o) => o.status),
      joined.map(() => "SUCCESS"),
    );
    await recordBalancing(
      "the provider's removeLiquidity, of its shares",
      provider,
      shareColour(),
      withdrawal.shares,
      all,
      joined[2]!,
    );
    for (const outcome of joined) await read(outcome);

    const settled = await settleQueue("second queue", provider);
    log(`settling: ${blocks(settled.map((s) => s.outcome))}`);
    const left = settled.find((s) => s.next.kind === "withdrawal")!.next as Extract<
      Next,
      { kind: "withdrawal" }
    >;
    assert.equal(await provider.shielded(colour(NIGHT)), balances[0]! + left.outA);
    assert.equal(await provider.shielded(colour(TOKEN)), balances[1]! + left.outB);
    assert.equal(await provider.shielded(shareColour()), shares - withdrawal.shares);
    console.log(`how wallets balanced what circuits take in:\n  ${balancing.join("\n  ")}`);
  });
});
