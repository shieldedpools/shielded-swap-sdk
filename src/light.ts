// What a page needs to show the exchange and to quote on it, with no WebAssembly: the quotes and
// routes, the exchange's numbers, SwapError, and the history's figures, markets and client, which a
// history service serves as plain JSON. Nothing here reads the chain or sends: pools come from
// `@shieldedpools/swap-sdk/read`, and writes from the SDK's root. Each is the same object as the
// SDK's root and `/history` give, so `instanceof SwapError` holds whichever it came from.
//
// FeedSource is here too: it reads the chain only when it falls back to it, and loads what that
// needs then.
export { parseShieldedAddress } from "./address.ts";
export { LOCKED_SHARES, MAX_ORDERS, MAX_U64 } from "./constants.ts";
export { fromHex, toHex } from "./hex.ts";
export {
  type DepositQuote,
  isqrt,
  limitOrder,
  liquidityOf,
  liquidityTips,
  type OrderEntry,
  placed,
  type Price,
  quoteDeposit,
  quoteSwap,
  quoteWithdrawal,
  RANGE_UNIT,
  rangeBetween,
  type Reserves,
  shareValue,
  settleEntry,
  spotPrice,
  type SwapQuote,
  type Terms,
  type Turn,
  withdrawalTips,
} from "./math.ts";
export {
  bestRoute,
  type Route,
  type RouteLeg,
  type RouteOptions,
  type RoutePool,
} from "./route.ts";
export { type Outcome, SwapError, type SwapErrorCode } from "./swapError.ts";
// Types only, of what the rest of the SDK reads and sends: none of their code is loaded.
export type { PoolInfo } from "./poolInfo.ts";
export type { ExchangeReader } from "./read.ts";
export type { Exchange, OpenOptions, Providers } from "./connector.ts";
export type { ZkFiles } from "./keys.ts";
export type {
  CollectOptions,
  LiveEntry,
  OrderProgress,
  OrderStep,
  Payout,
  State,
  TicketStatus,
  Tracker,
} from "./payouts.ts";
export type { Ticket, TicketKind } from "./tickets.ts";
export type { CallOptions, Step } from "./transaction.ts";
export type {
  EntryOptions,
  NewDeposit,
  NewOrder,
  NewPool,
  OrderOptions,
  TicketOptions,
  WithdrawalOptions,
} from "./writes.ts";
export type { ConnectedAPI, InitialAPI } from "@midnightntwrk/dapp-connector-api";

// The history's figures and markets.
export {
  DAY,
  HOUR,
  type Lifetime,
  pairKey,
  pairTotals,
  type PoolStatsResult,
  type PoolYield,
  PRICE_POINTS,
  type PricePoint,
  type Settlement,
  type Trade,
  TRADE_CAP,
  type TradeHistory,
  TVL_BUCKET,
  TVL_POINTS,
  type TvlPoint,
  type Valuation,
  WEEK,
} from "./history/figures.ts";
export type { PoolStats } from "./history/poolStats.ts";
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
} from "./history/market.ts";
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
} from "./history/historyClient.ts";
export { FeedSource, type FeedState, GRACE_MS, type SourceOptions } from "./history/feedSource.ts";
export { type Pair, pairFor, type ValuationConfig, valuationOf } from "./history/valuation.ts";
export { pairPrice, type PricedPool } from "./history/pairPrice.ts";
