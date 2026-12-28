#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { Command } from "commander";
import { checkPath, checkText, summarize } from "./engine.js";
import { defaultConfig, loadConfig } from "./config.js";
import { allPacks, packsByFilter } from "./packs/registry.js";
import { renderText } from "./cli-render.js";
import { resolvePatternAnchor } from "./util/pattern-anchor.js";
import { isInside, resolvesInside } from "./util/path-containment.js";
import { sanitizeForLine, sanitizeForTerminal } from "./util/terminal.js";
import { classifyStdoutError } from "./stdout-error.js";
import {
  noStdinContentError,
  readStdin,
  stdinFirstByteTimeoutMs,
} from "./stdin.js";
import type { CheckSummary, NotScannedEntry } from "./types.js";

// A failed write to stdout is handled by kind, see ./stdout-error.ts: a
// reader that went away ends the run with the verdict code and no output,
// any other error is one stderr line and exit 2. The handler lives here, in
// the CLI entry point only, so nothing that imports the checks inherits it.
process.stdout.on("error", (err: NodeJS.ErrnoException) => {
  const outcome = classifyStdoutError(err, process.exitCode);
  if (outcome.stderrLine !== null) {
    process.stderr.write(outcome.stderrLine + "\n");
  }
  process.exit(outcome.exitCode);
});

// One stderr error line for the catch sites below: control characters
// become visible escapes through sanitizeForTerminal, and a literal
// newline is escaped to `\n` as well, because a stderr error is one line
// by contract (see the module comment above) and a path or rule message
// must not be able to forge a second line or drive the terminal.
function writeStderrError(prefix: string, message: string): void {
  const oneLine = sanitizeForLine(message);
  process.stderr.write(`${prefix}: ${oneLine}\n`);
}

const program = new Command();

program
  .name("slop-detector")
  .description("Configurable AI-slop linter for PRs and content")
  .version(readVersion());

// Commander echoes the offending argv token back into every parse-error
// message (unknown option, unknown command, the "Did you mean" suggestion,
// a missing argument, excess arguments) and writes that message straight to
// stderr. All of those go through `outputError`, so sanitising it here is
// what stops a hostile argv byte from driving the terminal. The setting is
// applied BEFORE the subcommands are added so `check` and `list-rules`
// inherit it; the help channel (`writeOut`) and every exit code are left
// untouched.
//
// `sanitizeForTerminal` covers the C0 controls, DEL, the C1 controls and the
// Unicode line/paragraph separators, but leaves the zero-width and
// bidirectional formatting controls (the ones that spoof a path or a
// filename) visible; those get the same `\uNNNN` treatment here. Both passes
// leave `\n` alone, so the trailing newline commander appends is kept and a
// multi-line message such as "error: unknown command 'x'\n(Did you mean ...)"
// comes out as the same lines with each control byte shown as an escape.
const COMMANDER_INVISIBLE_CONTROLS = new RegExp(
  "[\\u200b-\\u200f\\u202a-\\u202e\\u2060-\\u2064\\u2066-\\u2069\\ufeff]",
  "g",
);
program.configureOutput({
  outputError: (str, write) =>
    write(
      sanitizeForTerminal(str).replace(
        COMMANDER_INVISIBLE_CONTROLS,
        (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
      ),
    ),
});

// `check`'s argv shape (`[paths...]`, `--pack`, `--config`, `--stdin-path`) is
// prescribed verbatim by orchestrator-workflow's installed implementer
// prompt (`packages/orchestrator-workflow/assets/agents/implementer.md`,
// its pre-return review-slop bullet), so it is a published interface, not
// an internal one: `test/cli.test.ts` runs those exact argv shapes end to
// end, which makes an arity or flag change here fail a test instead of
// only leaving that prompt stale.
program
  .command("check [paths...]")
  .description(
    "Scan one or more files/directories, or stdin (use '-' or omit every path), for slop",
  )
  .option("-c, --config <file>", "Path to slop.config.yml / .json")
  .option(
    "-p, --pack <pack>",
    // Repeatable single-value option, not a variadic
    // `<packs...>`: a variadic option greedily consumes every
    // following bare token, including this same command's positional
    // `[paths...]`, so `check --pack review-slop fileA fileB` would
    // swallow `fileA`/`fileB` as pack names instead of scanning them.
    // `-p a -p b`, or a single `-p a,b` (still comma-split below),
    // both still work; only the bare-space-separated `-p a b` form
    // (never documented or tested) is gone.
    "Only run this pack (comma-separated for more than one); repeat -p/--pack for more",
    (value: string, previous: string[]) => [...previous, value],
    [] as string[],
  )
  .option("-f, --format <fmt>", "Output format: text | json", "text")
  .option(
    "--fail-on <level>",
    // Refused in `normalizeFailOn`, not through commander's
    // `choices()`: a `choices()` rejection is one of commander's own
    // parse errors and exits 1, while every refused value of this
    // command (unknown pack, unusable config, empty stdin) exits 2 as
    // a usage error.
    "Severity that fails the run: block | warn",
    "block",
  )
  .option("--explain", "Print rule rationale alongside each violation")
  .option(
    "--stdin-path <path>",
    "Filename to assume when reading stdin (no positional path given)",
    "<stdin>",
  )
  .action(async (rawPaths: string[], opts, command: Command) => {
    try {
      await runCheck(rawPaths, opts, command);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      writeStderrError("slop-detector", msg);
      process.exit(2);
    }
  });

program
  .command("list-rules")
  .description(
    "List all rules with their pack, default severity, and rationale",
  )
  .option("-f, --format <fmt>", "Output format: text | json", "text")
  // The same refusal as `check`'s: one stderr line, exit 2, nothing on
  // stdout. A throw here would reach `program.parseAsync()`'s handler only if
  // commander turned it into a rejection, and it does not for a synchronous
  // action handler, so the refusal is caught where it is raised.
  .action((opts: { format?: unknown }) => {
    try {
      const format = normalizeFormat(opts.format);
      const rows = allPacks.flatMap((pack) =>
        pack.rules.map((r) => ({
          rule: r.id,
          pack: r.pack,
          defaultSeverity: r.defaultSeverity,
          enabledByDefault: r.enabledByDefault,
          rationale: r.rationale,
        })),
      );
      if (format === "json") {
        process.stdout.write(JSON.stringify(rows, null, 2) + "\n");
        return;
      }
      for (const row of rows) {
        const flag = row.enabledByDefault ? "on" : "off";
        process.stdout.write(
          `${row.rule}\t${row.defaultSeverity}\t${flag}\t${row.rationale}\n`,
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      writeStderrError("slop-detector", msg);
      process.exit(2);
    }
  });

program.parseAsync().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  writeStderrError("slop-detector", msg);
  process.exit(2);
});

interface CheckOpts {
  config?: string;
  pack?: string[];
  format: "text" | "json";
  failOn: "block" | "warn";
  explain?: boolean;
  stdinPath: string;
}

async function runCheck(
  rawPaths: string[],
  rawOpts: unknown,
  command: Command,
): Promise<void> {
  const opts = normalizeOpts(rawOpts);
  if (opts.config) refuseConfigOutside(opts.config);
  const config = opts.config ? loadConfig(opts.config) : defaultConfig();
  const packFilter = opts.pack && opts.pack.length > 0 ? opts.pack : undefined;
  const packs = packsByFilter(packFilter);

  // "-" (or no positional at all) means stdin. Anything else is a real
  // path list; mixing a real path with `--stdin-path` is a usage error
  // rather than a silent no-op, since `--stdin-path` only has an
  // effect on the stdin branch below and a caller who passed both almost
  // certainly meant to scan the path, not stdin.
  const wantsStdin = rawPaths.length === 0 || rawPaths.every((p) => p === "-");
  const stdinPathExplicit =
    command.getOptionValueSource("stdinPath") !== "default";
  if (!wantsStdin && stdinPathExplicit) {
    throw new Error(
      `--stdin-path only applies when reading stdin (no path given, or "-"); got both --stdin-path and ${rawPaths.length} path(s): ${rawPaths.join(", ")}`,
    );
  }

  let summary: CheckSummary;
  if (wantsStdin) {
    // A TTY is the one shape of "nothing piped in" that can be recognized
    // without reading anything at all, so it stays a fast path; every
    // other shape is decided by the emptiness check below, after the read.
    //
    // The first-byte-bound resolver, the "no content at all" error, and the
    // reader itself live in ./stdin.ts (its module comment has the full
    // rationale and trade-off), not here: that keeps them importable by a
    // unit test without that import triggering this module's own
    // `program.parseAsync()` side effect. What stays here is the TTY fast
    // path and the post-read emptiness check below, since both are about
    // `check`'s own argument handling rather than stdin mechanics.
    if (process.stdin.isTTY) {
      throw noStdinContentError("stdin is a TTY, so nothing was piped in");
    }
    const text = await readStdin(stdinFirstByteTimeoutMs());
    if (text.trim().length === 0) {
      throw noStdinContentError(
        "stdin ended without any non-whitespace content",
      );
    }
    // Same anchor rule as the file/directory branch below, decided
    // against `--stdin-path` instead of a real on-disk target: this is
    // what makes `--stdin-path packages/sub/README.md --config
    // slop.config.yml` agree with `check packages/sub/README.md --config
    // slop.config.yml` (see docs/configuration.md#path-pattern-anchor).
    // Only a NAMED `--stdin-path` is a target: the default placeholder
    // names no file, and resolving it against the process cwd would let
    // the working directory decide the verdict.
    const stdinAnchor =
      stdinPathExplicit && opts.stdinPath.length > 0
        ? resolvePatternAnchor(opts.config, opts.stdinPath)
        : undefined;
    const violations = checkText(text, opts.stdinPath, {
      packs,
      config,
      packFilter,
      scanRoot: stdinAnchor,
      configAnchor: stdinAnchor,
    });
    summary = summarize(violations, 1);
  } else {
    // One CheckSummary per path, so a directory-vs-file scan root is
    // still resolved per path exactly as `checkPath` already does for a
    // single target, then merged: `filesScanned` sums, violations and any
    // warnings concatenate, and `summarize` recomputes the block/warn/info
    // counts over the combined violation list.
    // De-duplicated on the resolved absolute path first, so `check a.md
    // ./a.md` (or the same file listed twice by a caller pasting a changed-file
    // list) scans and counts it once instead of doubling both `filesScanned`
    // and every violation it carries.
    const seen = new Set<string>();
    const perPath: CheckSummary[] = [];
    const skipWarnings: string[] = [];
    // One entry per argument that was not scanned, in argument order, so a
    // fail-closed caller accounts for every path it handed in. An argument is
    // either scanned (it adds to `filesScanned`) or named here exactly once;
    // `checkPath` reports its own target's entry, and the two skips below
    // report theirs. The list is never longer than the argument list.
    const notScanned: NotScannedEntry[] = [];
    const cwd = process.cwd();
    for (const rawPath of rawPaths) {
      if (!fs.existsSync(rawPath)) {
        throw new Error(`Path does not exist: ${rawPath}`);
      }
      const resolved = path.resolve(rawPath);
      if (seen.has(resolved)) {
        notScanned.push({ path: rawPath, reason: "duplicate" });
        continue;
      }
      seen.add(resolved);
      // A target spelled inside the working directory usually comes from
      // repository content (a changed-file list, a glob): when a symbolic
      // link along it leads out of the working directory, it is skipped
      // and named instead of read. A target spelled outside (`/abs/file`,
      // `../x`) is the caller's explicit choice and is scanned as given.
      // Compared on real paths, unlike the pattern anchor below, which
      // stays lexical (docs/configuration.md#path-pattern-anchor).
      if (isInside(cwd, resolved) && !resolvesInside(cwd, resolved)) {
        skipWarnings.push(
          `skipped ${rawPath}: resolves outside the working directory (symbolic link)`,
        );
        notScanned.push({ path: rawPath, reason: "outside-working-directory" });
        continue;
      }
      // Decided per target, not once for the whole invocation: an
      // out-of-tree or absolute `--config` (e.g. a central config outside
      // the scanned directory) must leave `check .`'s own verdict alone,
      // so the anchor only applies when THIS target actually lies inside
      // the config file's directory (see
      // util/pattern-anchor.ts:resolvePatternAnchor and
      // docs/configuration.md#path-pattern-anchor).
      const anchor = resolvePatternAnchor(opts.config, rawPath);
      const summary = checkPath(rawPath, {
        packs,
        config,
        packFilter,
        scanRoot: anchor,
        configAnchor: anchor,
      });
      perPath.push(summary);
      if (summary.notScanned) notScanned.push(...summary.notScanned);
    }
    const violations = perPath.flatMap((s) => s.violations);
    const filesScanned = perPath.reduce((sum, s) => sum + s.filesScanned, 0);
    summary = summarize(violations, filesScanned);
    // Identical warning texts collapse to one, whatever their kind: the
    // engine warns once per `checkFiles`/`checkPath` call, so any warning
    // that describes the run rather than a file (the corpus pre-pass/rule
    // mismatch, or two targets hitting the same unmatched glob) would
    // otherwise repeat once per target. Warnings that name a specific
    // file carry its path and so stay distinct.
    const warnings = [
      ...new Set([
        ...skipWarnings,
        ...perPath.flatMap((s) => s.warnings ?? []),
      ]),
    ];
    if (warnings.length > 0) summary.warnings = warnings;
    const overBound = perPath.flatMap((s) => s.overBound ?? []);
    if (overBound.length > 0) summary.overBound = overBound;
    const unparsed = perPath.flatMap((s) => s.unparsed ?? []);
    if (unparsed.length > 0) summary.unparsed = unparsed;
    // Absent when empty, like `warnings`, `overBound` and `unparsed`: a run
    // that scanned every argument prints the JSON it printed before.
    if (notScanned.length > 0) summary.notScanned = notScanned;
  }

  if (opts.format === "json") {
    process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
  } else {
    process.stdout.write(renderText(summary, opts.explain ?? false));
  }
  // Set the exit code and return instead of calling `process.exit`: a
  // large payload written to a pipe is flushed asynchronously, and an
  // immediate exit cuts it at the pipe buffer.
  //
  // A run in which a config pattern did not finish within the match time
  // bound has scanned to the end and printed everything above, but it fails:
  // a marker that was treated as not matching may have hidden a finding in
  // any file after the one that hit the bound, so the verdict cannot be
  // trusted as clean. So does a run in which a parser refused a file: no
  // rule that needs the file parsed looked at it. The one stderr line
  // carries the reports so a caller that reads only stderr (the GitHub
  // action) sees why.
  if (summary.overBound && summary.overBound.length > 0) {
    writeStderrError("slop-detector", summary.overBound.join("; "));
    process.exitCode = 2;
    return;
  }
  // The verdict itself, scaled by `--fail-on`: with the default
  // `block`, a `block` finding alone ends the run with 1 (today's
  // behaviour); with `warn`, a `warn` finding ends it with 1 as well.
  // Only violation severities count here: the summary's `warnings`
  // list (skipped targets, unmatched globs) is not a finding, and
  // `info` never fails a run whatever the option says. The over-bound
  // and refused-parse exit 2 above this line keeps winning: such a
  // run exits 2 whatever the option says.
  process.exitCode =
    summary.blockCount > 0 || (opts.failOn === "warn" && summary.warnCount > 0)
      ? 1
      : 0;
}

/**
 * A `--config` spelled inside the working directory is usually repository
 * content: when a symbolic link along it leads out of the working
 * directory, the run stops (exit 2) before the file is read, and the
 * message names the path only, never any of its content. A config spelled
 * outside (a central `../shared/slop.config.yml`) is the caller's choice
 * and is read as given; a missing file is left to `loadConfig`.
 */
function refuseConfigOutside(configPath: string): void {
  const cwd = process.cwd();
  const resolved = path.resolve(configPath);
  if (!isInside(cwd, resolved) || !fs.existsSync(resolved)) return;
  if (resolvesInside(cwd, resolved)) return;
  throw new Error(
    `refusing --config ${configPath}: resolves outside the working directory (symbolic link)`,
  );
}

function normalizeOpts(raw: unknown): CheckOpts {
  const r = raw as Record<string, unknown>;
  const packs = Array.isArray(r.pack)
    ? (r.pack as string[]).flatMap((s) =>
        s
          .split(",")
          .map((x) => x.trim())
          .filter(Boolean),
      )
    : undefined;
  return {
    config: typeof r.config === "string" ? r.config : undefined,
    pack: packs && packs.length > 0 ? packs : undefined,
    format: normalizeFormat(r.format),
    failOn: normalizeFailOn(r.failOn),
    explain: Boolean(r.explain),
    stdinPath: typeof r.stdinPath === "string" ? r.stdinPath : "<stdin>",
  };
}

/**
 * The closed value set of `--format`, decided in one place for both commands
 * that carry it (`check` through `normalizeOpts`, `list-rules` in its own
 * action). Anything but `text` and `json`, the empty string and another
 * letter case included, is refused as a usage error: one stderr line, exit 2,
 * nothing on stdout. Refused here rather than through commander's
 * `choices()` for the same reason as `--fail-on` above: a `choices()`
 * rejection is one of commander's parse errors and exits 1.
 */
function normalizeFormat(value: unknown): "text" | "json" {
  if (value === undefined || value === "text") return "text";
  if (value === "json") return "json";
  throw new Error(
    `invalid --format "${String(value)}": expected one of text, json`,
  );
}

/**
 * The closed value set of `--fail-on`, decided on every call of
 * `normalizeOpts` so an unknown value leaves through the same path as
 * every other refused value of `check`: an Error out of `runCheck`,
 * one stderr line, exit 2, nothing scanned. Unlike `format`, an
 * unknown value is never silently turned into a working one.
 */
function normalizeFailOn(value: unknown): "block" | "warn" {
  if (value === undefined || value === "block") return "block";
  if (value === "warn") return "warn";
  throw new Error(
    `invalid --fail-on "${String(value)}": expected one of block, warn`,
  );
}

function readVersion(): string {
  try {
    const url = new URL("../package.json", import.meta.url);
    const text = fs.readFileSync(url, "utf8");
    const pkg = JSON.parse(text) as { version?: string };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}
