// The local network that compose.yml runs, which the live test uses, and an app's local test wallet
// can. The environment can point at another.
export interface Network {
  id: string;
  node: string;
  indexerHttp: string;
  indexerWs: string;
  proofServer: string;
}

export const localNetwork: Network = {
  id: "undeployed",
  node: process.env.MIDNIGHT_NODE ?? "http://127.0.0.1:9944",
  indexerHttp: process.env.MIDNIGHT_INDEXER ?? "http://127.0.0.1:8088/api/v4/graphql",
  indexerWs: process.env.MIDNIGHT_INDEXER_WS ?? "ws://127.0.0.1:8088/api/v4/graphql/ws",
  proofServer: process.env.PROOF_SERVER ?? "http://127.0.0.1:6300",
};

/**
 * A genesis seed the dev preset funds with NIGHT, DUST and shielded tokens: 0x00..0n. Seed 1 is
 * taken by the contract's own network test, so these tests use another.
 */
export const genesisSeed = (n: number) => n.toString(16).padStart(64, "0");
