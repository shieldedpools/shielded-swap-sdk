// Where the page's figures come from, read after read: the history service if the config names one
// and its answers can be used, and otherwise the exchange's history read from the indexer in the
// page, as it always could be. A page that had to read the chain itself keeps what it read, and
// goes back to the service once it can: if the service fails again, the page reads on from where
// it left off rather than from the start.
//
// Reading the chain from the start is slow and costs the indexer much, and a service that can't be
// used is most often one restarting or catching up for a moment. So the page waits for it a while,
// GRACE_MS unless told otherwise, showing the last figures it gave as failing, before it reads the
// chain itself. It doesn't wait for a service that waiting won't change, such as one of another
// exchange, nor once it has read the chain itself, as reading on from there is cheap.
//
// Reading the chain needs the contract's runtime, which is loaded only once the page falls back to
// it: a page the service serves never loads it.
import type { Indexer } from "../indexer.ts";
import {
  ANSWER_MS,
  askFigures,
  type FiguresReader,
  HistoryClient,
  latestCall,
  whyUnusable,
} from "./historyClient.ts";
import type { PoolStats, Valuation } from "./poolStats.ts";
import type { FeedOptions, PoolFeed } from "./poolStatsFeed.ts";

/** How long a service that can't be used is waited for before the page reads the chain itself. */
export const GRACE_MS = 120_000;

export interface FeedState {
  /** The pools' figures, once read. */
  stats: FiguresReader | undefined;
  /** The page's own PoolStats while it reads the chain itself: pages work the rest out of it. */
  chain: PoolStats | undefined;
  /** The history service while its answers are used: the pages ask it for the rest. */
  service: HistoryClient | undefined;
  /** The network fee of the latest order placed, in specks, once one has been read. */
  orderFee: bigint | undefined;
  /** What the figures are as of: when the last read finished, or when the service answered. */
  at: number;
  /**
   * Whether the last read failed, after an earlier one worked or not. While the service is waited
   * for, the figures are the last it gave, as of when it gave them, or none if it never answered.
   */
  failing: boolean;
}

export interface SourceOptions {
  exchange: string;
  valuation: Valuation;
  /** The history service's address, if the config names one. */
  history: string | undefined;
  /** The indexer to read the chain from, and to check the service against, if there is one. */
  indexer: Indexer | undefined;
  /**
   * How long, in milliseconds, the service may go on being unusable before the page reads the
   * chain itself in its place: GRACE_MS unless given. Counted from the first read it couldn't be
   * used at since it last could.
   */
  graceMs?: number;
  /** For tests, as PoolFeed takes it. */
  calls?: FeedOptions["calls"];
  /** For tests: how long the service has to answer. */
  answerMs?: number;
  /** For tests: the clock the grace period is counted by. */
  now?: () => number;
}

export class FeedSource {
  private readonly options: SourceOptions;
  private readonly exchange: string;
  private readonly service: HistoryClient | undefined;
  private feed: Promise<PoolFeed> | undefined;
  // Whether the feed has finished a read: from then on it reads on cheaply, so isn't put off.
  private readChain = false;
  // The last state the service gave, and since when it's been unusable, if it is.
  private served: FeedState | undefined;
  private unusableSince: number | undefined;
  // The height of the exchange's latest call on the page's indexer, as of the read before.
  private seen: number | undefined;
  /** Why the service's answers weren't used at the last read, if they weren't. */
  why: string | undefined;

  constructor(options: SourceOptions) {
    this.options = options;
    this.exchange = options.exchange.toLowerCase();
    this.service =
      options.history === undefined
        ? undefined
        : new HistoryClient(options.history, options.answerMs);
  }

  /**
   * Reads the figures once, from the service if it can be used, and otherwise from the chain; or
   * while the service is waited for, not at all, and resolves to the last figures it gave, failing.
   * Resolves to the new state, or undefined if neither could be read.
   */
  async read(signal?: AbortSignal): Promise<FeedState | undefined> {
    const served = await this.fromService(signal);
    if (served !== undefined && "state" in served) {
      this.served = served.state;
      this.unusableSince = undefined;
      return served.state;
    }
    const { indexer } = this.options;
    if (indexer === undefined) return undefined;
    if (served !== undefined && !served.lasting && !this.readChain) {
      const now = (this.options.now ?? Date.now)();
      this.unusableSince ??= now;
      if (now - this.unusableSince < (this.options.graceMs ?? GRACE_MS))
        return this.served === undefined
          ? {
              stats: undefined,
              chain: undefined,
              service: undefined,
              orderFee: undefined,
              at: 0,
              failing: true,
            }
          : { ...this.served, failing: true };
    }
    let feed: PoolFeed;
    try {
      feed = await this.loadFeed(indexer);
      await feed.read(signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      return undefined;
    }
    this.readChain = true;
    return {
      stats: feed.stats,
      chain: feed.stats,
      service: undefined,
      orderFee: feed.orderFee,
      at: Date.now(),
      failing: false,
    };
  }

  // The one feed of the chain, loaded at the first read that needs it: reads that overlap share it.
  // A load that fails is tried again at the next read, as a failed read is.
  private loadFeed(indexer: Indexer): Promise<PoolFeed> {
    this.feed ??= import("./poolStatsFeed.ts").then(
      ({ PoolFeed }) =>
        new PoolFeed({
          indexer,
          exchange: this.exchange,
          valuation: this.options.valuation,
          ...(this.options.calls === undefined ? {} : { calls: this.options.calls }),
        }),
    ).catch((error: unknown) => {
      this.feed = undefined;
      throw error;
    });
    return this.feed;
  }

  // The service's state, or if there's a service and it couldn't be used, whether waiting won't
  // change that.
  private async fromService(
    signal?: AbortSignal,
  ): Promise<{ state: FeedState } | { lasting: boolean } | undefined> {
    const { indexer } = this.options;
    if (this.service === undefined) return undefined;
    const seen = this.seen;
    // The indexer's latest call, to hold the service to next time: it's had a read's time since.
    const latest = (
      indexer === undefined ? Promise.resolve(undefined) : latestCall(indexer, this.exchange)
    ).then(
      (height) => void (this.seen = height ?? this.seen),
      () => undefined,
    );
    try {
      // The indexer isn't waited for past the service's own time: one that hangs only means there's
      // nothing new to hold the service to.
      const late = new Promise<void>((resolve) =>
        setTimeout(resolve, this.options.answerMs ?? ANSWER_MS),
      );
      const [{ status, figures }] = await Promise.all([
        askFigures(this.service, signal),
        Promise.race([latest, late]),
      ]);
      const page = { exchange: this.exchange, valuation: this.options.valuation };
      const why = whyUnusable(status, page, seen);
      this.why = why?.why;
      if (why !== undefined) return { lasting: why.lasting };
      if (figures === undefined) return { lasting: false };
      return {
        state: {
          stats: figures,
          chain: undefined,
          service: this.service,
          orderFee: status.orderFee === null ? undefined : BigInt(status.orderFee),
          at: status.at,
          failing: false,
        },
      };
    } catch (error) {
      if (signal?.aborted) throw error;
      this.why = error instanceof Error ? error.message : String(error);
      return { lasting: false };
    }
  }
}
