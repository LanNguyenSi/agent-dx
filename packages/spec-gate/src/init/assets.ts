/**
 * The skill and the role files the package ships under `assets/`, read from
 * the directory itself: the list of roles is whatever `assets/agents/` holds,
 * so a role added there is installed, and one that is not a plain
 * `<role>.md` file is refused rather than skipped.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { InitError } from "./errors.js";
import { sectionBodyProblem } from "./section.js";

export interface RoleAsset {
  /** The file name without `.md`, which is also the `name` of its frontmatter. */
  role: string;
  description: string;
  /** The text after the frontmatter, with the blank lines in front removed. */
  body: string;
}

export interface Assets {
  /** `assets/skill/SKILL.md`, byte for byte. */
  skill: string;
  /** Sorted by role name. */
  roles: RoleAsset[];
  /**
   * `assets/agents-md/section.md`: the text between the markers of the
   * `AGENTS.md` section, with LF between lines and no final line break.
   * Absent in the assets of a release that did not ship one.
   */
  section?: string;
}

/** `assets/` of the package, from `src/init/` and from `dist/init/` alike. */
export function packagedAssetsDir(): string {
  return fileURLToPath(new URL("../../assets/", import.meta.url));
}

const ROLE_FILE = /^([a-z][a-z0-9-]*)\.md$/;
/**
 * A description holds no line break of any kind and no control character, so
 * it stays one scalar in every format it is written into.
 */
function hasUnsafeChar(text: string): boolean {
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (
      code < 0x20 ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x2028 ||
      code === 0x2029
    ) {
      return true;
    }
  }
  return false;
}
const FRONTMATTER = /^---\n([\s\S]*?)\n---\n+([\s\S]*)$/;

function invalid(rel: string, why: string): InitError {
  return new InitError("asset_invalid", `assets/${rel}: ${why}`);
}

function readRegular(dir: string, rel: string): string {
  const file = path.join(dir, rel);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch {
    throw invalid(rel, "missing");
  }
  if (!stat.isFile()) throw invalid(rel, "not a regular file");
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    throw invalid(rel, "not readable");
  }
}

function parseRole(rel: string, role: string, text: string): RoleAsset {
  const match = FRONTMATTER.exec(text);
  if (match === null) throw invalid(rel, "no frontmatter");
  let front: unknown;
  try {
    front = parseYaml(match[1] ?? "");
  } catch {
    throw invalid(rel, "frontmatter is not YAML");
  }
  if (typeof front !== "object" || front === null || Array.isArray(front)) {
    throw invalid(rel, "frontmatter is not a mapping");
  }
  const keys = Object.keys(front).sort();
  if (keys.join(",") !== "description,name") {
    throw invalid(rel, "frontmatter keys must be exactly name and description");
  }
  const { name, description } = front as Record<string, unknown>;
  if (name !== role) throw invalid(rel, "name differs from the file name");
  if (
    typeof description !== "string" ||
    description === "" ||
    hasUnsafeChar(description)
  ) {
    throw invalid(rel, "description is empty or holds a control character");
  }
  return { role, description, body: match[2] ?? "" };
}

/** The section text, or undefined when the assets hold none; refused when it cannot be a fence body. */
function loadSection(dir: string): string | undefined {
  const rel = path.join("agents-md", "section.md");
  try {
    fs.lstatSync(path.join(dir, rel));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw invalid(rel, "not readable");
  }
  const body = readRegular(dir, rel).replace(/\n+$/, "");
  const problem = sectionBodyProblem(body);
  if (problem !== undefined) throw invalid(rel, `the text ${problem}`);
  return body;
}

export function loadAssets(dir: string = packagedAssetsDir()): Assets {
  const skill = readRegular(dir, path.join("skill", "SKILL.md"));
  const agentsDir = path.join(dir, "agents");
  let names: string[];
  try {
    names = fs.readdirSync(agentsDir).sort();
  } catch {
    throw invalid("agents", "missing or not a directory");
  }
  const roles = names.map((name) => {
    const match = ROLE_FILE.exec(name);
    if (match === null) {
      throw invalid(path.join("agents", name), "not a <role>.md file");
    }
    const rel = path.join("agents", name);
    return parseRole(rel, match[1] ?? "", readRegular(dir, rel));
  });
  if (roles.length === 0) throw invalid("agents", "no role file");
  const section = loadSection(dir);
  return { skill, roles, ...(section !== undefined ? { section } : {}) };
}
