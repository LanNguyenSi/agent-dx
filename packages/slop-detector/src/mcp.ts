#!/usr/bin/env node
// stdio MCP server exposing slop-detector's engine as a `slop_check` tool,
// so agents can scan commit messages, PR bodies, and files for AI-slop
// without shelling out to the CLI. The pure tool logic lives in
// `mcp-check.ts`; this file is only the transport wiring. See
// docs/integration.md for the Claude Code / harness registration block.

import fs from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  SLOP_CHECK_PACKS_DESCRIPTION,
  SLOP_CHECK_TOOL_DESCRIPTION,
} from "./mcp-descriptions.js";
import { renderSummary, runSlopCheck } from "./mcp-check.js";
import { classifyStdoutError } from "./stdout-error.js";
import { sanitizeForTerminal } from "./util/terminal.js";

// Single source of truth for the version string emitted by both the MCP
// `name+version` handshake and the `--version` CLI short-circuit. Read
// from package.json at runtime so it cannot drift from a release bump.
const PACKAGE_VERSION = readVersion();

function readVersion(): string {
  try {
    const url = new URL("../package.json", import.meta.url);
    const pkg = JSON.parse(fs.readFileSync(url, "utf8")) as {
      version?: string;
    };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

const server = new McpServer({
  name: "slop-detector",
  version: PACKAGE_VERSION,
});

server.registerTool(
  "slop_check",
  {
    title: "Slop check",
    description: SLOP_CHECK_TOOL_DESCRIPTION,
    inputSchema: {
      text: z
        .string()
        .optional()
        .describe(
          "In-memory string to scan, e.g. a commit message or PR body. Mutually exclusive with `path`.",
        ),
      path: z
        .string()
        .optional()
        .describe(
          "File or directory path to scan, inside the server's working directory. Mutually exclusive with `text`.",
        ),
      filename: z
        .string()
        .optional()
        .describe(
          "Filename to assume for `text` input; drives prose-vs-code detection. Defaults to a markdown name (prose rules apply).",
        ),
      packs: z
        .array(z.string())
        .optional()
        .describe(SLOP_CHECK_PACKS_DESCRIPTION),
      configPath: z
        .string()
        .optional()
        .describe(
          "Path to a slop.config.yml / .json inside the server's working directory. Default: the built-in config.",
        ),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ text, path, filename, packs, configPath }) => {
    try {
      const summary = runSlopCheck({ text, path, filename, packs, configPath });
      return {
        content: [{ type: "text" as const, text: renderSummary(summary) }],
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        content: [{ type: "text" as const, text: `slop_check error: ${msg}` }],
        isError: true,
      };
    }
  },
);

async function main(): Promise<void> {
  // `<bin> --version` probes (e.g. `harness doctor`'s tools.mcp min_version
  // check) must not hang waiting for an MCP initialize request that never
  // arrives — short-circuit before opening the stdio transport.
  if (process.argv.includes("--version") || process.argv.includes("-v")) {
    // Only the version shortcut writes to stdout outside the MCP transport.
    // A version probe's reader may close before this asynchronous write lands.
    process.stdout.once("error", (err: NodeJS.ErrnoException) => {
      const outcome = classifyStdoutError(err, 0);
      if (outcome.stderrLine !== null) {
        process.stderr.write(outcome.stderrLine + "\n");
      }
      process.exit(outcome.exitCode);
    });
    process.stdout.write(`${PACKAGE_VERSION}\n`);
    return;
  }
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

// Same contract as the CLI's stderr error lines (see cli.ts): one line,
// control characters visible and a literal newline escaped, so a startup
// error can neither forge a second stderr line nor drive the terminal.
function writeStderrError(prefix: string, message: string): void {
  const oneLine = sanitizeForTerminal(message).replace(/\n/g, "\\n");
  process.stderr.write(`${prefix}: ${oneLine}\n`);
}

main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  writeStderrError("slop-detector-mcp", msg);
  process.exit(1);
});
