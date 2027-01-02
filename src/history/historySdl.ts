// The history service's schema, which the service answers by and a query explorer can document.
export const SDL = /* GraphQL */ `
  """
  A number of base units, exactly, as a decimal string.
  """
  scalar Amount
  """
  A number, or "Infinity", "-Infinity" or "NaN" as a string, which JSON can't hold.
  """
  scalar Real

  type Query {
    """
    Whether the service has read the history, and what its answers are as of.
    """
    status: Status!
    """
    Each pool's figures, or those of the pools named: every one is known once the service is
    ready, and none before.
    """
    pools(ids: [String!]): [PoolFigures!]
    """
    Every pair of tokens with a pool, each with the price points its change over a day at \`at\`
    is worked out from. Null before the service is ready.
    """
    pairs: [PairPrices!]
    """
    A pair's market: every pool of the pair's trades over the week, and the candles of the pair's
    price, combined from all its pools, with all their volume, in the pair's order, \`second\` per
    \`first\`. Null if no pool of the pair is known.
    """
    market(
      first: String!
      second: String!
      """
      1m, 5m, 15m, 1h, 4h or 1D.
      """
      interval: String!
      """
      The first token's and the second's decimal places, as the chart draws prices.
      """
      decimalsA: Int!
      decimalsB: Int!
      """
      Which of the pair's tokens is the volume's: a, the first, or b.
      """
      quoteSide: String!
    ): Market
    """
    A set of pools' lifetime figures, the last day's fees and value locked over time.
    """
    pair(pools: [String!]!): PairHistory
    """
    What the settlements in each block of \`heights\` paid out for the orders they filled, in the
    order asked, at most 50 heights. Null before the service is ready.
    """
    settlements(heights: [Int!]!): [Settlement!]
  }

  type Status {
    ready: Boolean!
    """
    Why the last read of the chain failed, if it did.
    """
    error: String
    exchange: String!
    """
    How amounts are valued: a page valuing them otherwise can't use these answers.
    """
    valuation: Valuation!
    """
    The last block read that called the exchange, and its time in milliseconds.
    """
    height: Int!
    time: Float!
    """
    When this answer was worked out, in milliseconds by the service's clock: its figures' now.
    """
    at: Float!
    """
    How long before \`at\` the service had read every call on the exchange, if it has.
    """
    age: Float
    """
    The network fee of the latest order placed, in specks.
    """
    orderFee: Amount
  }

  type Valuation {
    """
    The raw type of the token values are given in.
    """
    quote: String!
    """
    The other tokens valued, by raw type, each at its pair's price with the quote token, combined
    from all the pair's pools.
    """
    tokens: [String!]!
  }

  type PoolFigures {
    pool: String!
    """
    The pool's tokens, by raw type in lower-case hex, in its own order: its prices are \`tokenB\`
    per \`tokenA\`.
    """
    tokenA: String!
    tokenB: String!
    tvl: Amount
    volume: Volume
    yield: Yield!
  }

  type PairPrices {
    """
    The pair's tokens by raw type, the lower first: its prices are \`second\` per \`first\`.
    """
    first: String!
    second: String!
    """
    Of the pair's price points, combined from all its pools, those its change over a day at
    \`at\` is worked out from.
    """
    dayPrices: [PricePoint!]!
  }

  type Volume {
    amount: Amount!
    complete: Boolean!
  }

  type Yield {
    """
    "too new" or "annual".
    """
    kind: String!
    history: Float
    rate: Real
    window: Float
    complete: Boolean
  }

  type PricePoint {
    t: Float!
    price: Price!
  }

  type Price {
    num: Amount!
    den: Amount!
  }

  type Market {
    """
    How many trades there are over the week.
    """
    count: Int!
    """
    How many blocks couldn't be replayed, whose trades are missing.
    """
    failed: Int!
    cutBefore: Float
    from: Float!
    """
    The pair's price's range over the last day. Null if it isn't known.
    """
    day: DayRange
    """
    The trades, newest first.
    """
    trades(offset: Int! = 0, limit: Int! = 10): [Trade!]!
    """
    The candles, or for a page that has them, from \`since\` on and those that price points or
    trades leaving the week can change. Null if the pair has no price.
    """
    candles(since: Float): Candles
  }

  type DayRange {
    high: Price!
    low: Price!
    """
    A day ago, or when the pair's price is known from if that's later.
    """
    from: Float!
  }

  type Trade {
    time: Float!
    height: Int!
    """
    The order's id, which a ticket for it has: 64 hex digits.
    """
    id: String!
    seq: Int!
    forward: Boolean!
    amountIn: Amount!
    amountOut: Amount!
    a: Amount!
    b: Amount!
    before: Price!
    after: Price!
  }

  type Candles {
    step: Float!
    first: Float!
    last: Float!
    open: Real!
    head: Float!
    from: Float
    """
    Only the candles that aren't flat: each opens at the close before it.
    """
    bars: [Bar!]!
  }

  type Bar {
    time: Float!
    high: Real!
    low: Real!
    close: Real!
    volume: Amount!
    trades: Int!
  }

  type PairHistory {
    """
    Null if a pool isn't known or a token can't be valued.
    """
    lifetime: Lifetime
    dayFees: Volume
    """
    Its value locked over time, or for a page that has it at \`revision\`, the points from
    \`since\` on.
    """
    tvl(since: Float, revision: String): Tvl!
  }

  type Lifetime {
    fees: Amount!
    volume: Amount!
    trades: Int!
    from: Float!
    sinceCreation: Boolean!
    complete: Boolean!
  }

  type Settlement {
    height: Int!
    """
    False if the block's settlements aren't known: it's before the first block read or after the
    last, or a pool's replay in it failed. Then \`bought\` is empty.
    """
    known: Boolean!
    """
    What each fill paid out, whole or in part, in the order they settled: the same token and
    amount twice is listed twice. A refund isn't here.
    """
    bought: [Bought!]!
  }

  type Bought {
    """
    The token's raw type, in lower-case hex.
    """
    token: String!
    amount: Amount!
  }

  type Tvl {
    revision: String!
    settled: Real!
    from: Float
    points: [TvlPoint!]!
  }

  type TvlPoint {
    t: Float!
    value: Amount!
  }
`;
