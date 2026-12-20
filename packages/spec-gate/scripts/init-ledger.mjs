/* global process, console, URL */
/**
 * Keeps `assets/init-ledger.json` in step with the files `spec-gate init`
 * renders. Run it through `npm run init-ledger` (it builds first, and reads
 * the compiled `dist/`):
 *
 *   npm run init-ledger -- --check
 *       exits 1 when the last entry is not the output of the assets in the
 *       tree, or the ledger breaks one of its rules; writes nothing.
 *   npm run init-ledger -- --check --release
 *       the same, and also exits 1 when the last entry names a version above
 *       the one in package.json; run it once the version is bumped.
 *   npm run init-ledger -- --version <x.y.z>
 *       records the output of the assets in the tree for the release that is
 *       being prepared: it replaces the last entry while that entry is still
 *       unreleased, appends one after a release, and refuses to rewrite an
 *       entry at or below the version in package.json.
 *
 * The output is the rendered files and, when the assets carry one, the text of
 * the `AGENTS.md` section (`assets/agents-md/section.md`).
 * `--assets <dir>` renders another assets directory (the `assets/` of an
 * older tag, extracted with `git archive`) instead of the one in the tree, and
 * `--file <path>` names another ledger file; both are for recomputing history.
 * CONTRIBUTING.md has the release step.
 */
import fs from "node:fs";
import {
  ALL_HARNESSES,
  entryHoldsOutput,
  ledgerFilesOf,
  ledgerInvariantProblems,
  ledgerSectionsOf,
  LEDGER_SCHEMA,
  loadAssets,
  packagedLedgerFile,
  parseLedger,
  planAgentsMd,
  planFiles,
  recordOutput,
  releaseProblems,
} from "../dist/init/index.js";

function fail(message) {
  console.error(`init-ledger: ${message}`);
  process.exit(1);
}

const args = process.argv.slice(2);
function option(name) {
  const at = args.indexOf(name);
  if (at === -1) return undefined;
  const value = args[at + 1];
  if (value === undefined || value.startsWith("--")) {
    fail(`${name} needs a value`);
  }
  return value;
}
for (const arg of args) {
  if (
    arg.startsWith("--") &&
    !["--check", "--release", "--version", "--assets", "--file"].includes(arg)
  ) {
    fail(`unknown option ${arg}`);
  }
}
const check = args.includes("--check");
const release = args.includes("--release");
if (release && !check) fail("--release goes with --check");
const version = option("--version");
const assetsDir = option("--assets");
const ledgerFile = option("--file") ?? packagedLedgerFile();

const pkg = JSON.parse(
  fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"),
);
const assets = assetsDir === undefined ? loadAssets() : loadAssets(assetsDir);
const rendered = ledgerFilesOf(planFiles(assets, ALL_HARNESSES));
// The assets of a release that shipped no AGENTS.md section render none.
const renderedSections = ledgerSectionsOf(
  assets.section === undefined ? undefined : planAgentsMd(assets),
);

let ledger;
try {
  ledger = parseLedger(fs.readFileSync(ledgerFile, "utf8"));
} catch (err) {
  if (err.code !== "ENOENT" || check) {
    fail(`the ledger file cannot be used: ${err.message}`);
  }
  ledger = { schema: LEDGER_SCHEMA, entries: [] };
}

if (check) {
  const problems = ledgerInvariantProblems(ledger);
  const last = ledger.entries[ledger.entries.length - 1];
  if (!entryHoldsOutput(last, rendered, renderedSections)) {
    problems.push(
      "the last entry is not the output of the assets; run `npm run init-ledger -- --version <the release being prepared>`",
    );
  }
  if (release) problems.push(...releaseProblems(ledger, pkg.version));
  if (problems.length > 0) fail(problems.join("; "));
  console.log("init-ledger: up to date");
} else {
  if (version === undefined) fail("--version <x.y.z> or --check is required");
  let next;
  try {
    next = recordOutput(
      ledger,
      version,
      rendered,
      pkg.version,
      renderedSections,
    );
  } catch (err) {
    fail(err.message);
  }
  if (next === ledger) {
    console.log("init-ledger: the last entry already holds this output");
  } else {
    fs.writeFileSync(ledgerFile, `${JSON.stringify(next, null, 2)}\n`);
    console.log(`init-ledger: recorded ${version}`);
  }
}
