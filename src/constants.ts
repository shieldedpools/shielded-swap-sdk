// The exchange's fixed numbers, apart from the compiled contract, so the quotes and routes can be
// loaded without it.

/** Shares a pool's creation locks for good. */
export const LOCKED_SHARES = 1_000n;
/** The most of a token one coin, a reserve or a pool's shares can hold. */
export const MAX_U64 = (1n << 64n) - 1n;
/** The turn in the nonce of a resting order's refund, which isn't taken at any turn. */
export const RESTING_TURN = MAX_U64;
/** How many orders one settlement takes. */
export const SLOTS = 3;
/** How many orders one placeOrders call queues, in one pool or several. */
export const MAX_ORDERS = 3;
