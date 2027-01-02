#!/usr/bin/env node
import process from "node:process";
import { Command, CommanderError, Option } from "commander";
import { intakeFile } from "./adapters/file.js";
import { intakeGithub } from "./adapters/github.js";
import { runApproveCheck } from "./approve/index.js";
import { holdsToken, readToken, TOKEN_VARIABLE } from "./cli-host.js";
import { maskOptionValues } from "./cli-output.js";
import { closureNotice, runClosure } from "./closure/index.js";
import { runDoctor } from "./doctor/verb.js";
import { runDrift } from "./drift/index.js";
import {
  DigestError,
  computeProbeDigest,
  computeSpecDigest,
  describeDigestError,
  digestExitCode,
} from "./canonical/index.js";
import { GitTimeoutSettingError, defaultGitTimeoutMs } from "./git/timeout.js";
import { IntakeError } from "./intake/index.js";
import { runInitCommand } from "./init/verb.js";
import { runPlanEvidence } from "./plan-evidence/index.js";
import { ACKS_FILE, lintSpecDir, writeAck } from "./lint/index.js";
import { repoCheck } from "./repo/index.js";
import {
  answerSpecDir,
  archiveColdRead,
  bindSpecDir,
  commentDraft,
  proposeSpecDir,
  questionsSpecDir,
  sourceLinesSpecDir,
  sourceLinesJson,
  sourceLinesText,
  statusSpecDir,
  writeCommentDraft,
  type AnswerRequest,
} from "./state/index.js";
import { readGateVersion, reportLine } from "./gate-version.js";
import { escapeMessage } from "./terminal-text.js";
import { runTriage, triageExitCode } from "./triage/index.js";
import {
  ExportError,
  checkSlicerReturn,
  exportSpecDir,
} from "./exporters/index.js";
import { shownJsonValue, shownLines, shownText } from "./token-variable.js";

// Everything this program writes to a stream goes through one of the four
// writers below, and no other code of `src` writes to one (the lint refuses
// it, see eslint.config.mjs). They are where the token of GITHUB_TOKEN is
// withheld, so the code behind them works on real paths and names.

/**
 * The one way a message reaches stderr, the parser's own errors included:
 * text from a repository is in many of them, and no control or format
 * character of it, newline and tab aside, is written as itself. A line that
 * holds the token is withheld (see `shownLines`).
 */
function writeErr(text: string): void {
  // eslint-disable-next-line no-restricted-syntax -- the stderr writer
  process.stderr.write(escapeMessage(shownLines(text)));
}

/**
 * Data the operator asked to print, written as it is: the `export` briefing,
 * which withholds the paths it puts in itself, and the listing of
 * `source-lines`. Every other output takes one of the other writers.
 */
function writeData(text: string): void {
  // eslint-disable-next-line no-restricted-syntax -- the stdout writer
  process.stdout.write(text);
}

/** As `writeErr`, for a text on stdout. */
function writeText(text: string): void {
  writeData(escapeMessage(shownLines(text)));
}

/**
 * One JSON report line: each field is withheld by itself before the report is
 * serialised (see `shownJsonValue`).
 */
function writeReport(report: object): void {
  writeData(reportLine(report, shownJsonValue));
}

const program = new Command();

program
  .name("spec-gate")
  .description(
    "Turn a ticket or intent into a checked, reviewable spec and test plan " +
      "before implementation starts.",
  )
  .version(readGateVersion())
  .helpOption("-h, --help", "display help for spec-gate")
  .showHelpAfterError()
  // No error line of the parser, here or in a verb created below (they
  // inherit this), repeats the value of an option. Set before the verbs.
  .configureOutput({
    outputError: (text, write) => write(maskOptionValues(text)),
    writeErr,
    writeOut: writeText,
  })
  .allowExcessArguments(false);

// The verbs that can start git. They read the time limit of a git call from
// SPEC_GATE_GIT_TIMEOUT (30 seconds without it); a value that is refused stops
// the verb here, before its first git call, with exit 2 and a message that
// names the setting and not its value. The two intake verbs resolve the limit
// themselves, because they have the flag `--git-timeout` as well.
const GIT_VERBS: ReadonlySet<string> = new Set([
  "digest",
  "lint",
  "propose",
  "bind",
  "answer",
  "coldread",
  "repo-check",
  "export",
  "closure",
  "drift",
  "doctor",
  "plan-evidence",
  "approve-check",
]);

program.hook("preAction", (_program, action) => {
  // `coldread archive` is the one verb below a group that starts git.
  const verb =
    action.parent === program
      ? action.name()
      : action.parent?.parent === program
        ? action.parent.name()
        : "";
  if (!GIT_VERBS.has(verb)) return;
  try {
    defaultGitTimeoutMs(process.env);
  } catch (err) {
    if (!(err instanceof GitTimeoutSettingError)) throw err;
    writeErr(`spec-gate: ${err.message}\n`);
    throw new CommanderError(2, "spec-gate.badGitTimeout", err.message);
  }
});

function collectPath(value: string, previous: string[]): string[] {
  return [...previous, value];
}

const intake = program
  .command("intake")
  .description(
    "create <root>/<id>/source/ from a source, <root> being the spec root (default specs/)",
  );

// Usage errors of this command (a missing --id or <path>, an unknown option)
// and an unexpected exception in the action exit 2, like every other error:
// exit 1 belongs to drift alone. exitOverride makes commander throw instead
// of calling process.exit(1); the usage message is written to stderr before
// the throw, and a help or version request arrives as a CommanderError whose
// exitCode is 0 and stays 0.
intake
  .command("file <path>")
  .description(
    "create <root>/<id>/source/ in the target repository from a local file, <root> being the spec root: specs_root in .spec-gate/config.yaml at the fetched base commit, default specs/",
  )
  .requiredOption("--id <spec-id>", "the spec ID to create")
  .option(
    "--repo <dir>",
    "the target repository (default: the git toplevel of the current directory)",
  )
  .option(
    "--remote <name>",
    "the remote whose default branch sets base_commit and commands_ref",
    "origin",
  )
  .option(
    "--branch <name>",
    "the branch of that remote whose head sets base_commit and commands_ref (default: the remote's default branch)",
  )
  .option(
    "--git-timeout <seconds>",
    "the timeout of every git call, a whole number from 1 to 3600 (default: SPEC_GATE_GIT_TIMEOUT, else 15)",
  )
  .option("--author <name>", "the author recorded on the body section")
  .option(
    "--attach <path>",
    "record a local attachment by name, hash, size and type; repeatable; the file is never copied",
    collectPath,
    [],
  )
  .option("--no-raw", "do not write ticket.md and record raw: false")
  .option(
    "--check",
    "compare the file with the recorded source: exit 0 when unchanged, 1 on drift, 2 on an error; writes nothing and does not fetch, so it looks under the spec root of the working tree (specs_root in .spec-gate/config.yaml, default specs/)",
  )
  .addOption(
    new Option(
      "--carry-from <spec-id>",
      "carry the greenfield draft spec <root>/<spec-id>/ of the same repository over: copies spec.md (new id, base_commit and commands_ref only), testplan.yaml, bindings.yaml, and questions.json and triage.json when present; the file must be the old source",
    ).conflicts("check"),
  )
  .exitOverride((err: CommanderError) => {
    throw err;
  })
  .action(
    async (
      filePath: string,
      opts: {
        id: string;
        repo?: string;
        remote: string;
        branch?: string;
        author?: string;
        attach: string[];
        raw: boolean;
        check: boolean;
        gitTimeout?: string;
        carryFrom?: string;
      },
    ) => {
      try {
        const run = await intakeFile({
          carryFrom: opts.carryFrom,
          gitTimeout: opts.gitTimeout,
          sourcePath: filePath,
          id: opts.id,
          repo: opts.repo,
          remote: opts.remote,
          ...(opts.branch === undefined ? {} : { branch: opts.branch }),
          author: opts.author,
          attach: opts.attach,
          raw: opts.raw,
          check: opts.check,
        });
        if (run.stdout !== "") writeReport(JSON.parse(run.stdout) as object);
        process.exitCode = run.exitCode;
      } catch (err) {
        if (!(err instanceof IntakeError)) throw err;
        // A message of this verb names the source, the repository and the
        // attachments as they were given. The rest is asked here and not left
        // to the writer, which would withhold the code with it.
        const detail = err.message.slice(err.code.length + 2);
        writeErr(`spec-gate: ${err.code}: ${shownText(detail)}\n`);
        process.exitCode = 2;
      }
    },
  );

// `intake github` reads one GitHub issue and its comments and creates the
// same `specs/<id>/source/` from them: `GET` only, no option that could send
// anything else, and no link in the issue is followed. Its usage errors and
// every refusal exit 2 like `intake file` does, and the token is read from
// the environment variable `GITHUB_TOKEN` and from nowhere else (there is no
// option for it, so a `--token` given by mistake is an unknown option and is
// not echoed).
const TOKEN_IN_OUTPUT_LINE =
  `spec-gate: token-in-output: an output of intake github would hold the ` +
  `token read from ${TOKEN_VARIABLE}; it is not printed and nothing is written`;
intake
  .command("github <issue>")
  .description(
    "create <root>/<id>/source/ in the target repository from one GitHub issue, read-only, <root> being the spec root at the fetched base commit (default specs/): " +
      "the title, the body and the comments become the sections of ticket.md; <issue> is <owner>/<name>#<number> " +
      "or, with --github-repo, the issue number alone; the token is read from GITHUB_TOKEN only " +
      "and an empty value reads unauthenticated",
  )
  .requiredOption("--id <spec-id>", "the spec ID to create")
  .option(
    "--repo <dir>",
    "the target repository (default: the git toplevel of the current directory)",
  )
  .option(
    "--remote <name>",
    "the remote whose default branch sets base_commit and commands_ref",
    "origin",
  )
  .option(
    "--branch <name>",
    "the branch of that remote whose head sets base_commit and commands_ref (default: the remote's default branch)",
  )
  .option(
    "--git-timeout <seconds>",
    "the timeout of every git call, a whole number from 1 to 3600 (default: SPEC_GATE_GIT_TIMEOUT, else 15)",
  )
  .option(
    "--github-repo <owner/name>",
    "the repository the issue number in <issue> belongs to",
  )
  .option(
    "--api-url <url>",
    "the API root of the host (default: https://api.github.com); https, or http for a loopback host",
  )
  .option("--no-raw", "do not write ticket.md and record raw: false")
  .exitOverride((err: CommanderError) => {
    throw err;
  })
  .action(
    async (
      issue: string,
      opts: {
        id: string;
        repo?: string;
        remote: string;
        branch?: string;
        gitTimeout?: string;
        githubRepo?: string;
        apiUrl?: string;
        raw: boolean;
      },
    ) => {
      // No output of this command may hold the token, whatever path named
      // it: the command prints nothing on stdout, every stderr text goes past
      // `holdsToken` before it is written, and a hit is replaced by the one
      // fixed line below (the same guard `withoutToken` of
      // `src/approve/verb.ts` gives the approval check).
      const token = readToken(process.env);
      try {
        const run = await intakeGithub({
          issue,
          id: opts.id,
          repo: opts.repo,
          remote: opts.remote,
          raw: opts.raw,
          ...(opts.branch === undefined ? {} : { branch: opts.branch }),
          ...(opts.gitTimeout !== undefined
            ? { gitTimeout: opts.gitTimeout }
            : {}),
          ...(opts.githubRepo !== undefined
            ? { githubRepo: opts.githubRepo }
            : {}),
          ...(opts.apiUrl !== undefined ? { apiUrl: opts.apiUrl } : {}),
        });
        // A successful intake prints nothing: its only outputs are the
        // files it wrote, which the adapter checks for the token itself.
        process.exitCode = run.exitCode;
      } catch (err) {
        if (!(err instanceof IntakeError)) throw err;
        const line = `spec-gate: ${err.message}`;
        writeErr(`${holdsToken(line, token) ? TOKEN_IN_OUTPUT_LINE : line}\n`);
        process.exitCode = 2;
      }
    },
  );

/**
 * The one stderr line of a run in probe mode: the probe file and the digest
 * of its bytes, and that the result is no input of a gate.
 */
function probeStamp(
  verb: "digest" | "lint",
  probe: { file: string; sha256: string },
): string {
  const what = verb === "digest" ? "this digest" : "this report";
  return `spec-gate ${verb}: probe mode: the command set was read from ${probe.file} (${probe.sha256}), not from .spec-gate/commands.yaml at commands_ref; ${what} is not valid for propose, approve-check, export or closure\n`;
}

// `digest` and `triage` follow the exit codes of `lint`: 0 for a clean run, 1
// for a run that completed with errors in the content of its input, 2 for a
// usage error, an input that cannot be read and a git failure. exitOverride
// makes commander throw instead of calling process.exit(1); the outer catch
// below maps a usage error to 2.
program
  .command("digest")
  .description(
    "print the digest of the normative layer of a spec directory " +
      "(sha256:<hex>); prints nothing on any error and exits 1 when an input's content is invalid, " +
      "2 when an input cannot be read, git fails or the usage is wrong",
  )
  .argument("<spec-dir>", "directory with spec.md and testplan.yaml")
  .option(
    "--repo <path>",
    "git work tree to read .spec-gate/commands.yaml from at commands_ref " +
      "(default: the git top level of <spec-dir>); its git directory must be <top level>/.git " +
      "or lie outside the work tree",
  )
  .option(
    "--probe-commands <path>",
    "probe mode: read the command set from this file in the work tree of the repository instead of " +
      ".spec-gate/commands.yaml at commands_ref; stdout stays the digest line and one stderr line names the file " +
      "and its sha256. A probe digest is never valid for propose, approve-check, export or closure",
  )
  .exitOverride((err: CommanderError) => {
    throw err;
  })
  .action(
    (specDir: string, options: { repo?: string; probeCommands?: string }) => {
      try {
        if (options.probeCommands === undefined) {
          const digest = computeSpecDigest(specDir, { repo: options.repo });
          writeText(`${digest}\n`);
          return;
        }
        const run = computeProbeDigest(specDir, {
          ...(options.repo !== undefined ? { repo: options.repo } : {}),
          probeCommands: options.probeCommands,
        });
        writeText(`${run.digest}\n`);
        writeErr(probeStamp("digest", run.probe));
      } catch (err) {
        if (!(err instanceof DigestError)) throw err;
        writeErr(describeDigestError(err));
        process.exitCode = digestExitCode(err);
      }
    },
  );

program
  .command("triage")
  .description(
    "Derive the triage class from <spec-dir>/triage.json and write it back; " +
      "exits 0 when written, 1 when triage.json is not valid, 2 on a file that cannot be read (missing, over 4 MiB, not valid UTF-8, a link), a refused write or a usage error.",
  )
  .argument("<spec-dir>", "directory that holds triage.json")
  .exitOverride((err: CommanderError) => {
    throw err;
  })
  .action((specDir: string) => {
    const result = runTriage(specDir);
    if (result.ok) {
      writeReport(result.report);
      return;
    }
    writeErr(`${result.message}\n`);
    for (const error of result.errors ?? []) {
      const at = error.line === undefined ? "" : ` (line ${error.line})`;
      writeErr(`  ${error.code} at ${error.path}: ${error.message}${at}\n`);
    }
    process.exitCode = triageExitCode(result);
  });

// `lint` and `lint-ack` exit 0 or 1 only for a result (a clean report or one
// with findings, a written ack), and 2 for everything else: a usage error, a
// spec directory that is not one, a refused write, an unexpected exception.
// exitOverride makes commander throw instead of calling process.exit(1); the
// outer catch below maps that to 2 and keeps 0 for help.
program
  .command("lint")
  .description(
    "check a spec directory and print one JSON report line " +
      "(spec-gate-lint/1); exits 0 without errors, 1 with findings, 2 on usage errors",
  )
  .argument("<spec-dir>", "directory with spec.md and testplan.yaml")
  .option("--strict", "unacknowledged warnings fail the run, like errors")
  .option(
    "--final",
    "check as at approval: rules gated on status proposed apply whatever the status",
  )
  .addOption(
    new Option(
      "--profile <profile>",
      "profile to use when triage.json gives none; an error when it disagrees with triage.json",
    ).choices(["light", "full"]),
  )
  .option(
    "--config <path>",
    "a .spec-gate/config.yaml-format file for the rules that read repo-wide settings; " +
      "not allowed with --default-ref or --base (the config is read at the reference commit then)",
  )
  .option(
    "--repo <dir>",
    "the trusted checkout root for the reference-state rules; required with --default-ref and --base, " +
      "never discovered from <spec-dir>, which must lie inside it",
  )
  .option(
    "--default-ref <ref>",
    "full ref name under refs/ of the fetched target branch of the pull request " +
      "(for example refs/remotes/origin/main when it targets main), " +
      "the reference commit for the ancestry checks; a change is measured from the one merge base of HEAD and it " +
      "(several, none or a shallow repository is a usage error); resolved offline, never fetched. " +
      "Must be a remote-tracking ref (or the event's base) the spec author cannot move, never a local branch " +
      "or the pull request head. Needs --repo. Without --default-ref and --base the git rules are skipped (no-git)",
  )
  .option(
    "--base <commit>",
    "full commit id of the pull request base from the host event: validated only, it must be an ancestor of " +
      "(or equal to) the --default-ref commit and measures nothing. Needs --repo and --default-ref",
  )
  .option(
    "--probe-commands <path>",
    "probe mode: read the command set from this file in the work tree of --repo instead of " +
      ".spec-gate/commands.yaml at commands_ref, and the cold read from review/coldread.probe.md; needs git inputs. " +
      "The report carries probe and probe_commands_sha256 and is never valid for propose, approve-check, export or closure",
  )
  .exitOverride((err: CommanderError) => {
    throw err;
  })
  .action(
    (
      specDir: string,
      options: {
        strict?: boolean;
        final?: boolean;
        profile?: "light" | "full";
        config?: string;
        repo?: string;
        defaultRef?: string;
        base?: string;
        probeCommands?: string;
      },
    ) => {
      const result = lintSpecDir(specDir, {
        ...(options.probeCommands !== undefined
          ? { probeCommands: options.probeCommands }
          : {}),
        strict: options.strict,
        final: options.final,
        profile: options.profile,
        configPath: options.config,
        git: {
          repo: options.repo,
          defaultRef: options.defaultRef,
          base: options.base,
        },
      });
      if (!result.ok) {
        writeErr(`spec-gate: ${result.message}\n`);
        process.exitCode = 2;
        return;
      }
      if (result.probe !== undefined) {
        writeErr(probeStamp("lint", result.probe));
      }
      writeReport(result.report);
      process.exitCode = result.report.ok ? 0 : 1;
    },
  );

program
  .command("lint-ack")
  .description(
    "acknowledge warnings: append { rule, id, reason } for each id to <spec-dir>/acks.yaml " +
      "in one write; exits 0 when written, 2 on any refusal (nothing is written then)",
  )
  .argument("<spec-dir>", "directory with spec.md and testplan.yaml")
  .argument("<rule>", "the warning rule to acknowledge")
  .argument(
    "<id...>",
    "the IDs the warnings are about, or the rule's target; one entry per ID",
  )
  .requiredOption("--reason <text>", "why the warning is accepted (one line)")
  .exitOverride((err: CommanderError) => {
    throw err;
  })
  .action(
    (
      specDir: string,
      rule: string,
      ids: string[],
      options: { reason: string },
    ) => {
      const result = writeAck(specDir, rule, ids, options.reason);
      if (!result.ok) {
        writeErr(`spec-gate: ${result.message}\n`);
        process.exitCode = 2;
        return;
      }
      if (result.normalised) {
        writeErr(
          `spec-gate: lint-ack: ${ACKS_FILE} was rewritten as a block list; its comments were dropped\n`,
        );
      }
      for (const id of ids) {
        writeText(`acknowledged ${rule} ${id}\n`);
      }
    },
  );

// `propose` and `bind` follow the exit codes of `lint` and `lint-ack`: 0 for
// a result that was written, 1 for a final lint with findings (propose only;
// the report goes to stdout and nothing is written), 2 for a usage error, a
// refusal or an unexpected exception.
program
  .command("propose")
  .description(
    "move a draft spec to proposed: refuse unless spec.md, bindings.yaml, testplan.yaml and, when present, " +
      "review/coldread.md, triage.json, questions.json, source/meta.json, acks.yaml and the files of evidence/ " +
      "are the committed files at HEAD, run the final lint with the git inputs, " +
      "then set status: proposed and create bindings.log; exits 0 when written, 1 when the final lint has findings, " +
      "2 on any refusal",
  )
  .argument(
    "<spec-dir>",
    "directory with spec.md, testplan.yaml and bindings.yaml, committed at HEAD",
  )
  .option(
    "--repo <dir>",
    "the trusted checkout root, as for lint; required with --default-ref and --base",
  )
  .option(
    "--default-ref <ref>",
    "full ref name of the fetched target branch, as for lint; required",
  )
  .option(
    "--base <commit>",
    "full commit id of the pull request base, as for lint: validated only, needs --default-ref",
  )
  .exitOverride((err: CommanderError) => {
    throw err;
  })
  .action(
    (
      specDir: string,
      options: { repo?: string; defaultRef?: string; base?: string },
    ) => {
      const result = proposeSpecDir(specDir, {
        repo: options.repo,
        defaultRef: options.defaultRef,
        base: options.base,
      });
      if (result.kind === "refused") {
        writeErr(`spec-gate: ${result.message}\n`);
        process.exitCode = 2;
        return;
      }
      if (result.kind === "findings") {
        writeReport(result.report);
        process.exitCode = 1;
        return;
      }
      writeText(`proposed ${result.spec} at ${result.commit}\n`);
    },
  );

program
  .command("bind")
  .description(
    "change the binding of one test-plan row of a proposed spec: append the full new binding to " +
      "bindings.log and rewrite bindings.yaml. A field given (--selector, --file, --fixtures, " +
      "--notes) replaces that field; a field not given keeps the value it has in bindings.yaml as " +
      "it is in the work tree; --clear <field> removes one. Exits 0 when written, 2 on any refusal",
  )
  .argument(
    "<spec-dir>",
    "directory with spec.md, testplan.yaml, bindings.yaml and bindings.log",
  )
  .argument(
    "<tp-id>",
    "the TP ID whose binding changes; it must exist in testplan.yaml and bindings.yaml",
  )
  .requiredOption("--status <status>", "the binding status, new or existing")
  .option("--selector <selector>", "the test selector")
  .option("--file <path>", "the repo-relative test file")
  .option(
    "--fixtures <path>",
    "a repo-relative fixture path; repeatable; replaces the whole list, not given keeps it",
    collectPath,
    [],
  )
  .option("--notes <text>", "a free note on the binding")
  .option(
    "--clear <field>",
    "remove selector, file, fixtures or notes from the new binding; repeatable",
    collectPath,
    [],
  )
  .exitOverride((err: CommanderError) => {
    throw err;
  })
  .action(
    (
      specDir: string,
      tp: string,
      options: {
        status: string;
        selector?: string;
        file?: string;
        fixtures: string[];
        notes?: string;
        clear: string[];
      },
    ) => {
      const result = bindSpecDir(specDir, tp, options);
      if (!result.ok) {
        writeErr(`spec-gate: ${result.message}\n`);
        process.exitCode = 2;
        return;
      }
      writeText(`bound ${result.tp} (entry ${result.seq})\n`);
    },
  );

// `repo-check` follows the exit codes of `lint`: 0 for a clean report, 1 for
// a report with findings, 2 for a usage error, a git failure or an
// unexpected exception.
program
  .command("repo-check")
  .description(
    "check that no protected spec at the diff base (a spec.md anywhere in the tree that is not a draft or has a " +
      "bindings.log) disappears, changes its id, goes back to draft or loses its log at HEAD; prints one JSON " +
      "report line (spec-gate-repo-check/1); exits 0 without findings, 1 with findings, 2 on usage errors. " +
      "Run it on every pull request, not only on spec pull requests",
  )
  .requiredOption(
    "--repo <dir>",
    "the trusted checkout root, as for lint; never discovered",
  )
  .option(
    "--default-ref <ref>",
    "full ref name of the fetched target branch, as for lint; required, the diff base is the one merge base of HEAD and it",
  )
  .option(
    "--base <commit>",
    "full commit id of the pull request base, as for lint: must lie on --default-ref and measures nothing",
  )
  .exitOverride((err: CommanderError) => {
    throw err;
  })
  .action((options: { repo: string; defaultRef?: string; base?: string }) => {
    const result = repoCheck({
      repo: options.repo,
      defaultRef: options.defaultRef,
      base: options.base,
    });
    if (!result.ok) {
      writeErr(`spec-gate: ${result.message}\n`);
      process.exitCode = 2;
      return;
    }
    writeReport(result.report);
    process.exitCode = result.report.ok ? 0 : 1;
  });

// `export` follows the exit codes of `lint`: 0 for a result (a printed
// briefing, a return that names every id), 1 when a checked return is
// missing ids, 2 for a usage error and every refusal (a spec that is not
// merged unchanged on the default branch, a format or a file that cannot
// be read).
program
  .command("export")
  .description(
    "--format ow: print the deterministic slicer briefing of a proposed spec merged unchanged " +
      "on the default branch; --check: verify that a slicer return names every qualified AC and TP id " +
      "of a spec; exits 0 on a complete result, 1 when a checked return misses ids, 2 on any refusal",
  )
  .argument(
    "<spec-dir>",
    "directory with spec.md, testplan.yaml and bindings.yaml",
  )
  .addOption(
    new Option(
      "--format <format>",
      "print the briefing in this format; ow is the only format; needs --repo and --default-ref",
    ).choices(["ow"]),
  )
  .option(
    "--repo <dir>",
    "the trusted checkout root, as for lint; required with --format",
  )
  .option(
    "--default-ref <ref>",
    "full ref name of the default branch (for example refs/remotes/origin/main): " +
      "the spec.md, testplan.yaml and bindings.yaml of the work tree must be byte-equal to the copies " +
      "at that commit and the status must be proposed; required with --format",
  )
  .option(
    "--check <file>",
    "the slicer return to check: exit 0 when every qualified AC and TP id of <spec-dir> appears as a " +
      "whole token in a string field of at least one task, 1 with the missing ids listed; reads no git",
  )
  .exitOverride((err: CommanderError) => {
    throw err;
  })
  .action(
    (
      specDir: string,
      options: {
        format?: string;
        repo?: string;
        defaultRef?: string;
        check?: string;
      },
    ) => {
      try {
        if (options.check !== undefined) {
          if (
            options.format !== undefined ||
            options.repo !== undefined ||
            options.defaultRef !== undefined
          ) {
            throw new ExportError(
              "usage",
              "--check reads no repository and prints no briefing: remove --format, --repo and --default-ref",
            );
          }
          const outcome = checkSlicerReturn(specDir, options.check);
          if (!outcome.ok) {
            throw new ExportError(outcome.code, outcome.message);
          }
          for (const id of outcome.missing) {
            writeText(`missing ${id}\n`);
          }
          process.exitCode = outcome.missing.length === 0 ? 0 : 1;
          return;
        }
        const outcome = exportSpecDir(specDir, options);
        if (!outcome.ok) {
          throw new ExportError(outcome.code, outcome.message);
        }
        writeData(outcome.text);
      } catch (err) {
        if (!(err instanceof ExportError)) throw err;
        writeErr(`spec-gate: export: ${err.code}: ${err.message}\n`);
        process.exitCode = 2;
      }
    },
  );

// `questions`, `answer` and `status` follow the exit codes of `lint` and
// `lint-ack`: `questions` exits 0 with no unanswered question and 1 with
// one listed; `answer` exits 0 when the answer was written; `status` exits
// 0 for a report; every one exits 2 for a usage error and every refusal,
// including `questions --comment-draft` on a path that already exists.
program
  .command("questions")
  .description(
    "print one JSON line (spec-gate-questions/1) with a spec's unanswered questions in ID order " +
      "and their counts; exits 0 with none unanswered, 1 with one listed, 2 on usage errors or a file that does not load",
  )
  .argument(
    "<spec-dir>",
    "directory with spec.md and an optional questions.json",
  )
  .option(
    "--comment-draft <file>",
    "additionally write the unanswered questions as a Markdown comment draft into <file>, which must not exist yet; " +
      "nothing is posted and nothing is written when no question is unanswered",
  )
  .exitOverride((err: CommanderError) => {
    throw err;
  })
  .action((specDir: string, opts: { commentDraft?: string }) => {
    const result = questionsSpecDir(specDir);
    if (!result.ok) {
      writeErr(`${result.message}\n`);
      process.exitCode = 2;
      return;
    }
    const open = result.report.counts.unanswered > 0;
    if (opts.commentDraft !== undefined && open) {
      const draft = writeCommentDraft(
        opts.commentDraft,
        commentDraft(result.report.spec, result.report.questions),
      );
      if (!draft.ok) {
        writeErr(`${draft.message}\n`);
        process.exitCode = 2;
        return;
      }
    }
    writeReport(result.report);
    process.exitCode = open ? 1 : 0;
  });

program
  .command("answer")
  .description(
    "append one answer to <spec-dir>/questions.json for a draft spec, with the time taken from the clock " +
      "and the channel, author and optional comment URL recorded as provenance; a provisional answer can be answered again " +
      "or made final with --confirm; exits 0 when written, 2 on any refusal",
  )
  .argument(
    "<spec-dir>",
    "directory <root>/<name> under the spec root (specs_root in .spec-gate/config.yaml of the working tree, default specs/), with a draft spec.md and a questions.json",
  )
  .argument("<question-id>", "the QN-<n> question to answer")
  .option("--answer <text>", "the answer text")
  .option("--option <label>", "the label of the chosen option; needs --answer")
  .option(
    "--accept-recommended",
    "answer with the question's recommended option and take no text (no --answer); needs a question that carries one",
  )
  .addOption(
    new Option("--channel <channel>", "where the answer was given")
      .choices(["file", "chat", "comment"])
      .makeOptionMandatory(),
  )
  .requiredOption("--author <login>", "the login of the person who answered")
  .option(
    "--comment-url <url>",
    "the https URL of the comment that recorded the answer; needs --channel comment",
  )
  .option(
    "--provisional",
    "record the answer as provisional: a working answer that a person will confirm or replace; it can be answered again until it is confirmed",
  )
  .option(
    "--until <text>",
    "what a provisional answer waits for, one line; needs --provisional",
  )
  .option(
    "--confirm",
    "make the question's provisional answer final, keeping its text; takes no --answer, --accept-recommended, --option, --provisional or --until, still needs --channel and --author",
  )
  .exitOverride((err: CommanderError) => {
    throw err;
  })
  .action(
    (
      specDir: string,
      questionId: string,
      opts: {
        answer?: string;
        option?: string;
        acceptRecommended?: boolean;
        channel: string;
        author: string;
        commentUrl?: string;
        provisional?: boolean;
        until?: string;
        confirm?: boolean;
      },
    ) => {
      const request: AnswerRequest = {
        question: questionId,
        channel: opts.channel,
        author: opts.author,
        ...(opts.answer !== undefined ? { answer: opts.answer } : {}),
        ...(opts.option !== undefined ? { option: opts.option } : {}),
        ...(opts.acceptRecommended === true ? { acceptRecommended: true } : {}),
        ...(opts.commentUrl !== undefined
          ? { commentUrl: opts.commentUrl }
          : {}),
        ...(opts.provisional === true ? { provisional: true } : {}),
        ...(opts.until !== undefined ? { until: opts.until } : {}),
        ...(opts.confirm === true ? { confirm: true } : {}),
      };
      const result = answerSpecDir(specDir, request);
      if (!result.ok) {
        writeErr(`${result.message}\n`);
        process.exitCode = 2;
        return;
      }
      writeText(`answered ${result.question} (answer ${result.answers})\n`);
    },
  );

// `coldread archive` follows the exit codes of `answer`: 0 when the read was
// moved, 2 on a usage error and every refusal.
const coldread = program
  .command("coldread")
  .description("work with the cold-read files of a draft spec")
  .exitOverride((err: CommanderError) => {
    throw err;
  });

coldread
  .command("archive")
  .description(
    "move <spec-dir>/review/coldread.md to review/history/coldread.r<n>.md for a draft spec, n being the round recorded in the file " +
      "(one more than the highest archive number when it records none); with --probe, or when only the probe artefact exists, " +
      "review/coldread.probe.md to review/history/coldread.probe.r<n>.md; never replaces an archive; exits 0 when moved, 2 on any refusal",
  )
  .argument(
    "<spec-dir>",
    "directory <root>/<name> under the spec root (specs_root in .spec-gate/config.yaml of the working tree, default specs/), with a draft spec.md",
  )
  .option(
    "--probe",
    "archive review/coldread.probe.md instead of review/coldread.md",
  )
  .exitOverride((err: CommanderError) => {
    throw err;
  })
  .action((specDir: string, opts: { probe?: boolean }) => {
    const result = archiveColdRead(specDir, {
      ...(opts.probe === true ? { probe: true } : {}),
    });
    if (!result.ok) {
      writeErr(`${result.message}\n`);
      process.exitCode = 2;
      return;
    }
    writeText(
      `archived ${result.from} as ${result.to} (round ${result.round})\n`,
    );
  });

program
  .command("status")
  .description(
    "print one offline JSON line (spec-gate-status/1) with a spec's status, triage class stored and derived, " +
      "question counts, open residuals, bindings by status, bindings.log entry count and propose commit, ack count, and the cold-read outcome; " +
      "a file that does not load is null with its code listed; exits 0 for a report, 2 on usage errors",
  )
  .argument("<spec-dir>", "directory with spec.md")
  .exitOverride((err: CommanderError) => {
    throw err;
  })
  .action((specDir: string) => {
    const result = statusSpecDir(specDir);
    if (!result.ok) {
      writeErr(`${result.message}\n`);
      process.exitCode = 2;
      return;
    }
    writeReport(result.report);
    process.exitCode = 0;
  });

// `source-lines` lists the units of `source/ticket.md` under the IDs of
// `source/meta.json`: exit 0 for a listing, 2 for a usage error and every
// refusal (nothing is printed on stdout then). The text of a unit comes
// from an untrusted ticket and is printed with its control, bidi and other
// format characters escaped.
program
  .command("source-lines")
  .description(
    "list the units of a spec's source/ticket.md read-only and offline: per unit the source line ID, its position " +
      "(the number in the ID, not a file line), the line of source/ticket.md, its kind and its normalised text, " +
      "tab separated with control and bidi characters escaped, or with --json one JSON line (spec-gate-source-lines/1); " +
      "refuses a spec without source/ticket.md (--no-raw) and a ticket whose lines no longer match source/meta.json; exits 0 for a listing, 2 on usage errors or a refusal",
  )
  .argument(
    "<spec-dir>",
    "directory with source/meta.json and source/ticket.md",
  )
  .option(
    "--json",
    "print one JSON line (spec-gate-source-lines/1) instead of the tab separated listing",
  )
  .exitOverride((err: CommanderError) => {
    throw err;
  })
  .action((specDir: string, opts: { json?: boolean }) => {
    const result = sourceLinesSpecDir(specDir);
    if (!result.ok) {
      writeErr(`${result.message}\n`);
      process.exitCode = 2;
      return;
    }
    writeData(
      opts.json === true
        ? sourceLinesJson(result.report)
        : sourceLinesText(result.report),
    );
    process.exitCode = 0;
  });

// `closure` exits 0 for a report with no row failed or unproven, 1 for a
// report with one, and 2 for a usage error, a refusal (a precondition that
// does not hold; no report is printed then) or an unexpected exception.
// The token of the host check has no option and is read from the
// environment; an option the verb does not know is counted here and refused
// by the verb itself, so commander never repeats it on stderr: a token
// given as `--token=...` by mistake is not printed. The verb has no help
// option of its own, so `--help` among its arguments is such an option and
// exits 2 instead of 0; `spec-gate help closure` prints the help.
program
  .command("closure")
  .description(
    "print one JSON report line (spec-gate-closure/1) that says for every test-plan row of the merged spec whether " +
      "the evidence files in the spec directory prove it at or after the start commit, read-only, and offline unless --github-repo is given: with it " +
      "the run of every counted producer: ci envelope is additionally checked against that GitHub repository, the token read from " +
      "GITHUB_TOKEN only, and the row is marked verified only when the host vouches for the run; exits 0 when no row is failed or " +
      "unproven, 1 when one is, 2 on a usage error or refusal",
  )
  .argument(
    "<spec-dir>",
    "the spec directory inside --repo; bindings.yaml and evidence/ are read from it, spec.md and testplan.yaml at the merged spec commit",
  )
  .requiredOption(
    "--repo <dir>",
    "the trusted checkout root, as for lint; never discovered",
  )
  .requiredOption(
    "--default-ref <ref>",
    "full ref name of the fetched default branch, as for lint; the merged spec commit is looked up on it",
  )
  .requiredOption(
    "--start <commit>",
    "full commit id of the start commit from the host: the merged spec commit or a descendant of it, on --default-ref",
  )
  .option(
    "--head <commit>",
    "full commit id the work is evaluated at, the start commit or a descendant of it (default: HEAD of the checkout)",
  )
  .option(
    "--at-head",
    "judge what the evaluated head commit holds: refuse unless the spec directory equals the head's byte for byte, and unless the bindings log check, run with that head and --start as the diff base, has no finding",
  )
  .option(
    "--github-repo <owner/name>",
    "check every counted producer: ci envelope against this GitHub repository; needs a token in the environment variable GITHUB_TOKEN",
  )
  .option(
    "--api-url <url>",
    "the API root of the host (default: https://api.github.com); https, or http for a loopback host",
  )
  .helpOption(false)
  .allowUnknownOption()
  .allowExcessArguments(true)
  .exitOverride((err: CommanderError) => {
    throw err;
  })
  .action(
    async (
      specDir: string,
      options: {
        repo: string;
        defaultRef: string;
        start: string;
        head?: string;
        atHead?: boolean;
        githubRepo?: string;
        apiUrl?: string;
      },
      command: Command,
    ) => {
      const result = await runClosure(
        specDir,
        {
          repo: options.repo,
          defaultRef: options.defaultRef,
          start: options.start,
          ...(options.head !== undefined ? { head: options.head } : {}),
          ...(options.atHead === true ? { atHead: true } : {}),
          ...(options.githubRepo !== undefined
            ? { githubRepo: options.githubRepo }
            : {}),
          ...(options.apiUrl !== undefined ? { apiUrl: options.apiUrl } : {}),
          unknownArguments: command.args.length - 1,
        },
        process.env,
      );
      if (!result.ok) {
        writeErr(`spec-gate: closure: ${result.code}: ${result.message}\n`);
        process.exitCode = 2;
        return;
      }
      writeReport(result.report);
      // The closing check is not gated on an approval; a repository that
      // switched the approval off is told so beside the report.
      const notice = closureNotice(result.report);
      if (notice !== null) {
        writeErr(`spec-gate: closure: ${notice}\n`);
      }
      process.exitCode = result.report.ok ? 0 : 1;
    },
  );

// `drift` exits 0 for a report with no hit, 1 for a report with a hit, and 2
// for a usage error, a refusal (a precondition that does not hold; no report
// is printed then) or an unexpected exception. It reads the spec, the test
// plan and the bindings from the --default-ref tree through the export merged
// check, never from the work tree beyond that check's equality test, and
// measures the changed paths with one git diff-tree of base_commit with --to.
// Like `closure` the verb has no help option of its own and refuses an
// argument or option it does not know without repeating it: `spec-gate help
// drift` prints the help.
program
  .command("drift")
  .description(
    "print one JSON report line (spec-gate-drift/1) listing every path that changed between a merged proposed spec's base_commit and --to that a binding path or a Non-goal paths entry covers, read-only and offline: --repo and --default-ref as for lint with the export merged check on the spec files, --to a full commit id that is base_commit or a descendant of it on the default branch; exits 0 with no hit, 1 with a hit, 2 on a usage error or refusal",
  )
  .argument(
    "<spec-dir>",
    "the spec directory inside --repo; its spec.md, testplan.yaml and bindings.yaml are read at the --default-ref commit and must be unchanged in the work tree",
  )
  .requiredOption(
    "--repo <dir>",
    "the trusted checkout root, as for lint; never discovered",
  )
  .requiredOption(
    "--default-ref <ref>",
    "full ref name of the fetched default branch, as for lint; the spec, test plan and bindings are read there",
  )
  .requiredOption(
    "--to <commit>",
    "full commit id to report changes up to: base_commit or a descendant of it, on --default-ref (without --allow-unmerged)",
  )
  .option(
    "--allow-unmerged",
    "accept a --to that is not on --default-ref, for work not merged yet: spec.md, testplan.yaml and bindings.yaml are read at the --default-ref commit alone and the work tree copies are not compared; the report carries allow_unmerged and is no check of merged work",
  )
  .helpOption(false)
  .allowUnknownOption()
  .allowExcessArguments(true)
  .exitOverride((err: CommanderError) => {
    throw err;
  })
  .action(
    (
      specDir: string,
      options: {
        repo: string;
        defaultRef: string;
        to: string;
        allowUnmerged?: boolean;
      },
      command: Command,
    ) => {
      const result = runDrift(specDir, {
        repo: options.repo,
        defaultRef: options.defaultRef,
        to: options.to,
        ...(options.allowUnmerged === true ? { allowUnmerged: true } : {}),
        unknownArguments: command.args.length - 1,
      });
      if (!result.ok) {
        writeErr(`spec-gate: drift: ${result.code}: ${result.message}\n`);
        process.exitCode = 2;
        return;
      }
      writeReport(result.report);
      process.exitCode = result.report.hits.length > 0 ? 1 : 0;
    },
  );

// `plan-evidence` exits 0 when every row of the phase is planned, 1 when a row
// that should be planned has no determinable command or selector (it is listed
// under `blocked`, and the report is still printed), and 2 for a usage error
// or a refusal (no plan is printed then). It runs no command of the repository
// and writes nothing: the runner stays outside spec-gate. The command set is
// read only at `commands_ref`, which must be on --default-ref. Like `closure`
// the verb has no help option of its own and refuses an argument or option it
// does not know without repeating it: `spec-gate help plan-evidence` prints
// the help.
program
  .command("plan-evidence")
  .description(
    "print one JSON line (spec-gate-evidence-plan/1) that names, per test-plan row of the phase, the command a runner outside spec-gate runs, " +
      "the selector, the commands_digest an envelope must carry and the evidence file; read-only and offline, it runs no command and writes nothing. " +
      "The command set is read only at commands_ref, which must be on --default-ref; spec.md, testplan.yaml and bindings.yaml are read from the spec directory, a draft included. " +
      "Phase baseline plans the stays-green rows, phase closure the rows the closing check judges from envelopes; exits 0 when every row is planned, 1 when a row is listed under blocked, 2 on a usage error or refusal",
  )
  .argument("<spec-dir>", "the spec directory inside --repo")
  .requiredOption(
    "--phase <phase>",
    "baseline or closure: which rows are planned",
  )
  .requiredOption(
    "--repo <dir>",
    "the trusted checkout root, as for lint; never discovered",
  )
  .requiredOption(
    "--default-ref <ref>",
    "full ref name of the fetched default branch, as for lint; commands_ref must be on it",
  )
  .helpOption(false)
  .allowUnknownOption()
  .allowExcessArguments(true)
  .exitOverride((err: CommanderError) => {
    throw err;
  })
  .action(
    (
      specDir: string,
      options: { phase: string; repo: string; defaultRef: string },
      command: Command,
    ) => {
      const result = runPlanEvidence(specDir, {
        phase: options.phase,
        repo: options.repo,
        defaultRef: options.defaultRef,
        unknownArguments: command.args.length - 1,
      });
      if (!result.ok) {
        writeErr(
          `spec-gate: plan-evidence: ${result.code}: ${result.message}\n`,
        );
        process.exitCode = 2;
        return;
      }
      writeReport(result.plan);
      process.exitCode = result.plan.blocked.length > 0 ? 1 : 0;
    },
  );

// `init` exits 0 when every file is written or already as it should be, 1 when
// a file differs and --force was not given, and 2 for a usage error or a
// refusal (a link, a path outside the target, an unknown harness), with
// nothing written in the cases that are known before the first write. With
// --github-repo and --branch it asks the host first and adds a proposal to
// the report; a host that cannot be asked is such a refusal too.
program
  .command("init")
  .description(
    "install the spec-gate skill and its three role files for Claude Code, Codex and opencode, " +
      "and print one JSON report line (spec-gate-init/1); with --agents-md also a fenced entry rule in AGENTS.md; writes only new or unedited files, " +
      "refuses a link and a path outside the target directory (a directory replaced by a link after its last check is followed; " +
      "each file is checked after its write for its real location and read back, and the run ends with write_failed for a file that lies outside, " +
      "cannot be read back or holds other bytes than planned; both checks are by path after the write, docs/init.md states what stays unnoticed); exits 0 when done, 1 when a file differs " +
      "and --force was not given, 2 on a usage error or refusal",
  )
  .option(
    "-H, --harness <list>",
    "all, or a comma separated list of claude, codex and opencode",
    "claude",
  )
  .option(
    "-t, --target-dir <dir>",
    "the existing directory the files are installed under (default: the working directory)",
  )
  .option("--force", "replace a file whose content differs")
  .option(
    "--agents-md",
    "also install the entry rule (when a request goes to spec-gate first) as a fenced section of AGENTS.md in the target directory: " +
      "the file is created, or the section is appended, and only the lines between the spec-gate markers are ever replaced " +
      "(with --force, and only when the fence is well-formed); without the option AGENTS.md is neither read nor written. " +
      "Claude Code reads AGENTS.md only through an import in CLAUDE.md, which init does not write",
  )
  .option(
    "--github-repo <owner/name>",
    "with --branch: ask this GitHub repository whether a review is enforced on the branch and add a proposal for " +
      "review_enforcement to the report; the token is read from the environment variable GITHUB_TOKEN only. " +
      "Nothing is written to .spec-gate/config.yaml",
  )
  .option(
    "--branch <name>",
    "with --github-repo: the branch whose review enforcement is asked for, usually the default branch",
  )
  .option(
    "--api-url <url>",
    "with --github-repo: the API root of the host (default: https://api.github.com); https, or http for a loopback host",
  )
  .exitOverride((err: CommanderError) => {
    throw err;
  })
  .action(
    async (options: {
      harness: string;
      targetDir?: string;
      force?: boolean;
      agentsMd?: boolean;
      githubRepo?: string;
      branch?: string;
      apiUrl?: string;
    }) => {
      const run = await runInitCommand(
        {
          harness: options.harness,
          ...(options.targetDir !== undefined
            ? { targetDir: options.targetDir }
            : {}),
          ...(options.force === true ? { force: true } : {}),
          ...(options.agentsMd === true ? { agentsMd: true } : {}),
          ...(options.githubRepo !== undefined
            ? { githubRepo: options.githubRepo }
            : {}),
          ...(options.branch !== undefined ? { branch: options.branch } : {}),
          ...(options.apiUrl !== undefined ? { apiUrl: options.apiUrl } : {}),
        },
        process.env,
      );
      if (run.stdout !== "") writeReport(JSON.parse(run.stdout) as object);
      if (run.stderr !== "") writeErr(run.stderr);
      process.exitCode = run.exitCode;
    },
  );

// `doctor` follows the exit codes of `repo-check`: 0 only when every
// prerequisite is met, 1 when one is not-met or unknown, and 2 for a usage
// error or a refusal, with nothing on stdout. It is read-only and writes
// nothing, locally or on the host. The two git flags are required; the host
// flags are the optional add-on `init` has, and the token is read from
// `GITHUB_TOKEN` only (there is no option for it, so a `--token` given by
// mistake is an unknown option, its value masked, and the verb exits 2).
program
  .command("doctor")
  .description(
    "print one JSON report line (spec-gate-doctor/1) that says, before the first intake, whether a repository is ready for an approved spec: a review the host enforces on the default branch, an approver that is not an agent identity, a bindings.log that git does not ignore, and a command set and settings present and valid at the default ref; one entry per prerequisite in a fixed order, each met, not-met or unknown with a reason, and an overall ok; read-only, it writes nothing. With --github-repo and --branch it asks the host the review-enforcement question init asks, the token read from GITHUB_TOKEN only; without them that entry is unknown. Exits 0 only when every entry is met, 1 when one is not-met or unknown, 2 on a usage error or refusal",
  )
  .requiredOption(
    "--repo <dir>",
    "the trusted checkout root, as for lint; the settings and command set are read at the --default-ref commit of this repository, never from the work tree",
  )
  .requiredOption(
    "--default-ref <ref>",
    "full ref name of the fetched default branch, as for lint; the settings and command set are read at its commit",
  )
  .option(
    "--github-repo <owner/name>",
    "with --branch: ask this GitHub repository whether a review is enforced on the branch; the token is read from the environment variable GITHUB_TOKEN only",
  )
  .option(
    "--branch <name>",
    "with --github-repo: the branch whose review enforcement is asked for, usually the default branch",
  )
  .option(
    "--api-url <url>",
    "with --github-repo: the API root of the host (default: https://api.github.com); https, or http for a loopback host",
  )
  .exitOverride((err: CommanderError) => {
    throw err;
  })
  .action(
    async (options: {
      repo: string;
      defaultRef: string;
      githubRepo?: string;
      branch?: string;
      apiUrl?: string;
    }) => {
      const run = await runDoctor(
        {
          repo: options.repo,
          defaultRef: options.defaultRef,
          ...(options.githubRepo !== undefined
            ? { githubRepo: options.githubRepo }
            : {}),
          ...(options.branch !== undefined ? { branch: options.branch } : {}),
          ...(options.apiUrl !== undefined ? { apiUrl: options.apiUrl } : {}),
        },
        process.env,
      );
      if (run.stdout !== "") writeReport(JSON.parse(run.stdout) as object);
      if (run.stderr !== "") writeErr(run.stderr);
      process.exitCode = run.exitCode;
    },
  );

// `approve-check` exits 0 only for a report that says approved, 1 for a
// report that does not, and 2 for a usage error, a refusal or an exception.
// The token is read from the environment and has no option. An option the
// verb does not know is counted here and refused by the verb itself, so
// commander never repeats it on stderr: a token given as `--token=...` by
// mistake is not printed. The verb has no help option of its own, so
// `--help` among its arguments is such an option and exits 2 instead of 0;
// `spec-gate help approve-check` prints the help.
program
  .command("approve-check")
  .description(
    "check whether the proposed spec of an open GitHub pull request is approved and print one JSON report line " +
      "(spec-gate-approve/1): the eight conditions, the repository check among them, and the commands the spec " +
      "refers to; exits 0 when approved, 1 when not, 2 on a usage error or refusal. The checkout must be at the head " +
      "commit of the pull request, not at a merge of it. With --merged it checks after the merge whether the spec at " +
      "the tip of the default branch is the one that was approved; the checkout must then be at that tip. " +
      "The token is read from the environment variable GITHUB_TOKEN only",
  )
  .argument(
    "<spec-dir>",
    "the spec directory, <root>/<name> inside --repo, under the spec root (default specs/)",
  )
  .requiredOption(
    "--repo <dir>",
    "the trusted checkout root, as for lint; never discovered",
  )
  .requiredOption(
    "--default-ref <ref>",
    "full ref name of the fetched default branch, as for lint; the settings are read at its commit",
  )
  .option(
    "--base <commit>",
    "full commit id of the pull request base; it must lie on --default-ref and be the base the host reports. " +
      "Nothing is measured from it",
  )
  .requiredOption(
    "--github-repo <owner/name>",
    "the repository the pull request targets",
  )
  .requiredOption("--pr <number>", "the number of the pull request")
  .option(
    "--api-url <url>",
    "the API root of the host (default: https://api.github.com); https, or http for a loopback host",
  )
  .option(
    "--merged",
    "check after the merge: the pull request must be merged, the checkout at the commit --default-ref names, " +
      "and the head commit of the pull request fetched. Nothing is measured from --base then either",
  )
  .helpOption(false)
  .allowUnknownOption()
  .allowExcessArguments(true)
  .exitOverride((err: CommanderError) => {
    throw err;
  })
  .action(
    async (
      specDir: string,
      options: {
        repo: string;
        defaultRef: string;
        base?: string;
        githubRepo: string;
        pr: string;
        apiUrl?: string;
        merged?: boolean;
      },
      command: Command,
    ) => {
      const run = await runApproveCheck(
        {
          specDir,
          repo: options.repo,
          defaultRef: options.defaultRef,
          ...(options.base !== undefined ? { base: options.base } : {}),
          githubRepo: options.githubRepo,
          pr: options.pr,
          ...(options.apiUrl !== undefined ? { apiUrl: options.apiUrl } : {}),
          ...(options.merged === true ? { merged: true } : {}),
          unknownArguments: command.args.length - 1,
        },
        process.env,
      );
      if (run.stdout !== "") writeReport(JSON.parse(run.stdout) as object);
      if (run.stderr !== "") writeErr(run.stderr);
      process.exitCode = run.exitCode;
    },
  );

try {
  await program.parseAsync();
} catch (err) {
  // Only `intake file`, `intake github`, `digest`, `triage`, `lint`, `lint-ack`, `propose`, `bind`,
  // `repo-check`, `export`, `questions`, `answer`, `coldread archive`, `status`, `approve-check`, `closure`, `drift`, `plan-evidence`, `doctor` and
  // `init` have exitOverride, so every CommanderError comes from one of them: help and
  // version keep their exit code 0, a usage error exits 2; anything else is
  // an unexpected exception and also exits 2.
  if (err instanceof CommanderError) {
    // commander has already written the usage message to stderr, and the
    // git-timeout check above its own line.
    process.exitCode = err.exitCode === 0 ? 0 : 2;
  } else {
    // An unexpected exception is never silent: name it, then exit 2.
    const text =
      err instanceof Error ? (err.stack ?? err.message) : String(err);
    // Asked here as well, so that the lead of the first line stays.
    writeErr(`spec-gate: unexpected error: ${shownLines(text)}\n`);
    process.exitCode = 2;
  }
}
