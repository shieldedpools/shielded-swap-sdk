// The few indexer queries the SDK needs, over plain fetch and WebSocket, so it runs the same in a
// browser and in Node. Nothing read here is trusted with money: entries and coins are recomputed
// from tickets, and a wrong answer can only make a status or a quote wrong.

export interface Indexer {
  http: string;
  ws: string;
}

export class IndexerError extends Error {
  override readonly name = "IndexerError";
}

/**
 * How requests are tried again when the indexer limits them. One it answers 429 is tried again
 * after the Retry-After it gives, or `firstWaitMs` if none; a subscription it closes for going over
 * its limit (code 1008), or refuses or never acknowledges within `ackMs`, is opened again after
 * `firstWaitMs`, doubling each time. No wait is longer than `longestWaitMs`, as limits are counted
 * by the minute, and after `retries` in a row the request fails. Tests lower these.
 */
export const retrying = { firstWaitMs: 5_000, longestWaitMs: 60_000, ackMs: 10_000, retries: 4 };

/** Waits `ms`, or rejects with the reason as soon as `signal` aborts. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const done = () => {
      signal?.removeEventListener("abort", aborted);
      resolve();
    };
    const timer = setTimeout(done, ms);
    const aborted = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    signal?.addEventListener("abort", aborted, { once: true });
  });
}

// How long a 429 asks to wait: Retry-After in seconds or as a date.
function retryAfter(response: Response): number {
  const header = response.headers.get("retry-after")?.trim() ?? "";
  const ms = /^\d+$/.test(header) ? Number(header) * 1_000 : Date.parse(header) - Date.now();
  return Math.min(
    retrying.longestWaitMs,
    Number.isFinite(ms) ? Math.max(0, ms) : retrying.firstWaitMs,
  );
}

/**
 * What went wrong, without the indexer's address: it can carry a key, as a query parameter or as
 * the first label of its host.
 */
function withoutAddress(error: unknown, indexer: Indexer): string {
  let message = error instanceof Error ? error.message : String(error);
  for (const address of [indexer.http, indexer.ws]) {
    message = message.split(address).join("<address>");
    try {
      message = message.split(new URL(address).host).join("<address>");
    } catch {
      // Not an address it could parse: then it isn't in the message as one either.
    }
  }
  return message.replace(/\b(?:https?|wss?):\/\/[^\s'"]+/gi, "<address>");
}

/**
 * Asks the indexer `text`. A request it refuses as one too many is tried again after the wait it
 * asks for; aborting `signal` stops it at once, waiting or not.
 */
export async function query<T>(
  indexer: Indexer,
  text: string,
  variables: object = {},
  signal?: AbortSignal,
): Promise<T> {
  for (let tried = 0; ; tried++) {
    let response: Response;
    try {
      response = await fetch(indexer.http, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: text, variables }),
        ...(signal === undefined ? {} : { signal }),
      });
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      throw new IndexerError(`The indexer couldn't be reached: ${withoutAddress(error, indexer)}`);
    }
    if (response.status === 429) {
      if (tried >= retrying.retries)
        throw new IndexerError("The indexer refused too many requests: it's limiting them");
      await sleep(retryAfter(response), signal);
      continue;
    }
    if (!response.ok)
      throw new IndexerError(`The indexer answered ${response.status} ${response.statusText}`);
    const body = (await response.json()) as { data?: T; errors?: { message: string }[] };
    if (body.errors?.length)
      throw new IndexerError(
        `The indexer said: ${withoutAddress(body.errors.map((e) => e.message).join("; "), indexer)}`,
      );
    if (body.data === undefined) throw new IndexerError("The indexer sent no data");
    return body.data;
  }
}

// A connection can die without closing, as when a computer sleeps, so one that's silent this long
// is given up.
const SILENT_MS = 60_000;

/**
 * Runs a GraphQL subscription with the graphql-transport-ws protocol, calling `onNext` for each
 * result until it returns true, the server completes it, or `signal` aborts. Fails if the server
 * says nothing for `silentMs`.
 *
 * If the indexer closes it for going over its limit, or refuses it, it's opened again after a
 * wait, as `retrying` says, once every result already sent has been handled. `variables` can be a
 * function, asked again each time, so a reader can go on from what it has.
 */
export function subscribe<T>(
  indexer: Indexer,
  text: string,
  variables: object | (() => object),
  onNext: (data: T) => boolean | Promise<boolean>,
  signal?: AbortSignal,
  silentMs = SILENT_MS,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let socket: WebSocket | undefined;
    let done = false;
    let work = Promise.resolve();
    // Results still being handled: silence only counts once they are.
    let handling = 0;
    // Times in a row it was limited without a result coming in between.
    let limited = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let ackTimer: ReturnType<typeof setTimeout> | undefined;
    const heard = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (handling > 0) heard();
        else finish(new IndexerError("The indexer stopped answering"));
      }, silentMs);
    };
    const close = () => {
      clearTimeout(ackTimer);
      const open = socket;
      socket = undefined;
      try {
        open?.close();
      } catch {
        // Already closed.
      }
    };
    const finish = (error?: unknown) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      close();
      if (error === undefined) resolve();
      else reject(error);
    };
    const abort = () => finish(signal?.reason ?? new Error("Aborted"));
    // Closed for going over the limit, or refused: wait, then open it again.
    const again = () => {
      close();
      clearTimeout(timer);
      if (limited >= retrying.retries)
        return finish(
          new IndexerError("The indexer kept refusing the subscription: it's limiting requests"),
        );
      const wait = Math.min(retrying.longestWaitMs, retrying.firstWaitMs * 2 ** limited);
      limited++;
      work
        .then(() => sleep(wait, signal))
        .then(() => {
          if (!done) connect();
        }, finish);
    };
    const connect = () => {
      let ws: WebSocket;
      try {
        ws = new WebSocket(indexer.ws, "graphql-transport-ws");
      } catch (error) {
        return finish(
          new IndexerError(`The indexer's subscription failed: ${withoutAddress(error, indexer)}`),
        );
      }
      socket = ws;
      let acked = false;
      const mine = () => !done && socket === ws;
      heard();
      ackTimer = setTimeout(() => {
        if (mine() && !acked) again();
      }, retrying.ackMs);
      ws.onopen = () => ws.send(JSON.stringify({ type: "connection_init" }));
      ws.onerror = () => {
        if (!mine()) return;
        if (acked) finish(new IndexerError("The indexer's subscription failed"));
        else again();
      };
      ws.onclose = (event?: CloseEvent) => {
        if (!mine()) return;
        if (event?.code === 1008 || !acked) again();
        else finish(new IndexerError("The indexer closed the subscription"));
      };
      ws.onmessage = (event) => {
        if (!mine()) return;
        heard();
        const message = JSON.parse(String(event.data)) as { type: string; payload?: unknown };
        if (message.type === "connection_ack") {
          acked = true;
          clearTimeout(ackTimer);
          const asked = typeof variables === "function" ? variables() : variables;
          ws.send(
            JSON.stringify({
              id: "1",
              type: "subscribe",
              payload: { query: text, variables: asked },
            }),
          );
        } else if (message.type === "ping") {
          ws.send(JSON.stringify({ type: "pong" }));
        } else if (message.type === "next") {
          limited = 0;
          const payload = message.payload as { data?: T; errors?: { message: string }[] };
          // Results are handled one after another, in the order they came.
          handling++;
          work = work
            .then(async () => {
              if (done) return;
              if (payload.errors?.length) {
                return finish(
                  new IndexerError(
                    `The indexer said: ${payload.errors.map((e) => e.message).join("; ")}`,
                  ),
                );
              }
              if (await onNext(payload.data as T)) finish();
            })
            .catch(finish)
            .finally(() => handling--);
        } else if (message.type === "error") {
          finish(
            new IndexerError(
              `The indexer refused the subscription: ${withoutAddress(JSON.stringify(message.payload), indexer)}`,
            ),
          );
        } else if (message.type === "complete") {
          work.then(() => finish());
        }
      };
    };
    signal?.addEventListener("abort", abort);
    if (signal?.aborted) return abort();
    connect();
  });
}

/** The chain's tip: its height and the size of its tree of shielded coins. */
export async function tip(
  indexer: Indexer,
): Promise<{ height: number; zswapEnd: number; time: number }> {
  const { block } = await query<{
    block: { height: number; zswapEndIndex: number; timestamp: number };
  }>(indexer, "{block{height zswapEndIndex timestamp}}");
  return { height: block.height, zswapEnd: block.zswapEndIndex, time: block.timestamp };
}

/** A contract's latest state, serialized, if it exists. */
export async function contractState(
  indexer: Indexer,
  address: string,
): Promise<string | undefined> {
  const data = await query<{ contractAction: { state: string } | null }>(
    indexer,
    "query($a:HexEncoded!){contractAction(address:$a){state}}",
    { a: address },
  );
  return data.contractAction?.state;
}

export type Status = "SUCCESS" | "PARTIAL_SUCCESS" | "FAILURE";

/** A transaction as the indexer serves it. */
export interface IndexedTransaction {
  hash: string;
  raw: string;
  status: Status;
  /** The fallible segments, and whether each applied. */
  segments: { id: number; success: boolean }[];
  height: number;
  /** Where its coins sit in the chain's tree of shielded coins: from start up to end. */
  zswapStart: number;
  zswapEnd: number;
  /** Its events for the tree of shielded coins, serialized, in order. */
  zswapEvents: string[];
}

const TX_FIELDS =
  "hash raw zswapStartIndex zswapEndIndex block{height} " +
  "transactionResult{status segments{id success}} " +
  "zswapLedgerEvents{raw}";

type RawTransaction = {
  hash: string;
  raw?: string;
  zswapStartIndex?: number;
  zswapEndIndex?: number;
  block: { height: number };
  transactionResult?: { status: Status; segments: { id: number; success: boolean }[] | null };
  zswapLedgerEvents?: { raw: string }[];
};

const fromRaw = (tx: RawTransaction): IndexedTransaction | undefined =>
  tx.transactionResult === undefined || tx.raw === undefined
    ? undefined
    : {
        hash: tx.hash,
        raw: tx.raw,
        status: tx.transactionResult.status,
        segments: tx.transactionResult.segments ?? [],
        height: tx.block.height,
        zswapStart: tx.zswapStartIndex ?? 0,
        zswapEnd: tx.zswapEndIndex ?? 0,
        zswapEvents: (tx.zswapLedgerEvents ?? []).map((e) => e.raw),
      };

/** The transactions that hold these identifiers, as far as the indexer has them. */
export async function transactionsById(
  indexer: Indexer,
  ids: string[],
): Promise<Map<string, IndexedTransaction>> {
  const found = new Map<string, IndexedTransaction>();
  if (ids.length === 0) return found;
  const fields = ids.map(
    (_, i) =>
      `t${i}:transactions(offset:{identifier:$i${i}}){... on RegularTransaction{${TX_FIELDS}}}`,
  );
  const declared = ids.map((_, i) => `$i${i}:HexEncoded!`).join(",");
  const variables = Object.fromEntries(ids.map((id, i) => [`i${i}`, id]));
  const data = await query<Record<string, RawTransaction[]>>(
    indexer,
    `query(${declared}){${fields.join(" ")}}`,
    variables,
  );
  for (const [i, id] of ids.entries()) {
    const tx = (data[`t${i}`] ?? []).map(fromRaw).find((t) => t !== undefined);
    if (tx !== undefined) found.set(id, tx);
  }
  return found;
}

/** A transaction by its hash. */
export async function transactionByHash(
  indexer: Indexer,
  hash: string,
): Promise<IndexedTransaction | undefined> {
  const data = await query<{ transactions: RawTransaction[] }>(
    indexer,
    "query($h:HexEncoded!){transactions(offset:{hash:$h}){" +
      `... on RegularTransaction{${TX_FIELDS}}}}`,
    { h: hash },
  );
  return data.transactions.map(fromRaw).find((t) => t !== undefined);
}

/** A call on a contract, as `contractCalls` lists it. */
export interface ListedCall {
  /** The transaction it's in. */
  hash: string;
  /** The block that transaction landed in, and its time. */
  height: number;
  timestamp: number;
  /** The circuit it called, or none for a deployment or an update. */
  entryPoint?: string;
}

/**
 * How `contractCalls` catches up: a gap of up to `gapBlocks` blocks block by block,
 * `blocksPerQuery` to a query, and a longer one through the contractActions subscription from the
 * chain's start, the only height Blockfrost's serves it from. Tests change these.
 *
 * The local indexer refuses 26 blocks in one query as too complex, so 10 leaves room for one that
 * allows fewer. Polled every few seconds, the gap is a block or two, so one query. Each query is a
 * request against a provider's daily limit, while the subscription is one however long the gap,
 * though it sends the contract's whole history, which grows with its age: past 100 blocks, about
 * ten minutes of the chain and ten queries, that's the cheaper way.
 */
export const catchUp = { blocksPerQuery: 10, gapBlocks: 100 };

// Calls handed over at once from the subscription, in whole blocks, so a reader can fetch what it
// needs of them a batch at a time. Those that bring their action along are handed over a block at
// a time, as nothing more is fetched for them.
const PAGE = 16;

const BLOCK_FIELDS =
  "height timestamp transactions{hash contractActions{address ... on ContractCall{entryPoint}}}";

type LatestCall = {
  contractAction: {
    transaction: {
      hash: string;
      block: { height: number };
      contractActions: { address: string }[];
    };
  } | null;
};

type StreamedAction<A> = {
  entryPoint?: string;
  transaction: { hash: string; block: { height: number; timestamp: number } };
} & A;

/**
 * Every call on `address` from block `from` up to its latest call when this started, in order,
 * handed to `onCalls` a few whole blocks at a time until it returns true. A transaction can call a
 * contract more than once, and each call is listed. Resolves to the height to read on from: the
 * block after the latest call or the last handed over, or the first block the indexer doesn't
 * serve yet, which a later read tries again, and then `whole` is false. Throws if a call the
 * indexer said is there can't be found.
 *
 * Asking for the latest call takes one request, and when it's before `from` that's all. Read from
 * the chain's start, each call can bring `fields` of its action along, as `action`.
 */
export async function contractCalls<A extends object = object>(
  indexer: Indexer,
  address: string,
  from: number,
  onCalls: (calls: (ListedCall & { action?: StreamedAction<A> })[]) => unknown,
  signal?: AbortSignal,
  fields?: string,
): Promise<{ next: number; whole: boolean }> {
  const a = address.toLowerCase();
  const { contractAction: latest } = await query<LatestCall>(
    indexer,
    "query($a:HexEncoded!){contractAction(address:$a){" +
      "transaction{hash block{height} contractActions{address}}}}",
    { a },
    signal,
  );
  const last = latest?.transaction;
  if (last === undefined || last.block.height < from) return { next: from, whole: true };
  // The last transaction may call the contract more than once, and each call is listed.
  const calls = Math.max(
    1,
    (last.contractActions ?? []).filter((c) => c.address.toLowerCase() === a).length,
  );
  const end = { hash: last.hash, height: last.block.height, calls };
  if (end.height - from < catchUp.gapBlocks)
    return callsInBlocks(indexer, a, from, end, onCalls, signal);
  const next = await streamedCalls<A>(
    indexer,
    a,
    from,
    end,
    onCalls,
    signal,
    from === 0 ? fields : undefined,
  );
  return { next, whole: true };
}

type End = { hash: string; height: number; calls: number };

// Reads the blocks from `from` to the latest call's, a few to a query. It stops at a block the
// indexer doesn't serve yet, so nothing after it is taken as read.
async function callsInBlocks(
  indexer: Indexer,
  address: string,
  from: number,
  end: End,
  onCalls: (calls: ListedCall[]) => unknown,
  signal?: AbortSignal,
): Promise<{ next: number; whole: boolean }> {
  type Block = {
    height: number;
    timestamp: number;
    transactions: { hash: string; contractActions: { address: string; entryPoint?: string }[] }[];
  } | null;
  for (let start = from; start <= end.height; start += catchUp.blocksPerQuery) {
    signal?.throwIfAborted();
    const heights: number[] = [];
    for (let h = start; h <= Math.min(end.height, start + catchUp.blocksPerQuery - 1); h++)
      heights.push(h);
    const data = await query<Record<string, Block>>(
      indexer,
      `{${heights.map((h, i) => `k${i}:block(offset:{height:${h}}){${BLOCK_FIELDS}}`).join(" ")}}`,
      {},
      signal,
    );
    signal?.throwIfAborted();
    const page: ListedCall[] = [];
    let unserved: number | undefined;
    for (const [i, height] of heights.entries()) {
      const block = data[`k${i}`];
      if (block == null || block.height !== height) {
        unserved = height;
        break;
      }
      for (const tx of block.transactions) {
        for (const action of tx.contractActions) {
          if (action.address.toLowerCase() !== address) continue;
          page.push({
            hash: tx.hash,
            height,
            timestamp: block.timestamp,
            ...(action.entryPoint === undefined ? {} : { entryPoint: action.entryPoint }),
          });
        }
      }
      if (height === end.height) {
        const found = page.filter((c) => c.hash === end.hash).length;
        if (found < end.calls)
          throw new IndexerError(
            `The indexer's latest call on ${address} isn't in block ${height} as it said`,
          );
      }
    }
    if (page.length > 0 && (await onCalls(page)) === true)
      return { next: page.at(-1)!.height + 1, whole: true };
    if (unserved !== undefined) return { next: unserved, whole: false };
  }
  return { next: end.height + 1, whole: true };
}

// Reads the contract's calls through the subscription from the chain's start, skipping those
// before `from`, until the latest call's.
async function streamedCalls<A extends object>(
  indexer: Indexer,
  address: string,
  from: number,
  end: End,
  onCalls: (calls: (ListedCall & { action?: StreamedAction<A> })[]) => unknown,
  signal?: AbortSignal,
  fields = "",
): Promise<number> {
  type Listed = ListedCall & { action?: StreamedAction<A> };
  // Whole blocks not yet handed over, and the block still coming.
  let whole: Listed[] = [];
  let coming: Listed[] = [];
  let seen = 0;
  // Where to read on from if `onCalls` stops it.
  let stopped = false;
  let next = end.height + 1;
  // The block after the last handed over. The subscription first asks from the chain's start, the
  // only height every indexer serves it from. Opened again after the indexer limited it, it asks
  // from here: from the start again, it would send the whole history again, and go over the limit
  // again before it got further.
  let handed: number | undefined;
  const hand = async (calls: Listed[]) => {
    if (calls.length === 0) return;
    handed = calls.at(-1)!.height + 1;
    if ((await onCalls(calls)) !== true) return;
    stopped = true;
    next = handed;
  };
  let opened = false;
  await subscribe<{ contractActions: StreamedAction<A> }>(
    indexer,
    "subscription($a:HexEncoded!,$h:Int!){contractActions(address:$a,offset:{height:$h}){" +
      `transaction{hash block{height timestamp}} ... on ContractCall{entryPoint} ${fields}}}`,
    () => {
      const h = opened ? (handed ?? from) : 0;
      opened = true;
      // What wasn't handed over comes again.
      whole = [];
      coming = [];
      seen = 0;
      return { a: address, h };
    },
    async ({ contractActions: action }) => {
      const { hash, block } = action.transaction;
      if (block.height > end.height)
        throw new IndexerError(`The indexer sent a call on ${address} after its latest`);
      if (block.height >= Math.max(from, handed ?? 0)) {
        if (coming.length > 0 && coming[0]!.height !== block.height) {
          whole.push(...coming);
          coming = [];
          if (whole.length >= (fields === "" ? PAGE : 1)) {
            await hand(whole);
            whole = [];
            if (stopped) return true;
          }
        }
        coming.push({
          hash,
          height: block.height,
          timestamp: block.timestamp,
          ...(action.entryPoint === undefined ? {} : { entryPoint: action.entryPoint }),
          ...(fields === "" ? {} : { action }),
        });
      }
      if (hash === end.hash) seen++;
      if (seen < end.calls) return false;
      await hand([...whole, ...coming]);
      return true;
    },
    signal,
  );
  if (!stopped && seen < end.calls)
    throw new IndexerError(`The indexer's calls on ${address} ended before its latest`);
  return next;
}

// Full transactions fetched in one query: the local indexer refuses 15 as too complex.
const TX_BATCH = 8;

/** The transactions with these hashes, each as it landed at its height, fetched a few at a time. */
async function transactionsAt(
  indexer: Indexer,
  wanted: { hash: string; height: number }[],
  signal?: AbortSignal,
): Promise<Map<string, IndexedTransaction | undefined>> {
  const found = new Map<string, IndexedTransaction | undefined>();
  for (let start = 0; start < wanted.length; start += TX_BATCH) {
    const batch = wanted.slice(start, start + TX_BATCH);
    const data = await query<Record<string, RawTransaction[]>>(
      indexer,
      `query(${batch.map((_, i) => `$h${i}:HexEncoded!`).join(",")}){${batch
        .map(
          (_, i) =>
            `t${i}:transactions(offset:{hash:$h${i}}){... on RegularTransaction{${TX_FIELDS}}}`,
        )
        .join(" ")}}`,
      Object.fromEntries(batch.map((w, i) => [`h${i}`, w.hash])),
      signal,
    );
    for (const [i, { hash, height }] of batch.entries()) {
      const listed = data[`t${i}`] ?? [];
      if (listed.length === 0) throw new IndexerError(`The indexer has no transaction ${hash}`);
      // Only a regular transaction is taken, as the subscription's were.
      const regular = listed.filter((t) => t.block !== undefined);
      const tx = regular.find((t) => t.block.height === height);
      if (regular.length > 0 && tx === undefined)
        throw new IndexerError(`The indexer has transaction ${hash} at another height`);
      found.set(hash, tx === undefined ? undefined : fromRaw(tx));
    }
  }
  return found;
}

/**
 * Every transaction that called `address` from block `fromHeight` on, in order, each once, up to
 * the contract's latest call when this started. Each is passed to `onTransaction`. Resolves to the
 * height to read on from, as `contractCalls` does.
 */
export async function contractTransactions(
  indexer: Indexer,
  address: string,
  fromHeight: number,
  onTransaction: (tx: IndexedTransaction) => void | Promise<void>,
  signal?: AbortSignal,
): Promise<number> {
  // A transaction can call the contract more than once, and each call is listed.
  let previous = "";
  const { next } = await contractCalls<{ transaction: RawTransaction }>(
    indexer,
    address,
    fromHeight,
    async (calls) => {
      const once = calls.filter((c, i) => i === 0 || c.hash !== calls[i - 1]!.hash);
      const fetched = await transactionsAt(
        indexer,
        once.filter((c) => c.action === undefined && c.hash !== previous),
        signal,
      );
      for (const call of once) {
        if (call.hash === previous) continue;
        previous = call.hash;
        const tx =
          call.action === undefined ? fetched.get(call.hash) : fromRaw(call.action.transaction);
        if (tx !== undefined) await onTransaction(tx);
      }
    },
    signal,
    `transaction{... on RegularTransaction{${TX_FIELDS}}}`,
  );
  return next;
}

/** The collapsed update of the tree of shielded coins from `start` to `end`, both included. */
export async function collapsedUpdate(
  indexer: Indexer,
  start: number,
  end: number,
): Promise<string> {
  const data = await query<{ zswapMerkleTreeCollapsedUpdate: { update: string } }>(
    indexer,
    "query($s:Int!,$e:Int!){zswapMerkleTreeCollapsedUpdate(startIndex:$s,endIndex:$e){update}}",
    { s: start, e: end },
  );
  return data.zswapMerkleTreeCollapsedUpdate.update;
}

// The most prefixes the indexer takes in one subscription.
const MOST_PREFIXES = 10;

/**
 * The transactions that spent shielded coins whose nullifiers start with these prefixes, between
 * two heights. A prefix is short, so the indexer can't tell which coin is asked about. Any number
 * can be asked for: they're read a few at a time.
 */
export async function nullifierTransactions(
  indexer: Indexer,
  prefixes: string[],
  fromBlock: number,
  toBlock: number,
): Promise<{ nullifier: string; hash: string }[]> {
  const found: { nullifier: string; hash: string }[] = [];
  type Item = { nullifier: string; transactionHash: string };
  for (let i = 0; i < prefixes.length; i += MOST_PREFIXES) {
    // Opened again after the indexer limited it, it sends the batch again from its start.
    let batch: { nullifier: string; hash: string }[] = [];
    await subscribe<{ shieldedNullifierTransactions: Item }>(
      indexer,
      "subscription($p:[HexEncoded!]!,$f:Int,$t:Int){shieldedNullifierTransactions(" +
        "nullifierPrefixes:$p,fromBlock:$f,toBlock:$t){nullifier transactionHash}}",
      () => {
        batch = [];
        return { p: prefixes.slice(i, i + MOST_PREFIXES), f: fromBlock, t: toBlock };
      },
      ({ shieldedNullifierTransactions: item }) => {
        batch.push({ nullifier: item.nullifier, hash: item.transactionHash });
        return false;
      },
    );
    found.push(...batch);
  }
  return found;
}
