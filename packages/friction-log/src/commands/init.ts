import { spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  Document,
  isMap,
  isNode,
  type Node,
  parse as parseYaml,
  parseDocument,
  stringify as stringifyYaml,
} from "yaml";
import type { SinkName } from "../sinks/index.js";
import { describeYamlError } from "../config.js";
import { defaultConfigPath, blankAsUnset, envPath } from "../paths.js";
import { sanitizeForTerminalLine } from "../term.js";

export type InitDefaultSink = SinkName;

export interface InitDetected {
  claudeCodeSettingsPath: string | null;
  /** The Claude Code directory that was looked up (CLAUDE_HOME or
   * ~/.claude); named in the output when the Stop-hook cannot be installed. */
  claudeHome?: string;
  /** Absent when the sink detection never ran (`--stop-hook-only` looks only
   * for the Claude Code directory), which is not the same as "not found". */
  ghAvailable?: boolean;
  linearKeyPresent?: boolean;
  agentTasksTokenPresent?: boolean;
}

/** Mirrors config.ts's SyncExportConfig; kept as a separate, minimal shape
 * here so init.ts does not need to import the config-loading module just
 * for a type. */
export interface InitSyncExportInput {
  path: string;
  origin: string;
  peerPaths?: string[];
}

export interface InitCommandInput {
  configPath?: string;
  sink?: InitDefaultSink;
  yes?: boolean;
  installStopHook?: boolean;
  prompt?: Prompter;
  detect?: () => InitDetected;
  /** Opt-in only: when omitted, init never touches (or scaffolds) the
   * sync_export block, so a plain `init` re-run stays a no-op for existing
   * users who never asked for sync-export. */
  syncExport?: InitSyncExportInput;
  /** `--stop-hook-only`: handle nothing but the Claude Code Stop-hook. No
   * question is asked, no sink is detected and `config.yml` is neither read
   * nor written, so a `sink` or `syncExport` alongside it is refused. */
  stopHookOnly?: boolean;
  /** True when the caller was given any sync-export option at all, which
   * `syncExport` alone cannot say (a lone `--sync-export-peer` carries no
   * path or origin, so no `syncExport` is built for it). It is what
   * `--stop-hook-only` refuses together with. */
  syncExportRequested?: boolean;
}

export interface InitCommandOutput {
  configPath: string;
  configWritten: boolean;
  /** Absent when `config.yml` was not even read (`--stop-hook-only`). */
  configExistedBefore?: boolean;
  /** Absent when no sink was detected or chosen (`--stop-hook-only`). */
  defaultSink?: InitDefaultSink;
  stopHookWrittenTo: string | null;
  detected: InitDetected;
  nextSteps: string[];
  /** True for the `--stop-hook-only` path: the caller must not report
   * anything about `config.yml`, which was neither read nor written. */
  stopHookOnly: boolean;
}

export interface Prompter {
  select(
    question: string,
    choices: readonly string[],
    def?: string,
  ): Promise<string>;
  confirm(question: string, def?: boolean): Promise<boolean>;
}

export async function runInit(
  input: InitCommandInput = {},
): Promise<InitCommandOutput> {
  const configPath = input.configPath ?? defaultConfigPath();
  // Its own path, taken before anything is read or detected: `--stop-hook-only`
  // asks no question, runs no sink detection and never touches `config.yml`.
  if (input.stopHookOnly === true) {
    return await runStopHookOnly(configPath, input);
  }
  const detected = (input.detect ?? defaultDetect)();
  const interactive = input.yes !== true;
  const prompt = input.prompt ?? readlinePrompter();

  // Both questions (this one and the Stop-hook offer below) are asked before
  // the first write, so a question that can get no answer any more (see
  // InitNoAnswerError) can say that nothing was written.
  const defaultSink =
    input.sink ??
    (interactive
      ? ((await prompt.select(
          "Default sink",
          [
            "markdown-file",
            "stdout-json",
            "github-issues",
            "agent-tasks",
            "linear",
          ],
          suggestSink(detected),
        )) as InitDefaultSink)
      : suggestSink(detected));

  const configExistedBefore = existsSync(configPath);
  const existing = configExistedBefore ? readFileSync(configPath, "utf8") : "";
  const newConfig = mergeConfigYaml(
    existing,
    defaultSink,
    input.syncExport,
    configPath,
  );

  const wantHook =
    input.installStopHook ??
    (detected.claudeCodeSettingsPath !== null &&
      (interactive
        ? await prompt.confirm(
            "Install friction-log scan as a Claude Code Stop-hook?",
            true,
          )
        : false));

  // Read and merge BOTH files before writing EITHER: a refusal on one file
  // (see InitRefusalError) must leave the other untouched too.
  let hookPlan: { path: string; before: string; after: string } | null = null;
  if (wantHook && detected.claudeCodeSettingsPath) {
    const path = detected.claudeCodeSettingsPath;
    const before = existsSync(path) ? readFileSync(path, "utf8") : "{}";
    hookPlan = { path, before, after: mergeStopHook(before, path) };
  }

  // Only write when the content actually changes; idempotency matters when
  // init is run multiple times during onboarding.
  let configWritten = false;
  if (newConfig !== existing) {
    mkdirPrivateDirs(dirname(configPath));
    // Creating the directories can make a path that was read as absent
    // resolve (e.g. `existing/new/../config.yml` with `new` just made):
    // never overwrite a file that appeared in the meantime. A link's target
    // is resolved by name, so it can exist although the link read as dangling.
    if (
      !configExistedBefore &&
      (existsSync(configPath) || existsSync(resolveLinkTarget(configPath)))
    ) {
      throw new InitRefusalError(
        `init: refusing to change ${sanitizeForTerminalLine(configPath)}: it appeared after it was read as absent. No file was written.`,
        `Move the file aside and re-run, or merge the existing file by hand.`,
      );
    }
    writeFileAtomic(configPath, newConfig, true);
    configWritten = true;
  }

  let stopHookWrittenTo: string | null = null;
  if (hookPlan) {
    if (hookPlan.after !== hookPlan.before) {
      try {
        mkdirSync(dirname(hookPlan.path), { recursive: true });
        writeFileAtomic(hookPlan.path, hookPlan.after);
      } catch (err) {
        throw partialStopHookWriteError(
          err as Error,
          configPath,
          hookPlan.path,
          configWritten,
        );
      }
    }
    stopHookWrittenTo = hookPlan.path;
  }

  return {
    configPath,
    configWritten,
    configExistedBefore,
    defaultSink,
    stopHookWrittenTo,
    detected,
    nextSteps: buildNextSteps(
      defaultSink,
      configPath,
      stopHookWrittenTo,
      input.syncExport,
      input.installStopHook === true && detected.claudeCodeSettingsPath === null
        ? (detected.claudeHome ?? claudeHomeDir())
        : null,
      sinkSectionNeedsFillIn(newConfig, defaultSink),
    ),
    stopHookOnly: false,
  };
}

/** The `--stop-hook-only` path of `init`: the Claude Code Stop-hook and
 * nothing else. No question is asked (so a closed stdin cannot stop it), no
 * sink is detected (so no `which gh` runs and no credential is looked at), and
 * `config.yml` is neither read nor written, whatever `--config` says. A hook
 * that is already installed leaves the settings file byte for byte (the
 * `mergeStopHook` contract) and exits 0; a missing Claude Code directory is
 * refused with exit 1, and so is any combination with a sink or a sync-export
 * option, whose promise this path cannot keep. */
async function runStopHookOnly(
  configPath: string,
  input: InitCommandInput,
): Promise<InitCommandOutput> {
  const refusedAlongside: string[] = [];
  if (input.sink !== undefined) refusedAlongside.push("--sink");
  if (input.syncExport !== undefined || input.syncExportRequested === true) {
    refusedAlongside.push("a --sync-export option");
  }
  if (refusedAlongside.length > 0) {
    throw new Error(
      `init: --stop-hook-only cannot be combined with ${refusedAlongside.join(" and ")}: ` +
        `it asks nothing, chooses no sink and neither reads nor writes config.yml. Nothing was written.`,
    );
  }
  const { claudeHome, claudeCodeSettingsPath } = claudeSettingsLookup();
  // One condition, two causes: the path is absent, or it is there but no
  // directory (a regular file at `CLAUDE_HOME`). Both are refused with the same
  // message, which therefore names both: in the second case the `settings.json`
  // could only be reached by turning that path into a directory, which the
  // write cannot do and would report as a raw `EEXIST` from `mkdir`. The full
  // `init` path keeps reporting that as a failed write, since there the config
  // write came first.
  if (claudeCodeSettingsPath === null || !existingDirectory(claudeHome)) {
    throw new Error(
      `init: --stop-hook-only needs the Claude Code directory ${sanitizeForTerminalLine(claudeHome)}, which does not exist or is not a directory. ` +
        `It is looked up under CLAUDE_HOME (default ~/.claude): create it or set CLAUDE_HOME, then re-run "init --stop-hook-only". Nothing was written.`,
    );
  }
  const path = claudeCodeSettingsPath;
  const before = existsSync(path) ? readFileSync(path, "utf8") : "{}";
  // mergeStopHook returns the text unchanged exactly when the hook is already
  // in the Stop group with an empty matcher, so that is the "already
  // installed" case; it refuses anything it cannot merge before writing.
  const after = mergeStopHook(before, path);
  let stopHookWrittenTo: string | null = null;
  let installed = false;
  if (after !== before) {
    writeFileAtomic(path, after);
    stopHookWrittenTo = path;
    installed = true;
  }
  return {
    configPath,
    configWritten: false,
    stopHookWrittenTo,
    detected: { claudeCodeSettingsPath: path, claudeHome },
    nextSteps: buildStopHookOnlyNextSteps(path, installed),
    stopHookOnly: true,
  };
}

function buildStopHookOnlyNextSteps(
  settingsPath: string,
  installed: boolean,
): string[] {
  const path = sanitizeForTerminalLine(settingsPath);
  return [
    installed
      ? `Stop-hook installed at ${path}; new sessions auto-scan on close.`
      : `Stop-hook already installed at ${path}; ${path} was left as it was.`,
    `config.yml was not read or written: --stop-hook-only handles only ${path}.`,
    `Run "friction-log bilanz" for a summary of the most recent session.`,
  ];
}

/** Where a symbolic link ends up, followed link by link so that a dangling
 * link resolves to the path it would create. */
function resolveLinkTarget(path: string): string {
  let current = path;
  for (let hops = 0; hops < 40; hops++) {
    let isLink = false;
    try {
      isLink = lstatSync(current).isSymbolicLink();
    } catch {
      return current;
    }
    if (!isLink) return realpathSync(current);
    current = resolve(dirname(current), readlinkSync(current));
  }
  throw new Error(`init: too many levels of symbolic links at ${path}`);
}

/** Creates the directories on the way to `dir` that do not exist yet, each
 * `0700` exactly, past the umask. A directory that already exists keeps the
 * mode its owner gave it: only a level this call's own `mkdir` created is
 * chmodded, level by level from the top, so a pre-existing or racing
 * directory is never re-modelled and a strict umask cannot leave a level
 * unreadable before the next one is made. The path is walked as given:
 * `link/../x` means something else to the kernel than to `resolve`. The walk
 * starts below the first level that exists: on a read-only file system mkdir
 * can answer EROFS, not EEXIST, for a directory that is there. */
function mkdirPrivateDirs(dir: string): void {
  const chain: string[] = [];
  let current = dir;
  while (!existsSync(current)) {
    chain.push(current);
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  for (const path of chain.reverse()) {
    try {
      mkdirSync(path, { mode: 0o700 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw err;
    }
    chmodSync(path, 0o700);
  }
}

/** Writes through a temporary file in the target's directory and renames it
 * over the target, so a reader sees the old or the new content, never a
 * truncated file. The mode of an existing file is kept. A symbolic link stays
 * a link: its target gets the new content. A failed write leaves the old file
 * and no temporary file behind. A private write (config.yml) creates a new
 * file `0600` and the directories it creates `0700`, whatever the umask;
 * other writes keep the mode a plain create would give. */
function writeFileAtomic(
  path: string,
  content: string,
  privateFile = false,
): void {
  const target = resolveLinkTarget(path);
  if (privateFile) mkdirPrivateDirs(dirname(target));
  else mkdirSync(dirname(target), { recursive: true });
  try {
    replaceFile(target, content, privateFile);
  } catch (err) {
    // The raw error names the hidden temporary file; the user knows the
    // target. The directory must be writable: the temporary file lives there.
    const code = (err as NodeJS.ErrnoException).code ?? "error";
    throw new Error(
      `init: could not write ${sanitizeForTerminalLine(target)} (${code}); its directory must be writable. The file was left as it was.`,
      { cause: err },
    );
  }
}

function replaceFile(
  target: string,
  content: string,
  privateFile = false,
): void {
  const mode = existsSync(target) ? statSync(target).mode & 0o7777 : null;
  const tmp = join(
    dirname(target),
    `.${basename(target)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`,
  );
  // The creation mode of a new file is 0o666 under the umask, as for a plain
  // write; an existing file's mode is set exactly, past the umask. A private
  // file is set to 0o600 exactly, past the umask too, when it is new.
  const fd = openSync(
    tmp,
    "wx",
    privateFile && mode === null ? 0o600 : (mode ?? 0o666),
  );
  try {
    try {
      if (mode !== null) fchmodSync(fd, mode);
      else if (privateFile) fchmodSync(fd, 0o600);
      const buf = Buffer.from(content, "utf8");
      let off = 0;
      while (off < buf.length) off += writeSync(fd, buf, off);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, target);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // The temporary file may never have been created.
    }
    throw err;
  }
}

function claudeHomeDir(): string {
  return envPath("CLAUDE_HOME") ?? join(homedir(), ".claude");
}

/** Raised when `init` wrote `config.yml` and then could not write the Claude
 * Code `settings.json`. The cause's own message (which names the file and the
 * system error code, and keeps the system error as its cause) comes first, so
 * stderr still carries the cause; the rest names what the user has and has
 * not got, and says a second run finishes the job once the cause is fixed. A
 * `config.yml` that already had its final content is not called written. Both
 * paths and the cause's message go through the terminal sanitiser: a failed
 * mkdir carries the raw path in Node's own message. */
function partialStopHookWriteError(
  cause: Error,
  configPath: string,
  settingsPath: string,
  configWritten: boolean,
): Error {
  const config = configWritten
    ? `${sanitizeForTerminalLine(configPath)} was already written`
    : `${sanitizeForTerminalLine(configPath)} already had its final content`;
  const reason = sanitizeForTerminalLine(cause.message).replace(/\.?$/, ".");
  return new Error(
    `${reason} ${config}; ` +
      `${sanitizeForTerminalLine(settingsPath)} was not written. ` +
      `Fix the cause, then run "init --install-stop-hook" again to complete it.`,
    { cause: (cause as { cause?: unknown }).cause ?? cause },
  );
}

function suggestSink(d: InitDetected): InitDefaultSink {
  if (d.agentTasksTokenPresent) return "agent-tasks";
  if (d.linearKeyPresent) return "linear";
  if (d.ghAvailable) return "github-issues";
  return "markdown-file";
}

/** How long the `which gh` lookup of `defaultDetect` may take. `which` is
 * normally instantaneous, but it walks every PATH entry, so one slow or dying
 * directory used to hang `init` there with no bound at all. On the deadline
 * `spawnSync` kills `which` with SIGKILL, which it cannot ignore, and reports
 * no status, so the lookup counts as "not available" and `init` continues. The
 * bound is no guarantee: a process in uninterruptible sleep (a dead network
 * mount) is not stopped by a signal. */
const GH_LOOKUP_TIMEOUT_MS = 5000;

/** True only for a path that is there and is a directory (a symbolic link to
 * one counts). Anything else, a regular file included, cannot hold a
 * `settings.json`. */
function existingDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** The Claude Code directory and the `settings.json` inside it, or null when
 * the directory does not exist. Shared by the full detection and by
 * `--stop-hook-only`, which looks for nothing else. */
function claudeSettingsLookup(): {
  claudeHome: string;
  claudeCodeSettingsPath: string | null;
} {
  const claudeHome = claudeHomeDir();
  const settingsPath = join(claudeHome, "settings.json");
  return {
    claudeHome,
    claudeCodeSettingsPath: existsSync(claudeHome) ? settingsPath : null,
  };
}

function defaultDetect(): InitDetected {
  const { claudeHome, claudeCodeSettingsPath } = claudeSettingsLookup();
  const which = spawnSync("which", ["gh"], {
    encoding: "utf8",
    // Not the caller's checkout: nothing in it is a candidate for `which`.
    cwd: dirname(process.execPath),
    timeout: GH_LOOKUP_TIMEOUT_MS,
    killSignal: "SIGKILL",
  });
  const ghAvailable =
    which.status === 0 && Boolean((which.stdout ?? "").trim());
  return {
    claudeCodeSettingsPath,
    claudeHome,
    ghAvailable,
    // A blank credential counts as absent, so `init --yes` does not pick the
    // sink behind a `LINEAR_API_KEY=` or `AGENT_TASKS_TOKEN=` that was set
    // empty by accident. The sinks have the same rule for these variables.
    linearKeyPresent: blankAsUnset(process.env.LINEAR_API_KEY) !== undefined,
    agentTasksTokenPresent:
      blankAsUnset(process.env.AGENT_TASKS_TOKEN) !== undefined,
  };
}

/** Thrown when `init` would have to drop or rewrite content of a user file
 * it cannot faithfully parse. `init` only ever adds to a user's settings and
 * config; on this error nothing has been written to either file. */
export class InitRefusalError extends Error {
  /** `head` holds the file name and the reason, both derived from user input,
   * so it goes out on one terminal line; `hint` is fixed text with the
   * snippet to add by hand and may span lines (each line is escaped on its
   * own, so the line breaks stay). No control byte of the user's
   * file or path reaches the terminal. */
  constructor(head: string, hint: string) {
    super(
      `${sanitizeForTerminalLine(head)} ${hint.split("\n").map(sanitizeForTerminalLine).join("\n")}`,
    );
    this.name = "InitRefusalError";
  }
}

/** Moves the comments of a null scalar that is about to be replaced onto its
 * replacement, so `init` adding a section never drops a user's comment. */
function carryComments(from: unknown, to: Node): void {
  if (!isNode(from)) return;
  const text = [from.commentBefore, from.comment].filter(Boolean).join("\n");
  if (text) to.commentBefore = text;
}

/** Position of a JSON.parse failure. V8's message quotes raw text from the
 * file for some errors (control bytes, secrets near the error), so only the
 * position is reported. */
function describeJsonError(err: unknown): string {
  const msg = err instanceof Error ? err.message : "";
  const m = /position (\d+)(?: \(line (\d+) column (\d+)\))?/.exec(msg);
  if (!m) return "invalid JSON";
  return m[2]
    ? `invalid JSON at line ${m[2]}, column ${m[3]}`
    : `invalid JSON at offset ${m[1]}`;
}

/** Adds the chosen sink's scaffold (and, opt-in, the sync_export block) to the
 * user's YAML through the Document API, so existing comments, key order and
 * formatting survive. Returns the input unchanged when nothing is added.
 * `default_sink` is deliberately not written: loadConfig never reads it, and
 * an existing `default_sink` key is the user's content, left as it is.
 * Throws InitRefusalError when the YAML does not parse, is not a mapping, or
 * carries a `sinks` value that is not a mapping. */
export function mergeConfigYaml(
  existingYaml: string,
  defaultSink: InitDefaultSink,
  syncExport?: InitSyncExportInput,
  label = "config.yml",
): string {
  const refuse = (why: string): never => {
    throw new InitRefusalError(
      `init: refusing to change ${label}: ${why}. Nothing was written.`,
      `Fix or move the file and re-run, or add this section by hand:\n` +
        stringifyYaml({
          sinks: { [defaultSink]: scaffoldForSink(defaultSink) },
        }),
    );
  };
  const doc = existingYaml.trim()
    ? parseDocument(existingYaml)
    : new Document({});
  if (doc.errors.length > 0) {
    refuse(`it is not valid YAML (${describeYamlError(doc.errors[0])})`);
  }
  // A null root (only comments or whitespace) holds nothing to lose: the
  // first doc.set below turns it into a mapping and keeps the comments.
  if (doc.contents !== null && !isMap(doc.contents)) {
    refuse("its top level is not a mapping");
  }
  let changed = false;
  const sinks = doc.get("sinks", true);
  if (sinks !== undefined && sinks !== null && !isMap(sinks)) {
    // A bare `sinks:` (null) holds nothing to lose; any other non-mapping does.
    if (!(isNode(sinks) && sinks.toJSON() === null)) {
      refuse("`sinks` is not a mapping");
    }
  }
  if (!isMap(sinks)) {
    // A null `sinks:` carries the comments written under or after it (a
    // commented-out example sink, `sinks: # note`); keep them on the map.
    const fresh = doc.createNode({});
    carryComments(sinks, fresh);
    doc.set("sinks", fresh);
    changed = true;
  }
  const sinkValue = doc.getIn(["sinks", defaultSink]);
  if (sinkValue === undefined || sinkValue === null) {
    const scaffold = doc.createNode(scaffoldForSink(defaultSink));
    carryComments(doc.getIn(["sinks", defaultSink], true), scaffold);
    doc.setIn(["sinks", defaultSink], scaffold);
    changed = true;
  }
  // Opt-in only, and this is the ONLY place that writes sync_export: when
  // `syncExport` is omitted (the default `init` path), any existing
  // sync_export block is passed through untouched. config.ts's loadConfig
  // reads this exact `sync_export` shape (see parseSyncExportBlock).
  // Comparison and write are per field (path, origin, peer_paths), never of
  // the block as a whole: an existing block that spells the same values in a
  // different key order, with comments or with keys init does not know, is
  // left byte-for-byte alone, and changing one field keeps the rest of the
  // block's comments and its unknown keys. A `peer_paths` the request does
  // not ask for is removed, as a whole-block write always did.
  if (syncExport) {
    const wanted: Record<string, unknown> = {
      path: syncExport.path,
      origin: syncExport.origin,
    };
    if (syncExport.peerPaths && syncExport.peerPaths.length) {
      wanted.peer_paths = syncExport.peerPaths;
    }
    const block = doc.getIn(["sync_export"], true);
    if (!isMap(block)) {
      // Absent, null or not a mapping: there is no field to compare with, so
      // the block is created. A null node keeps its comments (a
      // `sync_export: # note` line or a commented-out block), like `sinks`.
      const fresh = doc.createNode({});
      carryComments(block, fresh);
      doc.set("sync_export", fresh);
      changed = true;
    }
    for (const key of ["path", "origin", "peer_paths"] as const) {
      const value = wanted[key];
      if (value === undefined) {
        if (doc.hasIn(["sync_export", key])) {
          doc.deleteIn(["sync_export", key]);
          changed = true;
        }
        continue;
      }
      const prev = doc.getIn(["sync_export", key], true);
      const prevJson = isNode(prev) ? JSON.stringify(prev.toJSON()) : undefined;
      if (prevJson === JSON.stringify(value)) continue;
      const next = doc.createNode(value);
      // The field's own comments are its owner's, not init's to drop.
      if (isNode(prev)) {
        if (prev.commentBefore) next.commentBefore = prev.commentBefore;
        if (prev.comment) next.comment = prev.comment;
      }
      doc.setIn(["sync_export", key], next);
      changed = true;
    }
  }
  if (!changed) return existingYaml;
  try {
    return doc.toString({ lineWidth: 0 });
  } catch {
    // An alias without an anchor only fails here, and the library's message
    // names it.
    return refuse("it is not valid YAML (ALIAS_ERROR)");
  }
}

function scaffoldForSink(sink: InitDefaultSink): Record<string, unknown> {
  switch (sink) {
    case "markdown-file":
      return {};
    case "stdout-json":
      return {};
    case "github-issues":
      return { repo: "owner/repo", labels: ["friction"] };
    case "agent-tasks":
      return {
        mode: "rest",
        apiBase: "https://agent-tasks.example.test",
        projectId: "<uuid>",
      };
    case "linear":
      return { teamId: "<team-uuid>", state: "Backlog" };
  }
}

const STOP_HOOK = {
  type: "command",
  command: "friction-log scan --silent --stdin-payload",
};

/** Adds the friction-log Stop-hook to a Claude Code settings.json. Every key
 * of the user's document is kept. Throws InitRefusalError instead of dropping
 * anything: when the text is not strict JSON (Claude Code tolerates comments
 * and trailing commas, JSON.parse does not), is not an object, or carries a
 * `hooks`, `hooks.Stop` or Stop-group `hooks` of the wrong type. A missing or
 * whitespace-only document starts from `{}`. */
export function mergeStopHook(
  existingJson: string,
  label = "settings.json",
): string {
  const refuse = (why: string): never => {
    throw new InitRefusalError(
      `init: refusing to change ${label}: ${why}. Nothing was written.`,
      `Add the Stop-hook by hand (inside "hooks"."Stop", in a group with an ` +
        `empty "matcher"):\n` +
        JSON.stringify(
          { type: "command", command: STOP_HOOK.command },
          null,
          2,
        ),
    );
  };
  let parsed: Record<string, unknown> = {};
  if (existingJson.trim()) {
    let tmp: unknown;
    try {
      tmp = JSON.parse(existingJson);
    } catch (err) {
      return refuse(
        `it is not strict JSON (${describeJsonError(err)}); comments and trailing commas are not supported`,
      );
    }
    if (!tmp || typeof tmp !== "object" || Array.isArray(tmp)) {
      return refuse("its top level is not a JSON object");
    }
    parsed = tmp as Record<string, unknown>;
  }
  if (
    "hooks" in parsed &&
    (!parsed.hooks ||
      typeof parsed.hooks !== "object" ||
      Array.isArray(parsed.hooks))
  ) {
    return refuse('"hooks" is not an object');
  }
  const hooks = (parsed.hooks ?? {}) as Record<string, unknown>;
  if ("Stop" in hooks && !Array.isArray(hooks.Stop)) {
    return refuse('"hooks.Stop" is not an array');
  }
  const stopEntries = (hooks.Stop ?? []) as Array<Record<string, unknown>>;
  let group = stopEntries.find(
    (e) =>
      e &&
      typeof e === "object" &&
      !Array.isArray(e) &&
      (!("matcher" in e) || e.matcher === ""),
  );
  if (!group) {
    group = { matcher: "", hooks: [] };
    stopEntries.push(group);
  }
  if ("hooks" in group && !Array.isArray(group.hooks)) {
    return refuse(
      'a "hooks.Stop" group has a "hooks" value that is not an array',
    );
  }
  const groupHooks = (group.hooks ?? []) as Array<Record<string, unknown>>;
  if (groupHooks.some((h) => h?.command === STOP_HOOK.command)) {
    // Already installed: leave the user's file exactly as it is instead of
    // re-serialising it.
    return existingJson;
  }
  groupHooks.push({ ...STOP_HOOK });
  group.hooks = groupHooks;
  hooks.Stop = stopEntries;
  parsed.hooks = hooks;
  return JSON.stringify(parsed, null, 2) + "\n";
}

/** Placeholder values init scaffolds for a sink that still has to be filled
 * in by hand. A section holding any of them cannot be filed through yet. */
const SCAFFOLD_PLACEHOLDERS = new Set<unknown>([
  "owner/repo",
  "https://agent-tasks.example.test",
  "<uuid>",
  "<team-uuid>",
]);

/** Looks at the values directly in the section, where init scaffolds them, as
 * loadConfig reads them: aliases resolved, comments dropped, a `<<` key not
 * merged. Parser warnings are off, because they quote the config's text. */
function sinkSectionNeedsFillIn(
  configYaml: string,
  sink: InitDefaultSink,
): boolean {
  let section: unknown;
  try {
    section = parseYaml(configYaml, { logLevel: "error" })?.sinks?.[sink];
  } catch {
    return false;
  }
  return Object.values(section ?? {}).some((v) => SCAFFOLD_PLACEHOLDERS.has(v));
}

/** The next steps of the full `init` path: it always handled `config.yml`, so
 * the first line always reports it. The `--stop-hook-only` path never reads or
 * writes the config and builds its own lines instead. */
function buildNextSteps(
  sink: InitDefaultSink,
  configPath: string,
  stopHook: string | null,
  syncExport?: InitSyncExportInput,
  missingClaudeHome: string | null = null,
  needsFillIn = false,
): string[] {
  const out: string[] = [];
  out.push(`Configuration written to ${sanitizeForTerminalLine(configPath)}.`);
  out.push(`Default sink: ${sink}.`);
  if (stopHook) {
    out.push(
      `Stop-hook installed at ${sanitizeForTerminalLine(stopHook)}; new sessions auto-scan on close.`,
    );
  } else if (missingClaudeHome !== null) {
    out.push(
      `Stop-hook not installed: --install-stop-hook was given but the Claude Code directory ${sanitizeForTerminalLine(missingClaudeHome)} does not exist. It is looked up under CLAUDE_HOME (default ~/.claude): create it or set CLAUDE_HOME, then re-run "init --install-stop-hook", or run "friction-log scan" manually at end of session.`,
    );
  } else {
    out.push(
      `Stop-hook not installed. Run "friction-log scan" manually at end of session, or re-run "init" later.`,
    );
  }
  if (syncExport) {
    out.push(
      `sync-export configured: origin=${sanitizeForTerminalLine(syncExport.origin)}, writes to ${sanitizeForTerminalLine(syncExport.path)} after every mutation.`,
    );
  }
  out.push("Quick smoke:");
  out.push(
    `  friction-log log --title "first friction" --tool "demo" --category tool-error`,
  );
  out.push(`  friction-log list`);
  if (needsFillIn) {
    out.push(
      `  Fill in sinks.${sink} in ${sanitizeForTerminalLine(configPath)} first.`,
    );
  } else {
    out.push(`  friction-log file 1 --sink ${sink}`);
  }
  return out;
}

/** Minimal readline-based prompter so init has no new runtime dep. */
function readlinePrompter(): Prompter {
  return {
    async select(question, choices, def) {
      const rl = await loadReadline();
      try {
        const list = choices
          .map((c, i) => `  ${i + 1}) ${c}${c === def ? " (default)" : ""}`)
          .join("\n");
        const prompt = `${question}\n${list}\nChoice [${def ?? choices[0]}]: `;
        const raw = (await askOrEnd(rl, prompt)).trim();
        if (!raw) return def ?? choices[0];
        const asIdx = Number(raw);
        if (Number.isInteger(asIdx) && asIdx >= 1 && asIdx <= choices.length) {
          return choices[asIdx - 1];
        }
        if (choices.includes(raw)) return raw;
        process.stderr.write(
          `(invalid choice "${sanitizeForTerminalLine(raw)}"; using ${def ?? choices[0]})\n`,
        );
        return def ?? choices[0];
      } finally {
        rl.close();
      }
    },
    async confirm(question, def = true) {
      const rl = await loadReadline();
      try {
        const hint = def ? "Y/n" : "y/N";
        const raw = (await askOrEnd(rl, `${question} [${hint}]: `))
          .trim()
          .toLowerCase();
        if (!raw) return def;
        if (raw === "y" || raw === "yes") return true;
        if (raw === "n" || raw === "no") return false;
        return def;
      } finally {
        rl.close();
      }
    },
  };
}

/** Fixed text (no path or file content in it), one line, and honest: both
 * questions are asked before `init` writes anything. */
const NO_ANSWER_MESSAGE =
  `init: no answer came: stdin ended before a question was answered, so nothing was written. ` +
  `Re-run with --yes (asks nothing: --sink or the detected sink, and no Stop-hook offer) ` +
  `or --stop-hook-only (installs only the Claude Code Stop-hook), or answer the prompts on a terminal.`;

/** Raised when a question can get no answer any more because stdin ended. */
class InitNoAnswerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InitNoAnswerError";
  }
}

/** The one question helper: it hands back the answer, or fails as soon as the
 * interface closes.
 *
 * `rl.question` never settles when stdin ends: the promise stays pending, the
 * event loop empties and Node exits 0, so `init` looked like it had finished
 * its work while it had asked one question, got no answer and written nothing.
 * The `close` event is the only signal that no answer can arrive, so the
 * question races it. Whichever settles first wins, because closing the
 * interface after an answer emits `close` too, and that must not turn an
 * answered question into a failure.
 *
 * The two failures are not the same news. A question that fails on its own
 * (an `AbortError`, which a terminal answers with Ctrl+C or Ctrl+D) says what
 * the questioner did and keeps its own message; only a close that brings no
 * error of its own means that input ended and no answer can arrive, which is
 * what NO_ANSWER_MESSAGE is for. Both can land in one turn of the loop, so the
 * close-based failure waits one turn: an error the question raised in that
 * turn wins, an input that merely ended raises none and gets NO_ANSWER_MESSAGE
 * when the turn is over. A pending `setImmediate` keeps the loop alive, so the
 * process still cannot exit 0 on an unanswered question. */
function askOrEnd(rl: ReadlineLike, question: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    rl.once("close", () => {
      setImmediate(() => fail(new InitNoAnswerError(NO_ANSWER_MESSAGE)));
    });
    rl.question(question).then(
      (answer) => {
        if (settled) return;
        settled = true;
        resolve(answer);
      },
      (err: unknown) =>
        fail(err instanceof Error ? err : new Error(String(err))),
    );
  });
}

type ReadlineLike = {
  question: (q: string) => Promise<string>;
  close: () => void;
  once: (event: "close", listener: () => void) => unknown;
};

async function loadReadline(): Promise<ReadlineLike> {
  const readline = await import("node:readline/promises");
  return readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
}
