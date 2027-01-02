// Why a call didn't go through, apart from the calls themselves, so a page can tell one apart
// without loading the ledger.

/**
 * `failed`: it's known not to have happened, so trying again can't spend twice. `unknown`: it was
 * handed over to be sent and nothing says what became of it, so check before trying again.
 */
export type Outcome = "failed" | "unknown";

/**
 * What a failure was, when trying again can help. `entry changed`: the order's entry that a cancel
 * or a requeue named was settled, queued or refunded before the call landed, so the call didn't
 * happen. Ask again: the next names the entry as it stands then.
 */
export type SwapErrorCode = "entry changed";

/** Why a call didn't go through. */
export class SwapError extends Error {
  override readonly name = "SwapError";
  readonly outcome: Outcome;
  /** Set when the failure is one of those SwapErrorCode lists. */
  readonly code?: SwapErrorCode;

  constructor(
    message: string,
    outcome: Outcome,
    options?: ErrorOptions & { code?: SwapErrorCode },
  ) {
    super(message, options);
    this.outcome = outcome;
    if (options?.code !== undefined) this.code = options.code;
  }
}
