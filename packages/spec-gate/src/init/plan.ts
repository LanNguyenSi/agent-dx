/**
 * The file plan of `spec-gate init`: for each harness, the skill file and one
 * file per role, as data (a path below the target directory and the text).
 */
import { InitError } from "./errors.js";
import type { Assets, RoleAsset } from "./assets.js";
import { tomlString } from "./toml.js";

export type Harness = "claude" | "codex" | "opencode";

/** In the order the files are written and reported. */
export const ALL_HARNESSES: readonly Harness[] = [
  "claude",
  "codex",
  "opencode",
];

/** Every installed role file carries this prefix: it never meets another kit's role name. */
export const ROLE_PREFIX = "spec-gate-";

export type Access = "read-only" | "writes";

/**
 * What each role may do to the repository. A role in `assets/agents/` that is
 * not listed here is refused, and so is a listed one that is missing: the
 * installer never decides a role's posture by guessing.
 */
export const ROLE_ACCESS: Readonly<Record<string, Access>> = {
  discoverer: "writes",
  translator: "writes",
  "cold-reader": "read-only",
};

export interface PlannedFile {
  harness: Harness;
  /** The path below the target directory, one entry per directory and the file name last. */
  segments: string[];
  content: string;
}

/**
 * The fenced section of the user's `AGENTS.md`: not a whole file and no
 * harness's. `content` is the text between the markers.
 */
export interface PlannedSection {
  segments: string[];
  content: string;
}

export const AGENTS_MD_SEGMENTS: readonly string[] = ["AGENTS.md"];

/** The section the assets carry, or `asset_invalid` when they carry none. */
export function planAgentsMd(assets: Assets): PlannedSection {
  if (assets.section === undefined) {
    throw new InitError(
      "asset_invalid",
      "assets/agents-md/section.md is missing",
    );
  }
  return { segments: [...AGENTS_MD_SEGMENTS], content: assets.section };
}

const SKILL_SEGMENTS: Record<Harness, string[]> = {
  claude: [".claude", "skills", "spec-gate", "SKILL.md"],
  codex: [".agents", "skills", "spec-gate", "SKILL.md"],
  opencode: [".opencode", "skills", "spec-gate", "SKILL.md"],
};

const ROLE_DIR: Record<Harness, string[]> = {
  claude: [".claude", "agents"],
  codex: [".codex", "agents"],
  opencode: [".opencode", "agents"],
};

const ROLE_EXTENSION: Record<Harness, string> = {
  claude: "md",
  codex: "toml",
  opencode: "md",
};

/** Frontmatter closes with a blank line; the body keeps its text and ends in one newline. */
function markdown(front: string[], body: string): string {
  return [...front, "", body.trimEnd(), ""].join("\n");
}

/** A YAML double-quoted scalar; JSON is a subset of YAML and the text holds no line break. */
function yamlString(value: string): string {
  return JSON.stringify(value);
}

export function composeRole(
  harness: Harness,
  role: RoleAsset,
  access: Access,
): string {
  const name = `${ROLE_PREFIX}${role.role}`;
  const readOnly = access === "read-only";
  if (harness === "claude") {
    const front = [
      "---",
      `name: ${name}`,
      `description: ${yamlString(role.description)}`,
    ];
    if (readOnly) front.push("disallowedTools: Edit, Write, NotebookEdit");
    front.push("---");
    return markdown(front, role.body);
  }
  if (harness === "opencode") {
    const front = [
      "---",
      `description: ${yamlString(role.description)}`,
      "mode: subagent",
    ];
    if (readOnly) front.push("permission:", "  edit: deny");
    front.push("---");
    return markdown(front, role.body);
  }
  const lines = [
    `name = ${tomlString(name)}`,
    `description = ${tomlString(role.description)}`,
  ];
  if (readOnly) lines.push('sandbox_mode = "read-only"');
  lines.push(`developer_instructions = ${tomlString(role.body.trimEnd())}`);
  return `${lines.join("\n")}\n`;
}

export function planFiles(
  assets: Assets,
  harnesses: readonly Harness[],
): PlannedFile[] {
  const known = Object.keys(ROLE_ACCESS).sort().join(",");
  const present = assets.roles.map((role) => role.role).join(",");
  if (known !== present) {
    throw new InitError(
      "asset_invalid",
      "assets/agents holds other roles than the installer knows",
    );
  }
  const files: PlannedFile[] = [];
  for (const harness of ALL_HARNESSES) {
    if (!harnesses.includes(harness)) continue;
    files.push({
      harness,
      segments: SKILL_SEGMENTS[harness],
      content: assets.skill,
    });
    for (const role of assets.roles) {
      const access = ROLE_ACCESS[role.role];
      if (access === undefined) {
        throw new InitError(
          "asset_invalid",
          "a role without a declared access",
        );
      }
      files.push({
        harness,
        segments: [
          ...ROLE_DIR[harness],
          `${ROLE_PREFIX}${role.role}.${ROLE_EXTENSION[harness]}`,
        ],
        content: composeRole(harness, role, access),
      });
    }
  }
  return files;
}
