# Shared pools

What the exchange is, what must always hold, and what was left out.

## Why

Many people should be able to supply liquidity. Giving each provider a position with their own range, fee and queue would split liquidity: an order could use only one provider's, and a provider could leave only once every order on their position was cleared. A shared pool instead has one queue and one set of reserves, and each provider holds a private share of it.

No admin privileges: nobody can pause, change, upgrade or stop anything, and a pool has no owner.

## The pool

`Pool {tokenA, tokenB, sqrtLow, sqrtHigh, feeBps, leastA, leastB, leastShares, leastTipA, leastTipB}` never changes. Its id is a hash of those terms, so anyone can create it, and there is one pool per set of terms. An app points its users to one.

`Market {reserveA, reserveB, shares, next}` changes with every settlement. `shares` is also the pool's liquidity on its curve, which the README gives. Trading fees stay in the reserves while the shares stay the same, so each share comes to be worth more.

Shares are the exchange's own shielded coins, with a colour for each pool. Amounts of them stop at 2^64 - 1, like every coin.

`createPool` takes the first deposit and mints exactly the range's liquidity, less 1,000 shares that are locked for good. The locked shares stop a pool being emptied, and stop its creator inflating a share's price until later deposits round to nothing.

## One queue for everything that moves the reserves

Trades, deposits and withdrawals all join the pool's queue and run in landing order, each at the reserves the last one left. Joining never conflicts with anything. Anyone can settle, and only one outcome passes for each entry.

- **A trade** `{sells, buys, amountIn, tip, leastOut, waits, to, cancelHash}` names the two tokens it trades, which must be the pool's, either way round. It is filled whole if the pool pays its price, `leastOut` for `amountIn`, for all of it, and otherwise refunded, or, if it `waits`, filled in the largest part the pool pays that price for and left resting with the rest.
- **A deposit** `{amountA, amountB, tipA, tipB, leastShares, to, salt}` mints the most shares both amounts cover, `min(amountA × shares / reserveA, amountB × shares / reserveB)` rounded down. It takes only what those shares need, rounded up, and refunds the rest. If that's under `leastShares`, or a reserve or the shares would pass 2^64 - 1, all of it is refunded.
- **A withdrawal** `{shares, tipA, tipB, to, salt}` pays its part of both reserves, rounded down. It always succeeds.

Every entry tips whoever settles it, so that clearing a queue pays. A trade pays its tip on top of what it sells, in that token, and a deposit its tips on top of its amounts. A trade's first turn tips the pool's least tip for its token, and what's left of its tip pays in proportion as it fills; whatever leaves for good tips all that's left. A deposit tips both at its turn, minted or not, and a withdrawal tips out of what it's paid, as far as that goes. A settlement sends its tips, unshielded, to the address it names, which can't be the default one, and which its proof fixes.

A deposit asks for at least the pool's `leastShares` and pays in at least `leastA` or `leastB`, and a withdrawal returns at least `leastShares`, so that filling the queue ties up real money. A trade tips at least the pool's least tip for its token, a deposit at least one of `leastTipA` and `leastTipB`, and a withdrawal both, as its tips come out of what it's paid and the pool may hold only one of the tokens. `createPool` makes sure its creator gets enough shares to withdraw. Someone who has split a share coin smaller than that joins the pieces first.

A trader can place up to three orders at once, on one pool or several, paid with one coin worth exactly their total. They must sell the same token. Each leg gets every check a lone order does, and if one fails none are placed. After that each order is an entry of its own pool's queue like any other, so it settles in that pool's turn and fills, rests or is refunded whatever the others do. Nothing ties the parts together once they're placed, which is what keeps settling the same as for a lone order.

The same order can be queued in several pools at once, as copies that share an id and are each paid for. A queue holds an id once, so a pool takes no second copy. A copy can join while one of the order rests, as what rests is another entry.

Each kind of entry is hashed under its own tag, so one can't be settled as another. Trades settle up to three at a time. A deposit or a withdrawal settles alone, in a circuit of its own, so trades don't pay for the extra checks.

`leastShares` is what protects a depositor from someone who moves the price first: a moved price lowers one side's share count, and the smaller one is what's minted. A withdrawal needs no such minimum, because moving the price costs the mover fees and leaves the pool worth at least as much.

A deposit or withdrawal can't be cancelled. Neither ever waits, so each ends at its turn.

### Why joining never conflicts

A proof fixes whatever it read. Joining reads the pool's terms, which never change, and that this entry isn't already there. Requeueing also reads that the entry rests and its order isn't marked. `NumberedSet` numbers each entry as it lands, without the proof knowing the number.

### Why a settler needn't be trusted

For each entry `(order, left, tip, origin)`, `settle` checks:

1. Its number is the next one.
2. The part it states: all of `left` if the pool accepts all of it at the order's price. Otherwise, if the order may fill in part, the largest part the pool accepts, at least the pool's least and leaving at least that; and none if the pool won't take even the least. An order may fill in part only if it waits, `left` is at least twice the least, and a part of the least is worth a unit at its price.
3. What it's paid: exactly the curve's offer for the part, or all of the reserve if that's less, and not a unit more or less.
4. Its share of the tip: `pot × part / left`, rounded down, where `pot` is its tip less the least tip on its first turn. Both sides of the check are under 2^128.

The parts the pool accepts at a price run from 0 up to some largest one, and the amounts the curve offers for a part likewise. So exactly one outcome passes for any entry at any reserves: nobody chooses it, and no entry can be stuck. What rests is the entry `(order, left − part, tip left, origin)`, with the origin of its pool and turn if the turn changed it, so the settlement computes one entry hash for it and no two entries rest under one id. Deposits and withdrawals are checked the same way: the shares stated must be the most that fit, and each amount exactly the rounded part.

The ledger adds up what one call pays out of each token in 64 bits, tips included. Orders that would pass that together have to be settled in separate calls, and one alone always fits.

### Why some unfilled orders rest

A market order that misses its minimum is refunded at its turn, because its trader wanted to trade now or not at all. Refunding every order would make a limit order impossible. A waiting order that fills in part rests what's left. A resting entry fills only by queueing again, so it can't jump ahead, and nobody gets to choose the price it fills at within a pool. A queued order that's cancelled still has its turn: taking it out would leave a gap in the numbers, and letting a cancel change its result would let traders break settlements that are being proved. It then can't queue again, so nobody can undo a cancel by queueing the order first.

The resting orders, and the marks of cancelled ones, are the exchange's, not a pool's. Anyone can queue a resting order again into any pool that trades its tokens, if it meets that pool's minimum, because whoever fills it pays at least its limit. So a waiting order is promised only `leastOut`, less up to one base unit for each part it fills in. Whoever queues it picks the pool, and need not pick the one that pays most. They can pick one with a long queue, which delays the order and its cancel until that queue is settled, or one where it misses and rests again. Neither takes its money, and anyone can settle a queue.

Each entry that rests has an origin: the hash of the pool and the turn that left it. No turn is taken twice, so no two resting entries share an id, even of identical orders, and nothing is stranded. A turn that changes nothing, after the first, rests the same entry, so a cancel or requeue proved for it still holds. Settlements of two pools never conflict.

A cancel names a pool and an entry. If the entry is queued there, the order is marked, by its `orderId`, and no entry of it can queue again, in any pool. Otherwise a resting entry is refunded what's left of it and of its tip, so the trader can always get a resting entry back by naming a pool where it isn't queued. The mark stays after every refund, so it holds for every entry of the order, including copies placed later.

Orders are public, so anyone can place a copy of someone else's, paying for it themselves. It pays the original key, so it takes nothing from the trader. A copy placed after a cancel still has its turn, but what it leaves resting waits only for a refund, which anyone can make.

### Why only a hash is stored

The ledger charges for every byte a block writes, and changing one entry of a map rewrites the branches above it. In simulation, storing whole orders wrote about 9.5 KB for each one placed and settled, and storing hashes writes 2.8 to 4.1 KB.

A settler still needs the entry, so joining looks it up in a set that's always empty. The lookup is part of the transaction's public data, which the proof fixes, so nothing can join without being published. Settling publishes its nonce the same way, and, for each entry it leaves resting, the settled entry's id with the `left`, `tip` and `origin` of what rests, so whoever follows an order finds its next entry without replaying the pool. That shows nothing new: anyone with the order and the pool's history can work it out, as every outcome is forced.

A payout's nonce is a hash of the settler's nonce, the entry's hash and its number. Each turn pays an entry at most one coin. If it could be known before the settlement is sent, anyone could mint the same coin first and make it fail for good. Someone who sees it on its way can still do that once, for a fee and the coin's amount, and the settler then sends another with a new nonce. If the settler chose it freely, they could pay two entries with one coin. Copies of an order as placed share their hash, so a settler who reuses a nonce where two copies have the same number makes the same coin again. The ledger refuses a coin that's already on the chain, so that settlement fails whole, the copy stays queued, and the settler sends it again with a new nonce.

## What must always hold

1. For each token, the contract's balance equals the reserves over all pools plus what's left of every queued and resting trade and of its tip, counting each copy, and what every queued deposit paid in, tips included. Every unit paid in is paid out once, or can still be claimed.
2. A pool's reserves always hold at its `shares`, and it always has at least the 1,000 locked.
3. The shares in existence for a pool, with the locked ones, never exceed its `shares`. Those a queued withdrawal handed in still count until it settles.
4. No trade, deposit or withdrawal lowers what one share of the reserves is worth, on the pool's own curve.
5. Every entry ends exactly once, in its turn, with the only outcome the reserves allow. Every entry can settle, whatever the reserves. Over a trade's life, what it sells adds up to `amountIn` and what it tips to `tip`, if it fills whole.
6. A provider with at least `leastShares` can always leave, with nobody's permission and without clearing anyone's orders. A smaller remainder has to be joined to more shares first.
7. Nobody has a power that others don't.

## Known limits

- The range is fixed and shared. When the price leaves it, the pool holds one token and trades only back into it. Moving to another range means another pool.
- Providers can't set their own range or fee.
- A provider is paid when their entry settles, not when it lands.
- Deposits and withdrawals show their amounts, but not who made them. Handing back exactly the shares a deposit minted links the two, so an app should suggest withdrawing in parts, or joining shares from several deposits first.
- Providers can lose to price moves compared with just holding the tokens, as in any such pool. Fees may or may not cover it.
- Anyone who loses a share coin's wallet loses that share.

- Amounts and shares stop at 2^64 - 1 base units. NIGHT's whole supply fits about 770 times over. A token with 18 decimals would be capped at about 18 whole tokens.
- Price bounds are coarse for very cheap tokens. Near $0.039 a step is about 0.016%.
- Someone trading ahead of an order can push it towards its `leastOut`.
- Entries wait for someone to settle them. Their tips pay settlers, but only as much as their traders chose, at least the pool's least tip.
- Someone can keep putting unfillable entries back in a queue, of any pool of their tokens, for a fee each time, without tying up more money. A turn that fills nothing after an entry's first earns its settler nothing.
- A waiting order fills at its limit or better in whichever pool someone queues it in, not necessarily the one that pays most.
- Someone who controls the order of a block can supply a pool just before a large trade and leave just after, and take part of its fee.
- Anyone can create a pool on given terms first, at a price of their choosing. An app that finds its terms taken changes a minimum by one unit.
- A block has room to place and settle about 6 orders.

## Cost

| Circuit | Rows | k |
|---|---|---|
| `createPool` | 11,464 | 14 |
| `placeOrders` | 3,019 | 12 |
| `addLiquidity` | 1,336 | 11 |
| `removeLiquidity` | 10,059 | 14 |
| `settle` | 6,743 | 13 |
| `settleDeposit` | 12,027 | 14 |
| `settleWithdrawal` | 2,070 | 12 |
| `requeue` | 895 | 10 |
| `cancelOrder` | 1,659 | 11 |

A circuit's proving key doubles with each step of `k`: `placeOrders`' is 1.1 MB. The three largest hash a share coin's colour with SHA-256, as the ledger does.

## To decide

1. **The range of the launch pool.** Proposed: a quarter to four times the price on the day. It is chosen when the pool is created, not in the contract.
2. **The launch fee.** Proposed: nearer 0.3% than 1%.

## Decided

1. **Liquidity is shared.** Many people should be able to supply it, so pools replace individual positions.
2. **The exchange stays separate from the wrapper.** Making its own private coins would save a contract call for each coin. Measured with real proofs, that fits 8 orders in a block instead of 6 and cuts fees by about 17%. But its coins wouldn't work with shielded-pools or other products, moving between the two would be public, and a bug in the exchange could reach everyone who holds the coins. This can't be changed after launch without a new contract.
3. **No admin privileges.** This isn't up for compromise.
4. **No protocol fee.** Trading fees go to whoever supplies the pool, and a protocol fee can't be added to this contract later.
5. **Trades fill one at a time in landing order,** not at one price for a batch, and a trader sends one transaction.
6. **Anyone can settle, and every entry tips its settler.** The app still runs a settler. Because anyone can create a pool, that settler should serve only listed tokens and pools with a sensible minimum order size, or strangers could run up its fees.
7. **An order that misses its price is refunded, unless its trader chose to wait.**
8. **One circuit places one to three orders.** A trade can then be split over several pools in one transaction, with one coin and two proofs, its own and the wrapper's. Each order still settles in its own pool, so a split trade costs its settlers more. The README's Costs gives what placing and settling cost, and the bytes written each placement declares. Three is as many as fit: a node refuses a transaction whose checks take longer than 2µs for each of its bytes, and each order adds 4 to 5ms of checks for under 500 bytes, which left three orders about 11ms to spare. And each leg can write about 2,650 bytes when it lands on a queue of an unlucky shape, so a placement of more orders declares more bytes written.
