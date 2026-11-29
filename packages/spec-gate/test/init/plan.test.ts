import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  composeRole,
  loadAssets,
  planFiles,
  ROLE_ACCESS,
  tomlString,
  type Harness,
} from "../../src/init/index.js";
import {
  ASSETS,
  assetRole,
  assetRoles,
  assetText,
  expectedPaths,
  HARNESSES,
  PKG_DIR,
  READ_ONLY_ROLE,
  readToml,
  splitMarkdown,
} from "./helpers.js";

const assets = loadAssets(ASSETS);

function planned(harness: Harness): Map<string, string> {
  return new Map(
    planFiles(assets, [harness]).map((f) => [f.segments.join("/"), f.content]),
  );
}

describe("the files the package ships", () => {
  it("the installer knows exactly the roles of assets/agents", () => {
    expect(Object.keys(ROLE_ACCESS).sort()).toEqual(assetRoles());
    expect(assets.roles.map((r) => r.role)).toEqual(assetRoles());
  });

  it("only the cold-reader is read-only", () => {
    expect(
      Object.entries(ROLE_ACCESS)
        .filter(([, access]) => access === "read-only")
        .map(([role]) => role),
    ).toEqual([READ_ONLY_ROLE]);
  });
});

describe.each(HARNESSES)("the plan for %s", (harness) => {
  const files = planned(harness);

  it("holds the skill and one file per role, at the documented paths", () => {
    expect([...files.keys()].sort()).toEqual(expectedPaths(harness).sort());
  });

  it("installs SKILL.md byte for byte", () => {
    const skill = [...files.entries()].find(([p]) => p.endsWith("SKILL.md"));
    expect(skill?.[1]).toBe(assetText("skill/SKILL.md"));
  });

  it("prefixes every role file, so it never meets another kit's role name", () => {
    for (const p of files.keys()) {
      if (p.endsWith("SKILL.md")) continue;
      expect(path.basename(p)).toMatch(/^spec-gate-/);
    }
  });
});

describe.each(["claude", "opencode"] as const)(
  "the %s role files",
  (harness) => {
    const files = planned(harness);
    it.each(assetRoles())("%s: frontmatter, then the asset body", (role) => {
      const dir = harness === "claude" ? ".claude" : ".opencode";
      const { front, body } = splitMarkdown(
        files.get(`${dir}/agents/spec-gate-${role}.md`)!,
      );
      const asset = assetRole(role);
      expect(front.description).toBe(asset.description);
      expect(body).toBe(`${asset.body.trimEnd()}\n`);
      const readOnly = role === READ_ONLY_ROLE;
      if (harness === "claude") {
        expect(front.name).toBe(`spec-gate-${role}`);
        expect(front.disallowedTools).toBe(
          readOnly ? "Edit, Write, NotebookEdit" : undefined,
        );
        expect(Object.keys(front)).toEqual(
          readOnly
            ? ["name", "description", "disallowedTools"]
            : ["name", "description"],
        );
      } else {
        expect(front.mode).toBe("subagent");
        expect(front.permission).toEqual(
          readOnly ? { edit: "deny" } : undefined,
        );
        expect(Object.keys(front)).toEqual(
          readOnly
            ? ["description", "mode", "permission"]
            : ["description", "mode"],
        );
      }
    });
  },
);

describe("the codex role files", () => {
  const files = planned("codex");
  it.each(assetRoles())(
    "%s: name, description, sandbox and instructions",
    (role) => {
      const toml = readToml(files.get(`.codex/agents/spec-gate-${role}.toml`)!);
      const asset = assetRole(role);
      expect(toml.name).toBe(`spec-gate-${role}`);
      expect(toml.description).toBe(asset.description);
      expect(toml.developer_instructions).toBe(asset.body.trimEnd());
      expect(toml.sandbox_mode).toBe(
        role === READ_ONLY_ROLE ? "read-only" : undefined,
      );
      expect(Object.keys(toml)).toEqual(
        role === READ_ONLY_ROLE
          ? ["name", "description", "sandbox_mode", "developer_instructions"]
          : ["name", "description", "developer_instructions"],
      );
    },
  );
});

describe("tomlString", () => {
  it.each([
    ['say "hi"', '"say \\"hi\\""'],
    ["back\\slash", '"back\\\\slash"'],
    ["line one\nline two", '"line one\\nline two"'],
    ['"""', '"\\"\\"\\""'],
    ["tab\there\r\n", '"tab\\there\\r\\n"'],
    ["\u0001\u001f\u007f", '"\\u0001\\u001f\\u007f"'],
    ["\b\f", '"\\b\\f"'],
    ["ünï 🙂", '"ünï 🙂"'],
  ])("%j", (input, expected) => {
    expect(tomlString(input)).toBe(expected);
  });

  it("a text with every escaping vector comes out as one line that reads back the same", () => {
    const hostile =
      'a "quoted" word\nline two with \\ and """ and \'\'\' and \r\u0000\n[table]\nkey = "x"';
    const out = tomlString(hostile);
    expect(out.includes("\n")).toBe(false);
    expect(readToml(`k = ${out}\n`)).toEqual({ k: hostile });
  });
});

describe("composeRole with hostile text", () => {
  const role = {
    role: "x",
    description: 'a "d": \\ # not a comment, [tbl] key = "v" ',
    body: 'Body with """ and \\ and "quotes"\n\n```yaml\nstatus: done\n```\n\n\n',
  };

  it("codex: golden output, and it reads back", () => {
    const text = composeRole("codex", role, "read-only");
    expect(text).toBe(
      [
        'name = "spec-gate-x"',
        'description = "a \\"d\\": \\\\ # not a comment, [tbl] key = \\"v\\" "',
        'sandbox_mode = "read-only"',
        'developer_instructions = "Body with \\"\\"\\" and \\\\ and \\"quotes\\"\\n\\n```yaml\\nstatus: done\\n```"',
        "",
      ].join("\n"),
    );
    expect(readToml(text).developer_instructions).toBe(role.body.trimEnd());
    expect(readToml(text).description).toBe(role.description);
  });

  it("claude and opencode: the description stays one YAML scalar", () => {
    for (const harness of ["claude", "opencode"] as const) {
      const { front, body } = splitMarkdown(
        composeRole(harness, role, "writes"),
      );
      expect(front.description).toBe(role.description);
      expect(body).toBe(`${role.body.trimEnd()}\n`);
    }
  });
});

describe("the documented paths", () => {
  const paths = HARNESSES.flatMap((h) => expectedPaths(h)).map((p) =>
    p.replace(/spec-gate-[a-z-]+\./, "spec-gate-<role>."),
  );
  it.each(["docs/init.md", "README.md"])(
    "%s names every installed path",
    (rel) => {
      const text = fs.readFileSync(path.join(PKG_DIR, rel), "utf8");
      for (const p of new Set(paths)) {
        expect(text, p).toContain(p);
      }
    },
  );
});
