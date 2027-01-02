// The SDK for apps. A connected wallet owns keys, proving, balancing and submission, so nothing
// here may need Node, a seed or a filesystem.
export { parseShieldedAddress } from "./address.ts";
export {
  connectorProviders,
  type Exchange,
  openExchange,
  type OpenOptions,
  type Providers,
} from "./connector.ts";
export { LOCKED_SHARES, MAX_ORDERS, MAX_U64 } from "./contract.ts";
export { fetchZkFiles, type ZkFiles } from "./keys.ts";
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
  collect,
  type CollectOptions,
  followOrder,
  type LiveEntry,
  type OrderStep,
  type OrderProgress,
  type Payout,
  type State,
  ticketStatus,
  type TicketStatus,
  Tracker,
} from "./payouts.ts";
export { listPools, type PoolInfo, readPool, refreshPools } from "./pools.ts";
export {
  bestRoute,
  type Route,
  type RouteLeg,
  type RouteOptions,
  type RoutePool,
} from "./route.ts";
export { parseTicket, type Ticket, type TicketKind } from "./tickets.ts";
export {
  type CallOptions,
  type Outcome,
  type Step,
  SwapError,
  type SwapErrorCode,
} from "./transaction.ts";
export {
  addLiquidity,
  cancelOrder,
  createPool,
  type EntryOptions,
  type NewDeposit,
  type NewOrder,
  type NewPool,
  type OrderOptions,
  placeOrders,
  removeLiquidity,
  requeue,
  type TicketOptions,
  type WithdrawalOptions,
} from "./writes.ts";
// The connector API this SDK is built against.
export type { ConnectedAPI, InitialAPI } from "@midnightntwrk/dapp-connector-api";
