// Stands in for a browser wallet, backed by the Node wallet in wallet.ts. It shows that the SDK's
// connector path works on a real chain with real proofs. It can't show that a real wallet behaves
// like this one: only the methods the SDK calls are here, and they act as a wallet could.
import { inspect } from "node:util";

import type { ConnectedAPI, KeyMaterialProvider } from "@midnightntwrk/dapp-connector-api";
import * as ledger from "@midnightntwrk/ledger-v9";
import { WalletTransaction } from "@midnightntwrk/wallet-sdk-abstractions";
import {
  MidnightBech32m,
  ShieldedCoinPublicKey,
  ShieldedEncryptionPublicKey,
} from "@midnightntwrk/wallet-sdk-address-format";
import { DefaultForkSchedule } from "@midnightntwrk/wallet-sdk-facade";
import { hex } from "@scure/base";

import { settledState, syncedState, unwrapFinalized, type Wallet } from "./wallet.ts";

type Recipe = Parameters<Wallet["facade"]["signRecipe"]>[0];

const V9 = DefaultForkSchedule.v9;
const TX_TTL_MS = 30 * 60 * 1000;
const ttl = () => new Date(Date.now() + TX_TTL_MS);

/** Proves with the keys the SDK hands over, as a wallet has to, rather than reading them itself. */
function provingProvider(proofServer: string, keys: KeyMaterialProvider) {
  // The proof server has the ledger's own circuits, which the SDK can't supply.
  const material = async (location: string) => {
    if (location.startsWith("midnight/")) return undefined;
    const [ir, proverKey, verifierKey] = await Promise.all([
      keys.getZKIR(location),
      keys.getProverKey(location),
      keys.getVerifierKey(location),
    ]);
    return { ir, proverKey, verifierKey };
  };
  const post = async (route: string, body: Uint8Array) => {
    // The proof server's queue is bounded and answers 429 when full, so wait and retry.
    for (let attempt = 1; ; attempt++) {
      const response = await fetch(new URL(route, proofServer), {
        method: "POST",
        body: new Uint8Array(body),
        headers: { "content-type": "application/octet-stream" },
      });
      if ((response.status === 429 || response.status === 503) && attempt < 120) {
        await new Promise((resolve) => setTimeout(resolve, 5_000));
        continue;
      }
      if (!response.ok)
        throw new Error(`Proof server returned ${response.status}: ${await response.text()}`);
      return new Uint8Array(await response.arrayBuffer());
    }
  };
  return {
    check: async (preimage: Uint8Array, location: string) =>
      ledger.parseCheckResult(
        await post("/check", ledger.createCheckPayload(preimage, (await material(location))?.ir)),
      ),
    prove: async (preimage: Uint8Array, location: string, binding?: bigint) =>
      post("/prove", ledger.createProvingPayload(preimage, binding, await material(location))),
  };
}

// The wallet SDK's prover doesn't retry when the proof server is busy, and two transactions
// balanced at once would pick the same coins, so this wallet does one at a time, as a real one
// asks its user one at a time.
let queue: Promise<unknown> = Promise.resolve();
const oneAtATime = <T>(work: () => Promise<T>): Promise<T> => {
  const result = queue.then(work, work);
  queue = result.catch(() => undefined);
  return result;
};

export function fakeConnector(wallet: Wallet): ConnectedAPI {
  const { network } = wallet;
  const seal = async (recipe: Recipe) => {
    const signed = await wallet.facade.signRecipe(recipe, (payload) =>
      wallet.keystore.signDataAsync(payload),
    );
    return {
      tx: hex.encode(unwrapFinalized(await wallet.facade.finalizeRecipe(signed)).serialize()),
    };
  };
  const connector: Partial<ConnectedAPI> = {
    getConfiguration: async () => ({
      indexerUri: network.indexerHttp,
      indexerWsUri: network.indexerWs,
      substrateNodeUri: network.node,
      networkId: network.id,
    }),
    getShieldedAddresses: async () => {
      const { shielded } = await syncedState(wallet);
      return {
        shieldedAddress: MidnightBech32m.encode(network.id, shielded.address).asString(),
        shieldedCoinPublicKey: ShieldedCoinPublicKey.codec
          .encode(network.id, shielded.coinPublicKey)
          .asString(),
        shieldedEncryptionPublicKey: ShieldedEncryptionPublicKey.codec
          .encode(network.id, shielded.encryptionPublicKey)
          .asString(),
      };
    },
    getUnshieldedAddress: async () => {
      const { unshielded } = await syncedState(wallet);
      return {
        unshieldedAddress: MidnightBech32m.encode(network.id, unshielded.address).asString(),
      };
    },
    getShieldedBalances: async () => (await syncedState(wallet)).shielded.balances,
    getUnshieldedBalances: async () => (await syncedState(wallet)).unshielded.balances,
    getDustBalance: async () => {
      const { dust } = await syncedState(wallet);
      return { cap: dust.balance(new Date()), balance: dust.balance(new Date()) };
    },
    getProvingProvider: async (keys) => provingProvider(network.proofServer, keys),
    balanceUnsealedTransaction: (tx) =>
      oneAtATime(async () => {
        await settledState(wallet);
        const unsealed = ledger.Transaction.deserialize(
          "signature",
          "proof",
          "pre-binding",
          hex.decode(tx),
        );
        const handle = WalletTransaction.adopt("Unbound", unsealed, V9);
        return seal(await wallet.facade.balanceUnboundTransaction(handle, { ttl: ttl() }));
      }),
    balanceSealedTransaction: (tx) =>
      oneAtATime(async () => {
        await settledState(wallet);
        const sealed = ledger.Transaction.deserialize(
          "signature",
          "proof",
          "binding",
          hex.decode(tx),
        );
        const handle = WalletTransaction.adopt("Finalized", sealed, V9);
        return seal(await wallet.facade.balanceFinalizedTransaction(handle, { ttl: ttl() }));
      }),
    submitTransaction: async (tx) => {
      const sealed = ledger.Transaction.deserialize(
        "signature",
        "proof",
        "binding",
        hex.decode(tx),
      );
      try {
        await wallet.facade.submitTransaction(WalletTransaction.adopt("Finalized", sealed, V9));
      } catch (error) {
        // The wallet SDK wraps the node's reason a few levels down, so name the whole chain.
        const chain: string[] = [];
        for (
          let e: unknown = error;
          e !== undefined && chain.length < 8;
          e = (e as { cause?: unknown }).cause
        ) {
          chain.push(e instanceof Error ? `${e.name}: ${e.message}` : JSON.stringify(e));
        }
        const detail = inspect(error, { depth: 12 }).replace(/\s+/g, " ").slice(0, 4000);
        throw new Error(`The node refused the transaction: ${chain.join(" <- ")}: ${detail}`, {
          cause: error,
        });
      }
    },
  };
  return connector as ConnectedAPI;
}
