// Where the page's figures come from, read after read: the history service if the config names one
// and its answers can be used, and otherwise the exchange's history read from the indexer in the
// page, as it always could be. A page that had to read the chain itself keeps what it read, and
// goes back to the service once it can: if the service fails again, the page reads on from where
// it left off rather than from the start.
import type { Indexer } from "../indexer.ts";
import {
  ANSWER_MS,
  askFigures,
  type FiguresReader,
  HistoryClient,
  latestCall,
  unusable,
} from "./historyClient.ts";
import type { PoolStats, Valuation } from "./poolStats.ts";
import { type FeedOptions, PoolFeed } from "./poolStatsFeed.ts";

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
  /** Whether the last read failed, after an earlier one worked or not. */
  failing: boolean;
}

export interface SourceOptions {
  exchange: string;
  valuation: Valuation;
  /** The history service's address, if the config names one. */
  history: string | undefined;
  /** The indexer to read the chain from, and to check the service against, if there is one. */
  indexer: Indexer | undefined;
  /** For tests, as PoolFeed takes it. */
  calls?: FeedOptions["calls"];
  /** For tests: how long the service has to answer. */
  answerMs?: number;
}

export class FeedSource {
  private readonly options: SourceOptions;
  private readonly exchange: string;
  private readonly service: HistoryClient | undefined;
  private feed: PoolFeed | undefined;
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
   * Reads the figures once, from the service if it can be used, and otherwise from the chain.
   * Resolves to the new state, or undefined if neither could be read.
   */
  async read(signal?: AbortSignal): Promise<FeedState | undefined> {
    const served = await this.fromService(signal);
    if (served !== undefined) return served;
    const { indexer } = this.options;
    if (indexer === undefined) return undefined;
    this.feed ??= new PoolFeed({
      indexer,
      exchange: this.exchange,
      valuation: this.options.valuation,
      ...(this.options.calls === undefined ? {} : { calls: this.options.calls }),
    });
    try {
      await this.feed.read(signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      return undefined;
    }
    return {
      stats: this.feed.stats,
      chain: this.feed.stats,
      service: undefined,
      orderFee: this.feed.orderFee,
      at: Date.now(),
      failing: false,
    };
  }

  private async fromService(signal?: AbortSignal): Promise<FeedState | undefined> {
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
      const why = unusable(status, page, seen);
      this.why = why;
      if (why !== undefined || figures === undefined) return undefined;
      return {
        stats: figures,
        chain: undefined,
        service: this.service,
        orderFee: status.orderFee === null ? undefined : BigInt(status.orderFee),
        at: status.at,
        failing: false,
      };
    } catch (error) {
      if (signal?.aborted) throw error;
      this.why = error instanceof Error ? error.message : String(error);
      return undefined;
    }
  }
}
