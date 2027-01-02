# Shielded Swap SDK

A browser SDK for [Shielded Swap](https://github.com/shieldedpools/shielded-swap-contract), the
shielded exchange: two-token pools with a price range and a fee, where orders, deposits and
withdrawals join one queue per pool and anyone settles them in turn, paid a tip by each entry it
settles. An order that waits can fill in part, over as many turns in as many pools as it takes. A
connected wallet owns keys, proving, balancing and submission; this SDK builds the calls, hands them
to the wallet, and finds and collects what each entry is paid.

**Neither it nor the exchange has had a security review.** Don't use it with real funds.

This version is for ledger 9, which Preview, Preprod and Mainnet run.

## Setting up

```ts
import { connectorProviders, fetchZkFiles } from "@shieldedpools/swap-sdk";

const zk = fetchZkFiles({
  exchange: new URL("/zk/exchange/", location.href).href,
  wrapper: new URL("/zk/wrapper/", location.href).href,
});
const providers = await connectorProviders(connected, zk);
```

`connected` is the wallet's connector API, version 4.1. Serve the `keys` and `zkir` directories of
`@shieldedpools/swap-sdk/artifacts/` (the exchange) and `@shieldedpools/contracts/artifacts/`
(the wrapper it calls) at those URLs. Every verifier key served is checked against the one on
chain, and the exchange's circuits against this release's, so a wrong server or a mistyped
contract address fails before anything is sent. Both contracts must be immutable.

Your build needs WebAssembly (with Vite, `vite-plugin-wasm` and a `build.target` of `esnext`). The
SDK uses `fetch`, `WebSocket` and `crypto`, and nothing from Node.

A write pays in with an exact-value coin to the contract, and the wallet covers it from whatever
coins it holds, keeping the change, so users never split or merge coins first, and the SDK has
no step for it.

Amounts are `bigint`s in base units. Tokens are raw unshielded token types, 64 hex characters; a
pool's `colours` are what the wallet shows for its wrapped tokens and its shares.

## Loading less

The SDK's root needs the ledger's WebAssembly, 4.7 MB as served, which a page only needs to send.
Two more entries let a page show and quote everything before it has it:

- `@shieldedpools/swap-sdk/light` has no WebAssembly at all: the quotes and `bestRoute`, `isqrt`,
  `liquidityOf`, `rangeBetween`, `spotPrice`, `RANGE_UNIT`, `MAX_U64`, `LOCKED_SHARES`,
  `MAX_ORDERS`, `SwapError`, and all of the history's figures, markets and client (see
  [History](#history)), with the types of everything else, such as `PoolInfo`, `Ticket` and
  `Route`. `FeedSource` is in it too: it loads what reading the chain needs only if it falls back
  to reading the chain. `ServedFigures`' `pairPools(first, second)` names a pair's pools from the
  history service's figures alone, so a page can total their volume and liquidity before it has
  read the pools.
- `@shieldedpools/swap-sdk/read` needs only the contract's runtime, 0.4 MB as served, never the
  ledger: `openReader(providers, exchange, { wrapper })` makes every check `openExchange` makes,
  this release's exchange by its verifier keys, and it and its wrapper immutable, and gives the
  pools as `listPools` does, from the same read of the exchange's state. `readPools(providers,
  reader)` reads them again in one request, as `refreshPools` does. A reader can't send: every
  write takes the exchange's address and opens it itself.

`wrapper`, which `openExchange` takes too, is a hint: that state is asked for beside the
exchange's, but the wrapper checked and used is always the one the exchange's own state names, and
a hint that isn't it is ignored. Each entry's objects are the root's and `/history`'s, so
`instanceof SwapError` holds whichever it came from. A unit test walks each entry's imports,
into the packages they use, and fails if `/light` reaches any WebAssembly or `/read` the ledger.

```ts
import { bestRoute } from "@shieldedpools/swap-sdk/light";

const { openReader, readPools } = await import("@shieldedpools/swap-sdk/read");
const { exchange, pools } = await openReader({ indexer }, address);
const route = bestRoute(pools, tokenIn, tokenOut, amountIn, { slippageBps: 50n });
const { placeOrders } = await import("@shieldedpools/swap-sdk"); // once the user sends
```

## Pools and quotes

```ts
import { listPools, readPool, quoteSwap } from "@shieldedpools/swap-sdk";

const [pool] = await listPools(providers, exchange);
// pool.terms, pool.reserves {a, b, shares}, pool.price {num, den} (tokenB per tokenA),
// pool.queueLength, pool.colours {a, b, shares}
```

`listPools` checks the exchange every time, which takes three requests. To poll, check it once with
`openExchange`, then call `refreshPools(providers, opened)`, which takes one.

Every entry tips whoever settles it, on top of what it pays in, in the token it pays. A pool's
terms set the least tip of each token, `leastTipA` and `leastTipB` (0 by default): an order must
tip at least the least for the token it sells, a deposit at least one side's, and a withdrawal
both sides', which are paid out of what it withdraws. An order's first turn tips the pool's least,
or all of its tip if that's less; the rest goes in shares as it fills, and what's still unpaid when
it's cancelled comes back with the refund. A deposit's tips are paid whether it mints or not.

Quotes are pure and exact: they round as the contract does, and unit tests hold them to the
compiled contract on random pools.

- `quoteSwap(terms, reserves, forward, amountIn, slippageBps, tip?)`: `amountOut`, `leastOut` for
  the tolerance, `fee`, `priceImpactBps`, `price`, `tip` (the pool's `leastTip` unless one is
  given), `cost` (`amountIn + tip`), and `fills` with a `reason` when it wouldn't, such as
  `"tip too small"`. `forward` sells tokenA for tokenB.
- `limitOrder(terms, reserves, forward, amountIn, { num, den }, tip?)`: the `leastOut` for a limit
  price, rounded so the order never sells below it, whether it would fill whole now (`fillsNow`),
  how much of it would fill now if it waits (`partNow`), and its `tip`, `leastTip` and `cost`.
- `quoteDeposit(terms, reserves, "a" | "b", amount, slippageBps, { tipA, tipB })`: the matching
  amount of the other token, `shares`, `leastShares`, what's refunded, `tipA` and `tipB`, and
  `mints`. A deposit has to meet `leastA` or `leastB` on at least one side, or `reason` is
  `"too small"`. Given no tips, it tips one side's least, the side worth less at the pool's price
  (`liquidityTips`); given one side's, the other is 0.
- `quoteWithdrawal(terms, reserves, shares, owns?, { tipA, tipB })` and
  `shareValue(reserves, shares)`: each token's part, `outA` and `outB`, and what the user is paid
  of it, `toA` and `toB`, net of the tips, which default to both sides' least (`withdrawalTips`)
  and each come out of their side as far as it goes. Given the shares the user owns, `strands` is
  true when the rest would be under `leastShares`, which can't be withdrawn alone: offer to
  withdraw all of them instead.
- `settleEntry(terms, reserves, entry)`: the one way an order's entry settles at its turn: the
  `part` that fills, its `amountOut`, the `tipShare`, what it tips and what rests.
- `rangeBetween(low, high)` and `liquidityOf` for making a pool.
- `bestRoute(pools, tokenIn, tokenOut, amountIn, { slippageBps, maxOrders, minGainBps })`: how to
  split a trade over the pools of its pair for the most out, as up to `MAX_ORDERS` (3) orders to
  place together. Pools may hold the pair either way round, and `listPools`'s will do. Each leg
  is quoted exactly with `quoteSwap`, tipping its pool's least, and the route's `amountOut`,
  `leastOut`, `fee`, `priceImpactBps` and `tip` sum or weigh its legs'; `cost` is `amountIn` and
  the tips. Routes are weighed by what they pay for what they cost, so each extra order has to
  bring more than its tip, and an order is added only if that's at least `minGainBps` (5) better
  than the best route with one fewer. It leaves out pools a leg would empty or overfill, and legs
  under a pool's least order. When nothing can take the trade, `fills` is false with a `reason`
  (`"no pool"` if no pool trades the pair, and with `least` when `"too small"`), and the legs are
  the best single pool's, if any. Every pool is quoted alone, but only the 8 likeliest to help are
  combined (picked by what each would pay for a third, a half and all of the trade, its marginal
  price, and a rough split over all of them), so a pair with hundreds of pools, which anyone can
  create, costs little more: about 1.5 ms for 300 pools.

## Tickets

An order, a deposit and a withdrawal are each paid later, by whoever settles the queue, to a key
made for that entry alone. Its ticket holds that key's seed, an order's cancel secret, and the
entry. **A ticket is secret, and it is the only copy.** Whoever has it can take the payout, and
whoever loses it loses the payout. So every such call takes a `saveTicket` callback, or for
orders a `saveTickets` one with a ticket for each, awaited before anything is proved or sent; if
it throws, nothing is sent. Store tickets encrypted, and
offer the user a backup.

A ticket is plain JSON. `parseTicket` checks one read back from storage, and rebuilds the entry
from its seed and secret, so a changed ticket is refused. Tickets are version 3: an order's entry
names the tokens it `sells` and `buys` (hex raw types), not a direction, so it isn't tied to one
pool, and its `tip`; a deposit's and a withdrawal's name `tipA` and `tipB`. Tickets of versions 1
and 2, from earlier exchanges, are refused. `ticket.pool` is the pool it was placed in, and
`ticket.id` its entry's id as placed. A ticket is all that's needed to find every coin it was
paid, after any number of turns, from the exchange's published transactions alone.

## Screens

Swap, split over the pools that pay most:

```ts
const route = bestRoute(pools, tokenIn, tokenOut, 1_000_000n, { slippageBps: 50n });
if (!route.fills) show(route.reason);
const { tickets } = await placeOrders(
  providers, exchange,
  route.legs.map((l) => ({
    pool: l.pool, forward: l.forward, amountIn: l.amountIn, leastOut: l.quote.leastOut, waits: false,
  })),
  { saveTickets: (ts) => store.putAll(ts), onStep: (step) => show(step) },
);
```

`placeOrders` places one to three orders in one transaction, paid with one coin of their total,
tips included, so they must all sell the same token. Each tips its pool's least tip for that
token unless it gives a `tip`; one under the least is refused before anything is sent. They're
queued together or not at all; from there each is an ordinary order in its own pool's queue,
filled, refunded or left resting whatever becomes of the others, with its own ticket, in the
order given. They can be collected together.

Limit order, which fills what part it can at its price and rests the rest, and can be cancelled:

```ts
const limit = limitOrder(pool.terms, pool.reserves, true, 1_000_000n, { num: 5n, den: 1n });
const { tickets: [ticket] } = await placeOrders(providers, exchange,
  [{ pool: pool.id, forward: true, amountIn: 1_000_000n, leastOut: limit.leastOut, waits: true }],
  { saveTickets });
await cancelOrder(providers, ticket); // refunded to collect, or marked if still queued
await requeue(providers, ticket, other.id); // what rests, into any pool of its tokens
```

An order that waits and can't fill whole at its turn fills the largest part the pool pays its
price for, if the pool lets it split (at least the pool's least, and at least that left, each
worth a unit at its price), pays a coin for that part, and rests the rest. It can fill in part
again at each later turn, in any pool, until it's filled or cancelled; each turn that fills some
of it pays another coin to the same ticket.

`NewOrder` names a pool and a `forward` direction in its terms; the order itself names the tokens
it sells and buys, so once it rests it belongs to no pool: the exchange's resting orders are one
set. `requeue(providers, ticket, pool)` queues a resting order in any pool trading its two tokens
whose least order it meets, either way round; it's refused before sending if the pool doesn't
exist or trade them, the order is under its least, is cancelled, or is queued there already. A
settler does this for resting orders when another pool would fill them. An order stands as an
entry, what's left of it and of its tip, and the contract names entries by hash, so `requeue` and
`cancelOrder` find the order's entry now from the ticket and what's been published
(`followOrder` does it for any order and settlements). `cancelOrder` returns `{ txId, pool,
refunds }`: for a resting entry, it names a pool where it isn't queued, and refunds what's left of
it and of its tip in one coin at once; for a queued one, its queue's, and marks the order
cancelled, so what rests after its turn can be refunded by anyone, by calling it again or by a
settler. A cancel is for good: no entry of the order can queue again. If the entry moves on, such
as a turn or someone else's refund, while the call is being proved or sent, it fails with
`code` `"entry changed"`, having done nothing, and can be tried again.

Liquidity:

```ts
const d = quoteDeposit(pool.terms, pool.reserves, "a", 1_000_000n, 50n);
await addLiquidity(providers, exchange, pool.id,
  { amountA: d.amountA, amountB: d.amountB, leastShares: d.leastShares }, { saveTicket });
const w = quoteWithdrawal(pool.terms, pool.reserves, 500_000n, owned);
await removeLiquidity(providers, exchange, pool.id, w.strands ? owned : 500_000n, { saveTicket });
await createPool(providers, exchange, {
  tokenA, tokenB, ...rangeBetween({ num: 1n, den: 4n }, { num: 4n, den: 1n }),
  feeBps: 30n, leastShares: 1_000n, amountA, amountB,
}); // its shares, at least 1,000 + leastShares less the 1,000 locked, go straight to the wallet
```

My orders:

```ts
const tracker = new Tracker(providers, exchange); // keep it, and poll
const statuses = await tracker.status(tickets);
// each: state, pool, place (entries ahead, when queued), cancelled, coins, ready, and for an
// order, entries (queued or resting now) and progress {sold, received, left, refunded, tipped,
// tipLeft, turns}
const ready = statuses.filter((s) => s.ready.length > 0).map((s) => s.ticket);
if (ready.length > 0) await collect(providers, exchange, ready, { tracker });
```

A state is `queued`, `waiting` (a limit order resting, perhaps filled in part), `filled`,
`refunded`, `cancelled`,
`deposited`, `withdrawn`, `collected` (every coin moved to the wallet), or `not found` (not landed
yet, or never sent). `pool` is where an order is queued now, rested last, or was settled, which
may not be `ticket.pool`. `ready` lists the coins not yet collected. Anyone can place an
identical copy of an order; a copy's payouts go to the same key, and are counted too. `collect` moves them into the
connected wallet in one transaction, whose fee the wallet pays; the wallet then shows them as any
other coin. A tracker reads only what's new on each poll, and one poll serves any number of
tickets: see [Reading the indexer](#reading-the-indexer).

## Errors

Every write takes `{ onStep, signal, timeoutMs }`. `onStep` hears `proving`, `balancing`,
`submitting` and `submitted`; a write resolves once the transaction has landed. Aborting `signal`
stops it before the wallet is asked to balance or send. Every failure is a `SwapError` whose
`outcome` is `failed` when nothing happened, so trying again is safe, or `unknown` when it was
handed over and nothing says what became of it, or only part of it applied: check statuses and
balances before trying again.

Arguments are checked before anything is sent: amounts from 1 to 2^64 − 1, a pool's least order,
least shares and least tips, both sides of a deposit above 0 and one at its pool's least, a new
pool's creator getting at least `leastShares`, a withdrawal that would round to nothing, the
wallet holding the shares it hands in, a ticket for another network or exchange, and for orders
placed together, one to three of them, in pools that exist, selling one token, and no more than
2^64 − 1 in all, tips included.

## Settling

`@shieldedpools/swap-sdk/settle` has what a settler needs:

```ts
import { Book, settleNext } from "@shieldedpools/swap-sdk/settle";

const book = new Book(exchange); // rebuilt from the chain on start
for (;;) {
  const { plan } = await settleNext(providers, book, poolId);
  if (plan.kind === "idle") await sleep(5_000);
}
```

`settleNext` reads what's landed into the book, works out the one settlement the queue allows
(up to three orders, fewer if one call would pay more than 2^64 − 1 of a token, tips included; a
deposit or a withdrawal alone), and sends it, paid by the connected wallet. Each order's `part`,
`amountOut` and `tipShare` are worked out exactly as the contract checks them (`settleEntry`). Its
tips go to the connected wallet's unshielded address, or to `tipsTo` (bech32m or 64 hex) in the
options, in the same transaction, and each plan says what it tips in `tips` `{a, b}` before it's
proved. A settler that runs for long should name a `tipsTo` that isn't the wallet paying its fees:
each tip in NIGHT starts a small DUST coin there, and a wallet that pays with its smallest coins
first ends up with transactions too large for a block. The book follows each order through every
turn by what the settlements published, and believes a published rest only if its hash is the one
stored. `follow`, `poolQueue` and
`planNext` are the separate steps, and `sendPlan` sends a plan. The orders of one `placeOrders`
call are each in their own pool's queue, so a trade split over several pools settles once in each.
The book holds nothing secret: a restart reads the exchange's transactions again from the start.

Resting orders are the exchange's, not a pool's. `exchangeQueues(providers, exchange)` reads every
pool's queue with the resting and cancelled sets, and `planResting(queues, book, { pools, skip,
busy })` plans for them, oldest first: a cancelled one is refunded, and any other is requeued in
the pool that would pay it most after what's queued there already, counting the orders it has just
requeued, if that fills any of it. Pools with more than `busy` (30) entries waiting are used
only if no other fills it. `heldAfter(queue, book)` is a pool's reserves once its queue is
settled.

## History

`@shieldedpools/swap-sdk/history` works out the exchange's history from the chain alone: each
pool's value locked, its volume over the last day, the yield its fees paid over the last week, and
its lifetime figures, and each pair's price, trades over the week and candles. Amounts are valued
in one quote token, each other token at its pair's price with the quote token.

A pair has one price, combined from all its pools: `pairPrice(pools, first, second)` takes pools as
`listPools` gives them, picks the pair's, and gives the second token per the first in base units, or
undefined if none holds anything. It's the price at which the pools would all agree if they traded
only among themselves, fees left out, with what they hold of the pair's first token between them
unchanged. As anyone can create a pool, at any price and over any range, a pool counts only as far
as trading with it could move the others. One charging more than 5% is left out, unless they all do,
as nobody would trade it back into line. Where the others have sold out of one token, past the end
of their ranges, a pool beyond them can set the price with little in it until someone trades with
it, so use this price to show and to value amounts at, never to settle or lend against. Pools that
disagree give slightly different prices depending on which token's total is kept, so it's always the
token whose raw type is lower in hex, and the other order is exactly its inverse. It lies between
the pools' own prices; with one pool, or pools that agree, it's exactly theirs; and where a gap in
the pools' liquidity leaves a range of prices that would do, it's that range's geometric middle.
`PoolStats` keeps each pair's price after every block that moved it over the week,
`pairPrices(first, second)`, at most `PRICE_POINTS`, and the candles, the day's range and change are
drawn from those.

```ts
import { HistoryClient, PoolFeed, valuationOf } from "@shieldedpools/swap-sdk/history";

// `pairs` are the pairs the app lists: tokens paired with `quote` are valued at the pair's price.
const valuation = valuationOf({ tokens, pairs, quote });
const feed = new PoolFeed({ indexer, exchange, valuation });
await feed.read(); // the first read replays every block that called the exchange
const stats = feed.stats.stats(poolId, Date.now());
// stats.tvl, stats.volume {amount, complete}, stats.yield
```

`PoolFeed` follows the exchange through an indexer into a `PoolStats`, taking in only what's new on
each `read`. A first read replays the whole history, so it grows with the chain. A history service
reads it once and serves the answers over GraphQL: `SDL` is its schema, the wire format is
`historyWire.ts`, and `HistoryClient`, with `MarketWatch` and `PairWatch`, asks one for what a page
shows. `FeedSource` chooses between the two at each read: a service while its answers can be used,
and otherwise the chain, read on from where it left off. As reading the chain from the start is
slow and costly, a service that can't be used is waited for first, for `graceMs` (`GRACE_MS`, two
minutes, unless given) from the first read it couldn't be, its last figures given meanwhile as
`failing`. It isn't waited for if waiting won't help, as for a service of another exchange or one
that values amounts otherwise, nor once the page has read the chain itself. `askSettlements` asks a
service what each block's settlements paid out for the orders they filled, from `settlements` in
`PoolStats`, kept for the whole history read, so that a payout can be told from a refund.

## Reading the indexer

The tracker, the book and `PoolFeed` read the exchange's calls one way, which works with an indexer
that, as Blockfrost's does, serves the `contractActions` subscription only from the chain's start.
Each read first asks for the exchange's latest call; if it's older than what's been read, that one
request is all. A gap of up to 100 blocks is read block by block, 10 blocks to a query, and then
the transactions it needs by hash, a few to a query. A longer one, such as after a day offline, is
read through the subscription from the chain's start, which sends only each call's transaction and
block, the calls before the gap skipped, and the transactions are then fetched by hash; a first
read from the start takes each call whole from it instead. A read stops before a block the indexer
doesn't serve yet, and the next goes on from there. If a call the indexer said is there can't be
found, the read fails with an `IndexerError`, and the next tries again. A feed told to read less
than the whole history works out the state it starts from from the exchange's last call before
then, not by asking for the state as of a height.

Following polls over HTTP. A subscription is opened only to catch up on a long gap or to ask which
coins were spent, and closed once it's read. A request the indexer refuses as one too many (429)
is tried again after the Retry-After it gives, a minute at most; a subscription it closes for
going over its limit (1008), or refuses, is opened again after a wait that doubles each time,
going on from the block after the last one it handed over, and a few failures in a row fail the
read. Aborting a read stops it at once, waiting or not. An indexer's address may carry its key, as
a query parameter or as the first label of its host; errors never contain the address.

## Known limits

- Collecting reads the indexer's collapsed tree updates, not every event, so it stays cheap on a
  long chain. Status reads the exchange's transactions from the oldest ticket's height on.
- Payout coins carry no ciphertext the user's wallet can read, so only the ticket finds them.
- Settlements of one pool land one after another; two settlers racing waste a fee. A requeued
  order can still miss if other trades move the pool's price before its turn; it rests again.
- Each call declares 1.5 times the time it took when proved, so it still fits if the exchange's
  maps grow before it lands. A node refuses a transaction that takes longer to check than its size
  allows (2µs a byte, 15ms at least), and a small one, such as a settlement where every order
  rests, goes over that. Such a transaction declares less, down to 1 times, and is likelier to
  fail if many pools are added just before it lands. Each declares the bytes it wrote when
  proved, or more, as what a write costs depends on the shape of the maps when it lands: at least
  8,192 for `createPool`, 4,096, 5,120 or 5,632 for `placeOrders` of one, two or three orders, and
  4,096 for the rest. The settlements and `requeue` also write the resting set every pool shares,
  which costs about 554 bytes more for each level it grows, so they declare 1,108 bytes over what
  they wrote, and still at least 4,096.

## Development

You need Node 24 or later, Docker, and the [Compact tools](https://github.com/midnightntwrk/compact) with compiler 0.38.0:

```sh
compact update 0.38.0 --no-set-default
```

The SDK ships the contract's build, from `@shieldedpools/swap` on npm. To use your own, set
`SWAP_CONTRACT_DIR` to a checkout of
[shielded-swap-contract](https://github.com/shieldedpools/shielded-swap-contract) you've built.

```sh
npm ci
npm run build       # copies the contract's build in, then compiles the SDK
npm run typecheck
npm test
```

The live test deploys everything to a local ledger 9 network and trades on it with real proofs. It
takes several minutes.

```sh
npm run network:up
npm run test:live
npm run network:down
```

`testkit` holds what it uses: a wallet for Node, a stand-in for a browser wallet's connector, and the
local deployment.

`@shieldedpools/swap-sdk/test/*` is the unit tests' support, such as `statsChain` and
`fakeIndexer`, for other repositories' tests to use from a checkout of this one. It isn't in the
published package. `fakeIndexer` answers the queries above, block by block and by hash, and with
`served.blockfrost` its subscription sends nothing when asked from a height, as Blockfrost's.

## License

Apache-2.0: see [`LICENSE`](LICENSE).
