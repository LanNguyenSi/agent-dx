import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { isAbsolute, join, normalize, posix, sep, win32 } from "node:path";

import {
  PACKAGE_VERSION,
  listSkillReferenceNames,
  listTemplateNames,
  readAgentAsset,
  readAsset,
} from "./assets.js";
import type { Harness } from "./detect.js";
import { HARNESSES } from "./detect.js";
import type { ModelClass, Profile, Role, Tier } from "./models.js";
import {
  CLASS_MODELS,
  DEFAULT_PROFILE,
  DEFAULT_TIER,
  READ_ONLY_ROLES,
  ROLES,
  ROLE_TIERS,
  tierDef,
  assertValidModelId,
  claudeModelValue,
  isProfile,
  opencodeModelValue,
  rolesForProfile,
} from "./models.js";
import { composeCodexAgent } from "./codex.js";
import {
  parseCodexFallbackMode,
  parseRoutingResolution,
} from "./codex-fallback.js";
import type { CodexFallbackMode, RoutingResolution } from "./codex-fallback.js";
import { parseRouting } from "./routing.js";
import type {
  CodexModelAlias,
  HarnessRouting,
  ModelSelection,
} from "./routing.js";
import {
  resolveCodexInstall,
  legacyOpencodeFallbacks,
  normalizeRoutingState,
  parseOpencodeModelMaps,
  materializePreRoutingRouting,
  opencodeClassLeafModel,
} from "./routing-state.js";
import type { OpencodeModelMaps } from "./routing-state.js";
import { FileTooLargeError, OVER_READ_LIMIT } from "./read-bounded.js";
import { SymlinkRefusedError, TargetFs } from "./target-fs.js";
import type { Report } from "./writers.js";
import {
  emptyReport,
  ensureClaudeImport,
  installFile,
  upsertMarkerSection,
} from "./writers.js";

export interface InitOptions {
  targetDir: string;
  harnesses: Harness[];
  models: Record<Role, string>;
  /**
   * Which subagent roles to install. Defaults to `"full"` (every role,
   * today's unconditional behavior) when omitted, so existing callers that
   * do not pass this field see no change.
   */
  profile?: Profile;
  force?: boolean;
  /**
   * Resolved fully-qualified opencode model ids per role, or `undefined` to
   * omit the `model:` frontmatter line (subagent inherits the session model).
   * Qualified values persist in routing; legacy bare IDs persist in the
   * manifest compatibility map of the same name. A present map records
   * inheritance for missing keys unless routing supplies that selection.
   * When absent, prior
   * selections survive; otherwise `opencodeModelValue(models[role])` passes
   * through a qualified id or leaves bare aliases inheriting the session model.
   */
  opencodeModels?: Partial<Record<Role, string | undefined>>;
  /**
   * Renders additional per-role effort-tier subagent variants
   * (`<role>-<tier>.md`) alongside the default agent file. Defaults to
   * `false` (today's unconditional behavior: only the default file), so
   * existing callers that do not pass this field see no change.
   */
  tiers?: boolean;
  /**
   * Resolved fully-qualified opencode model ids per tier's model class
   * (`small`/`medium`/`large`/`xlarge`), or `undefined` to omit the `model:`
   * line for that variant. Only consulted when `tiers` is true and the
   * `opencode` harness is selected; mirrors `opencodeModels` but keyed by
   * model class instead of role, since a tier variant's model is chosen by
   * class (per role and tier), not by the role's own preselected model. Resolved ids are persisted per tier
   * and retained on a later install that omits this field. Legacy bare IDs
   * persist in the manifest compatibility map of the same name.
   */
  opencodeClassModels?: Partial<Record<ModelClass, string | undefined>>;
  /**
   * Per-harness role/tier selections. This is an additive, partial map: the
   * installer preserves previous leaves and fills remaining omissions from
   * deterministic harness defaults. An explicit leaf wins over legacy inputs.
   */
  routing?: HarnessRouting;
  /**
   * "patch" (default) preserves previous routing leaves. "replace" accepts
   * an authoritative resolved map and excludes all previous routing, as used
   * by CLI resolution and apply --sync. Omitted leaves still use defaults.
   */
  routingMode?: "patch" | "replace";
  /**
   * Optional, explicitly supplied Codex capability catalog. The installer
   * never contacts a live service; when this is present it is validated
   * before any kit-owned file is written.
   */
  codexCatalog?: unknown;
  /**
   * What to do when `codexCatalog` lacks the model of an installed Codex
   * leaf. `"stop"` (default) throws the substitution table before any file
   * is written; `"degrade"` renders a substitute chosen by the fixed
   * candidate rule and records it in the manifest's `routingResolution`,
   * while `routing` keeps the intended selection. Without a catalog it has
   * no effect.
   */
  codexFallback?: CodexFallbackMode;
  /**
   * Sparse Codex alias map (the `--codex-models` shape: a model id or an
   * ordered array of ids per alias) replacing the bundled candidate list of
   * each supplied alias. Only consulted to choose a substitute; it does not
   * change the routing, which callers patch through `routing`.
   */
  codexModelCandidates?: Partial<Record<CodexModelAlias, string | string[]>>;
  /**
   * Repo kit-version pin (distinct from the actually-installed `version`),
   * so a later `apply` command can gate on it. A `string` sets a new
   * recorded kit-version pin; `null` clears an existing pin; `undefined`
   * (the default, omitted) carries the previous manifest's pin forward
   * unchanged. An empty or whitespace-only string is normalized to a clear
   * too, the same as `null`.
   */
  pin?: string | null;
  /**
   * Configured knowledge-bundle locations, or `undefined` to carry the
   * previous manifest's `knowledge` forward unchanged (the same
   * omitted-means-sticky convention `routing`/`pin` already use). A present
   * array (including `[]`) replaces the previous value outright and is
   * validated with {@link validateKnowledgeBundles}: an invalid entry throws
   * rather than writing a malformed record. Absent (never set on any
   * install) or `[]` means today's behaviour: `docs/okf/` is the sole,
   * implicit bundle location every kit site assumes. The CLI has no flag for
   * this; operators hand-edit the manifest field instead.
   */
  knowledge?: KnowledgeBundle[];
}

/**
 * One configured knowledge-bundle location. `path` is the bundle directory
 * (for example `docs/okf`) and `repoRoot` the root of the repository the
 * bundle's sources live in (`"."` when that is the worktree itself, a
 * sub-repo's path for a workspace-level bundle whose sources live
 * elsewhere). Each is resolved against the worktree top level on its own:
 * `path` is not nested under `repoRoot`. Both are stored normalised
 * (see {@link checkKnowledgeEntry}) and must not escape the worktree top
 * level; no check argv lives here (a briefing names the check commands).
 */
export interface KnowledgeBundle {
  path: string;
  repoRoot: string;
}

export const SKILL_NAME = "orchestrator-workflow";
export const MANIFEST_PATH = join(".ai", "workflow", "manifest.json"); // shared with doctor.ts/cli.ts (L9); see readInstalledManifest below

export interface Manifest extends OpencodeModelMaps {
  kit: string;
  version: string;
  harnesses: Harness[];
  models: Record<Role, string>;
  /** Which subagent roles were installed: `"minimal"` or `"full"`. */
  profile: Profile;
  /** Whether per-role effort-tier subagent variants were rendered. */
  tiers: boolean;
  /** Exact resolved harness/role/tier selections from the install. */
  routing?: HarnessRouting;
  /**
   * The Codex leaves rendered with a substitute because a supplied catalog
   * lacked their intended model: per role and tier the intended selection
   * (the one `routing` keeps), the used selection (the one in the agent
   * file), and the reason. Absent when no leaf is substituted.
   */
  routingResolution?: RoutingResolution;
  /**
   * sha256 of every kit-owned file as installed. This is how a re-run tells
   * "upstream changed, safe to update" apart from "user edited, conflict".
   */
  files: Record<string, string>;
  installedAt: string;
  /**
   * Optional kit-version pin recorded for this repo (distinct from
   * `version`, the actually-installed kit version). Absent when no pin was
   * ever recorded or an existing one was cleared.
   */
  pin?: string;
  /**
   * True only when the raw manifest JSON's `harnesses` field was itself an
   * array AND that raw array had zero elements -- i.e. the operator
   * recorded an explicit empty harness set (a real `--harness none`
   * install). An array with entries that all fail the known-harness filter
   * (e.g. `["cursor"]`, or `["Claude"]` with the wrong case) also filters
   * down to `harnesses: []` but must NOT set this flag: the raw field was
   * never actually recorded as empty, it just failed to name anything this
   * kit recognizes, and treating that the same as a deliberate `none` would
   * silently degrade a live install to templates-only on a plain re-run
   * (see CHANGELOG). A missing/malformed `harnesses` field (not an array at
   * all) is the same "not a recorded empty set" case and also leaves this
   * `false`. Only `readInstalledManifest` ever sets this from an actual
   * on-disk manifest. A synthetic previous
   * (e.g. `apply`'s `buildApplyPrevious` in cli.ts) leaves it `undefined`,
   * which the harnesses-stickiness gate in `cli-inputs.ts` treats as "not
   * recorded" and therefore never sticky.
   */
  harnessesRecordedEmpty?: boolean;
  /**
   * Configured knowledge-bundle locations. Absent when never configured on
   * any install of this repo: every kit site that reads this field then
   * falls back to the implicit `docs/okf/` default, today's behaviour; an
   * empty list means the same. When present, an entry that fails
   * validation (a non-relative or top-level-escaping `path`/`repoRoot`) is
   * dropped rather than carried forward, the same per-entry degradation
   * style `files`/`models` above already use for a hand-written or damaged
   * manifest; `doctor` reports each dropped entry, and a re-install that
   * rewrites the manifest notes each one it removes from disk.
   */
  knowledge?: KnowledgeBundle[];
  /**
   * The {@link knowledgeEntryProblems} of the raw on-disk `knowledge` value,
   * set by `readInstalledManifest` only when there is at least one. Never
   * written back: `runInit` turns each into a report note when it rewrites
   * the manifest and so removes the offending value from disk.
   */
  knowledgeProblems?: string[];
}

function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

/**
 * A manifest can be tampered with, and uninstall deletes by these paths. Only
 * relative paths inside the target are accepted: an absolute path, a `..`
 * escape or a control character (C0, DEL, C1) never reaches a read or unlink.
 */
export function isContainedRelativePath(relativePath: string): boolean {
  if (relativePath === "" || isAbsolute(relativePath)) return false;
  if (/[\u0000-\u001f\u007f-\u009f]/.test(relativePath)) return false;
  const normalized = normalize(relativePath);
  return normalized !== ".." && !normalized.startsWith(`..${sep}`);
}

/**
 * The containment problem of one knowledge-bundle path spelling, or
 * `undefined` when it stays inside the worktree top level: an absolute path
 * (native, POSIX, or Windows such as `C:/x`), any other value starting with
 * a Windows drive letter (the drive-relative `C:x`, `C:..` or `C:`, which
 * Windows resolves against that drive's current directory), or a `..`
 * escape. The `..` test is only meaningful on a normalised value.
 */
function knowledgePathContainmentProblem(value: string): string | undefined {
  if (isAbsolute(value) || posix.isAbsolute(value) || win32.isAbsolute(value)) {
    return "is an absolute path";
  }
  if (/^[A-Za-z]:/.test(value)) return "is a Windows drive path";
  if (value === ".." || value.startsWith("../")) {
    return "escapes the worktree top level";
  }
  return undefined;
}

/**
 * Normalises one knowledge-bundle path field (`path` or `repoRoot`) and
 * returns it, or a reason string when it is not acceptable. Both fields are
 * worktree-relative, so spellings of the same location compare equal after
 * this step: POSIX `normalize`, then any trailing `/` stripped (`docs/okf/`,
 * `./docs/okf` and `docs/okf` all become `docs/okf`). An empty string, any
 * backslash, and every value with a
 * {@link knowledgePathContainmentProblem} are rejected. The containment
 * check runs on the normalised value, which is the one that is stored and
 * later resolved, so a prefix that normalisation removes cannot smuggle a
 * drive or absolute form past it (`./C:x` and `a/../C:x` store `C:x`,
 * `docs/../C:/x` stores `C:/x`; all rejected). It also runs on the value as
 * written, so an absolute or drive path is never silently reinterpreted as
 * a relative one (`C:/../docs` would normalise to `docs`). An accepted
 * value's stored form is therefore accepted again unchanged. `.` (the
 * worktree top level itself) is accepted only when `allowTop` is set, which
 * is the case for `repoRoot` and not for `path`. The backslash rule is
 * platform-independent: POSIX normalisation treats `\` as an ordinary
 * character, so `..\outside` would pass the `..` test here and still resolve
 * outside the worktree under Windows path semantics; the stored separator
 * is always `/`.
 */
function normalizeKnowledgePathField(
  value: unknown,
  allowTop: boolean,
): { value: string } | { reason: string } {
  if (typeof value !== "string") return { reason: "is not a string" };
  if (value === "") return { reason: "is empty" };
  if (value.includes("\\")) return { reason: "contains a backslash" };
  let normalized = posix.normalize(value);
  while (normalized.length > 1 && normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1);
  }
  const problem =
    knowledgePathContainmentProblem(value) ??
    knowledgePathContainmentProblem(normalized);
  if (problem !== undefined) return { reason: problem };
  if (normalized === "." && !allowTop) {
    return { reason: "names the worktree top level itself" };
  }
  return { value: normalized };
}

/**
 * Checks one raw `knowledge` entry. `path` (the bundle directory) and
 * `repoRoot` (the root of the repository its sources live in) are each
 * resolved against the worktree top level, independently of one another, so
 * a workspace-level bundle whose sources live in a sub-repo is
 * `{ path: "docs/okf", repoRoot: "sub" }`. `repoRoot` defaults to `"."`
 * when omitted. Returns the normalised entry, or the reason it is invalid
 * (naming the offending field) for the caller to throw or report.
 */
export function checkKnowledgeEntry(
  entry: unknown,
): { bundle: KnowledgeBundle } | { reason: string } {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    return { reason: "is not an object" };
  }
  const candidate = entry as Record<string, unknown>;
  const path = normalizeKnowledgePathField(candidate.path, false);
  if ("reason" in path) return { reason: `path ${path.reason}` };
  const repoRoot = normalizeKnowledgePathField(
    candidate.repoRoot === undefined ? "." : candidate.repoRoot,
    true,
  );
  if ("reason" in repoRoot) return { reason: `repoRoot ${repoRoot.reason}` };
  return { bundle: { path: path.value, repoRoot: repoRoot.value } };
}

/**
 * Lists every problem in a raw on-disk `knowledge` value: `[]` when the
 * field is absent or every entry is valid, one item for a non-array value,
 * otherwise one item per invalid entry with its index and reason. `doctor`
 * reports these, since {@link parseKnowledgeBundles} drops such entries on
 * read; `runInit` reports them as notes when a re-install that carries
 * `knowledge` forward rewrites the manifest and so removes them from disk.
 */
export function knowledgeEntryProblems(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    return ["knowledge is not an array and is ignored"];
  }
  const problems: string[] = [];
  raw.forEach((entry: unknown, index: number) => {
    const checked = checkKnowledgeEntry(entry);
    if ("reason" in checked) {
      problems.push(`knowledge[${index}] ${checked.reason} and is ignored`);
    }
  });
  return problems;
}

/**
 * Validates an explicitly-supplied `options.knowledge` array for `runInit`
 * with {@link checkKnowledgeEntry} and returns the normalised entries.
 * Throws on the first invalid entry -- explicit input refuses to write a
 * malformed record rather than dropping it (contrast
 * {@link parseKnowledgeBundles}, which degrades a hand-edited/damaged
 * on-disk manifest by dropping bad entries instead of throwing).
 */
export function validateKnowledgeBundles(
  knowledge: unknown,
): KnowledgeBundle[] {
  if (!Array.isArray(knowledge)) {
    throw new Error(
      "options.knowledge must be an array of { path, repoRoot } entries",
    );
  }
  return knowledge.map((entry: unknown, index: number) => {
    const checked = checkKnowledgeEntry(entry);
    if ("reason" in checked) {
      throw new Error(
        `options.knowledge[${index}] ${checked.reason}; path and repoRoot must be relative paths inside the worktree top level`,
      );
    }
    return checked.bundle;
  });
}

/**
 * Sanitizes a possibly hand-edited or damaged on-disk manifest's raw
 * `knowledge` field for {@link readInstalledManifest}: an entry that fails
 * {@link checkKnowledgeEntry} is dropped rather than throwing (the read path
 * can never crash a re-install on tampered input, the same reasoning
 * `files`/`models` already document above), and a valid entry is kept in
 * its normalised spelling. Returns `undefined` when the raw field is absent
 * or not an array, so the "never configured" and "configured but empty"
 * states stay distinct the same way `routing`'s own `"routing" in
 * candidate` check does.
 */
function parseKnowledgeBundles(
  candidate: Record<string, unknown>,
): KnowledgeBundle[] | undefined {
  if (!("knowledge" in candidate) || !Array.isArray(candidate.knowledge)) {
    return undefined;
  }
  const result: KnowledgeBundle[] = [];
  for (const entry of candidate.knowledge as unknown[]) {
    const checked = checkKnowledgeEntry(entry);
    if ("bundle" in checked) result.push(checked.bundle);
  }
  return result;
}

/** Why an existing target manifest cannot serve as the install record. */
export type ManifestRefusalReason =
  | "cannot-read"
  | "not-a-file"
  | "too-large"
  | "not-json"
  | "not-an-object"
  | "no-kit"
  | "foreign-kit";

const MANIFEST_REFUSAL_DETAILS: Record<ManifestRefusalReason, string> = {
  "cannot-read": "it cannot be read",
  "not-a-file": "it is not a regular file",
  "too-large": `it is ${OVER_READ_LIMIT}`,
  "not-json": "it is not valid JSON",
  "not-an-object": "it does not hold a JSON object",
  "no-kit": "it has no `kit` name",
  "foreign-kit": "its `kit` names something other than orchestrator-workflow",
};

export const MANIFEST_WAY_OUT =
  "Restore it from git, or move it aside and run init or apply again; " +
  "moving it aside loses the recorded pin, routing and file list.";

/**
 * Raised when a target has a file (or anything else) at the manifest's path
 * that cannot serve as the install record. It is not the same as "no
 * install": the recorded pin, routing and file list may still be in there, so
 * no command may treat the target as fresh and write over it.
 */
export class ManifestUnreadableError extends Error {
  readonly manifestPath: string;
  readonly reason: ManifestRefusalReason;
  /** The reason in words, with the system error code when there is one. */
  readonly detail: string;

  constructor(
    manifestPath: string,
    reason: ManifestRefusalReason,
    code?: string,
  ) {
    const detail =
      MANIFEST_REFUSAL_DETAILS[reason] +
      (code === undefined ? "" : ` (${code})`);
    super(
      `Unreadable install manifest ${manifestPath}: ${detail}. ` +
        `Nothing was changed. ${MANIFEST_WAY_OUT}`,
    );
    this.name = "ManifestUnreadableError";
    this.manifestPath = manifestPath;
    this.reason = reason;
    this.detail = detail;
  }
}

/**
 * The manifest's content as a JSON object of this kit, or `undefined` when
 * there is no manifest at all. Anything else at that path throws
 * {@link ManifestUnreadableError}; a symbolic link on the path throws
 * `SymlinkRefusedError`.
 */
function readManifestObject(
  targetDir: string,
): Record<string, unknown> | undefined {
  const path = join(targetDir, MANIFEST_PATH);
  const fs = new TargetFs(targetDir);
  // What the installer decides to write or remove is derived from this file,
  // so it is never read through a link: the `TargetFs` calls below throw
  // `SymlinkRefusedError` for one.
  const cannotRead = (error: unknown): never => {
    if (error instanceof SymlinkRefusedError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    throw new ManifestUnreadableError(path, "cannot-read", code);
  };
  // Not `exists`: it reports a path it may not search as absent, and only a
  // missing entry means "no install".
  let kind: ReturnType<TargetFs["kindIfPresent"]>;
  try {
    kind = fs.kindIfPresent(path);
  } catch (error) {
    return cannotRead(error);
  }
  if (kind === undefined) return undefined;
  // Checked before any open: opening a named pipe would block.
  if (kind !== "file") throw new ManifestUnreadableError(path, "not-a-file");
  let text: string;
  try {
    text = fs.readText(path);
  } catch (error) {
    if (error instanceof FileTooLargeError) {
      throw new ManifestUnreadableError(path, "too-large");
    }
    return cannotRead(error);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ManifestUnreadableError(path, "not-json");
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ManifestUnreadableError(path, "not-an-object");
  }
  const candidate = raw as Record<string, unknown>;
  if (candidate.kit !== SKILL_NAME) {
    throw new ManifestUnreadableError(
      path,
      typeof candidate.kit === "string" ? "foreign-kit" : "no-kit",
    );
  }
  return candidate;
}

/**
 * Reads the manifest of a previous install, if any. `undefined` means there is
 * no manifest; one that exists but cannot be used throws instead (see
 * {@link readManifestObject}). Manifests can be written by hand (manual agent
 * installs) or damaged, so inside a readable one every field is sanitized and
 * an invalid value degrades to "no record" instead of crashing or leaking
 * unvalidated values into generated frontmatter.
 */
export function readInstalledManifest(targetDir: string): Manifest | undefined {
  const candidate = readManifestObject(targetDir);
  if (candidate === undefined) return undefined;

  // Captured before filtering, and deliberately on the RAW array's own
  // length, not the filtered one: an invalid array element (a string, an
  // unknown harness name) also filters down to `harnesses: []` below, but
  // must not be mistaken for a deliberate recorded `harnesses: []` -- see
  // the `Manifest.harnessesRecordedEmpty` doc comment above for why.
  const rawHarnessesIsArray = Array.isArray(candidate.harnesses);
  const rawHarnesses = rawHarnessesIsArray
    ? (candidate.harnesses as unknown[])
    : [];
  const harnessesRecordedEmpty =
    rawHarnessesIsArray && rawHarnesses.length === 0;
  const harnesses = rawHarnesses.filter((value): value is Harness =>
    (HARNESSES as string[]).includes(value as string),
  );
  const models: Partial<Record<Role, string>> = {};
  if (typeof candidate.models === "object" && candidate.models !== null) {
    for (const role of ROLES) {
      const value = (candidate.models as Record<string, unknown>)[role];
      if (typeof value !== "string") continue;
      try {
        assertValidModelId(value);
        models[role] = value;
      } catch {
        // Invalid model ids are dropped; the role falls back to defaults.
      }
    }
  }
  const files: Record<string, string> = {};
  if (typeof candidate.files === "object" && candidate.files !== null) {
    for (const [key, value] of Object.entries(
      candidate.files as Record<string, unknown>,
    )) {
      // Drop absolute or directory-escaping keys: uninstall deletes by these
      // paths, so a tampered key must never enter the record.
      if (typeof value === "string" && isContainedRelativePath(key)) {
        files[key] = value;
      }
    }
  }
  // A manifest written before profiles existed carries no `profile` field;
  // that install always put down every role, so it degrades to "full" here
  // rather than to some notional "no roles" state.
  const profile: Profile =
    typeof candidate.profile === "string" && isProfile(candidate.profile)
      ? candidate.profile
      : DEFAULT_PROFILE;

  // A manifest written before tiers existed carries no `tiers` field; that
  // install never rendered variant files, so it degrades to `false` here
  // (the same per-field-degradation style as `profile` above) rather than
  // throwing on a legacy manifest.
  const tiers = typeof candidate.tiers === "boolean" ? candidate.tiers : false;

  // Routing is intentionally stricter than the legacy per-role `models`
  // map. A malformed routing record must stop a re-install instead of
  // silently replacing the operator's explicit selections with new defaults.
  const opencodeMaps = parseOpencodeModelMaps(candidate);
  let routing: HarnessRouting | undefined;
  if ("routing" in candidate) {
    routing = parseRouting(candidate.routing);
  } else {
    // An install recorded before routing existed carries only `models`. Its
    // effective routing was derived from the tier-uniform table of that time,
    // so materialize it with that table: a re-install then keeps the routing
    // that install was running instead of adopting the current per-role
    // defaults for its non-default tiers.
    routing = materializePreRoutingRouting(harnesses, models, opencodeMaps);
  }
  // Strict like routing: the record decides what a re-install renders.
  const routingResolution =
    "routingResolution" in candidate
      ? parseRoutingResolution(candidate.routingResolution)
      : undefined;
  const knowledge = parseKnowledgeBundles(candidate);
  const knowledgeProblems = knowledgeEntryProblems(candidate.knowledge);

  // A hand-written or damaged manifest may carry a non-string `pin`; that
  // degrades to "no recorded pin" here (the same per-field-degradation
  // style as `profile`/`tiers` above) rather than throwing. An empty or
  // whitespace-only stored `pin` degrades the same way: it can never
  // usefully name a kit version to gate on, so it is dropped rather than
  // carried forward as a value nothing can act on.
  return {
    kit: SKILL_NAME,
    version: typeof candidate.version === "string" ? candidate.version : "",
    harnesses,
    harnessesRecordedEmpty,
    models: models as Record<Role, string>,
    profile,
    tiers,
    ...(routing !== undefined ? { routing } : {}),
    ...(routingResolution !== undefined ? { routingResolution } : {}),
    ...(knowledge !== undefined ? { knowledge } : {}),
    ...(knowledgeProblems.length > 0 ? { knowledgeProblems } : {}),
    ...opencodeMaps,
    files,
    installedAt:
      typeof candidate.installedAt === "string" ? candidate.installedAt : "",
    // The kit-version pin is deliberately free-form here: unlike the
    // fields above it never reaches generated frontmatter, a shell, or a
    // path, and the command that gates on it validates the value itself.
    ...(typeof candidate.pin === "string" && candidate.pin.trim() !== ""
      ? { pin: candidate.pin.trim() }
      : {}),
  };
}

function yamlQuote(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function yamlModelScalar(value: string): string {
  // Keep ordinary legacy aliases and provider ids byte-compatible, but quote
  // values YAML would otherwise coerce when they originate in routing JSON.
  if (
    /^(?:true|false|null|yes|no|on|off|~)$/i.test(value) ||
    /^[-+]?\d+(?:\.\d+)?$/.test(value) ||
    value.includes(":") ||
    value.includes("#")
  ) {
    return yamlQuote(value);
  }
  return value;
}

/**
 * Composes the unsuffixed default agent file. It carries a pinned
 * `effort: <tierDef(role, DEFAULT_TIER[role]).effort>` line unconditionally
 * (medium for explorer/task-slicer/implementer, high for reviewer/advisor),
 * regardless of whether `--tiers` is on: this is the deterministic tier
 * ladder's floor, not a tier-variant feature, so a default spawn no longer
 * silently inherits the orchestrator session's effort. Since the pin does
 * not depend on the `tiers` flag, the default file's content still stays
 * byte-identical whether or not tier variants are also rendered, the same
 * invariant `composeClaudeAgentVariant`'s own doc comment below describes.
 * Computed inline here rather than passed in like `composeOpencodeAgent`'s
 * `effortLine`: `tierDef(role, DEFAULT_TIER[role]).effort` is a pure function of
 * `role` alone, with no model-dependent dispatch on Claude Code the way
 * opencode's family-based `opencodeEffortLine` has, so there is no second,
 * potentially-diverging computation here to guard against.
 */
function composeClaudeAgent(
  role: Role,
  model: string,
  selection?: ModelSelection,
): string {
  const asset = readAgentAsset(role);
  const frontmatter = [
    "---",
    `name: ${asset.name}`,
    `description: ${yamlQuote(asset.description)}`,
    `model: ${selection ? yamlModelScalar(selection.model) : claudeModelValue(model)}`,
    `effort: ${selection?.effort ?? tierDef(role, DEFAULT_TIER[role]).effort}`,
  ];
  // Read-only roles keep every read/search tool but cannot mutate files.
  if (READ_ONLY_ROLES.has(role)) {
    frontmatter.push("disallowedTools: Edit, Write, NotebookEdit");
  }
  frontmatter.push("---");
  return [...frontmatter, "", asset.body.trimEnd(), ""].join("\n");
}

/**
 * Composes the unsuffixed default opencode agent file. `effortLine` is the
 * same pinned-default-effort line a tier variant would carry, decided once
 * by the caller via `opencodeEffortLine(DEFAULT_TIER[role], modelValue)`
 * (single source of truth, the same pattern `composeOpencodeAgentVariant`
 * already uses for its own effort line) and passed in rather than
 * recomputed here.
 */
function composeOpencodeAgent(
  role: Role,
  modelValue: string | undefined,
  effortLine: string | undefined,
): string {
  const asset = readAgentAsset(role);
  const frontmatter = [
    "---",
    `description: ${yamlQuote(asset.description)}`,
    "mode: subagent",
  ];
  // Only emit `model:` when a resolved, non-empty FQ id is available.
  // Omitting it lets the subagent inherit the session/default model.
  if (modelValue) {
    frontmatter.push(`model: ${yamlModelScalar(modelValue)}`);
  }
  if (effortLine) {
    frontmatter.push(effortLine);
  }
  if (READ_ONLY_ROLES.has(role)) {
    frontmatter.push("permission:", "  edit: deny");
  }
  frontmatter.push("---");
  return [...frontmatter, "", asset.body.trimEnd(), ""].join("\n");
}

function routingSelection(
  routing: HarnessRouting,
  harness: "claude" | "codex" | "opencode",
  role: Role,
  tier: Tier,
): ModelSelection | undefined {
  return routing[harness]?.[role]?.[tier];
}

function tierDescriptionSuffix(
  asset: { description: string },
  tier: Tier,
): string {
  return `${asset.description} (Effort tier: ${tier}.)`;
}

/**
 * Composes a tier-variant sibling of `composeClaudeAgent` (`<role>-<tier>.md`).
 * The default-tier file is never rendered here (callers skip it via
 * `DEFAULT_TIER`), so `composeClaudeAgent`'s own output (pinned default
 * effort included) stays byte-identical whether or not tiers are on.
 */
function composeClaudeAgentVariant(
  role: Role,
  tier: Tier,
  selection?: ModelSelection,
): string {
  const asset = readAgentAsset(role);
  const def = tierDef(role, tier);
  const frontmatter = [
    "---",
    `name: ${asset.name}-${tier}`,
    `description: ${yamlQuote(tierDescriptionSuffix(asset, tier))}`,
    `model: ${selection ? yamlModelScalar(selection.model) : claudeModelValue(CLASS_MODELS[def.modelClass])}`,
    `effort: ${selection?.effort ?? def.effort}`,
  ];
  if (READ_ONLY_ROLES.has(role)) {
    frontmatter.push("disallowedTools: Edit, Write, NotebookEdit");
  }
  frontmatter.push("---");
  return [...frontmatter, "", asset.body.trimEnd(), ""].join("\n");
}

/**
 * Whether a resolved opencode model id belongs to the Claude family,
 * regardless of which provider is fronting it (`anthropic/claude-...`,
 * `github-copilot/claude-...`, `openrouter/anthropic/claude-...`, ...): the
 * segment after the provider prefix contains `claude-`, or the id starts
 * with `anthropic/` outright. Dispatch on family rather than provider id
 * because the `variant:` effort surface is a property of the model being
 * served, not of which provider happens to front it.
 */
function isClaudeFamilyModel(modelValue: string): boolean {
  if (modelValue.startsWith("anthropic/")) return true;
  const slash = modelValue.indexOf("/");
  const remainder = slash === -1 ? "" : modelValue.slice(slash + 1);
  return remainder.includes("claude-");
}

/**
 * The opencode effort surface is keyed by model family, not provider id:
 * Claude-family models' `variant:` option only distinguishes `high` and
 * `max` (mapped from the `high`/`xhigh` efforts; `low`/`medium` collapse to no
 * effort field), Ollama and ids without a provider prefix have no known
 * effort passthrough, and every other model accepts a plain
 * `reasoningEffort:` value. An unresolved (`undefined`) model gets no
 * effort field either, since there is then no model to key the decision on.
 * Shared by both the default (unsuffixed) agent file and the tier-variant
 * files: the dispatch rule is identical either way, only the effort passed
 * in differs. The effort is the leaf's own effort, not the tier name (the
 * implementer and reviewer `xhigh` variants run at `high`).
 */
function opencodeEffortLine(
  effort: Tier,
  modelValue: string | undefined,
): string | undefined {
  if (!modelValue) return undefined;
  if (isClaudeFamilyModel(modelValue)) {
    if (effort === "high") return "variant: high";
    if (effort === "xhigh") return "variant: max";
    return undefined;
  }
  const slash = modelValue.indexOf("/");
  const provider = slash === -1 ? undefined : modelValue.slice(0, slash);
  if (provider === undefined || provider === "ollama") return undefined;
  return `reasoningEffort: ${effort}`;
}

/**
 * Composes a tier-variant sibling of `composeOpencodeAgent`. `effortLine` is
 * decided once, at the single call site in the opencode tier loop of
 * `runInit` (via `opencodeEffortLine`), and passed in rather than
 * recomputed here, so there is exactly one place that decides it instead
 * of a second, independent source of truth for the same value.
 */
function composeOpencodeAgentVariant(
  role: Role,
  tier: Tier,
  modelValue: string | undefined,
  effortLine: string | undefined,
): string {
  const asset = readAgentAsset(role);
  const frontmatter = [
    "---",
    `description: ${yamlQuote(tierDescriptionSuffix(asset, tier))}`,
    "mode: subagent",
  ];
  if (modelValue) {
    frontmatter.push(`model: ${yamlModelScalar(modelValue)}`);
  }
  if (effortLine) {
    frontmatter.push(effortLine);
  }
  if (READ_ONLY_ROLES.has(role)) {
    frontmatter.push("permission:", "  edit: deny");
  }
  frontmatter.push("---");
  return [...frontmatter, "", asset.body.trimEnd(), ""].join("\n");
}

export function runInit(options: InitOptions): Report {
  const { targetDir } = options;
  if (!existsSync(targetDir)) {
    throw new Error(`Target directory does not exist: ${targetDir}`);
  }
  if (!statSync(targetDir).isDirectory()) {
    throw new Error(`Target is not a directory: ${targetDir}`);
  }
  // Two passes over the same code: the first checks every path the run would
  // read, write, or create for a symbolic link and writes nothing, so a
  // refusal leaves the target untouched instead of half installed; the second
  // does the work, with each access checked again.
  const fs = new TargetFs(targetDir);
  runInitPass(options, fs.withDryRun(true));
  return runInitPass(options, fs);
}

function runInitPass(options: InitOptions, fs: TargetFs): Report {
  const { targetDir } = options;
  const force = options.force ?? false;
  const profile: Profile = options.profile ?? DEFAULT_PROFILE;
  const tiers = options.tiers ?? false;
  const report = emptyReport();

  const previous = readInstalledManifest(targetDir);
  const suppliedMaps = parseOpencodeModelMaps(options);
  const previousMaps =
    options.routingMode === "replace"
      ? {}
      : parseOpencodeModelMaps(previous ?? {});
  const opencodeModels =
    suppliedMaps.opencodeModels ??
    (previousMaps.opencodeModels !== undefined
      ? { ...previousMaps.opencodeModels }
      : undefined);
  if (opencodeModels && options.opencodeModels === undefined && previous) {
    for (const role of ROLES) {
      if (options.models[role] !== previous.models[role])
        opencodeModels[role] = opencodeModelValue(options.models[role]);
    }
  }
  const opencodeClassModels =
    suppliedMaps.opencodeClassModels ?? previousMaps.opencodeClassModels;
  const compatibility = legacyOpencodeFallbacks({
    opencodeModels,
    opencodeClassModels,
  });
  const routing = normalizeRoutingState({
    harnesses: options.harnesses,
    models: options.models,
    opencodeModels,
    opencodeClassModels,
    previousRouting: previous?.routing,
    routing: options.routing,
    routingMode: options.routingMode,
    legacyOverrideRoles: previous
      ? ROLES.filter((role) => options.models[role] !== previous.models[role])
      : [],
    updateOpencodeModels: options.opencodeModels !== undefined,
    updateOpencodeClassModels: options.opencodeClassModels !== undefined,
  });
  // `undefined` carries the previous manifest's `knowledge` forward
  // unchanged, the same omitted-means-sticky convention `routing`/`pin` use
  // above; a present array (including `[]`) is validated and replaces the
  // previous value outright, throwing before any file is written on an
  // invalid entry rather than persisting a malformed record.
  const knowledge: KnowledgeBundle[] | undefined =
    options.knowledge !== undefined
      ? validateKnowledgeBundles(options.knowledge)
      : previous?.knowledge;

  // Check only rendered selections before the first mutation. `routing` stays
  // the intended routing; a substituted Codex leaf differs only in
  // `codexInstall.rendered` and is recorded in `codexInstall.resolution`.
  const codexInstall = resolveCodexInstall(
    routing,
    { harnesses: options.harnesses, profile, tiers },
    options.codexCatalog,
    previous?.routingResolution,
    {
      fallback:
        options.codexFallback === undefined
          ? undefined
          : parseCodexFallbackMode(options.codexFallback),
      candidates: options.codexModelCandidates,
    },
  );
  report.notes.push(...codexInstall.notes);
  // `null` clears an existing pin, a string sets a new one, and omitted
  // (`undefined`) carries the previous manifest's pin forward unchanged. An
  // empty or whitespace-only string is normalized to a clear as well: it can
  // never usefully name a kit version to gate on, so treating it as a
  // sticky value would let a stray empty input linger unnoticed instead of
  // clearing the pin the caller most likely meant.
  const normalizedPin =
    typeof options.pin === "string"
      ? options.pin.trim() === ""
        ? null
        : options.pin.trim()
      : options.pin;
  const pin =
    normalizedPin === null ? undefined : (normalizedPin ?? previous?.pin);
  const installedFiles: Record<string, string> = {};

  // Both leftover-note loops below are ledger-driven, not enumeration-
  // driven: they only ever push a note for a relative path that the
  // *previous* install actually recorded in `previous.files`, and only ever
  // iterate `previous.harnesses` (the harnesses that install actually wrote
  // files for), never `ROLE_TIERS`/`options.harnesses` as a source of truth.
  // Deriving the note set from ROLE_TIERS/options.harnesses instead would
  // (a) claim a leftover for a variant file that was never written in the
  // first place (e.g. an opencode install whose tier-class models never
  // resolved, so the unresolved-class guard skipped every variant write),
  // and (b) miss a real leftover whose harness was dropped from
  // options.harnesses this run, since that harness's files are still
  // sitting on disk and still becoming untracked either way. The ledger
  // (`previous.files`/`previous.harnesses`) is the only source of truth for
  // "what did the previous install actually put on disk."
  const previousHarnessDirs = (previous?.harnesses ?? [])
    .map((harness) =>
      harness === "claude"
        ? { dir: ".claude", extension: ".md" }
        : harness === "opencode"
          ? { dir: ".opencode", extension: ".md" }
          : harness === "codex"
            ? { dir: ".codex", extension: ".toml" }
            : undefined,
    )
    .filter(
      (entry): entry is { dir: string; extension: ".md" | ".toml" } =>
        entry !== undefined,
    );

  // A full -> minimal downgrade drops explorer/task-slicer from the roles
  // installed, but (like dropping a harness from --harness) existing role
  // files are never deleted: they simply fall out of the manifest's file
  // ledger. Surface that as a note so it is reported instead of silently
  // left as an unexplained, untracked leftover on disk.
  if (previous && previous.profile === "full" && profile !== previous.profile) {
    const droppedRoles = rolesForProfile(previous.profile).filter(
      (role) => !rolesForProfile(profile).includes(role),
    );
    for (const harnessDir of previousHarnessDirs) {
      for (const role of droppedRoles) {
        const relativePath = join(
          harnessDir.dir,
          "agents",
          `${role}${harnessDir.extension}`,
        );
        if (previous.files[relativePath] !== undefined) {
          report.notes.push(
            `${relativePath}: now untracked after the full -> ${profile} profile downgrade; run \`orchestrator-workflow uninstall\` first next time, or remove it by hand.`,
          );
        }
        // A dropped role that also had tiers on previously left behind its
        // own <role>-<tier>.md variant files, not just its base file; the
        // note above only knows about <role>.md, so those variants would go
        // unmentioned even though they are equally untracked now. ROLE_TIERS
        // only supplies the candidate tier suffixes to probe; the ledger
        // check above/below is what decides whether a note is actually due.
        for (const tier of ROLE_TIERS[role]) {
          if (tier === DEFAULT_TIER[role]) continue;
          const variantPath = join(
            harnessDir.dir,
            "agents",
            `${role}-${tier}${harnessDir.extension}`,
          );
          if (previous.files[variantPath] !== undefined) {
            report.notes.push(
              `${variantPath}: now untracked after the full -> ${profile} profile downgrade; run \`orchestrator-workflow uninstall\` first next time, or remove it by hand.`,
            );
          }
        }
      }
    }
  }

  // A tiers on -> off transition leaves each still-installed role's
  // <role>-<tier>.md variant files behind on disk, the same untracked-
  // leftover shape as the full -> minimal profile downgrade above (a role
  // dropped from the profile is handled by the block above instead, so
  // there is no overlap between the two loops). Surface it the same way:
  // a note per file instead of a silent, unexplained leftover.
  if (previous && previous.tiers && !tiers) {
    for (const harnessDir of previousHarnessDirs) {
      for (const role of rolesForProfile(profile)) {
        for (const tier of ROLE_TIERS[role]) {
          if (tier === DEFAULT_TIER[role]) continue;
          const relativePath = join(
            harnessDir.dir,
            "agents",
            `${role}-${tier}${harnessDir.extension}`,
          );
          if (previous.files[relativePath] !== undefined) {
            report.notes.push(
              `${relativePath}: now untracked after tiers were turned off; run \`orchestrator-workflow uninstall\` first next time, or remove it by hand.`,
            );
          }
        }
      }
    }
  }

  // Dropping a harness this run (a previously installed harness no longer
  // in options.harnesses -- including the whole set collapsing to
  // `--harness none`) leaves that harness's files on disk but out of the
  // manifest's file ledger, the same untracked-leftover shape as the two
  // note loops above; surface it the same way instead of a silent leftover
  // for `uninstall` to trip over later. Unlike the two loops above (which
  // only ever touch claude/opencode agent files), this one also covers
  // codex's SKILL.md under `.agents/`, since codex has no per-role agent
  // files but its skill file is still a ledger-tracked kit-owned file.
  //
  // Deliberately keyed off `HARNESSES` (every known harness) and
  // `previous.files` (the raw file ledger) rather than `previous.harnesses`
  // (the sanitized, filtered harness list): a damaged/hand-edited manifest
  // whose raw `harnesses` field lists a valid harness under an unrecognized
  // name (e.g. `["cursor"]` where it once said `["claude"]`) filters that
  // harness's name out of `previous.harnesses` entirely, but its files are
  // still sitting in `previous.files` under `.claude/`; deriving the
  // dropped-harness set from `previous.harnesses` would silently miss those
  // notes (see CHANGELOG). Checking each
  // known harness's own file-ledger prefix directly is immune to that: a
  // harness with no files in the ledger under its prefix produces no notes
  // either way, whether or not `previous.harnesses` ever named it.
  if (previous) {
    const harnessDirs: Record<Harness, string[]> = {
      claude: [".claude"],
      codex: [".agents", ".codex"],
      opencode: [".opencode"],
    };
    for (const harness of HARNESSES) {
      if (options.harnesses.includes(harness)) continue;
      for (const relativePath of Object.keys(previous.files)) {
        if (
          harnessDirs[harness].some((dir) => relativePath.startsWith(dir + sep))
        ) {
          report.notes.push(
            `${relativePath}: now untracked after --harness dropped ${harness}; run \`orchestrator-workflow uninstall\` first next time, or remove it by hand.`,
          );
        }
      }
    }
    // AGENTS.md/CLAUDE.md are never ledger-tracked in the first place
    // (upsertMarkerSection/ensureClaudeImport below write them directly,
    // not through installKitFile, so they never enter previous.files);
    // when the harness set collapses to none this run, this install skips
    // writing them (see the `options.harnesses.length > 0` guard below),
    // so note them by on-disk existence instead of a ledger lookup -- the
    // same untracked signal for a file the ledger never recorded. Gated on
    // ledger evidence (any known harness's file prefix present in
    // `previous.files`), not on the sanitized `previous.harnesses`, for the
    // same reason as the loop above: a damaged manifest can filter a valid
    // harness out of `previous.harnesses` while its files remain recorded.
    const hadTrackedHarnessFiles = Object.keys(previous.files).some(
      (relativePath) =>
        HARNESSES.some((harness) =>
          harnessDirs[harness].some((dir) =>
            relativePath.startsWith(dir + sep),
          ),
        ),
    );
    if (hadTrackedHarnessFiles && options.harnesses.length === 0) {
      for (const name of ["AGENTS.md", "CLAUDE.md"]) {
        if (fs.exists(join(targetDir, name))) {
          report.notes.push(
            `${name}: now untracked after --harness dropped to none; run \`orchestrator-workflow uninstall\` first next time, or remove it by hand.`,
          );
        }
      }
    }
  }

  /**
   * Installs a kit-owned file. An unedited file (it still matches the hash
   * recorded at install time) is updated in place when the kit content
   * changed; a locally edited file is only overwritten with --force.
   */
  const installKitFile = (relativePath: string, content: string): void => {
    const path = join(targetDir, relativePath);
    const recorded = previous?.files?.[relativePath];
    if (fs.exists(path)) {
      const existing = fs.readText(path);
      const unedited = recorded !== undefined && sha256(existing) === recorded;
      installFile(fs, report, path, content, { force: force || unedited });
      if (fs.readText(path) === content) {
        installedFiles[relativePath] = sha256(content);
      } else if (recorded !== undefined) {
        // Conflicted: the user's edit stays, and so does the original record.
        installedFiles[relativePath] = recorded;
      }
      return;
    }
    installFile(fs, report, path, content, { force });
    installedFiles[relativePath] = sha256(content);
  };

  for (const name of listTemplateNames()) {
    installKitFile(
      join(".ai", "workflow", "templates", name),
      readAsset(join("templates", name)),
    );
  }
  installKitFile(join(".ai", "runs", ".gitkeep"), "");

  // Codex and opencode read AGENTS.md natively; Claude Code gets it via the
  // CLAUDE.md import. The policy section is therefore installed whenever any
  // harness is selected, regardless of which one. AGENTS.md and CLAUDE.md
  // are user-owned: only the fenced section and the import line are ever
  // touched. `options.harnesses.length === 0` is templates-only mode
  // (`--harness none`): only `.ai/workflow/**` and `.ai/runs/.gitkeep` are
  // written, so AGENTS.md is left untouched (and never created) too.
  if (options.harnesses.length > 0) {
    upsertMarkerSection(
      fs,
      report,
      join(targetDir, "AGENTS.md"),
      readAsset("agents-md-section.md"),
    );
  }

  const skill = readAsset(join("skill", "SKILL.md"));
  const skillReferences = listSkillReferenceNames().map((name) => ({
    name,
    content: readAsset(join("skill", "references", name)),
  }));
  const installSkillBundle = (skillDir: string): boolean => {
    const files = [
      { relativePath: join(skillDir, "SKILL.md"), content: skill },
      ...skillReferences.map((reference) => ({
        relativePath: join(skillDir, "references", reference.name),
        content: reference.content,
      })),
    ];
    const conflicts = files.filter(({ relativePath, content }) => {
      const path = join(targetDir, relativePath);
      if (!fs.exists(path) || force) return false;
      const recorded = previous?.files[relativePath];
      const existing = fs.readText(path);
      return (
        existing !== content &&
        (recorded === undefined || sha256(existing) !== recorded)
      );
    });
    if (conflicts.length > 0) {
      for (const { relativePath } of conflicts) {
        report.conflicted.push(join(targetDir, relativePath));
      }
      // Keep the prior coherent bundle ledger intact: the next run must still
      // recognize its old core and any previously tracked references as
      // safely replaceable once the conflicting local file is resolved.
      for (const { relativePath } of files) {
        const recorded = previous?.files[relativePath];
        if (recorded !== undefined) installedFiles[relativePath] = recorded;
      }
      return false;
    }
    for (const { relativePath, content } of files) {
      installKitFile(relativePath, content);
    }
    return true;
  };
  const noteRetiredSkillReferences = (skillDir: string): void => {
    const referencesDir = join(skillDir, "references");
    const current = new Set(
      skillReferences.map((reference) => join(referencesDir, reference.name)),
    );
    for (const relativePath of Object.keys(previous?.files ?? {})) {
      if (
        relativePath.startsWith(`${referencesDir}${sep}`) &&
        !current.has(relativePath)
      ) {
        report.notes.push(
          `${relativePath}: now untracked because this packaged skill reference is no longer shipped; run \`orchestrator-workflow uninstall\` first next time, or remove it by hand.`,
        );
      }
    }
  };

  if (options.harnesses.includes("claude")) {
    const skillDir = join(".claude", "skills", SKILL_NAME);
    noteRetiredSkillReferences(skillDir);
    installSkillBundle(skillDir);
    for (const role of rolesForProfile(profile)) {
      installKitFile(
        join(".claude", "agents", `${role}.md`),
        composeClaudeAgent(
          role,
          options.models[role],
          routingSelection(routing, "claude", role, DEFAULT_TIER[role]),
        ),
      );
      if (tiers) {
        for (const tier of ROLE_TIERS[role]) {
          if (tier === DEFAULT_TIER[role]) continue;
          installKitFile(
            join(".claude", "agents", `${role}-${tier}.md`),
            composeClaudeAgentVariant(
              role,
              tier,
              routingSelection(routing, "claude", role, tier),
            ),
          );
        }
      }
    }
    ensureClaudeImport(fs, report, join(targetDir, "CLAUDE.md"));
  }

  if (options.harnesses.includes("codex")) {
    const skillDir = join(".agents", "skills", SKILL_NAME);
    noteRetiredSkillReferences(skillDir);
    installSkillBundle(skillDir);
    for (const role of rolesForProfile(profile)) {
      const defaultSelection = routingSelection(
        codexInstall.rendered,
        "codex",
        role,
        DEFAULT_TIER[role],
      );
      // `defaultCodexRouting` makes every default-tier selection complete;
      // retain this guard so a hand-constructed partial routing object cannot
      // produce an invalid native agent file through the public runInit API.
      if (!defaultSelection) {
        throw new Error(
          `Missing Codex routing for ${role}/${DEFAULT_TIER[role]}`,
        );
      }
      installKitFile(
        join(".codex", "agents", `${role}.toml`),
        composeCodexAgent(role, defaultSelection),
      );
      if (tiers) {
        for (const tier of ROLE_TIERS[role]) {
          if (tier === DEFAULT_TIER[role]) continue;
          const selection = routingSelection(
            codexInstall.rendered,
            "codex",
            role,
            tier,
          );
          if (!selection) {
            throw new Error(`Missing Codex routing for ${role}/${tier}`);
          }
          installKitFile(
            join(".codex", "agents", `${role}-${tier}.toml`),
            composeCodexAgent(role, selection, tier),
          );
        }
      }
    }
  }

  if (options.harnesses.includes("opencode")) {
    const skillDir = join(".opencode", "skills", SKILL_NAME);
    noteRetiredSkillReferences(skillDir);
    installSkillBundle(skillDir);
    for (const role of rolesForProfile(profile)) {
      const modelValue =
        routingSelection(routing, "opencode", role, DEFAULT_TIER[role])
          ?.model ??
        (opencodeModels !== undefined
          ? opencodeModels[role]
          : opencodeModelValue(options.models[role]));
      const defaultEffortLine = opencodeEffortLine(
        routingSelection(routing, "opencode", role, DEFAULT_TIER[role])
          ?.effort ?? tierDef(role, DEFAULT_TIER[role]).effort,
        modelValue,
      );
      installKitFile(
        join(".opencode", "agents", `${role}.md`),
        composeOpencodeAgent(role, modelValue, defaultEffortLine),
      );
      if (tiers) {
        for (const tier of ROLE_TIERS[role]) {
          if (tier === DEFAULT_TIER[role]) continue;
          const selection = routingSelection(routing, "opencode", role, tier);
          const def = tierDef(role, tier);
          const modelClass = def.modelClass;
          const variantModelValue =
            selection?.model ??
            opencodeClassLeafModel(role, modelClass, opencodeClassModels);
          if (variantModelValue === undefined) {
            // No model resolved for this class: opencodeEffortLine always
            // returns undefined too when its modelValue argument is
            // undefined (it short-circuits on that first), so this variant
            // would carry neither a model: nor an effort line, a silent
            // no-op duplicate of the base file's own (possibly also
            // unresolved) model line, with no ledger entry to compare it
            // against. Skip it entirely rather than write that
            // indistinguishable file. A *resolved* model with no effort line
            // (e.g. a low/medium tier on a Claude-family model, or any
            // Ollama model) is NOT skipped by this check: it still renders
            // with just its model: line, see the effort-field dispatch
            // rules in opencodeEffortLine above.
            continue;
          }
          const effortLine = opencodeEffortLine(
            selection?.effort ?? def.effort,
            variantModelValue,
          );
          installKitFile(
            join(".opencode", "agents", `${role}-${tier}.md`),
            composeOpencodeAgentVariant(
              role,
              tier,
              variantModelValue,
              effortLine,
            ),
          );
        }
      }
    }
  }

  // The manifest records applied state, so it is written last and only when
  // something actually differs; a plain re-run stays a byte-for-byte no-op.
  const desired = {
    kit: SKILL_NAME,
    version: PACKAGE_VERSION,
    harnesses: [...options.harnesses].sort(),
    models: options.models,
    profile,
    tiers,
    routing,
    ...(codexInstall.resolution !== undefined
      ? { routingResolution: codexInstall.resolution }
      : {}),
    ...(knowledge !== undefined ? { knowledge } : {}),
    ...compatibility,
    files: installedFiles,
    ...(pin !== undefined ? { pin } : {}),
  };
  const manifestPath = join(targetDir, MANIFEST_PATH);
  if (
    previous &&
    JSON.stringify({
      kit: previous.kit,
      version: previous.version,
      harnesses: previous.harnesses,
      models: previous.models,
      profile: previous.profile,
      tiers: previous.tiers,
      ...(previous.routing !== undefined ? { routing: previous.routing } : {}),
      ...(previous.routingResolution !== undefined
        ? { routingResolution: previous.routingResolution }
        : {}),
      ...(previous.knowledge !== undefined
        ? { knowledge: previous.knowledge }
        : {}),
      ...legacyOpencodeFallbacks(previous),
      files: previous.files,
      ...(previous.pin !== undefined ? { pin: previous.pin } : {}),
    }) === JSON.stringify(desired)
  ) {
    report.skipped.push(manifestPath);
  } else {
    // `previous.knowledge` was sanitized on read, so rewriting the manifest
    // from it removes each invalid hand-edited entry (or a non-array value)
    // from disk, after which `doctor` has nothing left to report. Name each
    // one here instead. An explicit `options.knowledge` replaces the whole
    // field on purpose and gets no note.
    if (options.knowledge === undefined) {
      for (const problem of previous?.knowledgeProblems ?? []) {
        report.notes.push(
          `manifest: ${problem}; dropped from the rewritten manifest`,
        );
      }
    }
    const manifest: Manifest = {
      ...desired,
      installedAt: previous?.installedAt || new Date().toISOString(),
    };
    installFile(
      fs,
      report,
      manifestPath,
      `${JSON.stringify(manifest, null, 2)}\n`,
      // Atomic: a half-written manifest would be refused on the next run.
      { force: true, atomic: true },
    );
  }

  return report;
}
