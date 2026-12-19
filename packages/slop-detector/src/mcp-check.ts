// Pure tool logic for the slop-detector MCP server. Kept separate from the
// stdio transport wiring in `mcp.ts` so it can be unit-tested without
// opening a server (importing `mcp.ts` would run `main()` and block on the
// stdio transport).

import fs from "node:fs";
import path from "node:path";
import { checkPath, checkText, summarize } from "./engine.js";
import { defaultConfig, loadConfig } from "./config.js";
import { packsByFilter } from "./packs/registry.js";
import { describeFailure, describeNotScanned } from "./cli-render.js";
import { sanitizeForLine } from "./util/terminal.js";
import { resolvePatternAnchor } from "./util/pattern-anchor.js";
import { isInside, realPath, resolvesInside } from "./util/path-containment.js";
import type { CheckSummary, Severity, Violation } from "./types.js";

export interface SlopCheckInput {
  /** In-memory string to scan. Mutually exclusive with `path`. */
  text?: string;
  /**
   * File or directory path to scan. Mutually exclusive with `text`. Must
   * resolve (symbolic links followed) inside the server's working directory.
   */
  path?: string;
  /** Filename to assume for `text` input (drives prose-vs-code detection). */
  filename?: string;
  /** Restrict to these rule packs; off-by-default packs only run when named. */
  packs?: string[];
  /**
   * Path to a slop.config.yml / .json; defaults to the built-in config. Must
   * resolve inside the server's working directory.
   */
  configPath?: string;
}

/**
 * Run a slop scan over an in-memory string (`text`) or a file/directory
 * (`path`). Exactly one of `text` / `path` must be provided. Mirrors the
 * config + pack resolution of the `slop-detector check` CLI.
 *
 * `path` and `configPath` are read only when they exist and their real path
 * lies inside `root` (default: the server's working directory); relative
 * values resolve against `root`.
 */
export function runSlopCheck(
  input: SlopCheckInput,
  { root = process.cwd() }: { root?: string } = {},
): CheckSummary {
  if (input.text !== undefined && input.path !== undefined) {
    throw new Error("slop_check: pass either `text` or `path`, not both");
  }
  let configPath: string | undefined;
  if (input.configPath) {
    configPath = path.resolve(root, input.configPath);
    if (!resolvesInside(root, configPath)) {
      // A config that cannot be resolved and is spelled inside the root is
      // missing, not outside: only a resolvable or lexically outside value
      // is reported as outside.
      if (
        realPath(configPath) === undefined &&
        isInside(path.resolve(root), configPath)
      ) {
        throw new Error(
          `slop_check: configPath does not exist: ${input.configPath}`,
        );
      }
      throw new Error(
        `slop_check: configPath is outside the server's working directory: ${input.configPath}`,
      );
    }
  }
  const config = configPath ? loadConfig(configPath) : defaultConfig();
  const packFilter =
    input.packs && input.packs.length > 0 ? input.packs : undefined;
  const packs = packsByFilter(packFilter);

  if (input.text !== undefined) {
    // Same anchor rule the CLI's stdin branch applies (see
    // util/pattern-anchor.ts:resolvePatternAnchor): decided against the
    // assumed `filename`, so a `configPath` given alongside `text` agrees
    // with the CLI/`path` branch for the same filename and config.
    // Only a caller-supplied `filename` is a target: the `input.md`
    // placeholder names no file, and resolving it against the server's
    // cwd would let the launch directory decide the verdict.
    // `named` is a usable caller-given name: a non-empty string. Anything
    // else (absent, null from a JS caller, an empty string) names nothing
    // and is never anchored. `named` gates the anchor ONLY: the reported
    // filename keeps its pre-anchor derivation, so an empty string is still
    // passed through as given.
    const named =
      typeof input.filename === "string" && input.filename.length > 0
        ? input.filename
        : undefined;
    const filename = input.filename ?? "input.md";
    const textAnchor =
      named !== undefined ? resolvePatternAnchor(configPath, named) : undefined;
    const violations = checkText(input.text, filename, {
      packs,
      config,
      packFilter,
      scanRoot: textAnchor,
      configAnchor: textAnchor,
    });
    return summarize(violations, 1);
  }
  if (input.path !== undefined) {
    const target = path.resolve(root, input.path);
    if (input.path === "" || !fs.existsSync(target)) {
      throw new Error(`slop_check: path does not exist: ${input.path}`);
    }
    if (!resolvesInside(root, target)) {
      throw new Error(
        `slop_check: path is outside the server's working directory: ${input.path}`,
      );
    }
    const pathAnchor = resolvePatternAnchor(configPath, target);
    // The scan runs from the process working directory. A relative value
    // that names the same place from there keeps its spelling, so default
    // ignores such as `**/build/**` match against the path as written and
    // not against the absolute path above the launch directory, and reported
    // paths stay relative. Anything else is scanned by its absolute path.
    const scanTarget =
      !path.isAbsolute(input.path) && path.resolve(input.path) === target
        ? input.path
        : target;
    return checkPath(scanTarget, {
      packs,
      config,
      packFilter,
      scanRoot: pathAnchor,
      configAnchor: pathAnchor,
    });
  }
  throw new Error("slop_check: one of `text` or `path` is required");
}

const SEVERITY_LABEL: Record<Severity, string> = {
  block: "BLOCK",
  warn: "WARN ",
  info: "INFO ",
};

/**
 * Render a CheckSummary as the human-readable text the `slop_check` MCP
 * tool returns: violations grouped by file, then a one-line tally. Matches
 * the shape of the CLI's text output.
 */
export function renderSummary(summary: CheckSummary): string {
  const lead: string[] = (summary.warnings ?? []).map(
    (w) => `slop-detector: warning: ${sanitizeForLine(w)}`,
  );
  const notScanned = describeNotScanned(summary);
  if (notScanned !== undefined) lead.push(notScanned);
  if (summary.violations.length === 0) {
    const failure = describeFailure(summary);
    lead.push(
      failure !== undefined
        ? `slop-detector: failed, not clean (${summary.filesScanned} file(s) scanned, ${failure})`
        : `slop-detector: clean (${summary.filesScanned} file(s) scanned)`,
    );
    return lead.join("\n");
  }
  const byFile = new Map<string, Violation[]>();
  for (const v of summary.violations) {
    const arr = byFile.get(v.path);
    if (arr) arr.push(v);
    else byFile.set(v.path, [v]);
  }
  const lines: string[] = [...lead];
  for (const [filePath, vs] of byFile) {
    lines.push(sanitizeForLine(filePath));
    for (const v of vs) {
      lines.push(
        `  ${SEVERITY_LABEL[v.severity]} ${v.line}:${v.column}  ${sanitizeForLine(v.ruleId)}  ${sanitizeForLine(v.message)}`,
      );
    }
  }
  lines.push(
    `${summary.filesScanned} file(s) scanned, ${summary.violations.length} violation(s) ` +
      `(block ${summary.blockCount}, warn ${summary.warnCount}, info ${summary.infoCount})`,
  );
  return lines.join("\n");
}

/**
 * The `slop_check` tool result for a finished scan: the rendered text, plus
 * `isError` when a config pattern went over the match time bound or a parser
 * refused a file. The scan
 * ran to the end and the text carries every finding, but such a run failed,
 * the same outcome as the CLI's exit 2, so it is not reported as clean.
 */
export function summaryToToolResult(summary: CheckSummary): {
  content: Array<{ type: "text"; text: string }>;
  isError?: true;
} {
  const content = [{ type: "text" as const, text: renderSummary(summary) }];
  return (summary.overBound?.length ?? 0) > 0
    ? { content, isError: true }
    : { content };
}
