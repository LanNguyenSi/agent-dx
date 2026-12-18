/**
 * `spec-gate plan-evidence`: the input of a runner outside spec-gate. For
 * one phase it names, per test-plan row, the command to run, the selector to
 * substitute, the `commands_digest` the envelope must carry and the file it
 * is appended to. Read-only and offline: no command of the repository is
 * run and nothing is written.
 *
 * The spec, the test plan and the bindings are read from the spec directory
 * on disk, a draft included, because a runner works while the spec is still
 * written. The command set is the one input that needs a trusted source: it
 * is read only through `templatesAtCommandsRef`, so a `commands_ref` that is
 * not a commit of `--repo` on `--default-ref` is refused and
 * `drafts/commands.yaml`, a file of the work tree, is never read.
 */
import {
  EVIDENCE_DIR,
  EVIDENCE_PHASES,
  expectedCommandsDigest,
  parseBindings,
  parseSpec,
  parseTestPlan,
  type Bindings,
  type ParseResult,
  type TestPlanRow,
} from "../formats/index.js";
import { kindNeedsEnvelopes } from "../closure/rules.js";
import { readSpecFile, specDirState } from "../lint/files.js";
import { LintGitError } from "../lint/git/exec.js";
import { resolveGitInputs } from "../lint/git/resolve.js";
import {
  expectedSelector,
  rowTemplate,
  templatesAtCommandsRef,
} from "../lint/commands-at-ref.js";
import {
  PLAN_EVIDENCE_FORMAT,
  type BlockedRow,
  type EvidencePlan,
  type PlanEvidenceRequest,
  type PlanEvidenceResult,
  type PlannedRow,
} from "./types.js";

class Refusal extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

function refuse(code: string, message: string): never {
  throw new Refusal(code, message);
}

const SPEC_FILE = "spec.md";
const TESTPLAN_FILE = "testplan.yaml";
const BINDINGS_FILE = "bindings.yaml";

/** One spec file of the directory, parsed; a problem is a refusal that names the file only. */
function load<T>(
  specDir: string,
  file: string,
  required: boolean,
  // The base no-unused-vars rule reads the names in a signature as variables.
  // eslint-disable-next-line no-unused-vars
  parse: (text: string) => ParseResult<T>,
  code: string,
): T | undefined {
  const read = readSpecFile(specDir, file);
  if (!read.ok) {
    if (read.code === "input-missing" && !required) return undefined;
    refuse(code, `${file} cannot be read (${read.code})`);
  }
  const parsed = parse(read.text);
  if (!parsed.ok) {
    refuse(code, `${file} is not valid (${parsed.errors.length} error(s))`);
  }
  return parsed.value;
}

function selected(row: TestPlanRow, phase: string): boolean {
  return phase === "baseline"
    ? row.kind === "stays-green"
    : kindNeedsEnvelopes(row.kind);
}

function judge(specDir: string, request: PlanEvidenceRequest): EvidencePlan {
  if (!(EVIDENCE_PHASES as readonly string[]).includes(request.phase)) {
    refuse("phase-invalid", "--phase must be baseline or closure");
  }
  const phase = request.phase as (typeof EVIDENCE_PHASES)[number];
  if (specDirState(specDir) !== "directory") {
    refuse(
      "spec-dir-invalid",
      "the spec directory is missing, is a link or is not a directory",
    );
  }

  const resolved = resolveGitInputs(
    specDir,
    { repo: request.repo, defaultRef: request.defaultRef },
    { callerMeasures: true },
  );
  if (!resolved.ok) refuse("git-input-invalid", resolved.message);
  const git = resolved.git!;

  const spec = load(specDir, SPEC_FILE, true, parseSpec, "spec-invalid")!;
  const plan = load(
    specDir,
    TESTPLAN_FILE,
    true,
    parseTestPlan,
    "testplan-invalid",
  )!;
  const bindings: Bindings =
    load(specDir, BINDINGS_FILE, false, parseBindings, "bindings-invalid") ??
    {};

  // The one trusted input: the command set at commands_ref, which must be a
  // commit on the default branch.
  const templates = templatesAtCommandsRef(
    git.repo,
    spec.frontmatter.commands_ref,
    git.reference,
  );
  if (!templates.ok) refuse(templates.code, templates.message);

  const rows: PlannedRow[] = [];
  const blocked: BlockedRow[] = [];
  for (const row of plan) {
    if (!selected(row, phase)) continue;
    const isStatic = row.kind === "static";
    const selector = expectedSelector(row, bindings[row.id]);
    if (!isStatic && selector === null) {
      blocked.push({ id: row.id, reason: "selector-missing" });
      continue;
    }
    const template = rowTemplate(
      row,
      bindings[row.id],
      templates.selectorArgv,
      templates.byName,
    );
    const command = isStatic ? row.check_command_ref : templates.selectorName;
    if (template === undefined || command === undefined) {
      blocked.push({
        id: row.id,
        reason: isStatic ? "command-unknown" : "selector-command-missing",
      });
      continue;
    }
    rows.push({
      id: row.id,
      kind: row.kind,
      command,
      argv: [...template],
      selector,
      commands_digest: expectedCommandsDigest(template),
      evidence_file: `${EVIDENCE_DIR}/${row.id}.jsonl`,
    });
  }

  return {
    format: PLAN_EVIDENCE_FORMAT,
    spec: spec.frontmatter.id,
    phase,
    base_commit: spec.frontmatter.base_commit,
    commands_ref: spec.frontmatter.commands_ref,
    discovery_argv: templates.discoveryArgv ?? null,
    rows,
    blocked,
  };
}

/**
 * Plans the evidence runs of one phase. A refusal (a precondition that does
 * not hold, or a git read that could not run) carries a code and a message
 * that never holds git's output, an argument or a path; no plan is made then.
 */
export function runPlanEvidence(
  specDir: string,
  request: PlanEvidenceRequest,
): PlanEvidenceResult {
  try {
    if ((request.unknownArguments ?? 0) > 0 || specDir.startsWith("-")) {
      // What was not understood is not repeated: an argument given by
      // mistake may be a secret.
      refuse(
        "unknown-argument",
        "takes one <spec-dir> and the options --phase, --repo and --default-ref; an argument or option it does not know was given (it is not repeated here)",
      );
    }
    return { ok: true, plan: judge(specDir, request) };
  } catch (err) {
    if (err instanceof Refusal) {
      return { ok: false, code: err.code, message: err.message };
    }
    if (err instanceof LintGitError) {
      return { ok: false, code: err.code, message: "git could not be read" };
    }
    throw err;
  }
}
