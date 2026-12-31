# Shielded Swap

An exchange for the wrapped tokens of the [Shielded Pool contract](https://github.com/shieldedpools/shielded-pool-contract), such as sNIGHT. Anyone can create a pool, supply one, and place market and limit orders against one, without showing who paid in or who is paid. Everything on a pool settles in the order it lands, each trade at the price the one before it left. Nobody has any power over a pool, or the exchange, that others don't.

**It has had no security review.** Don't use it with real funds.

## How it works

A **pool** holds some of two tokens, offered between two prices, for a fee. Many people can supply one, and each holds a part of it as private **share** coins. A trade is an **order** to one pool, or up to three orders placed together on several. Each joins its pool's queue, and is paid when that queue settles. If the pool can't pay its price for all of it, it's refunded, or, if its trader chose, it waits: it fills what part it can at that price, and the rest waits for the price. So a limit order is an order with a higher minimum that waits. Deposits and withdrawals join the same queue. Every entry carries a **tip**, which pays whoever settles it.

The exchange never spends a shielded coin. It moves value through the wrapper with cross-contract calls:

- **Paying in:** the caller's wrapped coin goes to the wrapper's `unshield`, which releases the underlying token to the exchange.
- **Paying out:** the exchange sends the underlying token to the wrapper, and the wrapper's `shield` mints its wrapped coin to the recipient.
- **Shares:** the exchange mints a pool's share coins itself. One handed back for a withdrawal is never spent again.

An order shows its pool, direction, amounts and the key it pays. A deposit or withdrawal shows its pool, amounts and key. A pool's terms and reserves are public too. Who paid in stays private, and so does who is paid, as long as each entry pays a key made for it alone.

## Layout

- [`contract/shielded-dex.compact`](contract/shielded-dex.compact) is the entry point: the constructor and the nine circuits.
- [`contract/modules/Pools.compact`](contract/modules/Pools.compact) keeps the pools: their terms, reserves and queues.
- [`contract/modules/Queue.compact`](contract/modules/Queue.compact) takes orders, settles them, and keeps those that are waiting for a price.
- [`contract/modules/Liquidity.compact`](contract/modules/Liquidity.compact) queues deposits and withdrawals, and settles them.
- [`contract/modules/Pricing.compact`](contract/modules/Pricing.compact) holds the arithmetic, as pure circuits.
- [`contract/modules/Types.compact`](contract/modules/Types.compact) holds the types, and the circuits of shielded-pools the exchange calls.
- [`contract/modules/Wrapper.compact`](contract/modules/Wrapper.compact) moves value through shielded-pools.
- [`test/utils/pools.ts`](test/utils/pools.ts) is what a client computes: ranges, shares, quotes and settlements.
- [`docs/pools-spec.md`](docs/pools-spec.md) is the design, what must always hold, and what was left out.

## Circuits

- **`createPool(terms, amountA, amountB, shares, coinA, coinB, nonce, recipient)`** creates the pool on these terms with these amounts of each token, in base units, and mints its shares to `recipient`. All but 1,000 of them: those are locked for good. There is one pool for each set of terms.
- **`placeOrders(legs, coin)`** places one to three orders, each on the pool its leg names, paid with one coin worth exactly what they sell and tip in all. This is all a trader proves. Their wallet doesn't need a coin of that size: the transaction makes one, from whatever coins it holds, and returns the change. Deposits and withdrawals work the same way.
- **`addLiquidity(pool, deposit, coinA, coinB)`** queues a deposit, paid with coins worth exactly its amounts and tips.
- **`removeLiquidity(pool, withdrawal, coin)`** queues a withdrawal, handing in a share coin worth exactly its shares.
- **`settle(pool, slots, nonce, tipsTo)`** settles the next one to three entries of orders in a pool's queue, paying what each fills, and sends their tips to `tipsTo`. What doesn't fill rests if it waits, and is refunded if not. Anyone can call it.
- **`settleDeposit(pool, deposit, shares, takeA, takeB, nonce, tipsTo)`** settles a deposit that's next, and sends its tips to `tipsTo`. Anyone can call it.
- **`settleWithdrawal(pool, withdrawal, outA, outB, nonce, tipsTo)`** settles a withdrawal that's next, and sends its tips to `tipsTo`. Anyone can call it.
- **`requeue(pool, order, left, tip, origin)`** puts a resting entry at the back of the queue of any pool that trades its tokens, if what's left of it meets that pool's minimum. Anyone can call it.
- **`cancelOrder(pool, order, left, tip, origin, secret, nonce)`** cancels an order by one of its entries, for its trader. If the entry is queued in `pool`, no entry of the order can queue again. If it rests, what's left of it and of its tip is refunded, and `pool` can be any pool where it isn't queued. Anyone can refund a resting entry once its order is cancelled.

No circuit is kept for an owner or an admin. Nothing can pause a pool, change it or empty it.

Compute ids and nonces with the `poolId`, `orderId`, `entryId`, `originOf`, `depositId`, `withdrawalId`, `cancelHash` and `payoutNonce` this package exports, and an order's fill with `scaled`, `offerOn` and `accepts`. They use `transientHash`, which is cheap to prove, but Compact doesn't promise that a later version computes the same hash.

## Pools

`terms` is `{tokenA, tokenB, sqrtLow, sqrtHigh, feeBps, leastA, leastB, leastShares, leastTipA, leastTipB}`, and never changes.

- **The range.** `sqrtLow` and `sqrtHigh` are the square roots of the lowest and highest price, of tokenB per tokenA in base units, in units of 1/65536. At the low end a pool holds only tokenA, and at the high end only tokenB.
- **The curve.** With reserves `x` and `y` and `s` shares, a pool trades as a constant-product pool on reserves each larger by what the range leaves out: `x + s / sqrtHigh` and `y + s × sqrtLow`. A trade must keep their product from falling, with the input counted less the fee.
- **Shares** are also the pool's liquidity on that curve. The first ones are the most the range holds at for the opening amounts, and `createPool` checks that one more wouldn't hold. After that a deposit adds shares and a withdrawal removes them.
- **Amounts** are in base units, up to 2^64 - 1, the most a coin can hold. One order can move a whole reserve.
- **Fees** stay in the pool, so each share comes to be worth more.
- **Minimum sizes.** An order sells at least `leastA` of tokenA or `leastB` of tokenB, a deposit pays in at least one of those, and a deposit or withdrawal is for at least `leastShares`. A pool's creator has to get at least that many shares too. Set them high enough that filling the queue with new entries ties up real money. A waiting order fills in part only in parts of at least its least, leaving at least that.
- **Least tips.** An order tips at least `leastTipA` if it sells tokenA, or `leastTipB` if it sells tokenB, a deposit at least one of them, and a withdrawal both, as far as what it's paid covers them: it can't tip from a token the pool has run out of. Set them to what settling an entry costs, so that every entry pays for its settlement.

## Supplying a pool

- **A deposit** is `{amountA, amountB, tipA, tipB, leastShares, to, salt}`, and pays its tips on top of its amounts. When its turn comes it mints the most shares that both amounts cover, takes only what those shares need, and refunds the rest. If that's fewer than `leastShares`, all of it is refunded. Its tips go to its settler either way. Someone who moves the price first makes a deposit mint fewer shares, so keep `leastShares` close to what the app quoted.
- **A withdrawal** is `{shares, tipA, tipB, to, salt}`. It pays its part of both reserves and always succeeds. Its tips come out of those parts, as far as they go: a side whose tip is more than its part goes all to the settler. Round amounts down when quoting: a tiny withdrawal can round to nothing.
- **Neither can be cancelled,** and neither waits. Each ends at its turn.
- **`salt`** is random, so that two alike have different ids.
- **Don't leave a remainder under `leastShares`.** It can't be withdrawn alone, so an app should offer to withdraw all of it. Its holder could still join it to other shares of the pool.
- **Leaving needs nobody's permission.** Orders ahead have to settle first, and anyone can settle them.
- **The key matters.** A provider who loses the wallet that holds a share coin loses that share.

## Orders

An order is `{sells, buys, amountIn, tip, leastOut, waits, to, cancelHash}`. `sells` and `buys` are raw token types, and a pool takes an order only if they're its two tokens, either way round. Its price is `leastOut` for `amountIn`. When its turn comes, it sells all of `amountIn` of `sells` for exactly what the pool pays in `buys`, if the pool pays at least that price for all of it. If not, an order that doesn't `wait` is refunded in that settlement, and one that waits fills the largest part the pool pays that price for, and rests what's left. Before rounding, every part sells at the order's price or better, and rounded down it comes to under a unit less.

- **What rests is an entry.** The queues and the resting set store an entry of an order: `entryId(order, left, tip, origin)`, with `left` of it still to sell and `tip` left of its tip. As placed, an order is the entry with all of both and `origin` 0. What its turn leaves resting has the origin `originOf(pool, turn)` of that turn, unless the turn changed nothing, when it rests as the same entry. So no two entries rest under one id, even of identical orders.
- **A part is at least the pool's least, and so is what's left.** An order fills in part only if it waits, `left` is at least twice the least of the token it sells, and a part of the least is worth at least a unit at its price: `least × leastOut ≥ amountIn`. Otherwise it fills whole or not at all.
- **Tips pay the settler.** An order's first turn tips the pool's least tip for the token it sells, filled or not. What's left of its tip then pays in proportion as it fills: a part of `left` earns that share of it, rounded down. A turn that fills nothing after the first earns nothing. An entry that leaves for good, filled whole or refunded, tips all that's left, so an order filled whole tips exactly its `tip` over all its turns. Tips are paid in the token the order sells, unshielded, to the `tipsTo` address the settlement names, one claim for each token. A deposit tips `tipA` and `tipB` at its turn, and a withdrawal tips out of what it's paid.

- **A trade can be split.** `legs` holds three `{pool, order}`, and one whose order has `amountIn` 0 is unused. The first must be used, and all used ones must sell the same token, so they can be on pools that hold it either way round, or several on one pool. Every leg gets the checks a single order does. One fails and none are placed. Once placed, each order is on its own: it settles in its own pool's turn, and is filled, refunded or left resting whatever becomes of the others. So an app can split a large trade where it gets the best price, but has to quote each part for its own pool, and a trader can't make one part depend on another. Splitting costs more to place and much more to settle, as [Costs](#costs) shows, so split only where the better price is worth it.
- **Copies are separate orders.** An identical order can be queued in several pools at once, each copy paid for in full, but not twice in one pool. It can be placed again while one of it rests. Each copy settles in its own pool, and what each leaves rests as its own entry.
- **Placing never conflicts.** A contract call proves what it read, and `placeOrders` doesn't read the reserves or the queue's length, nor do `addLiquidity`, `removeLiquidity` and `requeue`. The chain numbers orders as they land, so any number proved against one state can land in one block.
- **Settling is forced.** Each order runs in its turn, at the reserves the last one left. The settler states the part that fills, what it's paid and its share of the tip, and only one statement passes: the largest part the rules allow, exactly the pool's offer for it, and the share rounded down. It can't reorder, skip, underpay or refuse one, so it doesn't matter who settles, except to whom the tips go. An order that can't fill is refunded or steps aside, so none holds up the rest.
- **One pool's settlements land one after another.** The next can be proved before the last has landed, because the queue and the reserves fix what it will leave. Settlements of two pools never conflict: what each rests has its own pool's origin.
- **Resting entries wait for a price, in any pool.** Resting belongs to the exchange, not to the pool where the order missed. When any pool of its tokens would pay it enough, anyone can `requeue` the entry there, as it is, and it takes its turn at the back. A requeue pays and tips nothing. A market order asks for a little less than the current price and doesn't wait. A limit order asks for more, and does. A settler should watch for orders worth queueing again.
- **A waiting order is promised only its limit,** less up to one base unit for each part it fills in. Whoever queues it again picks the pool, so it may fill at exactly `leastOut` in one pool when another would have paid more. They can also queue it in a pool with a long queue, or one where it misses and rests again. That delays it, and its cancel, until that queue is settled, but nobody can take its money, and anyone can settle a queue.
- **A cancelled order that's queued still has its turn.** What it gets then is already fixed by those ahead of it, and settlements being proved rely on it. Whatever it leaves resting can't queue again, and anyone can refund it to the trader's key. A refund pays what's left of the entry and of its tip, in one coin. An order that doesn't wait gains nothing from this, because its turn refunds it anyway. A `requeue` that lands just before a cancel makes the cancel fail, and the trader sends it again, naming the pool it's now queued in.
- **The pool and entry `cancelOrder` names decide what it does.** Naming an entry queued in that pool marks the order. Naming a resting entry refunds it, whatever the pool, as long as it isn't queued there. The mark is the order's, by `orderId`, so it stops every entry of it queueing again, in any pool, and stays after every refund.
- **A mark is for good.** Orders are public, so anyone can place a copy of someone else's, paying for it themselves. It pays the original key, so it takes nothing from the trader. A copy placed after a cancel still has its turn, but what it leaves resting can't queue again, and anyone can refund it.
- **`cancelHash` is the hash of a fresh secret,** which the trader reveals to nobody: `cancelOrder` proves they know it. Never reuse one. It links the orders that share it.

Someone has to settle, and the tips pay for it. A settler never holds funds, and any number can run, though only one settlement of the same entries lands. An app should still run one, for entries whose tips don't cover a settlement.

**What a settler reads.** The queue stores only each entry's hash. `placeOrders` looks each whole order up in a set that is always empty, which puts it in the transaction's public data without storing it. `settle` does the same with its nonce, and, for each entry it leaves resting, with a `Rest {id, left, tip, origin}`: the id of the entry it settled, and the `left`, `tip` and `origin` of what rests. So someone following an order reads its next entry from the settlement, and checks it with `entryId` against the id it put in the resting set, without working out the reserves. An entry with no `Rest` was filled whole or refunded, as its coin shows. This reveals nothing that the order, the reserves and the rules didn't already fix. Deposits and withdrawals are published the same way. `settleAll` in [`test/utils/pools.ts`](test/utils/pools.ts) works out the slots, and `restsPublished` in [`test/utils/dex.ts`](test/utils/dex.ts) reads the rests from a settlement's transcript.

**How a trader finds their coin.** `to` is the public key of a wallet key made for this order alone, and `cancelHash` comes from a random secret. Reusing a key links the orders that share it. Each turn that fills or refunds an entry pays it one coin, with the nonce `payoutNonce(nonce, id, turn)`, where `id` is the entry's `entryId`, `turn` its number in the queue, and a value the settlement shows. That holds for a refund in a settlement too. Only a refund that `cancelOrder` pays has 2^64 - 1 for `turn`. Copies as placed share an id, so a settler who reuses a nonce where two copies have the same turn makes the same coin twice, and the ledger refuses the second settlement. A settler should use a fresh nonce for every call, and send one that fails this way again with another. The settler can't be relied on to send the coin's details, so the app should work them out this way. Only the key's holder can spend the coin, and spending it doesn't show which one it was. Deposits and withdrawals pay the same way, but one can pay several coins. A deposit's shares have the nonce `n` that `payoutNonce` gives, and its refunds of tokenA and tokenB have `evolveNonce(1, n)` and `evolveNonce(2, n)`, even if it mints nothing. A withdrawal's tokenA has `n`, and its tokenB `evolveNonce(1, n)`.

**Set `leastOut` with care.** Orders are public, and a block's producer picks their order within it. Someone who sees a large order can trade ahead of it and push its price towards `leastOut`, so keep that close to the current price.

**Declare gas by hand.** A call can land on a queue with a different shape from the one it was proved on, and then writes a different number of bytes. For one order that ranged from 180 to 2,653 over 160 orders, and `placeOrders` writes to each queue it joins. A call that needs more gas than it declared fails, and multiplying the ledger's estimate doesn't fix it: a single order and `cancelOrder` still failed at three times. For each call, declare:

- the `bytesWritten` it wrote when proved, if it writes anything, or the floor [Costs](#costs) gives for it if that's more
- 0 `bytesDeleted`, because the estimate counts deleted bytes as a credit, and a call that deletes less when it lands runs out
- 1.5 times the estimated `readTime` and `computeTime`

A small transaction can't declare that much. A node refuses one whose checks would take longer than 2µs for each of its bytes, or 15ms if that's more, and the wallet's fee adds about 3.4ms. A settlement where every order rests went over. So lower the 1.5 until it fits, as `assemble` does in the SDK, [shielded-swap-sdk](https://github.com/shieldedpools/shielded-swap-sdk).

With 1.2 times on the last two, every circuit landed after 12 more orders, and after the exchange grew to 20 pools, but with little to spare. `scaled` in [`test/e2e/assemble.ts`](test/e2e/assemble.ts) shows how.

## Costs

Measured with real proofs on a local ledger 9, at its starting prices, which move with demand on a live network: 0.0002 DUST a byte written. [`test/e2e/local.test.ts`](test/e2e/local.test.ts) declares gas by the same rule, in `RULE`.

**Bytes written to declare.** What a call wrote when proved, or its floor if that's more:

| Call | Floor |
|---|---|
| `placeOrders`, 1 / 2 / 3 orders | 4,096 / 5,120 / 5,632 |
| `createPool` | 8,192 |
| `settle`, `settleDeposit`, `settleWithdrawal`, `requeue` | 4,096, or 1,108 more than written when proved |
| any other | 4,096 |

Each extra level of a map's trie adds about 554 bytes. `placeOrders` writes to each queue it joins, and `createPool` to maps every pool shares. Settling and requeueing also write the resting set, which is the exchange's, so its size changes with every pool's traffic: one `settle` wrote 9,954 bytes with 2,500 orders resting. In a simulation of 4,190 crowded states, a single placement wrote over 4,096 twice. A call that runs over fails, and loses only its fee.

**Fees.**

| Call | DUST |
|---|---|
| `placeOrders`, 1 / 2 / 3 orders | 2.175 / 2.404 / 2.529 |
| `settle`, 1 filled / 3 filled | 1.883 / 3.307 |
| `settle`, 1 rests / 2 rest | 1.162 / 1.180 |
| `requeue` | 1.146 |
| `cancelOrder`, queued / resting | 1.132 / 1.869 |

A split trade settles in each of its pools, so it costs its settlers a settlement for each part: three orders in three pools took 5.648 DUST, and three in one pool 3.307.

## Limits

- An order fills from one pool at a time. One transaction can place at most three, and an app splits a larger trade over several transactions. Three is the practical limit anyway: a node refuses a transaction whose checks take longer than 2µs for each of its bytes, and each order adds more to the checks than to the size.
- The orders of a split trade fill independently. One can fill while another is refunded or rests.
- A trader waits for a settlement after their order lands.
- A block has room to place and settle about 6 orders. The size of the proofs is what fills it.
- One settlement can't pay out more than 2^64 - 1 base units of a token, tips included. A settler whose slots would pass that settles fewer orders at a time, and one alone always fits.
- Anyone can place tiny orders, and each costs a settler about what it cost to place. They delay a queue but can't block it.
- The range is fixed and shared. When the price leaves it, the pool holds one token, and trades only back into it. Another range means another pool.
- Supplying a pool can earn less than holding the tokens, when the price moves, as in any such pool.
- Handing back exactly the shares a deposit minted links the two, so an app should suggest withdrawing in parts.
- Someone who sees a settlement before it lands can mint one of its coins first, through shielded-pools, and it fails. That costs them the coin's amount, which goes to whoever was due it, and a fee. The settler sends it again with a new nonce.
- Someone who controls the order of a block can supply a pool just before a large trade and leave just after, and take part of its fee.
- Anyone can create a pool on given terms first, at a price of their choosing. Changing any term, such as a minimum by one unit, makes another pool.
- Someone can keep putting entries that can't fill back in a queue, their own or others', in any pool of their tokens, without tying up more money. Each time costs them a fee, and a settler one too, which such a turn's tip doesn't pay: a turn that fills nothing after the first earns nothing. Placing ones that are refunded costs them their tips.
- A waiting order fills at its limit or better, in whichever pool someone queues it in, not necessarily the best one.
- No reserve can pass 2^64 - 1 base units, because an order that would take it there doesn't fill whole, and a deposit that would is refunded. NIGHT's whole supply is about a 770th of that, but a token with 18 decimals would be capped at about 18 whole tokens.
- A pool's shares stop at 2^64 - 1 too. The narrower the range, the more shares the same amounts make, so a very narrow pool holds much less than 2^64 - 1 of a token.
- A pool's token issuer is its providers' risk. The exchange takes any two tokens, so an app should list the ones it trusts.
- Nothing can be changed after deployment. A new product is a new contract.

## Building and testing

The exchange is built with the Compact 0.38.0 release, for ledger 9, which Preprod and Mainnet run.

It depends on the release of `@shieldedpools/contracts` its wrapper is deployed from, 0.3.0, pinned exactly. That release is built with Compact 0.36, so tests run each contract on its own runtime.

```sh
npm ci
compact update 0.38.0
npm run build
npm test
```

- **`npm test`** runs the unit tests and a seeded fuzzer, against the released wrapper but without proofs. `npm run test:fuzz` runs it for longer, and `FUZZ_SEEDS` and `FUZZ_STEPS` set other runs.
- **`npm run test:e2e`** proves every call and applies it to an in-process ledger, which checks proofs, signatures and balances as a node does. It needs a proof server, 9.0.2 or a later 9.0, on `127.0.0.1:6300` or `PROOF_SERVER`.
- **`npm run test:network`** runs on a local ledger 9 network, with the wallet SDK balancing each transaction and paying its fee.

`docker compose up -d --wait` starts the network and the proof server.

## Deploying

The exchange has had no security review, so deploy it only to a test network. The script stops before spending anything on a chain from before ledger 9.

```sh
export MIDNIGHT_SEED=<the paying wallet's hex seed or BIP39 phrase>
export SHIELDED_POOLS_ADDRESS=<the wrapper's address in hex>
npm run -s deploy
```

It refuses to deploy unless `SHIELDED_POOLS_ADDRESS` holds an immutable shielded-pools contract with the verifier keys of the `@shieldedpools/contracts` release this package depends on. The exchange is deployed with no maintenance authority, so neither can change later.

The script is adapted from shielded-pools' own. `MIDNIGHT_NETWORK` picks `undeployed` (the default), `preview`, `preprod` or `mainnet`; preprod and mainnet go through [Demeter](https://demeter.run), and need its GraphQL and RPC keys in `DEMETER_INDEXER_KEY` and `DEMETER_NODE_KEY`. `MIDNIGHT_SYNC_MINUTES`, `MIDNIGHT_WALLET_STATE` and `--sync-only` carry a long wallet sync over several runs, and `CONTRACT_DIR` deploys another build instead of `contract/managed/shielded-dex`.

Preprod uses the [deploy workflow](.github/workflows/deploy.yml). Run it from `main` with a published version. It builds that version from its tag, and refuses to deploy unless the build matches the npm package byte for byte.

## License

Copyright 2026 The Shielded Pool Authors. Apache-2.0: see [`LICENSE`](LICENSE).
