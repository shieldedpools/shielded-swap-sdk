// Proving, balancing and submitting a transaction through a connected wallet, and waiting for it
// to land. Each failure says whether the transaction might have been sent.
import * as L from "@midnightntwrk/ledger-v9";

import { fromHex, toHex } from "./hex.ts";
import { type IndexedTransaction, transactionsById } from "./indexer.ts";
import type { Providers } from "./connector.ts";

/** Where a transaction has got to. `submitted` means the wallet said it sent it. */
export type Step = "proving" | "balancing" | "submitting" | "submitted";

/**
 * `failed`: it's known not to have happened, so trying again can't spend twice. `unknown`: it was
 * handed over to be sent and nothing says what became of it, so check before trying again.
 */
export type Outcome = "failed" | "unknown";

export interface CallOptions {
  /** Called at each step, with the transaction's id once it's submitted. Errors are ignored. */
  onStep?: (step: Step, txId?: string) => void;
  /**
   * Stops the call before the wallet is asked to balance or submit. A transaction that's already
   * been handed over can't be called back, so aborting after that changes nothing.
   */
  signal?: AbortSignal;
  /** How long to wait for the transaction to land once it's submitted. Five minutes by default. */
  timeoutMs?: number;
}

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

/** Refuses before anything reaches the network, so a mistake costs nothing. */
export const refuse = (message: string): never => {
  throw new SwapError(message, "failed");
};

// The connector API says to check `type`, because `instanceof` can't work across a wallet's bundle.
const connectorCode = (error: unknown): string | undefined => {
  const candidate = error as { type?: unknown; code?: unknown } | null | undefined;
  return candidate?.type === "DAppConnectorAPIError" && typeof candidate.code === "string"
    ? candidate.code
    : undefined;
};
// What a wallet says when it declined to send, as opposed to losing track of the request.
const REFUSALS = new Set(["Rejected", "PermissionRejected", "InvalidRequest"]);
const firstLine = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).split("\n", 1)[0] ?? "";

const LANDING_TIMEOUT_MS = 5 * 60 * 1000;
const POLL_MS = 2_000;

/** A transaction that landed. */
export interface Landed {
  txId: string;
  tx: IndexedTransaction;
}

/**
 * Proves `tx`, has the wallet balance it and pay its fee, submits it and waits for it to land.
 * `beforeSending` runs once the transaction is built, before it's proved or the wallet sees it, and
 * `proved` once it's proved, before the wallet sees it; if either throws, nothing is sent.
 */
export async function send(
  providers: Providers,
  prover: () => Promise<L.ProvingProvider>,
  build: () => Promise<L.UnprovenTransaction>,
  options: CallOptions = {},
  beforeSending?: () => Promise<void>,
  proved?: () => Promise<void>,
): Promise<Landed> {
  const report = (step: Step, txId?: string) => {
    try {
      options.onStep?.(step, txId);
    } catch {
      // A caller's callback can't change what happens to the transaction.
    }
  };
  const stopIfAborted = (before: string) => {
    if (options.signal?.aborted)
      throw new SwapError(`Stopped before ${before}`, "failed", { cause: options.signal.reason });
  };
  let txId: string;
  try {
    stopIfAborted("it started");
    const unproven = await build();
    if (beforeSending !== undefined) await beforeSending();
    stopIfAborted("the transaction was proved");
    report("proving");
    const proven = await unproven.prove(await prover(), L.CostModel.initialCostModel());
    if (proved !== undefined) await proved();
    stopIfAborted("the wallet was asked to balance the transaction");
    report("balancing");
    const balanced = await providers.connected.balanceUnsealedTransaction(
      toHex(proven.serialize()),
    );
    const sealed = L.Transaction.deserialize("signature", "proof", "binding", fromHex(balanced.tx));
    const id = sealed.identifiers()[0];
    if (id === undefined) throw new Error("The wallet returned a transaction with no identifier");
    txId = id;
    stopIfAborted("the transaction was handed to the wallet to send");
    report("submitting");
    try {
      await providers.connected.submitTransaction(balanced.tx);
    } catch (error) {
      const code = connectorCode(error);
      if (code !== undefined && REFUSALS.has(code)) {
        throw new SwapError(
          `The wallet refused to send the transaction: ${firstLine(error)}`,
          "failed",
          { cause: error },
        );
      }
      throw new SwapError(
        `It isn't known whether the transaction went through: ${firstLine(error)}`,
        "unknown",
        {
          cause: error,
        },
      );
    }
  } catch (error) {
    if (error instanceof SwapError) throw error;
    throw new SwapError(
      `The transaction failed before it was sent: ${firstLine(error)}`,
      "failed",
      { cause: error },
    );
  }
  report("submitted", txId);
  return { txId, tx: await landing(providers, txId, options) };
}

/** Waits for a submitted transaction to land, and fails unless all of it applied. */
export async function landing(
  providers: Providers,
  txId: string,
  options: CallOptions = {},
): Promise<IndexedTransaction> {
  const deadline = Date.now() + (options.timeoutMs ?? LANDING_TIMEOUT_MS);
  while (Date.now() < deadline) {
    const found = (await transactionsById(providers.indexer, [txId]).catch(() => undefined))?.get(
      txId,
    );
    if (found !== undefined) {
      if (found.status === "SUCCESS") return found;
      if (found.status === "FAILURE") {
        throw new SwapError(`The network rejected transaction ${txId}`, "failed");
      }
      throw new SwapError(
        `The network applied only part of transaction ${txId}, so check before trying again`,
        "unknown",
      );
    }
    if (options.signal?.aborted) break;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  throw new SwapError(`Transaction ${txId} was sent, but hasn't landed yet`, "unknown");
}
