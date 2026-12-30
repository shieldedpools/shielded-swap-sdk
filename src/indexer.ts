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

export async function query<T>(indexer: Indexer, text: string, variables: object = {}): Promise<T> {
  const response = await fetch(indexer.http, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query: text, variables }),
  });
  if (!response.ok)
    throw new IndexerError(`The indexer answered ${response.status} ${response.statusText}`);
  const body = (await response.json()) as { data?: T; errors?: { message: string }[] };
  if (body.errors?.length)
    throw new IndexerError(`The indexer said: ${body.errors.map((e) => e.message).join("; ")}`);
  if (body.data === undefined) throw new IndexerError("The indexer sent no data");
  return body.data;
}

// A connection can die without closing, as when a computer sleeps, so one that's silent this long
// is given up.
const SILENT_MS = 60_000;

/**
 * Runs a GraphQL subscription with the graphql-transport-ws protocol, calling `onNext` for each
 * result until it returns true, the server completes it, or `signal` aborts. Fails if the server
 * says nothing for `silentMs`.
 */
export function subscribe<T>(
  indexer: Indexer,
  text: string,
  variables: object,
  onNext: (data: T) => boolean | Promise<boolean>,
  signal?: AbortSignal,
  silentMs = SILENT_MS,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(indexer.ws, "graphql-transport-ws");
    let done = false;
    let work = Promise.resolve();
    // Results still being handled: silence only counts once they are.
    let handling = 0;
    let timer: ReturnType<typeof setTimeout>;
    const heard = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (handling > 0) heard();
        else finish(new IndexerError("The indexer stopped answering"));
      }, silentMs);
    };
    const finish = (error?: unknown) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      try {
        socket.close();
      } catch {
        // Already closed.
      }
      if (error === undefined) resolve();
      else reject(error);
    };
    const abort = () => finish(signal?.reason ?? new Error("Aborted"));
    signal?.addEventListener("abort", abort);
    if (signal?.aborted) return abort();
    heard();
    socket.onopen = () => socket.send(JSON.stringify({ type: "connection_init" }));
    socket.onerror = () => finish(new IndexerError("The indexer's subscription failed"));
    socket.onclose = () =>
      finish(done ? undefined : new IndexerError("The indexer closed the subscription"));
    socket.onmessage = (event) => {
      if (done) return;
      heard();
      const message = JSON.parse(String(event.data)) as { type: string; payload?: unknown };
      if (message.type === "connection_ack") {
        socket.send(
          JSON.stringify({ id: "1", type: "subscribe", payload: { query: text, variables } }),
        );
      } else if (message.type === "ping") {
        socket.send(JSON.stringify({ type: "pong" }));
      } else if (message.type === "next") {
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
            `The indexer refused the subscription: ${JSON.stringify(message.payload)}`,
          ),
        );
      } else if (message.type === "complete") {
        work.then(() => finish());
      }
    };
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

/**
 * Every transaction that called `address` from block `fromHeight` on, in order, up to the tip when
 * this started. Each is passed to `onTransaction`.
 */
export async function contractTransactions(
  indexer: Indexer,
  address: string,
  fromHeight: number,
  onTransaction: (tx: IndexedTransaction) => void | Promise<void>,
  signal?: AbortSignal,
): Promise<number> {
  const latest = await query<{
    contractAction: { transaction: { hash: string; block: { height: number } } } | null;
  }>(
    indexer,
    "query($a:HexEncoded!){contractAction(address:$a){transaction{hash block{height}}}}",
    { a: address },
  );
  const last = latest.contractAction?.transaction;
  if (last === undefined || last.block.height < fromHeight) return fromHeight;
  // A transaction can call the contract more than once, and each call is its own action.
  let previous = "";
  await subscribe<{ contractActions: { transaction: RawTransaction } }>(
    indexer,
    `subscription($a:HexEncoded!,$h:Int!){contractActions(address:$a,offset:{height:$h}){` +
      `transaction{... on RegularTransaction{${TX_FIELDS}}}}}`,
    { a: address, h: fromHeight },
    async ({ contractActions: { transaction } }) => {
      if (transaction.hash !== previous) {
        previous = transaction.hash;
        const tx = fromRaw(transaction);
        if (tx !== undefined) await onTransaction(tx);
      }
      return transaction.hash === last.hash;
    },
    signal,
  );
  return last.block.height + 1;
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
    await subscribe<{ shieldedNullifierTransactions: Item }>(
      indexer,
      "subscription($p:[HexEncoded!]!,$f:Int,$t:Int){shieldedNullifierTransactions(" +
        "nullifierPrefixes:$p,fromBlock:$f,toBlock:$t){nullifier transactionHash}}",
      { p: prefixes.slice(i, i + MOST_PREFIXES), f: fromBlock, t: toBlock },
      ({ shieldedNullifierTransactions: item }) => {
        found.push({ nullifier: item.nullifier, hash: item.transactionHash });
        return false;
      },
    );
  }
  return found;
}
