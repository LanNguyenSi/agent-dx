/**
 * `spec-gate bind`: the one way a binding changes after `proposed`.
 *
 * It refuses, writing nothing, unless the spec directory is `<root>/<name>`
 * (the layout of `answer`, the root read from the work tree for the place
 * only), the frontmatter status is `proposed`, the TP ID is a row of `testplan.yaml` and a key of `bindings.yaml` (bind
 * neither adds nor renames an ID), `bindings.log` parses, the new binding
 * passes the bindings parser, and its status suits the row's kind (see
 * `bindStatusProblem`). Then it appends one bind entry, holding the full new
 * binding, to `bindings.log` and rewrites `bindings.yaml` with it, each file
 * through a temporary file and a rename in the spec directory.
 *
 * The new binding is built from the row's current binding in `bindings.yaml`
 * and the options of this call, field by field: a field the call gives
 * (`--selector`, `--file`, `--fixtures`, `--notes`; an empty `--fixtures`
 * list counts as not given) replaces that one field, a field it does not give
 * keeps the value the row has, and a field named by `--clear` is removed.
 * `--status` is required and always replaces. A kept value is read from
 * `bindings.yaml` as it is in the work tree, so a hand edit of the same row
 * is carried into the next bind entry; the lint reports that edit before the
 * bind. Removing a field is therefore an explicit `--clear <field>`, never a
 * field left out, and the entry written to the log holds the whole merged
 * binding, never a delta.
 *
 * Write order: `bindings.log` first, then `bindings.yaml`. A run stopped
 * between the two leaves a log one entry ahead of the file, which the
 * bindings-log rule reports as a replay that differs from `bindings.yaml`;
 * running the same bind again appends the entry once more and writes the
 * file, and the replay matches again. The other order would leave a changed
 * `bindings.yaml` without its entry, indistinguishable from a hand edit.
 *
 * The run holds the spec directory's lock (`../spec-dir-guard.ts`) from before
 * the first read until after the last write. Both files are compared with
 * what was read before the first one is written, and each again when it is
 * replaced, so an edit by hand is refused and kept.
 *
 * `bindings.yaml` is written as a block mapping in its existing key order;
 * comments in it are dropped. Git is not read: whether the log replays to
 * `bindings.yaml` from the propose commit is the lint's question.
 */
import fs from "node:fs";
import path from "node:path";
import { stringify } from "yaml";
import {
  BINDINGS_LOG_FILE,
  bindStatusProblem,
  canonicalBinding,
  parseBindings,
  parseBindingsLog,
  parseSpec,
  parseTestPlan,
  sameBindings,
  serializeNextBind,
  validateBindings,
  type Binding,
  type Bindings,
} from "../formats/index.js";
import { readSpecFileBytes } from "../lint/files.js";
import { BINDINGS_FILE, SPEC_FILE, TESTPLAN_FILE } from "../lint/load.js";
import { isSpecLayout, specsRootInWorkTree } from "../lint/work-tree-root.js";
import {
  changedMessage,
  stillHolds,
  withSpecDirLock,
} from "../spec-dir-guard.js";
import { replaceFile } from "./write.js";

// The rule lives with the kind table in the formats layer, where the lint
// reads it too; this export keeps the import path of the bind tests.
export { bindStatusProblem };

export interface BindRequest {
  status: string;
  selector?: string;
  file?: string;
  fixtures?: string[];
  notes?: string;
  /**
   * Fields to remove from the new binding: any of `selector`, `file`,
   * `fixtures`, `notes`. A field named here must not also be given.
   */
  clear?: string[];
}

// The optional fields of a binding that `--clear` can remove; `status` is
// required and always replaced, so it is not clearable.
const CLEARABLE_FIELDS = ["selector", "file", "fixtures", "notes"] as const;
type ClearableField = (typeof CLEARABLE_FIELDS)[number];

function isClearable(field: string): field is ClearableField {
  return (CLEARABLE_FIELDS as readonly string[]).includes(field);
}

export type BindResult =
  { ok: true; tp: string; seq: number } | { ok: false; message: string };

function refuse(message: string): BindResult {
  return { ok: false, message: `bind: ${message}` };
}

/** The text of a `bindings.yaml` holding `bindings` in their key order. */
export function serializeBindings(bindings: Bindings): string {
  const doc: Record<string, Record<string, unknown>> = {};
  for (const [tp, binding] of Object.entries(bindings)) {
    const canon: Record<string, unknown> = { ...canonicalBinding(binding) };
    // An empty list is the default; the file leaves it out.
    if (binding.fixtures.length === 0) delete canon["fixtures"];
    doc[tp] = canon;
  }
  return stringify(doc, { version: "1.2", lineWidth: 0 });
}

function readParsed<T>(
  dir: string,
  name: string,
  parse: (
    // eslint-disable-next-line no-unused-vars
    text: string,
  ) =>
    | { ok: true; value: T }
    | { ok: false; errors: { code: string; path: string }[] },
):
  | { ok: true; value: T; text: string; bytes: Buffer }
  | { ok: false; message: string } {
  const read = readSpecFileBytes(dir, name);
  if (!read.ok) return { ok: false, message: read.message };
  const parsed = parse(read.text);
  if (!parsed.ok) {
    const first = parsed.errors[0]!;
    return {
      ok: false,
      message: `${name} does not parse (${first.code} at ${first.path}); run spec-gate lint`,
    };
  }
  return { ok: true, value: parsed.value, text: read.text, bytes: read.bytes };
}

export function bindSpecDir(
  specDir: string,
  tp: string,
  request: BindRequest,
): BindResult {
  const dir = path.resolve(specDir);
  let dirStat: fs.Stats;
  try {
    dirStat = fs.lstatSync(dir);
  } catch {
    return refuse(`${specDir} is not a directory`);
  }
  if (dirStat.isSymbolicLink()) {
    return refuse(`${specDir} is a symlink, refusing to write into it`);
  }
  if (!dirStat.isDirectory()) return refuse(`${specDir} is not a directory`);
  const rooted = specsRootInWorkTree(dir);
  if (!rooted.ok) return refuse(rooted.message);
  if (!isSpecLayout(dir, rooted.root, rooted.top)) {
    return refuse(`${specDir} must be a spec directory ${rooted.root}/<name>`);
  }

  return withSpecDirLock(
    dir,
    BINDINGS_LOG_FILE,
    (_held, message) => refuse(message),
    () => writeBinding(dir, tp, request),
  );
}

/** The read-change-write of `bind`, run while the lock is held. */
function writeBinding(
  dir: string,
  tp: string,
  request: BindRequest,
): BindResult {
  const spec = readParsed(dir, SPEC_FILE, parseSpec);
  if (!spec.ok) return refuse(spec.message);
  const status = spec.value.frontmatter.status;
  if (status !== "proposed") {
    return refuse(
      `the status is ${status}; bind changes a binding of a proposed spec only, before that bindings.yaml is edited directly`,
    );
  }
  const plan = readParsed(dir, TESTPLAN_FILE, parseTestPlan);
  if (!plan.ok) return refuse(plan.message);
  const row = plan.value.find((r) => r.id === tp);
  if (row === undefined) {
    return refuse(`${JSON.stringify(tp)} is not a row of ${TESTPLAN_FILE}`);
  }
  const current = readParsed(dir, BINDINGS_FILE, parseBindings);
  if (!current.ok) return refuse(current.message);
  const old = current.value[tp];
  if (old === undefined) {
    return refuse(
      `${tp} has no binding in ${BINDINGS_FILE}; bind changes an existing binding and adds no ID`,
    );
  }
  const log = readParsed(dir, BINDINGS_LOG_FILE, (text) => {
    const parsed = parseBindingsLog(text);
    return parsed.ok
      ? parsed
      : {
          ok: false as const,
          errors: [
            { code: parsed.problem.code, path: `line ${parsed.problem.line}` },
          ],
        };
  });
  if (!log.ok) return refuse(log.message);

  const clear = request.clear ?? [];
  for (const field of clear) {
    if (!isClearable(field)) {
      return refuse(
        `--clear ${JSON.stringify(field)} is not a clearable field; the clearable fields are ${CLEARABLE_FIELDS.join(", ")}`,
      );
    }
  }
  const given: Record<ClearableField, boolean> = {
    selector: request.selector !== undefined,
    file: request.file !== undefined,
    // an empty `--fixtures` list (the CLI default) means "not given"
    fixtures: request.fixtures !== undefined && request.fixtures.length > 0,
    notes: request.notes !== undefined,
  };
  for (const field of clear) {
    if (isClearable(field) && given[field]) {
      return refuse(
        `--clear ${field} and --${field} cannot be given together; give one or the other`,
      );
    }
  }

  // Merge the row's current binding with this call, field by field: a given
  // field replaces, a field named by --clear is dropped, one that is neither
  // keeps its current value. The merged binding is then validated as a whole.
  const cleared = new Set<string>(clear);
  const raw: Record<string, unknown> = { status: request.status };
  if (request.selector !== undefined) raw["selector"] = request.selector;
  else if (!cleared.has("selector") && old.selector !== undefined) {
    raw["selector"] = old.selector;
  }
  if (request.file !== undefined) raw["file"] = request.file;
  else if (!cleared.has("file") && old.file !== undefined) {
    raw["file"] = old.file;
  }
  if (given.fixtures) raw["fixtures"] = request.fixtures;
  else if (!cleared.has("fixtures")) raw["fixtures"] = old.fixtures;
  if (request.notes !== undefined) raw["notes"] = request.notes;
  else if (!cleared.has("notes") && old.notes !== undefined) {
    raw["notes"] = old.notes;
  }
  const checked = validateBindings({ [tp]: raw });
  if (!checked.ok) {
    const first = checked.errors[0]!;
    return refuse(
      `the new binding is not valid (${first.code} at ${first.path}): ${first.message}`,
    );
  }
  const binding: Binding = checked.value[tp]!;
  const kindProblem = bindStatusProblem(row.kind, old.status, binding.status);
  if (kindProblem !== null) {
    return refuse(`${tp}: ${kindProblem}; ${binding.status} is refused`);
  }

  const next: Bindings = { ...current.value, [tp]: canonicalBinding(binding) };
  const yamlText = serializeBindings(next);
  const reparsed = parseBindings(yamlText);
  if (!reparsed.ok || !sameBindings(reparsed.value, next)) {
    return refuse(
      `could not produce a valid ${BINDINGS_FILE}; nothing was written`,
    );
  }
  const entry = serializeNextBind(log.value, tp, binding);
  const logText = `${log.text}${entry}\n`;
  const relog = parseBindingsLog(logText);
  if (!relog.ok) {
    return refuse(
      `could not produce a valid ${BINDINGS_LOG_FILE}; nothing was written`,
    );
  }

  // bindings.yaml is compared here and the log in its own replace below, so
  // both are compared before the first is written: an edit of either by hand
  // writes nothing.
  if (!stillHolds(path.join(dir, BINDINGS_FILE), current.bytes)) {
    return refuse(`${changedMessage(BINDINGS_FILE)}; nothing was written`);
  }
  const wroteLog = replaceFile(dir, BINDINGS_LOG_FILE, logText, log.bytes);
  if (!wroteLog.ok) return refuse(`${wroteLog.message}; nothing was written`);
  const wroteYaml = replaceFile(dir, BINDINGS_FILE, yamlText, current.bytes);
  if (!wroteYaml.ok) {
    return refuse(
      `${wroteYaml.message}; ${BINDINGS_LOG_FILE} already holds the entry, run the same bind again`,
    );
  }
  return { ok: true, tp, seq: relog.value.lines.length };
}
