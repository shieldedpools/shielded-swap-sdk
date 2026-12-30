// Running a circuit with real cross-contract calls, and turning the calls it made into an
// unproven ledger-v9 transaction, as the exchange's own end-to-end tests do. midnight-js would do
// this too, but it declares each call's gas as partitionTranscripts does, which isn't enough for a
// call that lands after others have changed the maps it writes.
import * as R from "@midnightntwrk/compact-runtime-v1";
import * as L from "@midnightntwrk/ledger-v9";

import { exchangeModule, wrapperModule } from "./contract.ts";
import { randomBytes } from "./hex.ts";
import { FIELD, membersTested } from "./published.ts";

const PARENT_BLOCK = "00".repeat(32);

// The runtime and the ledger each have their own copy of the onchain types, with the same
// serialization, so values cross between them as bytes.
export const toLedgerState = (state: R.ContractState) =>
  L.ContractState.deserialize(state.serialize());
export const toRuntimeState = (state: L.ContractState) =>
  R.ContractState.deserialize(state.serialize());
const toLedgerQuery = (query: R.QueryContext): L.QueryContext => {
  const holder = new R.ContractState();
  holder.data = query.state;
  const context = new L.QueryContext(toLedgerState(holder).data, query.address);
  context.block = query.block as unknown as L.CallContext;
  return context;
};
const preTranscript = (data: R.CallProofData) =>
  new L.PreTranscript(
    toLedgerQuery(data.initialQueryContext),
    data.publicTranscript as L.Op<L.AlignedValue>[],
    data.commCommData?.commComm,
  );

export type Module = {
  Contract: new (witnesses: object) => {
    circuits: Record<
      string,
      (...args: unknown[]) => Promise<{ result: unknown; context: R.CircuitContext }>
    >;
  };
};

/** The two contracts a call can reach, and their latest states. */
export interface Contracts {
  exchange: string;
  wrapper: string;
  /** The latest state of either contract, from the indexer. */
  state(address: string): Promise<L.ContractState>;
}

/** A circuit run, before it becomes part of a transaction. */
export type Run = { result: unknown; trace: R.CallProofDataTrace };

/** Runs one of the exchange's circuits as `coinPublicKey` would, against the latest states. */
export function runExchange(
  contracts: Contracts,
  coinPublicKey: string,
  circuit: string,
  args: unknown[],
): Promise<Run> {
  const modules = new Map<string, Module>([
    [contracts.exchange, exchangeModule as unknown as Module],
    [contracts.wrapper, wrapperModule as unknown as Module],
  ]);
  return runCircuit(modules, contracts.state, contracts.exchange, coinPublicKey, circuit, args);
}

/** Runs a circuit of the contract at `target`, with the modules of every contract it may call. */
export async function runCircuit(
  modules: Map<string, Module>,
  state: (address: string) => Promise<L.ContractState>,
  target: string,
  coinPublicKey: string,
  circuit: string,
  args: unknown[],
): Promise<Run> {
  const stateOf = async (address: string) => toRuntimeState(await state(address));
  const context = R.createCircuitContext({
    circuitId: circuit,
    contractAddress: target,
    coinPublicKeyOrZswapState: coinPublicKey,
    contractState: await stateOf(target),
    privateState: {},
    time: Math.floor(Date.now() / 1000),
    parentBlockHash: PARENT_BLOCK,
    crossContract: {
      stateProvider: {
        getContractState: async (_block: string, callee: string) => stateOf(callee),
      },
      moduleProvider: {
        resolve: (callee: string) => {
          const found = modules.get(callee);
          return found === undefined ? undefined : async () => found;
        },
      },
    } as unknown as R.CrossContractInputs,
  });
  const module = modules.get(target);
  if (module === undefined) throw new Error(`No module for the contract at ${target}`);
  const run = new module.Contract({}).circuits[circuit];
  if (run === undefined) throw new Error(`The contract at ${target} has no circuit ${circuit}`);
  const { result, context: after } = await run(context, ...args);
  return { result, trace: after.callProofDataTrace };
}

/**
 * The gas each call declares: what partitionTranscripts declares, times 1.5 for time, and for bytes
 * written by a call that writes anything, the most of what it wrote when proved and the least
 * below. What a write costs depends on the shape of the maps when the call lands, which other calls
 * can change after it's proved, so a multiple of the cost alone isn't enough. Bytes deleted are a
 * credit the call must earn when it lands, so none are claimed.
 */
export const GAS = { timeScale: 1.5, leastBytesWritten: 4_096n };
// createPool writes to maps that every pool shares, so it grows the most by the time it lands:
// 2,386 bytes when proved, 3,464 when it landed with 30 pools.
const LEAST_BYTES_WRITTEN: Record<string, bigint> = { createPool: 8_192n };
// placeOrders writes each order into its own pool's queue. By the number of orders placed, from a
// simulation over many queue shapes.
const ORDERS_WRITTEN = [4_096n, 5_120n, 5_632n];
// These also write the resting set every pool shares, reaching about 10,000 bytes with thousands
// of orders resting, so a fixed least won't do. Each extra level on a path costs about 554 bytes:
// allow for two more by the time the call lands.
const GROWS_WITH_RESTING = new Set(["settle", "settleDeposit", "settleWithdrawal", "requeue"]);
export const RESTING_HEADROOM = 1_108n;

type Transcript = L.Transcript<L.AlignedValue>;
/**
 * The least bytes written a call of `circuit` declares, from its whole public transcript and what
 * one of its transcripts wrote when proved.
 */
export function leastBytesWritten(
  circuit: string,
  program: Transcript["program"],
  measured: bigint,
): bigint {
  if (circuit === "placeOrders") {
    // Each order placed is looked up in publishedOrders once, and an unused one not at all.
    const placed = membersTested({ program } as Transcript, FIELD.publishedOrders).length;
    return ORDERS_WRITTEN[Math.min(Math.max(placed, 1), ORDERS_WRITTEN.length) - 1]!;
  }
  if (GROWS_WITH_RESTING.has(circuit)) {
    const grown = measured + RESTING_HEADROOM;
    return grown > GAS.leastBytesWritten ? grown : GAS.leastBytesWritten;
  }
  return LEAST_BYTES_WRITTEN[circuit] ?? GAS.leastBytesWritten;
}

function withGas(
  transcript: Transcript,
  leastFor: (measured: bigint) => bigint,
  timeScale: number,
): Transcript {
  const scale = (value: bigint) => BigInt(Math.ceil(Number(value) * timeScale));
  const { readTime, computeTime, bytesWritten } = transcript.gas;
  const least = leastFor(bytesWritten);
  // A call that wrote nothing when proved writes nothing when it lands, as the wrapper's don't.
  const written = bytesWritten === 0n ? 0n : bytesWritten > least ? bytesWritten : least;
  return {
    ...transcript,
    gas: {
      readTime: scale(readTime),
      computeTime: scale(computeTime),
      bytesWritten: written,
      bytesDeleted: 0n,
    },
  };
}

/** Where a circuit's proving keys are found: see keys.ts. */
export const keyLocation = (address: string, circuit: string) => `${address}/${circuit}`;

/** A user's keys, for coins minted to them that their wallet should find. */
export type Recipient = { coinPublicKey: string; encryptionPublicKey: string };

export type AssembleOptions = {
  network: string;
  params: L.LedgerParameters;
  ttl: Date;
  known?: Recipient;
  /** Allow calls that pay users unshielded tokens, as a test token's mint does. */
  payUsers?: boolean;
  /**
   * Allow calls that pay this user address, in hex, unshielded tokens, and no other: the tips of a
   * settlement, which go to whoever settles it.
   */
  tipsTo?: string;
};

/**
 * Turns a run into one unproven transaction: every call it made, with its transcripts, and the
 * Zswap outputs each needs, in the section its call went in. A coin minted to `known` is encrypted
 * to its wallet, which then finds it as usual. Any other coin goes to a key nobody here can encrypt
 * to, and its owner finds it from the call's public data instead: see payouts.ts.
 */
export function assemble(
  run: Run,
  options: AssembleOptions,
  operation: (address: string, circuit: string) => L.ContractOperation,
): L.UnprovenTransaction {
  // Less time than GAS asks for when the full margin would get the transaction refused.
  for (let scale = GAS.timeScale; scale > 1; scale -= 0.1) {
    const tx = assembleAt(run, options, operation, scale);
    if (dismissable(tx, options.params)) return tx;
  }
  return assembleAt(run, options, operation, 1);
}

/**
 * A node refuses a transaction whose guaranteed part would take longer to check than its size
 * allows: the ledger's limits give 2µs a byte, and 15ms at least. A small transaction, such as a
 * settlement where every order rests, goes over that with 1.5 times its time, once the wallet adds
 * its fee, which in our runs added 3.4ms and 3.3kB. Proofs add bytes too, so the size here is low.
 */
function dismissable(tx: L.UnprovenTransaction, params: L.LedgerParameters): boolean {
  const { readTime, computeTime } = tx.cost(params);
  const longest = readTime > computeTime ? readTime : computeTime;
  const allowed = BigInt(Math.max(15e9, 2e6 * (tx.serialize().length + FEE_BYTES)));
  return longest + FEE_TIME <= allowed;
}
// What the wallet's fee adds, with room: picoseconds, and bytes.
const FEE_TIME = 5_000_000_000n;
const FEE_BYTES = 3_000;

function assembleAt(
  run: Run,
  { network, params, ttl, known, payUsers = false, tipsTo }: AssembleOptions,
  operation: (address: string, circuit: string) => L.ContractOperation,
  timeScale: number,
): L.UnprovenTransaction {
  const parts = L.partitionTranscripts(run.trace.map(preTranscript), params);
  // Above 0, and not 1, which is the guaranteed section's.
  const segment = 2 + (new DataView(randomBytes(2).buffer).getUint16(0) % 0xfffd);
  const offers: Record<"guaranteed" | "fallible", L.UnprovenOffer | undefined> = {
    guaranteed: undefined,
    fallible: undefined,
  };
  const add = (side: "guaranteed" | "fallible", offer: L.UnprovenOffer) => {
    offers[side] = offers[side] === undefined ? offer : offers[side].merge(offer);
  };
  let intent = L.Intent.new(ttl);
  const payouts: Record<"guaranteed" | "fallible", L.UtxoOutput[]> = {
    guaranteed: [],
    fallible: [],
  };
  // The runtime keeps one Zswap state per contract for a whole call tree, so a contract's second
  // call repeats its first call's coins. Take only what each call adds.
  const seen = new Map<string, number>();
  for (const [index, data] of run.trace.entries()) {
    const [guaranteed, fallible] = parts[index]!;
    const program = data.publicTranscript as Transcript["program"];
    const least = (measured: bigint) => leastBytesWritten(data.circuitId, program, measured);
    intent = intent.addCall(
      new L.ContractCallPrototype(
        data.contractAddress,
        data.circuitId,
        operation(data.contractAddress, data.circuitId),
        guaranteed && withGas(guaranteed, least, timeScale),
        fallible && withGas(fallible, least, timeScale),
        data.privateTranscriptOutputs,
        data.input,
        data.output,
        data.commCommData?.commCommRand ?? L.communicationCommitmentRandomness(),
        keyLocation(data.contractAddress, data.circuitId),
      ),
    );
    const side = guaranteed === undefined ? "fallible" : "guaranteed";
    const section = side === "fallible" ? segment : 0;
    const known_ = seen.get(data.contractAddress) ?? 0;
    seen.set(data.contractAddress, data.zswapLocalState.outputs.length);
    for (const { coinInfo, recipient } of data.zswapLocalState.outputs.slice(known_)) {
      const coin = L.decodeShieldedCoinInfo(coinInfo);
      if (recipient.is_left) {
        const key = L.decodeCoinPublicKey(recipient.left.bytes);
        // An output needs a ciphertext, but nothing checks who can read it.
        const encryption =
          key === known?.coinPublicKey ? known.encryptionPublicKey : L.sampleEncryptionPublicKey();
        add(
          side,
          L.ZswapOffer.fromOutput(
            L.ZswapOutput.new(coin, section, key, encryption),
            coin.type,
            coin.value,
          ),
        );
      } else {
        const to = L.decodeContractAddress(recipient.right.bytes);
        add(
          side,
          L.ZswapOffer.fromOutput(
            L.ZswapOutput.newContractOwned(coin, section, to),
            coin.type,
            coin.value,
          ),
        );
      }
    }
    if (data.zswapLocalState.inputs.length > 0)
      throw new Error("A contract spends its own coin, which the exchange never does");
    // What a contract sends another contract, that one receives in the same transaction. What it
    // sends a user, the user receives in an output of the same section's unshielded offer.
    for (const [[type, to], value] of data.finalQueryContext.effects.claimedUnshieldedSpends) {
      if (type.tag !== "unshielded" || to.tag !== "user") continue;
      if (!payUsers && to.address.toLowerCase() !== tipsTo?.toLowerCase())
        throw new Error("A call pays unshielded tokens to a user other than the settler's address");
      payouts[side].push({ value, owner: to.address, type: type.raw });
    }
  }
  // Payouts to users are outputs the wallet doesn't know to add.
  const unshielded = (outputs: L.UtxoOutput[]) =>
    outputs.length === 0 ? undefined : L.UnshieldedOffer.new([], outputs, []);
  intent.guaranteedUnshieldedOffer = unshielded(payouts.guaranteed);
  intent.fallibleUnshieldedOffer = unshielded(payouts.fallible);
  let tx = L.Transaction.fromParts(network, offers.guaranteed);
  tx = tx.addIntent({ tag: "specific", value: segment }, intent);
  if (offers.fallible !== undefined)
    tx = tx.addZswapOffer({ tag: "specific", value: segment }, offers.fallible);
  return tx;
}
