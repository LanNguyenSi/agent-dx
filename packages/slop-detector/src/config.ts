import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { z } from "zod";
import {
  MAX_GLOB_WILDCARDS,
  MAX_REGEX_LENGTH,
  countWildcards,
  findRegexSafetyProblem,
} from "./util/regex-safety.js";
import {
  MATCH_TIMEOUT_MS,
  describePattern,
  testStandalone,
} from "./util/bounded-match.js";
import { readCappedOrThrow } from "./util/bounded-read.js";
import {
  ParseRefusedError,
  parseFailureRefusal,
} from "./util/bounded-parse.js";
import { isYamlVerdict, parseYamlBounded } from "./util/bounded-yaml.js";
import { RULE_IDS } from "./rule-ids.js";
import type {
  PackId,
  ResolvedConfig,
  RuleOverride,
  Severity,
} from "./types.js";

const SeveritySchema = z.enum(["block", "warn", "info"]);
const PackIdSchema = z.enum([
  "agent-tics",
  "prose-slop",
  "comment-slop",
  "code-slop",
  "ui-slop",
  "placement-slop",
  "workflow-slop",
  "review-slop",
]);

// Every object schema in this file is strict: a key the tool does not know
// is a setting the operator believes they made and which changes nothing, so
// it is refused rather than stripped. `loadConfig` turns each refusal into one
// readable line naming the key and where it sits (see `describeConfigIssues`);
// `mergeConfig` stays open, because a library caller with rule packs of its own
// builds a `ConfigFile` directly and is not bound by this file's key set.
const RuleOverrideSchema = z.strictObject({
  severity: SeveritySchema.optional(),
  enabled: z.boolean().optional(),
});

// `entrypointGlobs` is matched against a path already made relative to the
// scan root (see `_resolveEntrypointGlobs` in engine.ts) — a leading "/"
// can never match that relative path, so it's always a misconfiguration
// (someone assuming absolute-path matching) rather than a valid pattern.
// Reject it at parse time instead of letting it silently match nothing.
const EntrypointGlobSchema = z
  .string()
  .refine((g) => !g.startsWith("/"), {
    message:
      'entrypointGlobs patterns are matched relative to the pattern anchor (see docs/configuration.md, "Path pattern anchor"), not as absolute paths: remove the leading "/"',
  })
  .superRefine(globSegmentCap("entrypointGlobs"));

// `placement.markers` and `placement.allow` are regex pattern strings the
// placement-slop pack compiles at check time (`new RegExp(pattern, ...)`).
// A pattern that can't compile would otherwise fail silently way downstream
// inside a rule's `check`, so reject it here, at config parse time, with a
// message that names the bad pattern. A pattern that compiles but matches
// the empty string (e.g. "a*") is rejected too: `org-marker` runs these
// patterns against every line of every instruction file, and a zero-width
// match would match at every character position (unbounded, meaningless
// violations). For `allow`, a zero-width match is simply useless: an allow
// span only excuses the match it covers, and a zero-width span can never
// cover (start < end of) anything, so it could never suppress a real
// finding.
//
// The same compile step also refuses patterns that can backtrack without
// bound (see `util/regex-safety.ts`): the engine is synchronous, so one such
// pattern stalls the whole scan. One message per bad pattern, and none when
// the pattern did not compile (that error already names it).
function regexPatternSchema(field: string) {
  return z.string().superRefine((pattern, ctx) => {
    try {
      new RegExp(pattern);
    } catch {
      ctx.addIssue({
        code: "custom",
        message: `Invalid regular expression in placement config: "${pattern}"`,
      });
      return;
    }
    const problem = findRegexSafetyProblem(pattern);
    if (problem?.kind === "too-long") {
      ctx.addIssue({
        code: "custom",
        message: `Regular expression in ${field} is longer than ${MAX_REGEX_LENGTH} characters (${pattern.length}), starting "${pattern.slice(0, 60)}"`,
      });
      return;
    }
    if (problem?.kind === "backreference") {
      ctx.addIssue({
        code: "custom",
        message: `Regular expression in ${field} uses a backreference, which can backtrack without bound: "${pattern}"`,
      });
      return;
    }
    if (problem?.kind === "nested-quantifier") {
      ctx.addIssue({
        code: "custom",
        message: `Regular expression in ${field} can backtrack without bound (nested quantifier): "${pattern}"`,
      });
      return;
    }
    // Only a pattern that compiled and passed the safety check is run here,
    // so a refused pattern never gets a second message. The run is under the
    // match time bound (util/bounded-match.ts), like every other run of a
    // config pattern.
    const onEmpty = testStandalone(new RegExp(pattern), "");
    if (onEmpty === "timeout") {
      ctx.addIssue({
        code: "custom",
        message: `Regular expression in ${field} did not finish within the ${MATCH_TIMEOUT_MS} ms match bound on an empty string: "${describePattern(pattern)}"`,
      });
      return;
    }
    if (onEmpty) {
      ctx.addIssue({
        code: "custom",
        message: `Regular expression in placement config matches the empty string, which would match every position in every scanned line: "${pattern}"`,
      });
    }
  });
}

// Every config glob compiles through `globToRegex`, which turns each `*` into
// `[^/]*` and each `**` into `.*` or `(?:.*/)?`. Runs of `**/` collapse
// there, but separated wildcards still multiply the ways a failed match can
// backtrack, so a glob carries at most `MAX_GLOB_WILDCARDS` of them.
function globSegmentCap(field: string) {
  return (glob: string, ctx: z.RefinementCtx) => {
    if (countWildcards(glob) > MAX_GLOB_WILDCARDS) {
      ctx.addIssue({
        code: "custom",
        message: `${field} pattern has more than ${MAX_GLOB_WILDCARDS} wildcards ("*" or "**"): "${glob}"`,
      });
    }
  };
}

const PlainGlobSchema = (field: string) =>
  z.string().superRefine(globSegmentCap(field));

// `placement.instructionGlobs` is matched against a path already made
// relative to the scan root (see `isInstructionFile` in
// packs/placement-slop.ts and `_resolveEntrypointGlobs` in engine.ts for
// the sibling mechanism) — same reasoning as `EntrypointGlobSchema` above:
// a leading "/" can never match that relative path.
const InstructionGlobSchema = z
  .string()
  .refine((g) => !g.startsWith("/"), {
    message:
      'placement.instructionGlobs patterns are matched relative to the pattern anchor (see docs/configuration.md, "Path pattern anchor"), not as absolute paths: remove the leading "/"',
  })
  .superRefine(globSegmentCap("placement.instructionGlobs"));

const PlacementConfigSchema = z.strictObject({
  markers: z.array(regexPatternSchema("placement.markers")).optional(),
  instructionGlobs: z.array(InstructionGlobSchema).optional(),
  allow: z.array(regexPatternSchema("placement.allow")).optional(),
});

// `workflow.allowExpressions` entries are the bare expression body only
// (e.g. "matrix.node"), matched against the trimmed text already stripped
// of its `${{`/`}}` wrapper (see `isAllowedExpression` in
// packs/workflow-slop.ts) — an entry that still carries the wrapper can
// never match anything, which would otherwise fail silently exactly like
// the other misconfigurations this file rejects at load time.
const AllowExpressionSchema = z.string().superRefine((e, ctx) => {
  if (e.includes("${{") || e.includes("}}")) {
    ctx.addIssue({
      code: "custom",
      message: `workflow.allowExpressions entries are the bare expression body only (e.g. "matrix.node"), not the "\${{ ... }}" wrapper, remove the "\${{"/"}}" from "${e}"`,
    });
  }
});

// `workflow.node20Majors`/`node20MajorsIgnore` entries are the exact
// `owner/repo@vN` match key `workflow-slop/node20-action-major` compares a
// `uses:` value's resolved `owner/repo@major` against (see
// `packs/workflow-slop.ts` and `data/node20-actions.ts`). Reject anything
// that cannot possibly be that shape at config-load time, the same
// fail-fast treatment `AllowExpressionSchema` gives a malformed
// `allowExpressions` entry.
const Node20MajorSchema = z.string().superRefine((e, ctx) => {
  if (!/^[^/\s@]+\/[^/\s@]+@v\d+$/.test(e)) {
    ctx.addIssue({
      code: "custom",
      message: `workflow.node20Majors/node20MajorsIgnore entries are "owner/repo@vN" (e.g. "actions/checkout@v4"), got "${e}"`,
    });
  }
});

// A `workflow.auditGateTemplates` entry registers one exact npm-audit
// gate block as recognised by `workflow-slop/audit-gate-shape` (see that
// rule in `packs/workflow-slop.ts`). The digest it compares against is
// the sha256 of the block's normalised statements, so an entry that
// carries neither a `sha256` nor a `statements` list can never match
// anything, and one that carries both leaves it ambiguous which the
// operator meant to be authoritative. Both are rejected at config-load
// time rather than failing silently, the same fail-fast treatment
// `AllowExpressionSchema` gives a malformed `allowExpressions` entry.
const AuditGateTemplateSchema = z
  .strictObject({
    name: z.string().min(1),
    sha256: z
      .string()
      .regex(
        /^[0-9a-fA-F]{64}$/,
        "workflow.auditGateTemplates[].sha256 is a 64-character hex sha256 digest",
      )
      .optional(),
    statements: z.array(z.string()).min(1).optional(),
  })
  .superRefine((t, ctx) => {
    if ((t.sha256 === undefined) !== (t.statements === undefined)) return;
    ctx.addIssue({
      code: "custom",
      message: `workflow.auditGateTemplates entries carry exactly one of "sha256" or "statements", got ${
        t.sha256 === undefined && t.statements === undefined
          ? "neither"
          : "both"
      } for "${t.name}"`,
    });
  });

// `workflow.executedActionInputs` entries are the exact `owner/repo:input`
// match key `workflow-slop/run-expression` compares a `uses:` step's
// resolved `owner/repo` plus a `with:` input name against (see
// `packs/workflow-slop.ts` and `data/executed-action-inputs.ts`). No `@vN`
// component: unlike `Node20MajorSchema`, this list matches independent of
// ref, so a version suffix here can never match anything and is rejected
// at config-load time, the same fail-fast treatment `AllowExpressionSchema`
// gives a malformed `allowExpressions` entry. The FIRST colon after
// `owner/repo` is the separator between it and the input name, so an
// input name can never itself contain a colon (the input half's own
// character class excludes `:` for exactly that reason -- there would be
// no way to tell which colon separates from which is part of the name).
// The input half also excludes a literal space: `workflow-slop/run-expression`
// folds both names upward with `name.replace(/ /g, "_").toUpperCase()`
// (`normalizeExecutedInputName`, the expression `@actions/core` applies),
// so a config entry names the input with an underscore where a workflow
// author might write a literal space (`acme/run-code:my_input` still
// matches a workflow step written `with: my input:`), and an ASCII entry
// matches every ASCII casing of the same key.
const ExecutedActionInputSchema = z.string().superRefine((e, ctx) => {
  if (!/^[^/\s:@]+\/[^/\s:@]+:[^\s:@]+$/.test(e)) {
    ctx.addIssue({
      code: "custom",
      message: `workflow.executedActionInputs entries are "owner/repo:input" (e.g. "actions/github-script:script"), no "@ref" (matching is ref-independent); the first colon after owner/repo separates it from the input name, so the input name cannot itself contain a colon or a space (write "_" for a literal space; matching folds case and space/underscore), got "${e}"`,
    });
  }
});

const WorkflowConfigSchema = z.strictObject({
  allowExpressions: z.array(AllowExpressionSchema).optional(),
  node20Majors: z.array(Node20MajorSchema).optional(),
  node20MajorsIgnore: z.array(Node20MajorSchema).optional(),
  auditGateTemplates: z.array(AuditGateTemplateSchema).optional(),
  executedActionInputs: z.array(ExecutedActionInputSchema).optional(),
});

// `review.allowPaths` is matched against a path already made relative to
// the scan root (mirrors `InstructionGlobSchema`/`EntrypointGlobSchema`
// above) -- a leading "/" can never match that relative path.
const ReviewAllowPathSchema = z
  .string()
  .refine((g) => !g.startsWith("/"), {
    message:
      'review.allowPaths patterns are matched relative to the pattern anchor (see docs/configuration.md, "Path pattern anchor"), not as absolute paths: remove the leading "/"',
  })
  .superRefine(globSegmentCap("review.allowPaths"));

const ReviewConfigSchema = z.strictObject({
  allow: z.array(regexPatternSchema("review.allow")).optional(),
  allowPaths: z.array(ReviewAllowPathSchema).optional(),
});

// A pattern written as `./foo/**/*.md` means the same thing as `foo/**/*.md`
// once it's matched against an already-relativized path (`path.relative`
// never produces a leading "./"), but users naturally type the "./" prefix.
// Normalize it away at merge time so both `isInstructionFile` and the
// zero-match warning in `checkFiles` compile the exact same pattern string.
function stripLeadingDotSlash(glob: string): string {
  return glob.startsWith("./") ? glob.slice(2) : glob;
}

/**
 * A map keyed by ids this tool knows. `unknownKeys` runs over the own keys of
 * the object as the file wrote it, before `z.record`, which drops a
 * `__proto__` key without a word. The `known` stage keeps the typing and the
 * per-entry validation.
 */
function idMap<T extends z.ZodType>(
  unknownKeys: (keys: string[]) => string | undefined,
  known: T,
) {
  return z
    .unknown()
    .superRefine((value, ctx) => {
      // Anything that is not a map is left for `known` to refuse.
      if (typeof value !== "object" || value === null) return;
      if (Array.isArray(value)) return;
      const message = unknownKeys(Object.keys(value));
      if (message !== undefined) ctx.addIssue({ code: "custom", message });
    })
    .pipe(known);
}

const ConfigFileSchema = z.strictObject({
  // `packs` is a partial map: omitted keys keep their DEFAULT_PACKS value in
  // `mergeConfig`. A plain `z.record(PackIdSchema, ...)` would be exhaustive
  // here (zod requires every enum key when the key schema is an enum), so
  // `partialRecord` keeps the v3 semantics: any subset of known pack ids,
  // unknown pack ids rejected. The first stage only produces the error for
  // unknown ids, naming them and listing every valid id (derived from
  // `PackIdSchema`).
  packs: idMap(
    (keys) => {
      const known: readonly string[] = PackIdSchema.options;
      const unknown = keys.filter((k) => !known.includes(k));
      if (unknown.length === 0) return undefined;
      return `Unknown pack id${unknown.length > 1 ? "s" : ""} ${unknown
        .map((k) => `"${k}"`)
        .join(", ")} (valid pack ids: ${known.join(", ")})`;
    },
    z.partialRecord(PackIdSchema, z.boolean()),
  ).optional(),
  // `rules` is keyed by rule id, so an id this tool does not know is an
  // override that changes nothing and reads as if it did. The 52 valid ids
  // are too many to print here, so the message says where to list them
  // instead. The list is `rule-ids.ts`, a module that imports nothing and is
  // pinned to the registry by `test/registry.test.ts`: this file cannot
  // import the registry itself, because `packs/review-slop.ts` imports it.
  rules: idMap(
    (keys) => {
      const unknown = keys.filter((k) => !RULE_IDS.includes(k));
      if (unknown.length === 0) return undefined;
      return `unknown rule id${unknown.length > 1 ? "s" : ""} ${unknown
        .map((k) => `"${k}"`)
        .join(
          ", ",
        )} (run "slop-detector list-rules" to list every valid rule id)`;
    },
    z.record(z.string(), RuleOverrideSchema),
  ).optional(),
  ignorePaths: z.array(PlainGlobSchema("ignorePaths")).optional(),
  treatAsProse: z.array(PlainGlobSchema("treatAsProse")).optional(),
  treatAsCode: z.array(PlainGlobSchema("treatAsCode")).optional(),
  corpus: z.boolean().optional(),
  entrypointGlobs: z.array(EntrypointGlobSchema).optional(),
  placement: PlacementConfigSchema.optional(),
  workflow: WorkflowConfigSchema.optional(),
  review: ReviewConfigSchema.optional(),
});

export type ConfigFile = z.infer<typeof ConfigFileSchema>;

const DEFAULT_PACKS: Record<PackId, boolean> = {
  "agent-tics": true,
  "prose-slop": true,
  "comment-slop": false,
  "code-slop": false,
  "ui-slop": false,
  "placement-slop": false,
  "workflow-slop": false,
  "review-slop": false,
};

/**
 * The pack ids whose default is `false`, derived from `DEFAULT_PACKS` so a
 * new pack (or a flipped default) lands here automatically. Exported for
 * `mcp-descriptions.ts`, which builds the MCP `packs` argument description
 * from this list; `test/mcp-descriptions.test.ts` pins the derivation
 * against `defaultConfig()` so the description cannot drift from the
 * registry again.
 */
export const OFF_BY_DEFAULT_PACKS: PackId[] = (
  Object.entries(DEFAULT_PACKS) as [PackId, boolean][]
)
  .filter(([, enabled]) => !enabled)
  .map(([id]) => id);

/**
 * Exported so `review-slop.ts`'s `isAllowedPath` can fall back to the exact
 * same array (rather than a second, drift-prone `["**\/CHANGELOG.md"]`
 * literal) when it receives a hand-built `ResolvedConfig` that omits
 * `review` entirely -- the same defensive fallback `defaultConfig`'s own
 * `placement`/`workflow` fields document.
 */
export const DEFAULT_REVIEW_ALLOW_PATHS = ["**/CHANGELOG.md"];

// The lockfile set mirrors what `docs/configuration.md` ("Defaults applied
// even without a config") promises: `**/*.lock` already covers `yarn.lock`
// and bun's text format `bun.lock`; `package-lock.json`, `pnpm-lock.yaml`
// and bun's binary format `bun.lockb` each need their own entry, and none
// of the three matches any other default pattern (`.yaml` is scanned as
// YAML code, `bun.lockb` falls through the extension tables to prose, so
// without its entry a real binary would be scanned as text).
//
// Exported so the engine can tell a match of this built-in list (reason
// `ignored-by-default`) from one the config added (reason `ignored-by-config`)
// when it names a handed-in path that was not scanned: `mergeConfig`
// concatenates this list and the configured one into a single `ignorePaths`,
// which loses the origin, so the built-in list is the one half it can name.
export const DEFAULT_IGNORES = [
  "**/node_modules/**",
  "**/dist/**",
  "**/build/**",
  "**/coverage/**",
  "**/.git/**",
  "**/*.lock",
  "**/package-lock.json",
  "**/pnpm-lock.yaml",
  "**/bun.lockb",
];

// The closing sentence of the refusal for a config file: it is not a scanned
// file, and no rule looked at anything.
const CONFIG_REFUSAL_ADVICE =
  'the config was not loaded, so nothing was scanned (see docs/configuration.md, "Parse bounds")';

/**
 * `YAML.parse` of a config file's text within the parse time bound. A syntax
 * error, or an alias the parser cannot resolve, is thrown as the parser
 * reports it; a parse that did not finish, or that ended in any other throw,
 * is thrown as an error that names the file and the parser.
 */
function parseConfigYaml(file: string, text: string): unknown {
  try {
    return parseYamlBounded(
      file,
      text,
      () => YAML.parse(text) as unknown,
      CONFIG_REFUSAL_ADVICE,
    );
  } catch (err) {
    if (err instanceof ParseRefusedError || isYamlVerdict(err)) throw err;
    throw parseFailureRefusal(file, "YAML", err, CONFIG_REFUSAL_ADVICE);
  }
}

// The keys each object of this file's schema accepts, keyed by the dotted path
// of that object (`""` is the top level). Every list is read off the schema the
// parse itself uses, so a key added to a schema needs no second edit here. An
// array index and a `rules` entry id are dropped when a path is looked up:
// both name one instance of an object, not a different object shape.
const CONFIG_KEY_LISTS = new Map<string, readonly string[]>([
  ["", Object.keys(ConfigFileSchema.shape)],
  ["placement", Object.keys(PlacementConfigSchema.shape)],
  ["workflow", Object.keys(WorkflowConfigSchema.shape)],
  ["review", Object.keys(ReviewConfigSchema.shape)],
  ["workflow.auditGateTemplates", Object.keys(AuditGateTemplateSchema.shape)],
  ["rules", Object.keys(RuleOverrideSchema.shape)],
]);

// Every caller of `loadConfig` reports a refusal as one line (one stderr line
// on the CLI, one annotation in the action, one tool error in MCP), so a
// config that is wrong in many places has its first problems named and the
// rest counted.
const MAX_CONFIG_ISSUES = 5;

function configPathText(path: readonly PropertyKey[]): string {
  let out = "";
  for (const seg of path) {
    if (typeof seg === "number") {
      out += `[${seg}]`;
      continue;
    }
    const text = String(seg);
    const name = /^[A-Za-z_][A-Za-z0-9_]*$/.test(text) ? text : `"${text}"`;
    out += out === "" ? name : `.${name}`;
  }
  return out;
}

/** Where a bad key sits, as the refusal says it: `in placement.markers[0]`. */
function configIssuePlace(path: readonly PropertyKey[]): string {
  return path.length === 0
    ? "at the top level of the config file"
    : `in ${configPathText(path)}`;
}

function keyListOf(
  path: readonly PropertyKey[],
): readonly string[] | undefined {
  const segments = path.filter((s): s is string => typeof s === "string");
  for (;;) {
    const found = CONFIG_KEY_LISTS.get(segments.join("."));
    if (found !== undefined) return found;
    if (segments.length === 0) return undefined;
    segments.pop();
  }
}

/**
 * One readable line for a config the schema refused. zod's own `error.message`
 * is a JSON dump of its issue list and says nothing a config author recognises
 * (an unknown key appears as `Unrecognized key: "x"`, with neither its place
 * nor a hint of what belongs there), so every issue becomes one clause here: an
 * unknown key names itself, its place and the keys that belong there; any other
 * problem is prefixed with the path it was found at, which says which entry of
 * a list or which rule override is meant. The first form of each clause is a
 * key or a path, so a reader finds the line of the file to fix.
 */
function describeConfigIssues(issues: readonly z.core.$ZodIssue[]): string {
  const parts: string[] = [];
  for (const issue of issues.slice(0, MAX_CONFIG_ISSUES)) {
    if (issue.code === "unrecognized_keys") {
      const valid = keyListOf(issue.path);
      const named = issue.keys.map((k) => `"${k}"`).join(", ");
      parts.push(
        `unknown ${issue.keys.length === 1 ? "key" : "keys"} ${named} ${configIssuePlace(issue.path)}` +
          (valid === undefined ? "" : ` (valid keys: ${valid.join(", ")})`),
      );
      continue;
    }
    parts.push(
      `${issue.path.length === 0 ? "the config file" : configPathText(issue.path)}: ${issue.message}`,
    );
  }
  const rest = issues.length - MAX_CONFIG_ISSUES;
  if (rest > 0) parts.push(`and ${rest} more issue${rest === 1 ? "" : "s"}`);
  return parts.join("; ");
}

export function loadConfig(configPath?: string): ResolvedConfig {
  if (!configPath) return defaultConfig();

  const abs = path.resolve(configPath);
  if (!fs.existsSync(abs)) {
    throw new Error(`Config file not found: ${abs}`);
  }

  // Bounded read, the same 5 MiB limit every other repository-controlled
  // file gets: a `--config` can name a file inside the scanned tree. A
  // config is never megabytes of real settings, and the failure path already
  // exists (`loadConfig` throws for a missing or invalid config, and its
  // callers turn that into exit 2 / a tool error), so an over-limit or
  // unreadable file simply throws the same way an unparseable one does.
  const raw = readCappedOrThrow(abs);
  const parsed = abs.endsWith(".json")
    ? JSON.parse(raw)
    : parseConfigYaml(abs, raw);
  const result = ConfigFileSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error(
      `Invalid config at ${abs}: ${describeConfigIssues(result.error.issues)}`,
    );
  }

  return mergeConfig(result.data);
}

export function defaultConfig(): ResolvedConfig {
  return {
    packs: { ...DEFAULT_PACKS },
    ruleOverrides: {},
    ignorePaths: [...DEFAULT_IGNORES],
    treatAsProse: [],
    treatAsCode: [],
    entrypointGlobs: [],
    placement: { markers: [], instructionGlobs: [], allow: [] },
    workflow: {
      allowExpressions: [],
      node20Majors: [],
      node20MajorsIgnore: [],
      auditGateTemplates: [],
      executedActionInputs: [],
    },
    review: { allow: [], allowPaths: [...DEFAULT_REVIEW_ALLOW_PATHS] },
  };
}

export function mergeConfig(file: ConfigFile): ResolvedConfig {
  const base = defaultConfig();
  const packs: Record<PackId, boolean> = {
    ...base.packs,
    ...(file.packs ?? {}),
  };
  const ruleOverrides: Record<string, RuleOverride> = { ...(file.rules ?? {}) };
  return {
    packs,
    ruleOverrides,
    ignorePaths: [...base.ignorePaths, ...(file.ignorePaths ?? [])],
    treatAsProse: file.treatAsProse ?? [],
    treatAsCode: file.treatAsCode ?? [],
    corpus: file.corpus,
    entrypointGlobs: file.entrypointGlobs ?? [],
    placement: {
      markers: file.placement?.markers ?? [],
      instructionGlobs: (file.placement?.instructionGlobs ?? []).map(
        stripLeadingDotSlash,
      ),
      allow: file.placement?.allow ?? [],
    },
    workflow: {
      allowExpressions: file.workflow?.allowExpressions ?? [],
      node20Majors: file.workflow?.node20Majors ?? [],
      node20MajorsIgnore: file.workflow?.node20MajorsIgnore ?? [],
      auditGateTemplates: file.workflow?.auditGateTemplates ?? [],
      executedActionInputs: file.workflow?.executedActionInputs ?? [],
    },
    review: {
      allow: file.review?.allow ?? [],
      // Same `./`-stripping `placement.instructionGlobs` gets above --
      // `review.allowPaths` is matched against an already-relativized path
      // (see `relativizeToScanRoot` in review-slop.ts), so a user-typed
      // `./foo/**` prefix must normalize to `foo/**` or it silently never
      // matches.
      allowPaths: (
        file.review?.allowPaths ?? [...DEFAULT_REVIEW_ALLOW_PATHS]
      ).map(stripLeadingDotSlash),
    },
  };
}

export function effectiveSeverity(
  ruleId: string,
  defaultSeverity: Severity,
  config: ResolvedConfig,
): Severity {
  return config.ruleOverrides[ruleId]?.severity ?? defaultSeverity;
}

export function isRuleEnabled(
  ruleId: string,
  _pack: PackId,
  enabledByDefault: boolean,
  config: ResolvedConfig,
): boolean {
  // Pack-level gating is the engine's job (so `--pack` can override the
  // config). This function only owns the per-rule override layer:
  //   1. explicit `rules.<id>.enabled: true|false` in slop.config.yml
  //   2. otherwise the rule's own `enabledByDefault`
  const override = config.ruleOverrides[ruleId]?.enabled;
  if (override !== undefined) return override;
  return enabledByDefault;
}
