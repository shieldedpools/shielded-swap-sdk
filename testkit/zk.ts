import * as fs from "node:fs";
import * as path from "node:path";

import type { ZkFiles } from "../src/keys.ts";
import { BUILDS } from "./deploy.ts";

/** The contracts' keys read from their builds on disk, where an app would fetch them. */
export const fileZkFiles: ZkFiles = async (contract, file) =>
  new Uint8Array(
    fs.readFileSync(path.join(contract === "exchange" ? BUILDS.exchange : BUILDS.wrapper, file)),
  );
