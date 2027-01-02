// The exchange's history, worked out from the chain alone: the pools' figures, each pair's price,
// combined from all its pools, its trades and candles, and the wire format and client of a history
// service that serves them. Unlike the SDK's root, nothing here needs a wallet, so a page and a
// server can both use it.
export { checkShape, type Shape } from "./shape.ts";
export {
  type ChainBlock,
  DAY,
  HOUR,
  type Lifetime,
  pairKey,
  pairTotals,
  PoolStats,
  type PoolStatsResult,
  type PoolYield,
  PRICE_POINTS,
  type PricePoint,
  type Settlement,
  SNAPSHOT_VERSION,
  STATS_SHAPE,
  type Trade,
  TRADE_CAP,
  type TradeHistory,
  TVL_BUCKET,
  TVL_POINTS,
  type TvlPoint,
  type Valuation,
  WEEK,
} from "./poolStats.ts";
export { FEED_SHAPE, type FeedOptions, PoolFeed } from "./poolStatsFeed.ts";
export {
  type Candle,
  type Change,
  dayChange,
  dayRange,
  type DayRange,
  type Drawn,
  INTERVALS,
  type Interval,
  invert,
  type PairPool,
  pairCandles,
  pairHistory,
  priceNumber,
  type Shown,
  ticketId,
  TRADE_PAGE,
  type TradeRow,
  tradeRows,
  tradesBack,
} from "./market.ts";
export {
  candleHead,
  dayPrices,
  readSettlement,
  sliceCandles,
  sliceTvl,
  wireDayRange,
  wireLifetime,
  wirePair,
  type WirePair,
  wireSettlement,
  type WireSettlement,
  wireStats,
  wireTrade,
} from "./historyWire.ts";
export { SDL } from "./historySdl.ts";
export {
  askFigures,
  askSettlements,
  type DayFees,
  DayFeesWatch,
  type FiguresReader,
  HistoryClient,
  MARKET_QUERY,
  type MarketSpec,
  type MarketView,
  MarketWatch,
  type PairView,
  PairWatch,
  sameDayFees,
  ServedFigures,
  SETTLEMENT_HEIGHTS,
  SETTLEMENTS_QUERY,
  STALE_MS,
  unusable,
  type Unusable,
  whyUnusable,
} from "./historyClient.ts";
export { FeedSource, type FeedState, GRACE_MS, type SourceOptions } from "./feedSource.ts";
export { type Pair, pairFor, type ValuationConfig, valuationOf } from "./valuation.ts";
export { pairPrice, type PricedPool } from "./pairPrice.ts";
// What a service of the history needs of the rest of the SDK.
export { fromHex, toHex } from "../hex.ts";
export { type Indexer, query } from "../indexer.ts";
export { rangeBetween, settleOrder, spotPrice, type Terms } from "../math.ts";
