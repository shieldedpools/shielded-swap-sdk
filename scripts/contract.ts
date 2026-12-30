// Copies the exchange's build into this package from its release on npm, so the SDK runs and ships the
// very contract it was tested against, with one copy of the Compact runtime. To work on both, set
// SWAP_CONTRACT_DIR to a checkout of shielded-swap-contract, whose build is copied instead.
import * as fs from "node:fs";
import * as path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const repo = path.resolve(
  root,
  process.env.SWAP_CONTRACT_DIR ?? "node_modules/@shieldedpools/swap",
);
const from = path.join(repo, "contract/managed/shielded-dex");
const to = path.join(root, "contract/managed/shielded-dex");
if (!fs.existsSync(path.join(from, "contract/index.js"))) {
  throw new Error(
    `No build of the exchange at ${from}: run \`npm ci\`, or if SWAP_CONTRACT_DIR is set, ` +
      "`npm run build` there",
  );
}
// Cleared first, so a circuit the build no longer has doesn't ship with stale keys.
fs.rmSync(to, { recursive: true, force: true });
for (const dir of ["compiler", "contract", "keys", "zkir"]) {
  fs.cpSync(path.join(from, dir), path.join(to, dir), { recursive: true });
}
console.log(`Copied the exchange's build to ${path.relative(process.cwd(), to)}`);
