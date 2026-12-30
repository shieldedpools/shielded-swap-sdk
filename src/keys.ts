// Where proofs get their keys. An app serves the exchange's and the wrapper's `keys` and `zkir`
// directories, and the SDK checks every verifier key it's served against the one on chain, so
// whoever serves them can't swap a circuit. A wrong prover key only makes a proof that fails.
import type { KeyMaterialProvider } from "@midnightntwrk/dapp-connector-api";
import type * as L from "@midnightntwrk/ledger-v9";

import { toHex } from "./hex.ts";

/** Reads one file of a contract's build, such as `keys/settle.prover` or `zkir/settle.bzkir`. */
export type ZkFiles = (contract: "exchange" | "wrapper", file: string) => Promise<Uint8Array>;

/**
 * Fetches the exchange's build from `exchange` and the wrapper's from `wrapper`, absolute URLs of
 * directories holding each contract's `keys` and `zkir`, such as
 * `@shieldedpools/swap-sdk/artifacts/` and `@shieldedpools/contracts/artifacts/`.
 */
export function fetchZkFiles(urls: { exchange: string; wrapper: string }): ZkFiles {
  return async (contract, file) => {
    const url = new URL(file, urls[contract].endsWith("/") ? urls[contract] : `${urls[contract]}/`);
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Couldn't fetch ${url}: ${response.status}`);
    return new Uint8Array(await response.arrayBuffer());
  };
}

/** The key material for circuits at `${address}/${circuit}`, checked against what's deployed. */
export function keyMaterial(
  files: ZkFiles,
  contracts: { exchange: string; wrapper: string },
  deployedKey: (
    address: string,
    circuit: string,
  ) => Promise<L.ContractOperation["verifierKey"] | undefined>,
): KeyMaterialProvider & {
  lookupKey(location: string): Promise<L.ProvingKeyMaterial | undefined>;
} {
  const cache = new Map<string, Promise<Uint8Array>>();
  const read = (location: string, kind: "prover" | "verifier" | "zkir") => {
    const id = `${location}:${kind}`;
    let found = cache.get(id);
    if (found === undefined) {
      found = load(location, kind);
      cache.set(id, found);
      found.catch(() => cache.delete(id));
    }
    return found;
  };
  const load = async (location: string, kind: "prover" | "verifier" | "zkir") => {
    const [address, circuit] = location.split("/");
    const contract =
      address === contracts.exchange
        ? "exchange"
        : address === contracts.wrapper
          ? "wrapper"
          : undefined;
    if (contract === undefined || circuit === undefined || !/^\w+$/.test(circuit)) {
      throw new Error(`No keys for ${location}`);
    }
    const file = kind === "zkir" ? `zkir/${circuit}.bzkir` : `keys/${circuit}.${kind}`;
    const bytes = await files(contract, file);
    if (kind === "verifier") {
      const onChain = await deployedKey(address!, circuit);
      if (onChain === undefined || toHex(onChain) !== toHex(bytes)) {
        throw new Error(
          `The verifier key served for ${contract} ${circuit} isn't the one deployed`,
        );
      }
    }
    return bytes;
  };
  const isOurs = (location: string) =>
    location.startsWith(`${contracts.exchange}/`) || location.startsWith(`${contracts.wrapper}/`);
  return {
    getZKIR: (location) => read(location, "zkir"),
    getProverKey: (location) => read(location, "prover"),
    getVerifierKey: (location) => read(location, "verifier"),
    // The ledger's own circuits, such as Zswap's, are the prover's to supply.
    lookupKey: async (location) => {
      if (!isOurs(location)) return undefined;
      const [proverKey, verifierKey, ir] = await Promise.all([
        read(location, "prover"),
        read(location, "verifier"),
        read(location, "zkir"),
      ]);
      return { proverKey, verifierKey, ir };
    },
  };
}
