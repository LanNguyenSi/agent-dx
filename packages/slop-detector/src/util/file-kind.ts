import path from "node:path";
import type { FileKind, ResolvedConfig } from "../types.js";
import {
  compiledPattern,
  testEachBounded,
  type BoundedPattern,
} from "./bounded-match.js";
import { countWildcards } from "./regex-safety.js";

const PROSE_EXT = new Set([".md", ".mdx", ".markdown", ".txt", ".rst"]);
const CODE_EXT = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".rb",
  ".php",
  ".sh",
  ".bash",
  ".zsh",
  ".yml",
  ".yaml",
  ".toml",
  ".ini",
  ".json",
  ".jsonc",
  ".json5",
  ".env",
  ".conf",
  ".config",
]);
const STYLE_EXT = new Set([".css", ".scss", ".sass", ".less"]);
const MARKUP_EXT = new Set([".html", ".htm", ".vue", ".svelte"]);
const BINARY_EXT = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".pdf",
  ".zip",
  ".tar",
  ".gz",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".mp4",
  ".mp3",
  ".wav",
  ".bin",
  ".so",
  ".dll",
  ".node",
]);

export function detectFileKind(
  filePath: string,
  config?: ResolvedConfig,
  /**
   * The config-pattern anchor from `resolvePatternAnchor` (present only
   * when a `--config`/`configPath` was given AND `filePath` lies inside
   * that config's directory). When given, `treatAsProse`/`treatAsCode`
   * match `filePath` relativized to it, so an absolute or
   * differently-spelled file argument is judged the same way a directory
   * scan of the same target judges it. When omitted, both families match
   * `filePath` exactly as spelled, the pre-existing behavior, preserved
   * so a caller with no config anchor (or one outside its directory) sees
   * no change.
   */
  anchor?: string,
): FileKind {
  const anchored = anchor
    ? path.relative(anchor, path.resolve(filePath)).split(path.sep).join("/")
    : filePath.split(path.sep).join("/");
  if (
    config &&
    globsMatchBounded(config, "treatAsProse", config.treatAsProse, [
      anchored,
    ]).some(Boolean)
  )
    return "prose";
  if (
    config &&
    globsMatchBounded(config, "treatAsCode", config.treatAsCode, [
      anchored,
    ]).some(Boolean)
  )
    return "code";

  const ext = path.extname(filePath).toLowerCase();
  if (BINARY_EXT.has(ext)) return "binary";
  if (PROSE_EXT.has(ext)) return "prose";
  if (STYLE_EXT.has(ext)) return "style";
  if (MARKUP_EXT.has(ext)) return "markup";
  if (CODE_EXT.has(ext)) return "code";

  const base = path.basename(filePath).toLowerCase();
  if (base.startsWith("readme") || base === "changelog" || base === "license")
    return "prose";
  if (base === "dockerfile" || base.endsWith(".env") || base === "makefile")
    return "code";

  return "prose";
}

interface CompiledGlobs {
  /** The list as it was compiled, to notice a list edited in place. */
  globs: string[];
  /** The configured text each glob is reported and disabled under. */
  sources: string[];
  patterns: BoundedPattern[];
  wildcards: number[];
}

// Compiled once per (list, field): config glob lists are stable arrays, and
// this is the hot path of the directory walk (one call per walked entry).
const compiledLists = new WeakMap<
  readonly string[],
  Map<string, CompiledGlobs>
>();

// The regular expression of a glob, shared by every list that names it (a
// list built per call, such as the directory form of an ignore glob, would
// otherwise compile again each time).
const GLOB_REGEX_CACHE_LIMIT = 512;
const globRegexCache = new Map<string, RegExp>();

function cachedGlobRegex(glob: string): RegExp {
  let re = globRegexCache.get(glob);
  if (!re) {
    if (globRegexCache.size >= GLOB_REGEX_CACHE_LIMIT) globRegexCache.clear();
    re = globToRegex(glob);
    globRegexCache.set(glob, re);
  }
  return re;
}

function compileGlobs(
  field: string,
  globs: readonly string[],
  sources: readonly string[],
): CompiledGlobs {
  let byField = compiledLists.get(globs);
  if (!byField) {
    byField = new Map();
    compiledLists.set(globs, byField);
  }
  let compiled = byField.get(field);
  if (
    !compiled ||
    compiled.globs.length !== globs.length ||
    compiled.globs.some(
      (g, i) => g !== globs[i] || compiled!.sources[i] !== sources[i],
    )
  ) {
    compiled = {
      globs: [...globs],
      sources: [...sources],
      patterns: globs.map((g, i) =>
        compiledPattern(field, sources[i], cachedGlobRegex(g)),
      ),
      wildcards: globs.map(countWildcards),
    };
    byField.set(field, compiled);
  }
  return compiled;
}

/**
 * Most steps a glob match may take, by the estimate in `isCheapGlob`, to run
 * without the time bound. A step costs up to about a tenth of a microsecond
 * in the worst case measured, so the limit keeps an unbounded run to a few
 * tens of milliseconds, a tenth of the bound it replaces.
 */
const CHEAP_GLOB_STEPS = 250_000;

// True when matching a glob with `wildcards` wildcards against an input of
// `length` characters cannot take long, so the call skips the time bound and
// its per-call cost. `globToRegex` turns each wildcard into one loop (a
// character class with a star, a dot with a star, or an optional group around
// a dot-star and a slash for a double star followed by a slash) and the rest
// into literals and single-character classes, with no alternation. A failed
// match tries at most length + 1 positions per loop, the loops nested one
// inside the other, and each optional group doubles the paths, so it takes at
// most 2^w * (length + 1)^w steps. A glob of up to two wildcards on a path of
// ordinary length is far below the limit; a glob near the 8-wildcard cap is
// not, and goes through the bound.
export function isCheapGlob(wildcards: number, length: number): boolean {
  return 2 ** wildcards * (length + 1) ** wildcards <= CHEAP_GLOB_STEPS;
}

/**
 * For each glob of `globs` (config field `field`), whether it matches at
 * least one of `inputs`. A glob that could run long is matched under the time
 * bound (`util/bounded-match.ts`); one over the bound is reported and counts
 * as not matching.
 *
 * `sources` names the configured text of each glob in `globs` when a glob in
 * `globs` is derived from it (the directory form of a `dir/**` ignore glob):
 * the report and the disabled-for-this-run state use that text, so one
 * configured glob is reported once whichever form went over the bound.
 */
export function globsMatchBounded(
  config: object | undefined,
  field: string,
  globs: readonly string[],
  inputs: readonly string[],
  sources: readonly string[] = globs,
): boolean[] {
  const out = new Array<boolean>(globs.length).fill(false);
  if (globs.length === 0 || inputs.length === 0) return out;
  const { patterns, wildcards } = compileGlobs(field, globs, sources);
  let longest = 0;
  for (const input of inputs) longest = Math.max(longest, input.length);
  const heavy: number[] = [];
  for (let i = 0; i < globs.length; i++) {
    if (isCheapGlob(wildcards[i], longest)) {
      out[i] = inputs.some((input) => patterns[i].re.test(input));
    } else {
      heavy.push(i);
    }
  }
  if (heavy.length > 0) {
    const hits = testEachBounded(
      config,
      heavy.map((i) => patterns[i]),
      inputs,
    );
    heavy.forEach((i, k) => {
      out[i] = hits[k];
    });
  }
  return out;
}

export function globToRegex(glob: string): RegExp {
  let re = "^";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") {
          // `**/` matches zero or more *whole* path segments, not an
          // arbitrary substring — `.*` alone let `**/AGENTS.md` match
          // `docs/SUBAGENTS.md` (".*" happily eats "docs/SUB" and leaves
          // a literal "AGENTS.md" suffix match) even though "SUBAGENTS.md"
          // is a different filename on a different segment boundary.
          // `(?:.*/)?` only ever stops right after a "/", so what follows
          // must start a fresh path segment.
          re += "(?:.*/)?";
          i++;
          // A run of `**/` means the same as one: stacking the optional
          // group only multiplies the ways a failed match can backtrack.
          while (glob.startsWith("**/", i + 1)) i += 3;
        } else {
          re += ".*";
        }
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else if (".+^$|()[]{}\\".includes(c)) {
      re += "\\" + c;
    } else {
      re += c;
    }
  }
  re += "$";
  return new RegExp(re);
}
