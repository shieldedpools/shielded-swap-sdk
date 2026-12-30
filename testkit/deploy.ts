// Deploys the test token, the wrapper and the exchange to the local network, and gives a wallet
// wrapped coins to trade, for tests and an app's local setup. Each contract is deployed with no
// maintenance authority, as a real deployment is, so the SDK accepts it.
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import * as R from "@midnightntwrk/compact-runtime-v1";
import * as L from "@midnightntwrk/ledger-v9";
import { WalletTransaction } from "@midnightntwrk/wallet-sdk-abstractions";
import { DefaultForkSchedule } from "@midnightntwrk/wallet-sdk-facade";

import { assemble, keyLocation, type Module, runCircuit } from "../src/assemble.ts";
import { ledgerParameters } from "../src/connector.ts";
import { contractState, type Indexer, transactionsById } from "../src/indexer.ts";
import { fromHex, randomBytes, toHex } from "../src/hex.ts";
import {
  settledState,
  syncedState,
  unwrapFinalized,
  userAddressBytes,
  type Wallet,
} from "./wallet.ts";

const V9 = DefaultForkSchedule.v9;
const TTL_MS = 30 * 60 * 1000;
const ttl = () => new Date(Date.now() + TTL_MS);
const require_ = (specifier: string) => fileURLToPath(import.meta.resolve(specifier));

/** Where each contract's build is. */
export const BUILDS = {
  token: path.resolve(import.meta.dirname, "managed/token"),
  wrapper: path.resolve(
    path.dirname(require_("@shieldedpools/contracts/contract-info.json")),
    "..",
  ),
  exchange: path.resolve(import.meta.dirname, "../contract/managed/shielded-dex"),
};

export const indexerOf = (wallet: Wallet): Indexer => ({
  http: wallet.network.indexerHttp,
  ws: wallet.network.indexerWs,
});

const load = async (dir: string) =>
  (await import(pathToFileURL(path.join(dir, "contract/index.js")).href)) as Module;
type Deployable = new (w: object) => {
  initialState(
    context: unknown,
    ...args: unknown[]
  ): Promise<{ currentContractState: R.ContractState }>;
};

async function waitForTransaction(wallet: Wallet, id: string) {
  const deadline = Date.now() + 5 * 60 * 1000;
  while (Date.now() < deadline) {
    const found = (await transactionsById(indexerOf(wallet), [id])).get(id);
    if (found !== undefined) {
      if (found.status !== "SUCCESS") throw new Error(`Transaction ${id} ended ${found.status}`);
      await settledState(wallet);
      return found;
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error(`Transaction ${id} never landed`);
}

async function submit(wallet: Wallet, recipe: Parameters<Wallet["facade"]["signRecipe"]>[0]) {
  const signed = await wallet.facade.signRecipe(recipe, (payload) =>
    wallet.keystore.signDataAsync(payload),
  );
  const tx = unwrapFinalized(await wallet.facade.finalizeRecipe(signed));
  await wallet.facade.submitTransaction(WalletTransaction.adopt("Finalized", tx, V9));
  return waitForTransaction(wallet, tx.identifiers()[0]!);
}

// The wallet values its DUST at the newest block's time, so on a network just started it has none.
async function feeCovered(
  wallet: Wallet,
  tx: Parameters<Wallet["facade"]["estimateTransactionFee"]>[0],
): Promise<void> {
  const deadline = Date.now() + 5 * 60_000;
  for (;;) {
    try {
      await wallet.facade.estimateTransactionFee(tx, { ttl: ttl() });
      return;
    } catch (error) {
      if (!/insufficient funds/i.test(String(error)) || Date.now() >= deadline) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
}

/** Deploys the build in `dir` with these constructor arguments, and returns its address. */
export async function deployContract(
  wallet: Wallet,
  dir: string,
  args: unknown[] = [],
): Promise<string> {
  await settledState(wallet);
  const Contract = (await load(dir)).Contract as unknown as Deployable;
  const { shielded } = await syncedState(wallet);
  const context = R.createConstructorContext({}, shielded.coinPublicKey.toHexString());
  const { currentContractState } = await new Contract({}).initialState(context, ...args);
  const state = L.ContractState.deserialize(currentContractState.serialize());
  for (const circuit of state.operations()) {
    const operation = state.operation(circuit)!;
    operation.verifierKey = fs.readFileSync(path.join(dir, "keys", `${String(circuit)}.verifier`));
    state.setOperation(circuit, operation);
  }
  state.maintenanceAuthority = new L.ContractMaintenanceAuthority([], 1, 0n);
  const deployment = new L.ContractDeploy(state);
  const tx = L.Transaction.fromParts(
    wallet.network.id,
    undefined,
    undefined,
    L.Intent.new(ttl()).addDeploy(deployment),
  );
  const handle = WalletTransaction.adopt("Unproven", tx, V9);
  await feeCovered(wallet, handle);
  await submit(wallet, await wallet.facade.balanceUnprovenTransaction(handle, { ttl: ttl() }));
  return deployment.address;
}

// Proves with the proof server, reading each contract's keys from its build.
function prover(wallet: Wallet, dirs: Map<string, string>): L.ProvingProvider {
  const material = (location: string): L.ProvingKeyMaterial | undefined => {
    const [address, circuit] = location.split("/");
    const dir = dirs.get(address ?? "");
    if (dir === undefined || circuit === undefined) return undefined;
    return {
      proverKey: fs.readFileSync(path.join(dir, "keys", `${circuit}.prover`)),
      verifierKey: fs.readFileSync(path.join(dir, "keys", `${circuit}.verifier`)),
      ir: fs.readFileSync(path.join(dir, "zkir", `${circuit}.bzkir`)),
    };
  };
  const post = async (route: string, body: Uint8Array) => {
    for (let attempt = 1; ; attempt++) {
      const response = await fetch(new URL(route, wallet.network.proofServer), {
        method: "POST",
        body: new Uint8Array(body),
      });
      if ((response.status === 429 || response.status === 503) && attempt < 120) {
        await new Promise((resolve) => setTimeout(resolve, 5_000));
        continue;
      }
      if (!response.ok)
        throw new Error(
          `The proof server's ${route} answered ${response.status}: ${await response.text()}`,
        );
      return new Uint8Array(await response.arrayBuffer());
    }
  };
  return {
    check: async (preimage, location) =>
      L.parseCheckResult(
        await post("/check", L.createCheckPayload(preimage, material(location)?.ir)),
      ),
    prove: async (preimage, location, binding) =>
      post("/prove", L.createProvingPayload(preimage, binding, material(location))),
    lookupKey: async (location) => material(location),
  };
}

/**
 * Calls a circuit of a test contract as `wallet`, which balances and pays for it. `contracts` maps
 * each address the call reaches to its build.
 */
export async function callContract(
  wallet: Wallet,
  contracts: Map<string, string>,
  target: string,
  circuit: string,
  args: unknown[],
) {
  await settledState(wallet);
  const indexer = indexerOf(wallet);
  const modules = new Map<string, Module>();
  for (const [address, dir] of contracts) modules.set(address, await load(dir));
  const state = async (address: string) =>
    L.ContractState.deserialize(fromHex((await contractState(indexer, address))!));
  const { shielded } = await syncedState(wallet);
  const me = {
    coinPublicKey: shielded.coinPublicKey.toHexString(),
    encryptionPublicKey: shielded.encryptionPublicKey.toHexString(),
  };
  const run = await runCircuit(modules, state, target, me.coinPublicKey, circuit, args);
  const operations = new Map<string, L.ContractOperation>();
  for (const address of contracts.keys()) {
    const s = await state(address);
    for (const c of s.operations())
      operations.set(keyLocation(address, String(c)), s.operation(c)!);
  }
  const tx = assemble(
    run,
    {
      network: wallet.network.id,
      params: await ledgerParameters(indexer),
      ttl: ttl(),
      known: me,
      payUsers: true,
    },
    (a, c) => operations.get(keyLocation(a, c))!,
  );
  const proven = await tx.prove(prover(wallet, contracts), L.CostModel.initialCostModel());
  const recipe = await wallet.facade.balanceUnboundTransaction(
    WalletTransaction.adopt("Unbound", proven, V9),
    { ttl: ttl() },
  );
  return { result: run.result, landed: await submit(wallet, recipe) };
}

export interface Local {
  token: string;
  wrapper: string;
  exchange: string;
  /** The test token's raw type, as an unshielded token. */
  TOKEN: string;
  NIGHT: string;
}

/** Deploys a test token, a wrapper and an exchange that calls it. */
export async function deployLocal(wallet: Wallet): Promise<Local> {
  const token = await deployContract(wallet, BUILDS.token);
  const wrapper = await deployContract(wallet, BUILDS.wrapper);
  const exchange = await deployContract(wallet, BUILDS.exchange, [{ bytes: fromHex(wrapper) }]);
  return { token, wrapper, exchange, TOKEN: tokenRaw(token), NIGHT: L.nativeToken().raw };
}

/** The raw type of the test token minted by the contract at `token`. */
export const tokenRaw = (token: string) => L.rawTokenType(padded("shielded-dex:e2e-token"), token);
const padded = (text: string) => {
  const bytes = new Uint8Array(32);
  bytes.set(new TextEncoder().encode(text));
  return bytes;
};

/** Mints `amount` of the test token to `wallet`'s unshielded address. */
export const mintToken = (wallet: Wallet, local: Local, amount: bigint) =>
  callContract(wallet, new Map([[local.token, BUILDS.token]]), local.token, "mint", [
    amount,
    { bytes: userAddressBytes(wallet) },
  ]);

/** Wraps `amount` of the unshielded token `raw` into a shielded coin for `wallet`. */
export const shieldFor = (wallet: Wallet, local: Local, raw: string, amount: bigint) =>
  syncedState(wallet).then(({ shielded }) =>
    callContract(wallet, new Map([[local.wrapper, BUILDS.wrapper]]), local.wrapper, "shield", [
      fromHex(raw),
      amount,
      randomBytes(32),
      {
        is_left: true,
        left: { bytes: fromHex(shielded.coinPublicKey.toHexString()) },
        right: { bytes: new Uint8Array(32) },
      },
    ]),
  );

/** The colour of the wrapped form of `raw`. */
export const wrappedColour = (local: Local, raw: string) =>
  L.rawTokenType(fromHex(raw), local.wrapper);
export { toHex };
