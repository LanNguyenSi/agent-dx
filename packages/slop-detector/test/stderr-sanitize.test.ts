/**
 * Tests for the one-line, terminal-sanitized stderr error contract of the
 * two error channels that carry messages built from user text:
 *   - the `check` action catch in src/cli.ts, reached here through the
 *     engine's public entry with a test pack whose rule throws on a file
 *     path carrying ESC, BEL and a newline (the pack registry array is
 *     exported, so no production seam is needed), and
 *   - the MCP server's top-level catch in src/mcp.ts, reached with the SDK
 *     transport's connect() rejecting (same mock shape as
 *     mcp-server.test.ts, which pins the other paths through mcp.ts).
 */

import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { allPacks } from "../src/packs/registry.js";
import type { PackDefinition } from "../src/types.js";

const HOSTILE = "ghost\x1b[31m\x07\nforged\nagain.md";
const VISIBLE = "ghost\\x1b[31m\\x07\\nforged\\nagain.md";

const mcpError = vi.hoisted(() => ({
  raw: "transport died\x1b[31m\x07\nforged line\nagain",
  visible: "transport died\\x1b[31m\\x07\\nforged line\\nagain",
}));

vi.mock("@modelcontextprotocol/sdk/server/mcp.js", () => ({
  McpServer: class MockMcpServer {
    registerTool() {}
    connect() {
      return Promise.reject(new Error(mcpError.raw));
    }
  },
}));

vi.mock("@modelcontextprotocol/sdk/server/stdio.js", () => ({
  StdioServerTransport: class MockTransport {},
}));

function stubStderrAndExit(): {
  writes: string[];
  exitCalls: unknown[];
  restore: () => void;
} {
  const writes: string[] = [];
  const exitCalls: unknown[] = [];
  const stderrSpy = vi
    .spyOn(process.stderr, "write")
    .mockImplementation((chunk) => {
      writes.push(String(chunk));
      return true;
    });
  const exitSpy = vi.spyOn(process, "exit").mockImplementation(((
    code?: number,
  ) => {
    exitCalls.push(code);
    return undefined as never;
  }) as unknown as typeof process.exit);
  return {
    writes,
    exitCalls,
    restore: () => {
      stderrSpy.mockRestore();
      exitSpy.mockRestore();
    },
  };
}

describe("cli check action catch with a crashing rule", () => {
  it("writes one sanitized stderr line for a rule thrown on a path with ESC, BEL and a newline", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "slop-stderr-cli-"));
    const target = path.join(dir, HOSTILE);
    fs.writeFileSync(target, "plain text\n");
    const fakePack = {
      id: "stderr-probe",
      description: "test-only pack whose rule always throws",
      rules: [
        {
          id: "stderr-probe/throws",
          pack: "stderr-probe",
          defaultSeverity: "block",
          enabledByDefault: true,
          rationale: "test-only",
          appliesTo: () => true,
          check: () => {
            throw new Error("rule exploded\x1b[31m\x07");
          },
        },
      ],
    } as unknown as PackDefinition;
    allPacks.push(fakePack);
    const savedArgv = process.argv;
    const stub = stubStderrAndExit();
    try {
      // Importing cli.ts runs `program.parseAsync()` against process.argv,
      // so argv is swapped first: the action catch then handles the crash
      // the same way the shipped CLI does.
      process.argv = [
        process.execPath,
        "cli.js",
        "check",
        target,
        "--pack",
        "stderr-probe",
      ];
      await import("../src/cli.js");
      await vi.waitFor(() => expect(stub.writes.length).toBe(1), {
        timeout: 15_000,
      });
      const written = stub.writes.join("");
      expect(written).toBe(
        `slop-detector: Rule stderr-probe/throws failed on ` +
          `${path.join(dir, VISIBLE)}: rule exploded\\x1b[31m\\x07\n`,
      );
      expect(written.trimEnd().split("\n")).toHaveLength(1);
      expect(written).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
      expect(stub.exitCalls).toEqual([2]);
    } finally {
      process.argv = savedArgv;
      stub.restore();
      allPacks.splice(allPacks.indexOf(fakePack), 1);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("mcp top-level catch", () => {
  it("writes one sanitized stderr line and exits 1 when the transport connect rejects", async () => {
    const savedArgv = process.argv;
    const stub = stubStderrAndExit();
    try {
      // main() runs on import; with no path-like argv it connects the
      // mocked transport, whose connect() rejects.
      process.argv = [process.execPath, "mcp.js"];
      await import("../src/mcp.js");
      await vi.waitFor(() => expect(stub.writes.length).toBe(1), {
        timeout: 15_000,
      });
      const written = stub.writes.join("");
      expect(written).toBe(`slop-detector-mcp: ${mcpError.visible}\n`);
      expect(written.trimEnd().split("\n")).toHaveLength(1);
      expect(written).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
      expect(stub.exitCalls).toEqual([1]);
    } finally {
      process.argv = savedArgv;
      stub.restore();
    }
  }, 30_000);
});
