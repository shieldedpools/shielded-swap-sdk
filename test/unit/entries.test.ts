// What each of the SDK's entries loads before it runs: every module its imports reach, followed
// into the packages it uses, as a bundler follows them. Dynamic imports are left out, as a bundler
// splits them off to load later. `/light` must reach no WebAssembly at all, and `/read` only the
// contract's runtime, never the ledger. The entries must also hand out the same objects.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";

import ts from "typescript";

import * as history from "../../src/history/index.ts";
import * as root from "../../src/index.ts";
import * as light from "../../src/light.ts";
import * as read from "../../src/read.ts";
import * as settle from "../../src/settle.ts";

const ROOT = join(import.meta.dirname, "../..");

// The file a package's entry is, as a bundler for the browser resolves it: by its exports' browser,
// import or default condition, or its module or main.
function packageEntry(dir: string, subpath: string): string {
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
    exports?: unknown;
    main?: string;
    module?: string;
  };
  const pick = (target: unknown): string | undefined => {
    if (typeof target === "string") return target;
    if (target === null || typeof target !== "object") return undefined;
    const t = target as Record<string, unknown>;
    for (const key of ["browser", "import", "default"]) {
      const found = key in t ? pick(t[key]) : undefined;
      if (found !== undefined) return found;
    }
    return undefined;
  };
  const exports = pkg.exports as Record<string, unknown> | string | undefined;
  let target: string | undefined;
  if (typeof exports === "string") target = subpath === "." ? exports : undefined;
  else if (exports !== undefined)
    target = "." in exports || subpath !== "." ? pick(exports[subpath]) : pick(exports);
  else target = subpath === "." ? (pkg.module ?? pkg.main ?? "index.js") : subpath;
  if (target === undefined) throw new Error(`Can't resolve ${subpath} of ${dir}`);
  return join(dir, target);
}

// A bare specifier's package name and the file it resolves to from `from`.
function resolveBare(specifier: string, from: string): { name: string; file: string } {
  const parts = specifier.split("/");
  const name = specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
  const rest = specifier.slice(name.length);
  for (let dir = dirname(from); ; dir = dirname(dir)) {
    const candidate = join(dir, "node_modules", name);
    if (existsSync(join(candidate, "package.json")))
      return { name, file: packageEntry(candidate, rest === "" ? "." : `.${rest}`) };
    if (dirname(dir) === dir) throw new Error(`Can't find ${specifier} from ${from}`);
  }
}

// The specifiers a module imports statically: type-only imports and exports are left out, as
// they're erased; `import { type A }` is kept, as it can leave an import behind.
function staticImports(file: string): { specifiers: string[]; dynamic: string[] } {
  const text = readFileSync(file, "utf8");
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false);
  const specifiers: string[] = [];
  const dynamic: string[] = [];
  for (const s of source.statements) {
    if (ts.isImportDeclaration(s) && !s.importClause?.isTypeOnly)
      specifiers.push((s.moduleSpecifier as ts.StringLiteral).text);
    if (ts.isExportDeclaration(s) && s.moduleSpecifier !== undefined && !s.isTypeOnly)
      specifiers.push((s.moduleSpecifier as ts.StringLiteral).text);
  }
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] !== undefined &&
      ts.isStringLiteral(node.arguments[0])
    )
      dynamic.push(node.arguments[0].text);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { specifiers, dynamic };
}

/** Every file and package an entry loads before it runs, and what it imports dynamically. */
function graph(entry: string) {
  const files = new Set<string>();
  const packages = new Set<string>();
  const dynamic = new Set<string>();
  const walk = (file: string) => {
    if (files.has(file)) return;
    files.add(file);
    if (file.endsWith(".wasm") || file.endsWith(".json")) return;
    const found = staticImports(file);
    for (const d of found.dynamic) dynamic.add(`${file.slice(ROOT.length + 1)} -> ${d}`);
    for (const specifier of found.specifiers) {
      if (isBuiltin(specifier)) continue;
      if (specifier.startsWith(".")) {
        walk(resolve(dirname(file), specifier));
        continue;
      }
      const { name, file: target } = resolveBare(specifier, file);
      packages.add(name);
      walk(target);
    }
  };
  walk(join(ROOT, entry));
  return { files, packages, dynamic };
}

const inOwnSource = (files: Set<string>) =>
  [...files].filter((f) => !f.includes("node_modules")).map((f) => f.slice(ROOT.length + 1));

describe("the SDK's entries", () => {
  it("/light loads no WebAssembly, runtime, ledger or compiled contract", () => {
    const { files, packages, dynamic } = graph("src/light.ts");
    assert.deepEqual([...packages].sort(), ["@scure/base"]);
    for (const file of files) {
      assert.ok(!file.endsWith(".wasm"), file);
      assert.ok(!file.includes("contract/managed"), file);
    }
    // Its own modules, none of which reads the chain or sends.
    for (const file of inOwnSource(files))
      assert.match(
        file,
        /^src\/(light|address|constants|hex|indexer|math|route|swapError|history\/(figures|market|historyClient|historyWire|feedSource|valuation|pairPrice))\.ts$/,
      );
    // The chain is read only if the page falls back to it, and what that needs is loaded then.
    assert.deepEqual([...dynamic], ["src/history/feedSource.ts -> ./poolStatsFeed.ts"]);
  });

  it("/read loads the contract's runtime and never the ledger", () => {
    const { files, packages } = graph("src/read.ts");
    assert.ok(packages.has("@midnightntwrk/compact-runtime-v1"));
    assert.ok(packages.has("@midnightntwrk/onchain-runtime-v4"));
    for (const name of packages) {
      assert.doesNotMatch(name, /^@midnightntwrk\/(ledger|zkir|wallet)/, name);
      assert.doesNotMatch(name, /^@shieldedpools\/|^@midnight-ntwrk\//, name);
    }
    for (const file of inOwnSource(files))
      assert.match(
        file,
        /^(src\/(read|exchangeState|hex|indexer|math|constants|poolInfo)\.ts|contract\/managed\/shielded-dex\/contract\/index\.js)$/,
      );
  });

  it("as built, when they are: the same of dist/light.js and dist/read.js", { skip: !existsSync(join(ROOT, "dist/light.js")) && "Not built" }, () => {
    const built = graph("dist/light.js");
    assert.deepEqual([...built.packages].sort(), ["@scure/base"]);
    for (const file of built.files) assert.ok(!file.endsWith(".wasm") && !file.includes("contract/managed"), file);
    const reading = graph("dist/read.js");
    for (const name of reading.packages)
      assert.doesNotMatch(name, /^@midnightntwrk\/(ledger|zkir|wallet)|^@shieldedpools\/|^@midnight-ntwrk\//, name);
  });

  it("the root still loads the ledger, for sending", () => {
    assert.ok(graph("src/index.ts").packages.has("@midnightntwrk/ledger-v9"));
  });

  it("hand out the same objects, so instanceof and identity hold across them", () => {
    const others: Record<string, unknown>[] = [root, history, settle, read];
    for (const [name, value] of Object.entries(light)) {
      const found = others.filter((o) => name in o);
      for (const o of found) assert.equal(o[name], value, name);
    }
    assert.ok(new root.SwapError("x", "failed") instanceof light.SwapError);
    assert.ok(new light.SwapError("x", "failed") instanceof settle.SwapError);
    // What /light gives of the root and /history: everything it shares with them, by name.
    for (const name of ["SwapError", "bestRoute", "quoteSwap", "MAX_U64", "LOCKED_SHARES", "MAX_ORDERS"])
      assert.ok(name in light && name in root, name);
    for (const name of ["FeedSource", "MarketWatch", "ServedFigures", "DAY", "pairKey", "pairTotals"])
      assert.ok(name in light && name in history, name);
  });

  it("keep everything the root and /history gave before", () => {
    // The root's and /history's values as of 0.2.0: nothing may go.
    const rootBefore = [
      "LOCKED_SHARES", "MAX_ORDERS", "MAX_U64", "SwapError", "Tracker", "addLiquidity", "bestRoute",
      "cancelOrder", "collect", "connectorProviders", "createPool", "fetchZkFiles", "followOrder",
      "isqrt", "limitOrder", "liquidityOf", "liquidityTips", "listPools", "openExchange",
      "parseShieldedAddress", "parseTicket", "placeOrders", "placed", "quoteDeposit", "quoteSwap",
      "quoteWithdrawal", "RANGE_UNIT", "rangeBetween", "readPool", "refreshPools", "removeLiquidity",
      "requeue", "settleEntry", "shareValue", "spotPrice", "ticketStatus", "withdrawalTips",
    ];
    for (const name of rootBefore) assert.ok(name in root, name);
    const historyBefore = [
      "checkShape", "DAY", "HOUR", "pairKey", "pairTotals", "PoolStats", "PRICE_POINTS",
      "SNAPSHOT_VERSION", "STATS_SHAPE", "TRADE_CAP", "TVL_BUCKET", "TVL_POINTS", "WEEK", "FEED_SHAPE",
      "PoolFeed", "dayChange", "dayRange", "INTERVALS", "invert", "pairCandles", "pairHistory",
      "priceNumber", "ticketId", "TRADE_PAGE", "tradeRows", "tradesBack", "candleHead", "dayPrices",
      "readSettlement", "sliceCandles", "sliceTvl", "wireDayRange", "wireLifetime", "wirePair",
      "wireSettlement", "wireStats", "wireTrade", "SDL", "askFigures", "askSettlements",
      "DayFeesWatch", "HistoryClient", "MARKET_QUERY", "MarketWatch", "PairWatch", "sameDayFees",
      "SETTLEMENT_HEIGHTS", "SETTLEMENTS_QUERY", "STALE_MS", "unusable", "whyUnusable", "FeedSource",
      "GRACE_MS", "pairFor", "valuationOf", "pairPrice", "fromHex", "toHex", "query", "rangeBetween",
      "settleOrder", "spotPrice",
    ];
    for (const name of historyBefore) assert.ok(name in history, name);
  });
});
