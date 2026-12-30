import { Command, Option } from "commander";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runBilanz } from "./commands/bilanz.js";
import { formatDigest, runDigest } from "./commands/digest.js";
import { runExport, type ExportFormat } from "./commands/export.js";
import { runFile } from "./commands/file.js";
import { runImport, type ImportFormat } from "./commands/import.js";
import { InitRefusalError, runInit } from "./commands/init.js";
import { formatTable, runList } from "./commands/list.js";
import { runLog } from "./commands/log.js";
import { runRm } from "./commands/rm.js";
import {
  payloadToScanInput,
  runScan,
  summarize,
  type StopHookPayload,
} from "./commands/scan.js";
import { runSearch } from "./commands/search.js";
import { runSyncExport } from "./commands/sync-export.js";
import { runUpdate } from "./commands/update.js";
import { parseSinkOpts } from "./config.js";
import { installEpipeGuard, installEpipeSilencer } from "./epipe.js";
import { MAX_LIST_LIMIT, type DigestGroupBy } from "./db.js";
import { TRANSCRIPT_MAX_LINE_CHARS } from "./bounded-read.js";
import { sanitizeForTerminalLine } from "./term.js";
import { availableSinks } from "./sinks/index.js";
import type { FrictionSource, FrictionStatus, Severity } from "./types.js";

function readPackageVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const pkgPath = join(here, "..", "package.json");
    const raw = readFileSync(pkgPath, "utf8");
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === "string" ? parsed.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

const SEVERITY_CHOICES = ["low", "medium", "high", "critical"] as const;
const STATUS_CHOICES = ["open", "filed", "resolved", "wontfix"] as const;
const SOURCE_CHOICES = ["scan", "manual", "import"] as const;
const SCANNER_CHOICES = ["claude-code"] as const;
const DIGEST_GROUP_CHOICES = [
  "tool",
  "category",
  "severity",
  "source",
] as const;
const EXPORT_FORMAT_CHOICES = ["json", "csv", "md"] as const;
const IMPORT_FORMAT_CHOICES = ["markdown-frontmatter"] as const;

// `list`, `search` and `export` clamp a requested --limit to MAX_LIST_LIMIT.
// When the request was above that, say so on stderr so a capped result is
// never silent; stdout (and --out / --json content) is left untouched. A
// non-numeric --limit coerces to NaN, which is never above the cap, so the
// note only fires for genuinely over-cap numeric requests.
function noteLimitAboveCap(limit: unknown): void {
  if (typeof limit === "number" && limit > MAX_LIST_LIMIT) {
    process.stderr.write(
      `friction-log: --limit ${limit} is above the maximum of ${MAX_LIST_LIMIT}; showing at most ${MAX_LIST_LIMIT} rows. Use sync-export for a full dump.\n`,
    );
  }
}

// A --limit below 1 (zero, negative, or a fraction) would be clamped up to one
// row by the query layer and shown silently, so refuse it instead: name the
// flag and the value on stderr, print nothing on stdout, exit 2. A non-numeric
// --limit coerces to NaN, and NaN < 1 is false, so it keeps its current
// behaviour (no note, the default row count).
function refuseLimitBelowOne(limit: unknown): void {
  if (typeof limit === "number" && limit < 1) {
    process.stderr.write(
      `friction-log: --limit must be at least 1, got ${limit}\n`,
    );
    process.exit(2);
  }
}

// Failure messages can quote a value from a file or an option, so each goes out
// on one terminal line. An init refusal is escaped where it is built and keeps
// its line breaks.
function printError(err: Error | string): void {
  const text = typeof err === "string" ? err : err.message;
  process.stderr.write(
    `${err instanceof InitRefusalError ? text : sanitizeForTerminalLine(text)}\n`,
  );
}

installEpipeGuard(process.stdout);
installEpipeSilencer(process.stderr);

const program = new Command();

program
  .name("friction-log")
  .description("Capture, query, and infer agent-workflow frictions.")
  .version(readPackageVersion());

program
  .command("log")
  .description("Manually record a friction.")
  .requiredOption("--title <title>", "Short title describing the friction")
  .option("--description <text>", "Longer description / reproduction notes")
  .option(
    "--tool <surface>",
    "Tool surface that caused the friction (e.g. mcp:agent-tasks/tasks_list)",
  )
  .option("--category <name>", "Category (e.g. output-overflow, tool-error)")
  .addOption(
    new Option("--severity <level>", "Severity level").choices([
      ...SEVERITY_CHOICES,
    ]),
  )
  .option("--session <id>", "Session id to associate with this friction")
  .option(
    "--recurrence-of <id>",
    "Mark this friction as a recurrence of an existing one",
    (v) => Number(v),
  )
  .option(
    "--config <path>",
    "Override config file path (default: $XDG_CONFIG_HOME/friction-log/config.yml)",
  )
  .option("--db <path>", "Override database path (default: XDG)")
  .action((opts: Record<string, unknown>) => {
    const recurrenceOfRaw = opts.recurrenceOf;
    let recurrenceOfId: number | undefined;
    if (recurrenceOfRaw !== undefined) {
      if (
        typeof recurrenceOfRaw !== "number" ||
        !Number.isInteger(recurrenceOfRaw) ||
        recurrenceOfRaw <= 0
      ) {
        printError(
          `friction-log: --recurrence-of must be a positive integer, got "${String(recurrenceOfRaw)}"`,
        );
        process.exit(2);
      }
      recurrenceOfId = recurrenceOfRaw;
    }
    let out;
    try {
      out = runLog({
        title: opts.title as string,
        description: opts.description as string | undefined,
        tool: opts.tool as string | undefined,
        category: opts.category as string | undefined,
        severity: opts.severity as Severity | undefined,
        sessionId: opts.session as string | undefined,
        recurrenceOfId,
        configPath: opts.config as string | undefined,
        dbPath: opts.db as string | undefined,
      });
    } catch (err) {
      printError(err as Error);
      process.exit(1);
    }
    const recurrenceTag =
      out.recurrenceOfId != null ? ` recurrence_of=${out.recurrenceOfId}` : "";
    process.stdout.write(
      `friction id=${out.id} captured_at=${out.capturedAt}${recurrenceTag}\n`,
    );
  });

program
  .command("list")
  .description("List frictions with optional filters.")
  .addOption(
    new Option("--status <status>", "Filter by status").choices([
      ...STATUS_CHOICES,
    ]),
  )
  .option("--tool <surface>", "Filter by tool surface")
  .option("--category <name>", "Filter by category")
  .addOption(
    new Option("--source <source>", "Filter by source").choices([
      ...SOURCE_CHOICES,
    ]),
  )
  .option("--age <span>", "Only frictions newer than e.g. 14d, 4w, 12h")
  .option("--limit <n>", "Max rows (default 100, from 1 to 10000)", (v) =>
    Number(v),
  )
  .option("--json", "Emit JSON instead of a table")
  .option("--db <path>", "Override database path")
  .action((opts: Record<string, unknown>) => {
    refuseLimitBelowOne(opts.limit);
    noteLimitAboveCap(opts.limit);
    // Same failure contract as every other command: the message of a `list`
    // error already carries its `friction-log:` prefix, so it goes out once
    // through printError. Left uncaught here it would reach the top-level
    // handler, which adds a prefix of its own.
    try {
      const out = runList({
        status: opts.status as FrictionStatus | undefined,
        tool: opts.tool as string | undefined,
        category: opts.category as string | undefined,
        source: opts.source as FrictionSource | undefined,
        age: opts.age as string | undefined,
        limit: typeof opts.limit === "number" ? opts.limit : undefined,
        dbPath: opts.db as string | undefined,
      });
      if (opts.json) {
        process.stdout.write(JSON.stringify(out.frictions, null, 2) + "\n");
      } else {
        process.stdout.write(formatTable(out.frictions) + "\n");
      }
    } catch (err) {
      printError(err as Error);
      process.exit(1);
    }
  });

program
  .command("file <frictionId>")
  .description(
    "Push a friction to a configured sink. Default sink: markdown-file.",
  )
  .addOption(
    new Option("--sink <name>", "Sink to use")
      .choices([...availableSinks])
      .default("markdown-file"),
  )
  .option(
    "--template <name>",
    "Template override (defaults to friction.category match)",
  )
  .option(
    "--sink-target <value>",
    "Sink-specific target (markdown-file: directory path)",
  )
  .option(
    "--sink-opt <key=value>",
    "Per-sink option override, repeatable (e.g. --sink-opt repo=owner/name)",
    (value: string, previous: string[] = []) => [...previous, value],
    [] as string[],
  )
  .option(
    "--config <path>",
    "Override config file path (default: $XDG_CONFIG_HOME/friction-log/config.yml)",
  )
  .option("--db <path>", "Override database path")
  .action(async (frictionId: string, opts: Record<string, unknown>) => {
    const id = Number(frictionId);
    if (!Number.isInteger(id) || id <= 0) {
      printError(
        `friction-log: <frictionId> must be a positive integer, got "${frictionId}"`,
      );
      process.exit(2);
    }
    try {
      const sinkOptPairs = Array.isArray(opts.sinkOpt)
        ? (opts.sinkOpt as string[])
        : [];
      const sinkOpts = sinkOptPairs.length
        ? parseSinkOpts(sinkOptPairs)
        : undefined;
      const out = await runFile({
        frictionId: id,
        sink: opts.sink as string,
        template: opts.template as string | undefined,
        sinkTarget: opts.sinkTarget as string | undefined,
        sinkOpts,
        configPath: opts.config as string | undefined,
        dbPath: opts.db as string | undefined,
      });
      // stdout-json owns stdout for the JSON record, so its status lines go
      // to stderr and a downstream `jq` sees only JSON.
      const statusStream =
        out.sinkName === "stdout-json" ? process.stderr : process.stdout;
      // sinkTarget and message come from the sink, i.e. partly from an
      // external response (an issue URL, a task id), so neither may open a
      // new terminal line.
      statusStream.write(
        `filed friction id=${id} via sink=${sanitizeForTerminalLine(out.sinkName)} target=${sanitizeForTerminalLine(out.sinkTarget)}\n${sanitizeForTerminalLine(out.message)}\n`,
      );
    } catch (err) {
      // A sink failure message quotes what the external sink answered (its REST
      // body, its stderr), so it is a hostile value too and must not open a
      // line of its own.
      printError(err as Error);
      process.exit(1);
    }
  });

program
  .command("scan")
  .description("Scan a transcript for candidate frictions and store them.")
  .option(
    "--session <id>",
    "Session id (defaults to derivation from --transcript filename)",
  )
  .option(
    "--transcript <path>",
    "Path to the transcript file (e.g. ~/.claude/projects/.../<id>.jsonl)",
  )
  .addOption(
    new Option("--adapter <name>", "Scanner adapter").choices([
      ...SCANNER_CHOICES,
    ]),
  )
  .option(
    "--silent",
    "On a scan error print one line to stderr and exit 0 (Stop-hook mode); an unsupported Node version or an invalid option still exits 1",
  )
  .option(
    "--stdin-payload",
    "Read a JSON Stop-hook payload from stdin to derive session+transcript",
  )
  .option(
    "--config <path>",
    "Override config file path (default: $XDG_CONFIG_HOME/friction-log/config.yml)",
  )
  .option("--db <path>", "Override database path")
  .action(async (opts: Record<string, unknown>) => {
    try {
      let baseInput = {
        sessionId: opts.session as string | undefined,
        transcriptPath: opts.transcript as string | undefined,
        adapter: opts.adapter as string | undefined,
        configPath: opts.config as string | undefined,
        dbPath: opts.db as string | undefined,
      };
      if (opts.stdinPayload) {
        const payload = await readStdinPayload();
        const derived = payloadToScanInput(payload, baseInput.adapter);
        baseInput = {
          sessionId: derived.sessionId ?? baseInput.sessionId,
          transcriptPath: derived.transcriptPath ?? baseInput.transcriptPath,
          adapter: derived.adapter ?? baseInput.adapter,
          configPath: baseInput.configPath,
          dbPath: baseInput.dbPath,
        };
      }
      const out = await runScan(baseInput);
      if (!opts.silent) {
        // The session id is derived from the transcript path, which may come
        // from a Stop-hook payload on stdin rather than from this argv.
        process.stdout.write(
          sanitizeForTerminalLine(summarize(out, out.sessionId)) + "\n",
        );
      }
      // On stderr and also under --silent: a passed-over line may have held a
      // friction, and stdout stays what a caller reads the summary from.
      if (out.oversizedLines) {
        process.stderr.write(
          `friction-log scan: passed over ${out.oversizedLines} transcript line(s) longer than the limit of ${TRANSCRIPT_MAX_LINE_CHARS} characters\n`,
        );
      }
    } catch (err) {
      // The error quotes the transcript path and, for a failing read or parse,
      // the transcript's own content: one line either way.
      if (opts.silent) {
        process.stderr.write(
          `friction-log scan (silent): ${sanitizeForTerminalLine((err as Error).message)}\n`,
        );
        process.exit(0);
      }
      printError(err as Error);
      process.exit(1);
    }
  });

program
  .command("bilanz")
  .description("Format a session-boundary bilanz: tools, frictions, tasks.")
  .option("--session <id>", "Session id (defaults to most-recent in db)")
  .option("--db <path>", "Override database path")
  .action(async (opts: Record<string, string>) => {
    try {
      const out = await runBilanz({ sessionId: opts.session, dbPath: opts.db });
      process.stdout.write(out.formatted);
    } catch (err) {
      printError(err as Error);
      process.exit(1);
    }
  });

program
  .command("rm <frictionId>")
  .description(
    "Delete a friction (and any task rows pointing at it) from the local store.",
  )
  .option(
    "--config <path>",
    "Override config file path (default: $XDG_CONFIG_HOME/friction-log/config.yml)",
  )
  .option("--db <path>", "Override database path")
  .action((frictionId: string, opts: Record<string, string>) => {
    const id = Number(frictionId);
    if (!Number.isInteger(id) || id <= 0) {
      printError(
        `friction-log: <frictionId> must be a positive integer, got "${frictionId}"`,
      );
      process.exit(2);
    }
    try {
      const out = runRm({
        frictionId: id,
        configPath: opts.config,
        dbPath: opts.db,
      });
      process.stdout.write(
        `removed friction id=${id} (${out.removed ? "ok" : "no-op"})\n`,
      );
    } catch (err) {
      printError(err as Error);
      process.exit(1);
    }
  });

program
  .command("update <frictionId>")
  .description("Update a friction's status.")
  .addOption(
    new Option("--status <status>", "New status")
      .choices([...STATUS_CHOICES])
      .makeOptionMandatory(true),
  )
  .option(
    "--config <path>",
    "Override config file path (default: $XDG_CONFIG_HOME/friction-log/config.yml)",
  )
  .option("--db <path>", "Override database path")
  .action((frictionId: string, opts: Record<string, string>) => {
    const id = Number(frictionId);
    if (!Number.isInteger(id) || id <= 0) {
      printError(
        `friction-log: <frictionId> must be a positive integer, got "${frictionId}"`,
      );
      process.exit(2);
    }
    try {
      const out = runUpdate({
        frictionId: id,
        status: opts.status as FrictionStatus,
        configPath: opts.config,
        dbPath: opts.db,
      });
      process.stdout.write(
        `updated friction id=${out.id} status=${out.status}\n`,
      );
    } catch (err) {
      printError(err as Error);
      process.exit(1);
    }
  });

program
  .command("search <query>")
  .description("Full-text search over title + description (FTS5).")
  .addOption(
    new Option("--status <status>", "Filter by status").choices([
      ...STATUS_CHOICES,
    ]),
  )
  .option("--tool <surface>", "Filter by tool surface")
  .option("--category <name>", "Filter by category")
  .addOption(
    new Option("--source <source>", "Filter by source").choices([
      ...SOURCE_CHOICES,
    ]),
  )
  .option("--age <span>", "Only frictions newer than e.g. 14d, 4w, 12h")
  .option("--limit <n>", "Max rows (default 100, from 1 to 10000)", (v) =>
    Number(v),
  )
  .option("--json", "Emit JSON instead of a table")
  .option("--db <path>", "Override database path")
  .action((query: string, opts: Record<string, unknown>) => {
    refuseLimitBelowOne(opts.limit);
    try {
      noteLimitAboveCap(opts.limit);
      const out = runSearch({
        query,
        status: opts.status as FrictionStatus | undefined,
        tool: opts.tool as string | undefined,
        category: opts.category as string | undefined,
        source: opts.source as FrictionSource | undefined,
        age: opts.age as string | undefined,
        limit: typeof opts.limit === "number" ? opts.limit : undefined,
        dbPath: opts.db as string | undefined,
      });
      if (opts.json) {
        process.stdout.write(JSON.stringify(out.frictions, null, 2) + "\n");
      } else {
        process.stdout.write(formatTable(out.frictions) + "\n");
      }
    } catch (err) {
      printError(err as Error);
      process.exit(1);
    }
  });

program
  .command("digest")
  .description(
    "Aggregations over frictions: counts, open-vs-filed, recurrences, avg hours to triage.",
  )
  .addOption(
    new Option("--group-by <field>", "Group by field")
      .choices([...DIGEST_GROUP_CHOICES])
      .makeOptionMandatory(true),
  )
  .option("--last <span>", "Restrict to frictions newer than e.g. 30d, 4w, 12h")
  .option(
    "--include-peers",
    "Also render read-only digest sections for each configured sync_export.peer_paths file",
  )
  .option("--json", "Emit JSON instead of a table")
  .option(
    "--config <path>",
    "Override config file path (only used by --include-peers)",
  )
  .option("--db <path>", "Override database path")
  .action((opts: Record<string, unknown>) => {
    try {
      const out = runDigest({
        groupBy: opts.groupBy as DigestGroupBy,
        last: opts.last as string | undefined,
        dbPath: opts.db as string | undefined,
        configPath: opts.config as string | undefined,
        includePeers: Boolean(opts.includePeers),
      });
      if (opts.json) {
        process.stdout.write(JSON.stringify(out, null, 2) + "\n");
      } else {
        process.stdout.write(formatDigest(out) + "\n");
      }
      if (out.peers) {
        for (const peer of out.peers) {
          // peer.origin is a string from the peer's own file; its error text
          // quotes that file's content (a JSON parse error prints a short
          // excerpt of it), so all three values stay on one line.
          if (peer.error) {
            process.stderr.write(
              `friction-log: warning: peer digest source ${sanitizeForTerminalLine(peer.sourcePath)} (origin=${sanitizeForTerminalLine(peer.origin)}) skipped: ${sanitizeForTerminalLine(peer.error)}\n`,
            );
          } else if (peer.skipped > 0) {
            process.stderr.write(
              `friction-log: warning: peer digest source ${sanitizeForTerminalLine(peer.sourcePath)} (origin=${sanitizeForTerminalLine(peer.origin)}) skipped ${peer.skipped} malformed record(s)\n`,
            );
          }
        }
      }
    } catch (err) {
      printError(err as Error);
      process.exit(1);
    }
  });

program
  .command("export")
  .description("Export frictions as JSON, CSV, or Markdown.")
  .addOption(
    new Option("--format <fmt>", "Output format")
      .choices([...EXPORT_FORMAT_CHOICES])
      .default("json"),
  )
  .option("--out <path>", "Write to a file instead of stdout")
  .option("--query <text>", "Only export frictions matching an FTS5 query")
  .addOption(
    new Option("--status <status>", "Filter by status").choices([
      ...STATUS_CHOICES,
    ]),
  )
  .option("--tool <surface>", "Filter by tool surface")
  .option("--category <name>", "Filter by category")
  .addOption(
    new Option("--source <source>", "Filter by source").choices([
      ...SOURCE_CHOICES,
    ]),
  )
  .option("--age <span>", "Only frictions newer than e.g. 14d, 4w, 12h")
  .option("--limit <n>", "Max rows (default 100, from 1 to 10000)", (v) =>
    Number(v),
  )
  .option("--db <path>", "Override database path")
  .action((opts: Record<string, unknown>) => {
    refuseLimitBelowOne(opts.limit);
    try {
      noteLimitAboveCap(opts.limit);
      const out = runExport({
        format: opts.format as ExportFormat,
        out: opts.out as string | undefined,
        query: opts.query as string | undefined,
        status: opts.status as FrictionStatus | undefined,
        tool: opts.tool as string | undefined,
        category: opts.category as string | undefined,
        source: opts.source as FrictionSource | undefined,
        age: opts.age as string | undefined,
        limit: typeof opts.limit === "number" ? opts.limit : undefined,
        dbPath: opts.db as string | undefined,
      });
      if (out.out) {
        process.stderr.write(
          `exported ${out.count} records (${out.format}) to ${sanitizeForTerminalLine(out.out)}\n`,
        );
      } else {
        process.stdout.write(out.rendered);
      }
    } catch (err) {
      printError(err as Error);
      process.exit(1);
    }
  });

program
  .command("sync-export")
  .description(
    "Write every friction as deterministic, origin-tagged JSON to the configured sync_export.path. " +
      'No-op error unless "sync_export" (path + origin) is set in config.yml or via FRICTION_LOG_SYNC_EXPORT_PATH/_ORIGIN.',
  )
  .option("--config <path>", "Override config file path")
  .option("--db <path>", "Override database path")
  .action((opts: Record<string, unknown>) => {
    try {
      const out = runSyncExport({
        configPath: opts.config as string | undefined,
        dbPath: opts.db as string | undefined,
      });
      process.stderr.write(
        `sync-export: wrote ${out.count} frictions (origin=${sanitizeForTerminalLine(out.origin)}) to ${sanitizeForTerminalLine(out.path)}\n`,
      );
    } catch (err) {
      printError(err as Error);
      process.exit(1);
    }
  });

program
  .command("init")
  .description(
    "Interactive setup: write config.yml, optionally install Stop-hook.",
  )
  .addOption(
    new Option(
      "--sink <name>",
      "Default sink (skips the interactive prompt)",
    ).choices([...availableSinks]),
  )
  .option(
    "-y, --yes",
    "Non-interactive; uses --sink, else the detected sink (agent-tasks token, Linear key, gh on PATH, else markdown-file), and skips the Stop-hook offer. Without --yes init asks, and when input ends before an answer it exits 1 saying that no answer came and nothing was written",
  )
  .option(
    "--install-stop-hook",
    "Force-install the Claude Code Stop-hook (skip the interactive y/N)",
  )
  .option(
    "--stop-hook-only",
    "Install only the Claude Code Stop-hook: asks nothing, detects no sink, neither reads nor writes config.yml. Refused with --sink or any --sync-export option, also one given an empty value; a hook that is already installed is kept as it is (exit 0), a Claude Code directory that is absent or is no directory exits 1",
  )
  .option("--config <path>", "Override config file path")
  .option(
    "--sync-export-path <path>",
    "Opt in to sync-export: write this config's sync_export.path",
  )
  .option(
    "--sync-export-origin <name>",
    "Opt in to sync-export: this machine's sync_export.origin label",
  )
  .option(
    "--sync-export-peer <path>",
    "Peer sync-export file to read for `digest --include-peers`, repeatable",
    (value: string, previous: string[] = []) => [...previous, value],
    [] as string[],
  )
  .action(async (opts: Record<string, unknown>) => {
    try {
      const syncExportPath = opts.syncExportPath as string | undefined;
      const syncExportOrigin = opts.syncExportOrigin as string | undefined;
      if (Boolean(syncExportPath) !== Boolean(syncExportOrigin)) {
        process.stderr.write(
          "friction-log: --sync-export-path and --sync-export-origin must be given together\n",
        );
        process.exit(2);
      }
      const syncExportPeers = Array.isArray(opts.syncExportPeer)
        ? (opts.syncExportPeer as string[])
        : [];
      const out = await runInit({
        configPath: opts.config as string | undefined,
        sink: opts.sink as NonNullable<Parameters<typeof runInit>[0]>["sink"],
        yes: Boolean(opts.yes),
        installStopHook: opts.installStopHook === true ? true : undefined,
        stopHookOnly: opts.stopHookOnly === true ? true : undefined,
        // Any of the three counts here, also a lone --sync-export-peer, which
        // builds no sync_export block and so would be invisible to runInit, and
        // also one given an empty value: the option was still asked for, and
        // --stop-hook-only promises that none was.
        syncExportRequested:
          syncExportPath !== undefined ||
          syncExportOrigin !== undefined ||
          syncExportPeers.length > 0,
        syncExport:
          syncExportPath && syncExportOrigin
            ? {
                path: syncExportPath,
                origin: syncExportOrigin,
                peerPaths: syncExportPeers,
              }
            : undefined,
      });
      process.stdout.write(
        // The Stop-hook-only path never read config.yml, so it must not be
        // reported as written or as unchanged.
        (out.stopHookOnly
          ? `init: --stop-hook-only: config.yml was not read or written\n`
          : `init: ${out.configWritten ? "wrote" : "no change to"} ${sanitizeForTerminalLine(out.configPath)}\n`) +
          (out.stopHookWrittenTo
            ? `init: Stop-hook installed at ${sanitizeForTerminalLine(out.stopHookWrittenTo)}\n`
            : "") +
          "\nNext steps:\n" +
          out.nextSteps.map((s) => `  ${s}`).join("\n") +
          "\n",
      );
    } catch (err) {
      printError(err as Error);
      process.exit(1);
    }
  });

program
  .command("import <path>")
  .description("Bulk-ingest frictions from a directory of markdown files.")
  .addOption(
    new Option("--format <fmt>", "Source format")
      .choices([...IMPORT_FORMAT_CHOICES])
      .default("markdown-frontmatter"),
  )
  .option(
    "--config <path>",
    "Override config file path (default: $XDG_CONFIG_HOME/friction-log/config.yml)",
  )
  .option("--db <path>", "Override database path")
  .action((path: string, opts: Record<string, unknown>) => {
    try {
      const out = runImport({
        format: opts.format as ImportFormat,
        path,
        configPath: opts.config as string | undefined,
        dbPath: opts.db as string | undefined,
      });
      process.stdout.write(
        `import: scanned=${out.scanned} imported=${out.imported} skipped=${out.skipped}\n`,
      );
      if (out.errors.length) {
        process.stderr.write(`import: ${out.errors.length} errors:\n`);
        for (const e of out.errors.slice(0, 10)) {
          // e.file is a path off the filesystem (a directory entry can hold
          // any character but NUL and /); e.reason can quote the file's own
          // content when the frontmatter parser fails (a YAML error prints the
          // offending line), so both stay on one line.
          process.stderr.write(
            `  ${sanitizeForTerminalLine(e.file)}: ${sanitizeForTerminalLine(e.reason)}\n`,
          );
        }
        if (out.errors.length > 10) {
          process.stderr.write(`  ... and ${out.errors.length - 10} more\n`);
        }
      }
    } catch (err) {
      printError(err as Error);
      process.exit(1);
    }
  });

async function readStdinPayload(): Promise<StopHookPayload> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  try {
    return JSON.parse(text) as StopHookPayload;
  } catch {
    return {};
  }
}

program.parseAsync(process.argv).catch((err: Error) => {
  printError(`friction-log: ${err.message}`);
  process.exit(1);
});
