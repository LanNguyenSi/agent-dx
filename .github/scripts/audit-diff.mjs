#!/usr/bin/env node
// npm-audit diff gate: fails when a pull request ADDS an advisory the base
// commit does not have, at any severity.
//
// Used by .github/workflows/audit-diff.yml. Dependency-free Node (Node
// built-ins only, nothing to install in the tool checkout).
//
// Why a diff and not a threshold: a dependency-update tool that regenerates a
// lockfile under a release-age cooldown can re-resolve a transitive package to
// an older, vulnerable version. A severity threshold misses that when the
// advisory is low or when a residual advisory keeps the threshold from being
// lowered. The question this script answers is only "does the head tree carry
// an advisory the base tree does not", so residual advisories present on both
// sides never fail it.
//
// Identity: an advisory is the pair (package name, GHSA id). Ids come from the
// advisory objects in `vulnerabilities.<pkg>.via[]` (the GHSA id is the last
// segment of their `url`). String entries in `via` are chain references to
// another vulnerable package, not advisories, and are ignored here. Because
// the identity is the pair, an additional vulnerable copy of a package whose
// advisory is already present on the base side is not reported; only a new
// pair is.
//
// The advisory sets come from npm's public audit endpoint: package names and
// versions of the audited lockfiles, private packages included, are sent to
// it, because `.npmrc` is not copied to the audited trees.
//
// Exit codes, four distinct outcomes, never conflated:
//   0  NO NEW ADVISORY  every head advisory is also on the base side.
//   1  NEW ADVISORY     the head tree carries at least one advisory the base
//                       tree lacks (listed: package, GHSA id, severity, range).
//   2  OUTAGE           an audit report is missing and an outage marker is
//                       present (registry error text, a DNS or connection
//                       failure, or the local timeout). NOT an advisory
//                       finding; retry later.
//   3  UNCLASSIFIED     anything else: a report that cannot be parsed or whose
//                       metadata disagrees with its vulnerabilities map, an
//                       advisory without a GHSA id, an npm failure without an
//                       outage marker, a missing head lockfile, an unusable
//                       base commit, an npm-shrinkwrap.json in the directory, a
//                       head report that covers far fewer dependencies than the
//                       base report (an empty or unreadable lockfile), an
//                       internal error, bad arguments.
// A directory whose lockfile does not exist on the base commit (new in the
// pull request) is compared against an empty base: every head advisory is new.
// Over several directories the exit code is the first of 1, 3, 2, 0 that any
// directory produced: a real finding is never hidden behind an outage, and the
// log still lists every directory.
//
// Modes:
//   resolve-base --caller <dir> --event-base-sha <40-hex> [--github-output <file>]
//     Verifies that the caller checkout HEAD is a two-parent merge commit and
//     takes its first parent as the base commit (a differing event base sha is
//     only warned about); appends `sha=<first parent>` to the output file.
//   compare --label <name> [--head-missing | --head-status <n> --head-stdout
//           <file> [--head-stderr <file>]] [--base-missing | --base-status <n>
//           --base-stdout <file> [--base-stderr <file>]]
//     Compares one pair of captured `npm audit --json` outputs.
//   run --caller <dir> --base-sha <40-hex> --directories <text>
//     For each newline-separated directory (relative to <caller>, `.` for the
//     root), copies package.json and package-lock.json of the working tree
//     (head) and of the base commit (`git show`) into separate temp
//     directories, runs `npm audit --package-lock-only --json` in each with a
//     local timeout, and compares. `.npmrc` is deliberately not copied, so
//     both sides audit against the default registry and a changed `.npmrc` in
//     the pull request cannot redirect the audit.
//
// Environment: AUDIT_DIFF_TIMEOUT_MS bounds each `npm audit` call (default
// 60000); a timeout counts as an outage. npm's own diagnostics and every name
// taken from a report are printed sanitised, never raw.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const EXIT_NO_NEW = 0;
export const EXIT_NEW = 1;
export const EXIT_OUTAGE = 2;
export const EXIT_UNCLASSIFIED = 3;

// Transient registry-side and network failures only; HTTP 4xx codes other than
// 429 are configuration errors and fall through to UNCLASSIFIED.
const OUTAGE_MARKER =
  /audit endpoint returned an error|Invalid package tree|ENOTFOUND|ETIMEDOUT|ECONNREFUSED|ECONNRESET|EAI_AGAIN|socket hang up|ERR_SOCKET_TIMEOUT|network|E5[0-9]{2}|E429/;

const GHSA_URL = /^https:\/\/github\.com\/advisories\/(GHSA(?:-[2-9cfghjmpqrvwx]{4}){3})$/;
const SEVERITIES = ['info', 'low', 'moderate', 'high', 'critical'];
const DIRECTORY = /^[A-Za-z0-9._][A-Za-z0-9._/-]*$/;
const SHA = /^[0-9a-f]{40}$/;
const DEFAULT_TIMEOUT_MS = 60000;
const MAX_BUFFER = 64 * 1024 * 1024;

// Names, ids and ranges from npm's report are printed into workflow log lines;
// strip everything that could forge a workflow command or break a line.
function clean(text) {
  return String(text).replace(/[^A-Za-z0-9@/._ ,;:()=+<>^~|*-]/g, '?');
}

// npm's stderr is registry- and proxy-influenced text. Every line is printed
// behind a fixed prefix (a workflow command only counts at the start of a
// line), reduced to the safe character set, and bounded in count and length.
const STDERR_MAX_LINES = 40;
const STDERR_MAX_LINE_LENGTH = 300;

export function sanitizeStderr(stderr) {
  const raw = String(stderr)
    .split(/\r\n|\n|\r|\u2028|\u2029/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
  const lines = raw.slice(0, STDERR_MAX_LINES).map((line) => {
    return `npm stderr| ${clean(line.slice(0, STDERR_MAX_LINE_LENGTH))}`;
  });
  if (raw.length > STDERR_MAX_LINES) {
    lines.push(`npm stderr| (${raw.length - STDERR_MAX_LINES} more line(s) omitted)`);
  }
  return lines;
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Cross-checks metadata.vulnerabilities (npm's own tally per severity) against
// the vulnerabilities map. Returns a reason when they disagree or the tally is
// absent, null when they agree.
function metadataDisagreement(data) {
  const tally = isRecord(data.metadata) ? data.metadata.vulnerabilities : undefined;
  if (!isRecord(tally)) return 'the report has no metadata.vulnerabilities tally to cross-check';
  const counted = Object.fromEntries(SEVERITIES.map((s) => [s, 0]));
  let mapTotal = 0;
  for (const node of Object.values(data.vulnerabilities)) {
    mapTotal += 1;
    if (isRecord(node) && SEVERITIES.includes(node.severity)) counted[node.severity] += 1;
  }
  for (const severity of SEVERITIES) {
    const n = tally[severity];
    if (!Number.isInteger(n) || n < 0) {
      return `metadata.vulnerabilities.${severity} is not a non-negative integer`;
    }
    if (n !== counted[severity]) {
      return `metadata counts ${n} ${severity} package(s) but the vulnerabilities map holds ${counted[severity]}`;
    }
  }
  if (Number.isInteger(tally.total) && tally.total !== mapTotal) {
    return `metadata counts ${tally.total} package(s) in total but the vulnerabilities map holds ${mapTotal}`;
  }
  return null;
}

// Reads the (package, GHSA id) advisories out of a parsed report. Returns
// { advisories: Map<key, {name, id, severity, range}> } or { why }.
function extractAdvisories(data) {
  const advisories = new Map();
  for (const name of Object.keys(data.vulnerabilities).sort()) {
    const node = data.vulnerabilities[name];
    if (!isRecord(node) || !Array.isArray(node.via)) {
      return { why: `vulnerabilities entry "${clean(name)}" has no via array` };
    }
    for (const via of node.via) {
      if (typeof via === 'string') continue; // chain reference, not an advisory
      const match = isRecord(via) && typeof via.url === 'string' ? GHSA_URL.exec(via.url) : null;
      if (match === null) {
        return { why: `an advisory of package "${clean(name)}" has no GitHub advisory url (cannot identify it)` };
      }
      const id = match[1];
      advisories.set(`${name}\u0000${id}`, {
        name,
        id,
        severity: typeof via.severity === 'string' ? via.severity : 'unknown',
        range: typeof via.range === 'string' ? via.range : 'unknown',
      });
    }
  }
  return { advisories };
}

// Turns one side's captured npm audit output into a verdict:
//   { kind: 'ok', advisories, dependencyTotal } | { kind: 'absent' } | { kind: 'outage', why }
//   | { kind: 'unclassified', why, stderr }
// `side` is { missing } for a lockfile that does not exist, else
// { status, stdout, stderr }.
export function readSide(side) {
  if (side.missing) return { kind: 'absent' };
  const { status, stdout = '', stderr = '' } = side;
  if (status === 124) {
    return {
      kind: 'outage',
      why: 'npm audit did not return within the local timeout (ERR_SOCKET_TIMEOUT)',
      stderr,
    };
  }
  let data = null;
  try {
    data = JSON.parse(stdout);
  } catch {
    data = null;
  }
  if (isRecord(data) && data.auditReportVersion === 2 && isRecord(data.vulnerabilities)) {
    if (status !== 0 && status !== 1) {
      return {
        kind: 'unclassified',
        why: `npm audit exited with status ${clean(status)} but printed an audit report`,
        stderr,
      };
    }
    const disagreement = metadataDisagreement(data);
    if (disagreement !== null) {
      return { kind: 'unclassified', why: `inconsistent audit report: ${clean(disagreement)}`, stderr };
    }
    const extracted = extractAdvisories(data);
    if (extracted.why !== undefined) {
      return { kind: 'unclassified', why: `unreadable audit report: ${extracted.why}`, stderr };
    }
    const deps = isRecord(data.metadata) ? data.metadata.dependencies : undefined;
    const dependencyTotal = isRecord(deps) && Number.isInteger(deps.total) ? deps.total : null;
    return { kind: 'ok', advisories: extracted.advisories, dependencyTotal };
  }
  // No audit report. npm's JSON error body carries the registry error in
  // `message`; stderr carries the same text. Scan both for an outage marker.
  if (status === 0) {
    return { kind: 'unclassified', why: 'npm audit exited 0 but printed no audit report', stderr };
  }
  if (OUTAGE_MARKER.test(`${stdout}\n${stderr}`)) {
    return {
      kind: 'outage',
      why: 'the audit endpoint did not answer (registry outage), this is NOT an advisory finding; retry later',
      stderr,
    };
  }
  return {
    kind: 'unclassified',
    why: `npm audit failed with status ${clean(status)} and produced neither an audit report nor an outage marker`,
    stderr,
  };
}

function describe(advisory) {
  return `${clean(advisory.name)} ${clean(advisory.id)} ${clean(advisory.severity)} range: ${clean(advisory.range)}`;
}

// Compares one directory's head and base sides. Pure. Returns { exitCode, lines }.
export function compareSides({ label, head, base }) {
  const where = `audit-diff: ${clean(label)}`;
  const lines = [];
  const headRead = readSide(head);
  const baseRead = readSide(base);

  if (headRead.kind === 'absent') {
    lines.push(`::error::${where}: UNCLASSIFIED: the head tree has no package-lock.json in this directory`);
    return { exitCode: EXIT_UNCLASSIFIED, lines };
  }
  for (const [name, read] of [['head', headRead], ['base', baseRead]]) {
    if (read.kind === 'ok' || read.kind === 'absent') continue;
    lines.push(...sanitizeStderr(read.stderr));
    if (read.kind === 'outage') {
      lines.push(`::error::${where}: OUTAGE on the ${name} side: ${read.why}`);
    } else {
      lines.push(`::error::${where}: UNCLASSIFIED on the ${name} side: ${read.why}; check the log`);
    }
  }
  const sides = [headRead, baseRead];
  if (sides.some((r) => r.kind === 'unclassified')) return { exitCode: EXIT_UNCLASSIFIED, lines };
  if (sides.some((r) => r.kind === 'outage')) return { exitCode: EXIT_OUTAGE, lines };

  if (
    baseRead.kind === 'ok' &&
    baseRead.dependencyTotal !== null &&
    baseRead.dependencyTotal > 1 &&
    headRead.dependencyTotal !== null &&
    headRead.dependencyTotal <= 1
  ) {
    lines.push(
      `::error::${where}: UNCLASSIFIED: the head report covers ${headRead.dependencyTotal} dependency(ies) but the base report covers ${baseRead.dependencyTotal}; the head lockfile may be empty or unreadable by npm, so its advisory set cannot be trusted; check the log`,
    );
    return { exitCode: EXIT_UNCLASSIFIED, lines };
  }

  let baseAdvisories = new Map();
  if (baseRead.kind === 'absent') {
    lines.push(
      `${where}: the base commit has no package-lock.json in this directory (new in this pull request); comparing against an empty base, so every head advisory counts as new`,
    );
  } else {
    baseAdvisories = baseRead.advisories;
  }
  const headAdvisories = headRead.advisories;
  const added = [...headAdvisories].filter(([key]) => !baseAdvisories.has(key)).map(([, a]) => a);
  const removed = [...baseAdvisories].filter(([key]) => !headAdvisories.has(key)).map(([, a]) => a);

  if (added.length > 0) {
    lines.push(
      `::error::${where}: NEW ADVISORY: ${added.length} advisory(ies) in the head tree that the base tree does not have (base ${baseAdvisories.size}, head ${headAdvisories.size}, removed ${removed.length})`,
    );
    for (const advisory of added) lines.push(`  - ${describe(advisory)}`);
    return { exitCode: EXIT_NEW, lines };
  }
  lines.push(
    `${where}: NO NEW ADVISORY: base ${baseAdvisories.size}, head ${headAdvisories.size}, removed ${removed.length}`,
  );
  for (const advisory of removed) lines.push(`  - removed: ${describe(advisory)}`);
  return { exitCode: EXIT_NO_NEW, lines };
}

// First of 1, 3, 2, 0 that any directory produced.
export function combineExitCodes(codes) {
  for (const code of [EXIT_NEW, EXIT_UNCLASSIFIED, EXIT_OUTAGE]) {
    if (codes.includes(code)) return code;
  }
  return EXIT_NO_NEW;
}

// Normalises the `directories` input: newline-separated, blank lines dropped,
// `./` prefixes and trailing slashes removed. Returns { directories } or { why }.
export function parseDirectories(text) {
  const directories = [];
  for (const raw of String(text).split(/\r?\n/)) {
    let dir = raw.trim();
    if (dir === '') continue;
    dir = dir.replace(/^(\.\/)+/, '').replace(/\/+$/, '');
    if (dir === '') dir = '.';
    if (!DIRECTORY.test(dir) || dir.split('/').includes('..')) {
      return { why: `directory "${clean(raw.trim())}" must be a relative path inside the caller repository without '..' segments` };
    }
    if (!directories.includes(dir)) directories.push(dir);
  }
  if (directories.length === 0) directories.push('.');
  return { directories };
}

function timeoutMs(env) {
  const n = Number(env.AUDIT_DIFF_TIMEOUT_MS);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_TIMEOUT_MS;
}

// Runs `npm audit --package-lock-only --json` in `cwd`. A timeout is reported
// as status 124, like coreutils `timeout`.
function runAudit(cwd, env) {
  const result = spawnSync('npm', ['audit', '--package-lock-only', '--json'], {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs(env),
    killSignal: 'SIGKILL',
    maxBuffer: MAX_BUFFER,
    env: { ...env, NPM_CONFIG_UPDATE_NOTIFIER: 'false', NPM_CONFIG_FUND: 'false' },
  });
  if (result.error && result.error.code === 'ETIMEDOUT') {
    return { status: 124, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  }
  if (result.error) {
    return { status: 127, stdout: '', stderr: String(result.error.message) };
  }
  return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

const MATERIALISED = ['package.json', 'package-lock.json'];

function git(caller, args) {
  return spawnSync('git', ['-C', caller, ...args], { maxBuffer: MAX_BUFFER });
}

// Looks up one path in the base commit without reading it. Returns
// 'absent' (the commit has no such path), 'blob' (a regular file), 'other'
// (a directory, symlink or submodule) or 'error' (git itself failed).
function baseEntry(callerDir, baseSha, relPath) {
  const result = git(callerDir, ['ls-tree', baseSha, '--', relPath]);
  if (result.status !== 0) return 'error';
  const text = result.stdout.toString('utf8').trim();
  if (text === '') return 'absent';
  return /^100(644|755) blob [0-9a-f]+\t/.test(text) ? 'blob' : 'other';
}

// Files that change what npm audits for one directory. An npm-shrinkwrap.json
// takes precedence over package-lock.json for npm, and this script only hands
// npm package.json and package-lock.json, so a directory carrying one is
// refused instead of being audited as something else.
const SHRINKWRAP = 'npm-shrinkwrap.json';

// Copies the head files of one directory into `into`. Returns
// { kind: 'absent' } when the lockfile is missing, { kind: 'refused', why }
// when the directory cannot be audited faithfully, else { kind: 'ok' }.
function materialiseHead(callerDir, dir, into) {
  const source = path.join(callerDir, dir);
  if (fs.existsSync(path.join(source, SHRINKWRAP))) {
    return { kind: 'refused', why: `the head tree has an ${SHRINKWRAP} in this directory, which npm reads instead of package-lock.json` };
  }
  if (!fs.existsSync(path.join(source, 'package-lock.json'))) return { kind: 'absent' };
  for (const file of MATERIALISED) {
    if (fs.existsSync(path.join(source, file))) fs.copyFileSync(path.join(source, file), path.join(into, file));
  }
  return { kind: 'ok' };
}

// Writes the base-commit files of one directory into `into`. Same result
// shape; 'absent' only when git says the lockfile path does not exist there.
function materialiseBase(callerDir, baseSha, dir, into) {
  const prefix = dir === '.' ? '' : `${dir}/`;
  if (baseEntry(callerDir, baseSha, `${prefix}${SHRINKWRAP}`) !== 'absent') {
    return { kind: 'refused', why: `the base commit has an ${SHRINKWRAP} (or git could not look it up) in this directory, which npm reads instead of package-lock.json` };
  }
  const entry = baseEntry(callerDir, baseSha, `${prefix}package-lock.json`);
  if (entry === 'absent') return { kind: 'absent' };
  if (entry !== 'blob') {
    return { kind: 'refused', why: 'the base commit entry for package-lock.json is not a regular file, or git could not look it up' };
  }
  const lock = git(callerDir, ['show', `${baseSha}:${prefix}package-lock.json`]);
  if (lock.status !== 0) return { kind: 'refused', why: 'git could not read package-lock.json from the base commit' };
  fs.writeFileSync(path.join(into, 'package-lock.json'), lock.stdout);
  if (baseEntry(callerDir, baseSha, `${prefix}package.json`) === 'blob') {
    const manifest = git(callerDir, ['show', `${baseSha}:${prefix}package.json`]);
    if (manifest.status === 0) fs.writeFileSync(path.join(into, 'package.json'), manifest.stdout);
  }
  return { kind: 'ok' };
}

function auditSide(materialised, into, env) {
  return materialised.kind === 'ok' ? runAudit(into, env) : { missing: true };
}

function runMode({ caller, baseSha, directories }, io) {
  if (!SHA.test(baseSha)) {
    io.log('::error::audit-diff: UNCLASSIFIED: --base-sha must be a full 40-character lowercase hex commit SHA');
    return EXIT_UNCLASSIFIED;
  }
  const parsed = parseDirectories(directories);
  if (parsed.why !== undefined) {
    io.log(`::error::audit-diff: UNCLASSIFIED: ${parsed.why}`);
    return EXIT_UNCLASSIFIED;
  }
  const commit = git(caller, ['cat-file', '-e', `${baseSha}^{commit}`]);
  if (commit.status !== 0) {
    io.log(
      `::error::audit-diff: UNCLASSIFIED: the base commit ${baseSha} is not available in the caller checkout; fetch it (the caller checkout needs fetch-depth 2 on a pull_request event) and retry`,
    );
    return EXIT_UNCLASSIFIED;
  }
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-diff-'));
  const codes = [];
  try {
    parsed.directories.forEach((dir, index) => {
      const headDir = path.join(scratch, `${index}-head`);
      const baseDir = path.join(scratch, `${index}-base`);
      fs.mkdirSync(headDir);
      fs.mkdirSync(baseDir);
      const headPresent = materialiseHead(caller, dir, headDir);
      const basePresent = materialiseBase(caller, baseSha, dir, baseDir);
      const refused = [headPresent, basePresent].find((side) => side.kind === 'refused');
      if (refused !== undefined) {
        io.log(`::error::audit-diff: ${clean(dir)}: UNCLASSIFIED: ${refused.why}`);
        codes.push(EXIT_UNCLASSIFIED);
        return;
      }
      const { exitCode, lines } = compareSides({
        label: dir,
        head: auditSide(headPresent, headDir, io.env),
        base: auditSide(basePresent, baseDir, io.env),
      });
      for (const line of lines) io.log(line);
      codes.push(exitCode);
    });
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  return combineExitCodes(codes);
}

function readSideFiles(args, side, io) {
  if (args[`${side}-missing`] === true) return { missing: true };
  const stdoutFile = args[`${side}-stdout`];
  const status = args[`${side}-status`];
  if (stdoutFile === undefined || status === undefined || !/^\d+$/.test(status)) return null;
  const read = (file) => {
    try {
      return io.readFile(file, 'utf8');
    } catch {
      return null;
    }
  };
  const stdout = read(stdoutFile);
  const stderrFile = args[`${side}-stderr`];
  const stderr = stderrFile === undefined ? '' : read(stderrFile);
  if (stdout === null || stderr === null) return null;
  return { status: Number(status), stdout, stderr };
}

const VALUE_FLAGS = {
  compare: [
    'label',
    'head-status',
    'head-stdout',
    'head-stderr',
    'base-status',
    'base-stdout',
    'base-stderr',
  ],
  run: ['caller', 'base-sha', 'directories'],
  'resolve-base': ['caller', 'event-base-sha', 'github-output'],
};
const BOOLEAN_FLAGS = { compare: ['head-missing', 'base-missing'], run: [], 'resolve-base': [] };

function parseArgs(argv) {
  const [mode, ...rest] = argv;
  if (!(mode in VALUE_FLAGS)) return null;
  const out = { mode };
  for (let i = 0; i < rest.length; i += 1) {
    const flag = rest[i];
    if (!flag.startsWith('--')) return null;
    const name = flag.slice(2);
    if (BOOLEAN_FLAGS[mode].includes(name)) {
      out[name] = true;
    } else if (VALUE_FLAGS[mode].includes(name) && rest[i + 1] !== undefined) {
      out[name] = rest[i + 1];
      i += 1;
    } else {
      return null;
    }
  }
  return out;
}

// The base commit a pull_request run compares against is the first parent of
// the checked-out merge commit: that is the tree the pull request is merged
// into, and it is present in a depth-2 checkout. The base SHA from the event
// payload can differ from it when the base branch moved after the event; that
// is reported, but the first parent wins, so base-branch advisories are never
// blamed on the pull request. A checkout that is not a two-parent commit
// (a push event, a plain head checkout) has no verifiable base and is refused.
function resolveBaseMode({ caller, eventBaseSha, githubOutput }, io) {
  if (!SHA.test(eventBaseSha)) {
    io.log('::error::audit-diff: UNCLASSIFIED: --event-base-sha must be a full 40-character lowercase hex commit SHA');
    return EXIT_UNCLASSIFIED;
  }
  const listed = git(caller, ['rev-list', '--parents', '-n', '1', 'HEAD']);
  const fields = listed.status === 0 ? listed.stdout.toString('utf8').trim().split(' ') : [];
  if (fields.length !== 3 || !fields.every((field) => SHA.test(field))) {
    io.log(
      '::error::audit-diff: UNCLASSIFIED: the caller checkout HEAD is not a merge commit with exactly two parents, so the base tree cannot be verified (expected the pull_request merge commit, fetched with fetch-depth 2)',
    );
    return EXIT_UNCLASSIFIED;
  }
  const firstParent = fields[1];
  if (firstParent !== eventBaseSha) {
    io.log(
      `::warning::audit-diff: the event's base sha ${eventBaseSha} differs from the first parent ${firstParent} of the checked-out merge commit; comparing against the first parent`,
    );
  }
  io.log(`audit-diff: base commit ${firstParent}`);
  if (githubOutput !== undefined) io.appendFile(githubOutput, `sha=${firstParent}\n`);
  return EXIT_NO_NEW;
}

const USAGE =
  'usage: audit-diff.mjs resolve-base --caller <dir> --event-base-sha <sha> [--github-output <file>] | audit-diff.mjs run --caller <dir> --base-sha <sha> --directories <text> | audit-diff.mjs compare --label <name> (--head-missing | --head-status <n> --head-stdout <file> [--head-stderr <file>]) (--base-missing | --base-status <n> --base-stdout <file> [--base-stderr <file>])';

export function main(
  argv,
  io = { log: console.log, readFile: fs.readFileSync, appendFile: fs.appendFileSync, env: process.env },
) {
  const args = parseArgs(argv);
  if (args === null) {
    io.log(`::error::audit-diff: UNCLASSIFIED: ${USAGE}`);
    return EXIT_UNCLASSIFIED;
  }
  if (args.mode === 'resolve-base') {
    if (args.caller === undefined || args['event-base-sha'] === undefined) {
      io.log(`::error::audit-diff: UNCLASSIFIED: ${USAGE}`);
      return EXIT_UNCLASSIFIED;
    }
    return resolveBaseMode(
      { caller: args.caller, eventBaseSha: args['event-base-sha'], githubOutput: args['github-output'] },
      io,
    );
  }
  if (args.mode === 'run') {
    if (args.caller === undefined || args['base-sha'] === undefined || args.directories === undefined) {
      io.log(`::error::audit-diff: UNCLASSIFIED: ${USAGE}`);
      return EXIT_UNCLASSIFIED;
    }
    return runMode({ caller: args.caller, baseSha: args['base-sha'], directories: args.directories }, io);
  }
  const head = readSideFiles(args, 'head', io);
  const base = readSideFiles(args, 'base', io);
  if (head === null || base === null || args.label === undefined) {
    io.log(`::error::audit-diff: UNCLASSIFIED: ${USAGE}`);
    return EXIT_UNCLASSIFIED;
  }
  const { exitCode, lines } = compareSides({ label: args.label, head, base });
  for (const line of lines) io.log(line);
  return exitCode;
}

// True when this module is the process entry point, whatever the spelling of
// the path it was started through (both sides go through realpath). A realpath
// error is not caught: it exits non-zero (fail closed), never 0.
export function isEntryPoint(argv1, moduleUrl) {
  if (!argv1) return false;
  return (
    pathToFileURL(fs.realpathSync(argv1)).href ===
    pathToFileURL(fs.realpathSync(fileURLToPath(moduleUrl))).href
  );
}

// Any exception, including a failed realpath, is an UNCLASSIFIED outcome with
// a sanitised message. Without this, an uncaught error exits 1, which every
// caller reads as NEW ADVISORY.
function entry() {
  try {
    if (!isEntryPoint(process.argv[1], import.meta.url)) return;
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    console.log(`::error::audit-diff: UNCLASSIFIED: internal error: ${clean(err instanceof Error ? err.message : err)}`);
    process.exitCode = EXIT_UNCLASSIFIED;
  }
}
entry();
