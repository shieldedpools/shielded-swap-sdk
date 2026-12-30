// Test helpers for the local network, for the SDK's live test and an app's local test wallet.
// They need Node and the wallet SDK, so they're kept out of src.
export { localNetwork, genesisSeed, type Network } from "./network.ts";
export {
  openWallet,
  settledState,
  syncedState,
  shieldedBalance,
  shieldedBalanceAtLeast,
  unshieldedAddressOf,
  type Wallet,
} from "./wallet.ts";
export { fakeConnector } from "./fake-connector.ts";
export { BUILDS, deployLocal, mintToken, shieldFor, wrappedColour, type Local } from "./deploy.ts";
export { fileZkFiles } from "./zk.ts";
