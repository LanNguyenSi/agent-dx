// Tests for audit-diff.mjs. Every case runs the script as a process, the way
// the workflow runs it, and asserts its exit code and log output.
//
// `compare` rows feed captured `npm audit --json` outputs from files. `run`
// rows use a real throwaway git repository and a fake `npm` executable on PATH
// that prints the lockfile it finds as the audit report (a lockfile starting
// with OUTAGE, SLEEP or GARBAGE stands for those npm behaviours), so the
// materialisation of the base commit and the per-directory orchestration are
// exercised without a registry.
//
// Run: node --test .github/scripts/

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, 'audit-diff.mjs');
const FIXTURES = path.join(HERE, 'fixtures', 'audit-diff');
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-diff-test-'));
after(() => fs.rmSync(SCRATCH, { recursive: true, force: true }));

const REAL_BASE = fs.readFileSync(path.join(FIXTURES, 'base-audit.json'), 'utf8');
const REAL_HEAD = fs.readFileSync(path.join(FIXTURES, 'head-audit.json'), 'utf8');

const RESIDUAL = { name: 'old-dep', id: 'GHSA-2222-cccc-ffff', severity: 'high', range: '<2.0.0' };
const OTHER_NEW = { name: 'fresh-dep', id: 'GHSA-gggg-hhhh-jjjj', severity: 'moderate', range: '<3.1.0' };
const SAME_PKG_NEW = { name: 'old-dep', id: 'GHSA-mmmm-pppp-qqqq', severity: 'low', range: '<2.5.0' };
const SAME_ID_OTHER_PKG = { name: 'other-dep', id: 'GHSA-2222-cccc-ffff', severity: 'high', range: '<2.0.0' };

// A report shaped like `npm audit --json` output (auditReportVersion 2) for the
// given advisories, with a consistent metadata tally.
function report(advisories, dependencyTotal) {
  const vulnerabilities = {};
  for (const a of advisories) {
    vulnerabilities[a.name] ??= {
      name: a.name,
      severity: a.severity,
      isDirect: false,
      via: [],
      effects: [],
      range: a.range,
      nodes: [`node_modules/${a.name}`],
      fixAvailable: true,
    };
    vulnerabilities[a.name].via.push({
      source: 1,
      name: a.name,
      dependency: a.name,
      title: 'advisory',
      url: `https://github.com/advisories/${a.id}`,
      severity: a.severity,
      range: a.range,
    });
  }
  const tally = { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 };
  for (const node of Object.values(vulnerabilities)) {
    tally[node.severity] += 1;
    tally.total += 1;
  }
  const metadata = { vulnerabilities: tally };
  if (dependencyTotal !== undefined) metadata.dependencies = { total: dependencyTotal };
  return { auditReportVersion: 2, vulnerabilities, metadata };
}

let counter = 0;
function scratchFile(text) {
  counter += 1;
  const file = path.join(SCRATCH, `f${counter}`);
  fs.writeFileSync(file, text);
  return file;
}

function runScript(args, env = {}) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: 60000,
    killSignal: 'SIGKILL',
  });
  return { status: result.status, out: result.stdout + result.stderr };
}

// One side of a `compare` row: { missing: true } or { status, stdout, stderr }.
function sideArgs(name, side) {
  if (side.missing) return [`--${name}-missing`];
  const args = [
    `--${name}-status`,
    String(side.status),
    `--${name}-stdout`,
    scratchFile(typeof side.stdout === 'string' ? side.stdout : JSON.stringify(side.stdout)),
  ];
  if (side.stderr !== undefined) args.push(`--${name}-stderr`, scratchFile(side.stderr));
  return args;
}

function compare(head, base) {
  return runScript(['compare', '--label', 'app', ...sideArgs('head', head), ...sideArgs('base', base)]);
}

const ok = (advisories, status = advisories.length > 0 ? 1 : 0) => ({ status, stdout: report(advisories) });

describe('compare: exit code and listing per outcome', () => {
  const rows = [
    {
      name: 'real revert: base clean, head has the low-severity advisory -> new advisory',
      head: { status: 1, stdout: REAL_HEAD },
      base: { status: 0, stdout: REAL_BASE },
      exit: 1,
      includes: ['minimatch GHSA-3924-r96c-gp9w low'],
    },
    {
      name: 'real revert swapped (head is the clean report) -> no new advisory, removed one listed',
      head: { status: 0, stdout: REAL_BASE },
      base: { status: 1, stdout: REAL_HEAD },
      exit: 0,
      includes: ['NO NEW ADVISORY: base 1, head 0, removed 1', 'removed: minimatch GHSA-3924-r96c-gp9w'],
    },
    {
      name: 'identical sets with a residual on both sides -> no new advisory',
      head: ok([RESIDUAL]),
      base: ok([RESIDUAL]),
      exit: 0,
      includes: ['NO NEW ADVISORY: base 1, head 1, removed 0'],
    },
    {
      name: 'both sides clean -> no new advisory',
      head: ok([]),
      base: ok([]),
      exit: 0,
      includes: ['NO NEW ADVISORY: base 0, head 0, removed 0'],
    },
    {
      name: 'advisory removed only, residual stays -> no new advisory',
      head: ok([RESIDUAL]),
      base: ok([RESIDUAL, OTHER_NEW]),
      exit: 0,
      includes: ['base 2, head 1, removed 1', 'removed: fresh-dep GHSA-gggg-hhhh-jjjj'],
    },
    {
      name: 'new advisory on another package while a residual stays -> only the new one is listed',
      head: ok([RESIDUAL, OTHER_NEW]),
      base: ok([RESIDUAL]),
      exit: 1,
      includes: ['fresh-dep GHSA-gggg-hhhh-jjjj moderate range: <3.1.0'],
      excludes: ['old-dep GHSA-2222-cccc-ffff'],
    },
    {
      name: 'same package, new GHSA id -> new advisory, the known one is not listed',
      head: ok([RESIDUAL, SAME_PKG_NEW]),
      base: ok([RESIDUAL]),
      exit: 1,
      includes: ['old-dep GHSA-mmmm-pppp-qqqq low'],
      excludes: ['GHSA-2222-cccc-ffff'],
    },
    {
      name: 'same GHSA id on a different package -> new advisory',
      head: ok([RESIDUAL, SAME_ID_OTHER_PKG]),
      base: ok([RESIDUAL]),
      exit: 1,
      includes: ['other-dep GHSA-2222-cccc-ffff high'],
      excludes: ['old-dep GHSA'],
    },
    {
      name: 'info severity counts too (any severity) -> new advisory',
      head: ok([{ ...OTHER_NEW, severity: 'info' }]),
      base: ok([]),
      exit: 1,
      includes: ['fresh-dep GHSA-gggg-hhhh-jjjj info'],
    },
    {
      name: 'base lockfile missing, head has an advisory -> empty base, new advisory',
      head: ok([RESIDUAL]),
      base: { missing: true },
      exit: 1,
      includes: ['empty base', 'old-dep GHSA-2222-cccc-ffff high'],
    },
    {
      name: 'base lockfile missing, head clean -> empty base, no new advisory',
      head: ok([]),
      base: { missing: true },
      exit: 0,
      includes: ['empty base', 'NO NEW ADVISORY: base 0, head 0, removed 0'],
    },
    {
      name: 'head lockfile missing -> unclassified',
      head: { missing: true },
      base: ok([]),
      exit: 3,
      includes: ['UNCLASSIFIED', 'no package-lock.json'],
    },
    {
      name: 'head side outage (registry error text on stderr, no report) -> outage',
      head: { status: 1, stdout: '', stderr: 'npm error code ENOTFOUND\nnpm error network request failed\n' },
      base: ok([]),
      exit: 2,
      includes: ['OUTAGE on the head side'],
    },
    {
      name: 'base side outage (error body on stdout, no report) -> outage',
      head: ok([]),
      base: { status: 1, stdout: '{"error":{"code":"E503","summary":"audit endpoint returned an error"}}' },
      exit: 2,
      includes: ['OUTAGE on the base side'],
    },
    {
      name: 'local timeout (status 124) -> outage',
      head: { status: 124, stdout: '', stderr: '' },
      base: ok([]),
      exit: 2,
      includes: ['OUTAGE on the head side', 'local timeout'],
    },
    {
      name: 'unreadable head and outage on the base side in the same directory -> unclassified wins',
      head: { status: 1, stdout: 'this is not json', stderr: 'something broke' },
      base: { status: 1, stdout: '', stderr: 'npm error code ENOTFOUND' },
      exit: 3,
      includes: ['UNCLASSIFIED on the head side', 'OUTAGE on the base side'],
    },
    {
      name: 'outage on one side, real new advisory on the other is not computable -> outage',
      head: ok([OTHER_NEW]),
      base: { status: 1, stdout: '', stderr: 'npm error code ETIMEDOUT' },
      exit: 2,
      excludes: ['NEW ADVISORY'],
    },
    {
      name: 'garbage output without an outage marker -> unclassified',
      head: { status: 1, stdout: 'this is not json', stderr: 'something broke' },
      base: ok([]),
      exit: 3,
      includes: ['UNCLASSIFIED on the head side', 'neither an audit report nor an outage marker'],
    },
    {
      name: 'exit 0 without a report -> unclassified',
      head: ok([]),
      base: { status: 0, stdout: '' },
      exit: 3,
      includes: ['exited 0 but printed no audit report'],
    },
    {
      name: 'unknown auditReportVersion -> unclassified',
      head: { status: 0, stdout: { ...report([]), auditReportVersion: 1 } },
      base: ok([]),
      exit: 3,
      includes: ['UNCLASSIFIED on the head side'],
    },
    {
      name: 'report with an unexpected npm exit status -> unclassified',
      head: { status: 2, stdout: report([RESIDUAL]) },
      base: ok([]),
      exit: 3,
      includes: ['status 2 but printed an audit report'],
    },
    {
      name: 'metadata tally disagrees with the vulnerabilities map -> unclassified',
      head: (() => {
        const bad = report([OTHER_NEW]);
        bad.metadata.vulnerabilities.moderate = 0;
        return { status: 1, stdout: bad };
      })(),
      base: ok([]),
      exit: 3,
      includes: ['inconsistent audit report'],
    },
    {
      name: 'metadata tally missing -> unclassified',
      head: { status: 1, stdout: { ...report([OTHER_NEW]), metadata: {} } },
      base: ok([]),
      exit: 3,
      includes: ['no metadata.vulnerabilities tally'],
    },
    {
      name: 'metadata total disagrees with the vulnerabilities map -> unclassified',
      head: (() => {
        const bad = report([OTHER_NEW]);
        bad.metadata.vulnerabilities.total = 5;
        return { status: 1, stdout: bad };
      })(),
      base: ok([]),
      exit: 3,
      includes: ['inconsistent audit report', 'in total'],
    },
    {
      name: 'package with an unknown severity is not counted by the tally -> unclassified',
      head: (() => {
        const bad = report([OTHER_NEW]);
        bad.vulnerabilities['fresh-dep'].severity = 'bogus';
        return { status: 1, stdout: bad };
      })(),
      base: ok([]),
      exit: 3,
      includes: ['inconsistent audit report'],
    },
    {
      name: 'head report covers one dependency while the base covers many (empty lockfile read by npm) -> unclassified',
      head: { status: 0, stdout: report([], 0) },
      base: { status: 0, stdout: report([], 846) },
      exit: 3,
      includes: ['head report covers 0 dependency(ies) but the base report covers 846'],
    },
    {
      name: 'head and base both small -> compared normally',
      head: { status: 0, stdout: report([], 1) },
      base: { status: 0, stdout: report([], 1) },
      exit: 0,
    },
    {
      name: 'more than 40 stderr lines are cut and the omitted count is printed',
      head: {
        status: 1,
        stdout: '',
        stderr: `npm error code ENOTFOUND\n${Array.from({ length: 44 }, (_, i) => `line ${i}`).join('\n')}\n`,
      },
      base: ok([]),
      exit: 2,
      includes: ['npm stderr| (5 more line(s) omitted)'],
      excludes: ['npm stderr| line 43'],
    },
    {
      name: 'advisory without a GitHub advisory url cannot be identified -> unclassified, never a silent pass',
      head: (() => {
        const bad = report([OTHER_NEW]);
        bad.vulnerabilities['fresh-dep'].via[0].url = 'https://example.invalid/advisory/1';
        return { status: 1, stdout: bad };
      })(),
      base: ok([]),
      exit: 3,
      includes: ['cannot identify it'],
    },
    {
      name: 'string via entries are chain references, not advisories',
      head: (() => {
        const chained = report([RESIDUAL]);
        chained.vulnerabilities.dependent = {
          name: 'dependent',
          severity: 'high',
          via: ['old-dep'],
          effects: [],
          range: '*',
          nodes: [],
          fixAvailable: true,
        };
        chained.metadata.vulnerabilities.high = 2;
        chained.metadata.vulnerabilities.total = 2;
        return { status: 1, stdout: chained };
      })(),
      base: ok([RESIDUAL]),
      exit: 0,
      includes: ['NO NEW ADVISORY: base 1, head 1, removed 0'],
    },
  ];
  for (const row of rows) {
    test(row.name, () => {
      const { status, out } = compare(row.head, row.base);
      assert.equal(status, row.exit, out);
      for (const text of row.includes ?? []) assert.ok(out.includes(text), `missing "${text}" in:\n${out}`);
      for (const text of row.excludes ?? []) assert.ok(!out.includes(text), `unexpected "${text}" in:\n${out}`);
    });
  }
});

describe('compare: log hygiene and arguments', () => {
  // Every way a name or an npm stderr line could end the current line and
  // start a workflow command: CR, CRLF, LF, the Unicode line and paragraph
  // separators, and percent-encoded newlines (the runner decodes %0A and %0D
  // inside workflow command data).
  const BREAKS = [
    ['LF', '\n'],
    ['CR', '\r'],
    ['CRLF', '\r\n'],
    ['U+2028', '\u2028'],
    ['U+2029', '\u2029'],
    ['%0A', '%0A'],
    ['%0D', '%0D'],
  ];
  const forgedLines = (out) =>
    out
      .split(/\r\n|\r|\n|\u2028|\u2029/)
      .map((line) => line.trimStart())
      .filter((line) => line.startsWith('::') && !/^::(error|warning|notice)::audit-diff: /.test(line));
  for (const [label, brk] of BREAKS) {
    test(`a ${label} in a package name or in npm stderr cannot forge a workflow command line`, () => {
      const evil = report([{ ...OTHER_NEW, name: `evil${brk}::error::forged-from-name` }]);
      const named = compare({ status: 1, stdout: evil }, ok([]));
      assert.equal(named.status, 1, named.out);
      assert.deepEqual(forgedLines(named.out), [], named.out);
      assert.ok(named.out.includes('evil'), named.out);
      const errored = compare(
        { status: 1, stdout: '', stderr: `${brk}::error::forged-from-stderr${brk}npm error code ENOTFOUND` },
        ok([]),
      );
      assert.equal(errored.status, 2, errored.out);
      assert.deepEqual(forgedLines(errored.out), [], errored.out);
      assert.ok(errored.out.includes('npm stderr| '), errored.out);
    });
  }

  for (const [name, args] of [
    ['no mode', []],
    ['unknown mode', ['frobnicate']],
    ['unknown flag', ['compare', '--label', 'x', '--bogus', '1']],
    ['compare without a side', ['compare', '--label', 'x', '--head-missing']],
    ['run without a base sha', ['run', '--caller', '.', '--directories', '.']],
  ]) {
    test(`usage error (${name}) -> unclassified`, () => {
      const { status, out } = runScript(args);
      assert.equal(status, 3, out);
      assert.ok(out.includes('usage:'), out);
    });
  }
});

describe('run: base commit and per-directory orchestration', () => {
  const BIN = path.join(SCRATCH, 'bin');
  fs.mkdirSync(BIN);
  fs.writeFileSync(
    path.join(BIN, 'npm'),
    `#!/usr/bin/env node
const fs = require('node:fs');
// The real call only: wrong arguments, a missing manifest next to the lockfile
// or a missing quiet-npm environment fail with a distinct status.
if (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(['audit', '--package-lock-only', '--json'])) {
  process.stderr.write('fake npm: unexpected arguments ' + process.argv.slice(2).join(' ') + '\\n');
  process.exit(99);
}
if (process.env.NPM_CONFIG_UPDATE_NOTIFIER !== 'false' || process.env.NPM_CONFIG_FUND !== 'false') {
  process.stderr.write('fake npm: expected NPM_CONFIG_UPDATE_NOTIFIER and NPM_CONFIG_FUND false\\n');
  process.exit(98);
}
if (!fs.existsSync('package.json')) {
  process.stderr.write('fake npm: no package.json next to the lockfile\\n');
  process.exit(97);
}
const lock = fs.readFileSync('package-lock.json', 'utf8');
if (lock.startsWith('OUTAGE')) { process.stderr.write('npm error code ENOTFOUND\\n'); process.exit(1); }
if (lock.startsWith('SLEEP')) { setTimeout(() => {}, 20000); }
else if (lock.startsWith('GARBAGE')) { process.stdout.write('garbage'); process.exit(1); }
else {
  process.stdout.write(lock);
  let total = 0;
  try { total = JSON.parse(lock).metadata.vulnerabilities.total; } catch {}
  process.exit(total > 0 ? 1 : 0);
}
`,
    { mode: 0o755 },
  );
  const env = { PATH: `${BIN}${path.delimiter}${process.env.PATH}` };

  const git = (cwd, ...args) => {
    const r = spawnSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args],
      { cwd, encoding: 'utf8' },
    );
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const write = (repo, dir, lock, withManifest = true) => {
    fs.mkdirSync(path.join(repo, dir), { recursive: true });
    if (lock !== null) fs.writeFileSync(path.join(repo, dir, 'package-lock.json'), lock);
    if (withManifest) fs.writeFileSync(path.join(repo, dir, 'package.json'), '{"name":"x","version":"1.0.0"}');
  };
  const json = (advisories) => JSON.stringify(report(advisories));

  // base commit: clean/ and hit/ are clean, keep/ carries a residual, out/ and
  // bad/ are simulated npm failures; head commit: hit/ gains an advisory,
  // fresh/ is a directory that did not exist on the base, gone/ loses its
  // lockfile.
  const repo = path.join(SCRATCH, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q');
  write(repo, '.', json([]));
  write(repo, 'clean', json([]));
  write(repo, 'hit', json([]));
  write(repo, 'keep', json([RESIDUAL]));
  write(repo, 'out', 'OUTAGE');
  write(repo, 'bad', 'GARBAGE');
  write(repo, 'gone', json([]));
  write(repo, 'shrink', json([]));
  write(repo, 'shrinkbase', json([]));
  fs.writeFileSync(path.join(repo, 'shrinkbase', 'npm-shrinkwrap.json'), json([]));
  write(repo, 'treelock', null);
  fs.mkdirSync(path.join(repo, 'treelock', 'package-lock.json'));
  fs.writeFileSync(path.join(repo, 'treelock', 'package-lock.json', 'x.txt'), 'a directory, not a lockfile');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'base');
  const baseSha = git(repo, 'rev-parse', 'HEAD');
  write(repo, 'hit', json([OTHER_NEW]));
  write(repo, 'fresh', json([RESIDUAL]));
  fs.rmSync(path.join(repo, 'gone', 'package-lock.json'));
  fs.writeFileSync(path.join(repo, 'shrink', 'npm-shrinkwrap.json'), json([]));
  fs.rmSync(path.join(repo, 'shrinkbase', 'npm-shrinkwrap.json'));
  fs.rmSync(path.join(repo, 'treelock', 'package-lock.json'), { recursive: true });
  write(repo, 'treelock', json([OTHER_NEW]));
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'head');

  const run = (directories, extra = {}, sha = baseSha) =>
    runScript(['run', '--caller', repo, '--base-sha', sha, '--directories', directories], { ...env, ...extra });

  const rows = [
    { name: 'unchanged directories with a residual -> no new advisory', dirs: 'clean\nkeep', exit: 0, includes: ['audit-diff: keep: NO NEW ADVISORY: base 1, head 1, removed 0'] },
    { name: 'advisory added in the head commit -> new advisory, base side read from the base commit', dirs: 'hit', exit: 1, includes: ['fresh-dep GHSA-gggg-hhhh-jjjj moderate'] },
    { name: 'directory new in the head commit -> empty base, every advisory new', dirs: 'fresh', exit: 1, includes: ['empty base', 'old-dep GHSA-2222-cccc-ffff high'] },
    { name: 'head lockfile deleted -> unclassified', dirs: 'gone', exit: 3, includes: ['no package-lock.json'] },
    { name: 'outage in one directory -> outage', dirs: 'clean\nout', exit: 2, includes: ['OUTAGE'] },
    { name: 'garbage in one directory -> unclassified', dirs: 'clean\nbad', exit: 3, includes: ['UNCLASSIFIED'] },
    { name: 'finding wins over outage in another directory', dirs: 'out\nhit', exit: 1, includes: ['OUTAGE', 'NEW ADVISORY'] },
    { name: 'finding wins over unclassified in another directory', dirs: 'bad\nhit', exit: 1, includes: ['UNCLASSIFIED', 'NEW ADVISORY'] },
    { name: 'unclassified wins over outage', dirs: 'out\nbad', exit: 3, includes: ['OUTAGE', 'UNCLASSIFIED'] },
    { name: 'blank lines, ./ prefixes and trailing slashes are normalised', dirs: '\n./clean/\n\n', exit: 0, includes: ['audit-diff: clean: NO NEW ADVISORY'] },
    { name: 'empty directories input defaults to the root directory', dirs: '', exit: 0, includes: ['audit-diff: .: NO NEW ADVISORY'] },
    { name: 'whitespace-only directories input defaults to the root directory', dirs: ' \n\t\n  ', exit: 0, includes: ['audit-diff: .: NO NEW ADVISORY'] },
    { name: 'npm-shrinkwrap.json on the head side -> unclassified, not audited as a package-lock', dirs: 'shrink', exit: 3, includes: ['the head tree has an npm-shrinkwrap.json'] },
    { name: 'npm-shrinkwrap.json on the base side -> unclassified', dirs: 'shrinkbase', exit: 3, includes: ['the base commit has an npm-shrinkwrap.json'] },
    { name: 'base package-lock.json is a directory, not a file (not absent) -> unclassified, never an empty base', dirs: 'treelock', exit: 3, includes: ['not a regular file'] },
    { name: 'directory with .. segment is refused', dirs: '../etc', exit: 3, includes: ['without'] },
    { name: 'absolute directory is refused', dirs: '/etc', exit: 3, includes: ['relative path'] },
  ];
  for (const row of rows) {
    test(row.name, () => {
      const { status, out } = run(row.dirs);
      assert.equal(status, row.exit, out);
      for (const text of row.includes) assert.ok(out.includes(text), `missing "${text}" in:\n${out}`);
    });
  }

  test('an npm audit that outlives the local timeout -> outage', () => {
    const sleeper = path.join(SCRATCH, 'sleeper');
    fs.mkdirSync(sleeper);
    git(sleeper, 'init', '-q');
    write(sleeper, '.', 'SLEEP');
    git(sleeper, 'add', '-A');
    git(sleeper, 'commit', '-q', '-m', 'only');
    const sha = git(sleeper, 'rev-parse', 'HEAD');
    const r = runScript(['run', '--caller', sleeper, '--base-sha', sha, '--directories', '.'], {
      ...env,
      AUDIT_DIFF_TIMEOUT_MS: '300',
    });
    assert.equal(r.status, 2, r.out);
    assert.ok(r.out.includes('local timeout'), r.out);
  });

  test('git ls-tree failing on the base side -> unclassified, never an empty base', () => {
    // A git on PATH that fails `ls-tree` and passes every other call to the real git.
    const realGit = process.env.PATH.split(path.delimiter)
      .map((dir) => path.join(dir, 'git'))
      .find((file) => fs.existsSync(file));
    const gitBin = path.join(SCRATCH, 'gitbin');
    fs.mkdirSync(gitBin);
    fs.writeFileSync(
      path.join(gitBin, 'git'),
      `#!/usr/bin/env node
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
if (args.includes('ls-tree')) { process.stderr.write('fatal: simulated ls-tree failure\\n'); process.exit(128); }
const r = spawnSync(${JSON.stringify(realGit)}, args, { stdio: 'inherit' });
process.exit(r.status === null ? 1 : r.status);
`,
      { mode: 0o755 },
    );
    const { status, out } = run('hit', { PATH: `${gitBin}${path.delimiter}${env.PATH}` });
    assert.equal(status, 3, out);
    assert.ok(out.includes('git could not look it up'), out);
    assert.ok(!out.includes('empty base'), out);
  });

  test('base commit not present in the checkout -> unclassified', () => {
    const { status, out } = run('clean', {}, 'a'.repeat(40));
    assert.equal(status, 3, out);
    assert.ok(out.includes('not available in the caller checkout'), out);
  });

  test('base sha that is not 40-hex is refused', () => {
    const { status, out } = run('clean', {}, 'HEAD');
    assert.equal(status, 3, out);
    assert.ok(out.includes('40-character'), out);
  });

  test('an internal error (temp directory cannot be created) -> unclassified, never exit 1', () => {
    const { status, out } = run('clean', { TMPDIR: path.join(SCRATCH, 'no', 'such', 'dir') });
    assert.equal(status, 3, out);
    assert.ok(out.includes('UNCLASSIFIED: internal error'), out);
  });

  // The workflow's own run blocks, extracted from audit-diff.yml and run with
  // the shell and flags GitHub Actions uses for `shell: bash`.
  const WORKFLOW = fs.readFileSync(path.join(HERE, '..', 'workflows', 'audit-diff.yml'), 'utf8').split('\n');
  function stepScript(stepName) {
    const start = WORKFLOW.findIndex((line) => line === `      - name: ${stepName}`);
    assert.ok(start >= 0, `step "${stepName}" not found`);
    const runAt = WORKFLOW.findIndex((line, i) => i > start && line === '        run: |');
    assert.ok(runAt > start, `step "${stepName}" has no run block`);
    const body = [];
    for (let i = runAt + 1; i < WORKFLOW.length; i += 1) {
      const line = WORKFLOW[i];
      if (line.trim() !== '' && !line.startsWith('          ')) break;
      body.push(line.slice(10));
    }
    return body.join('\n');
  }
  function runStep(stepName, stepEnv, cwd = repo) {
    const file = scratchFile(stepScript(stepName));
    const r = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', file], {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, ...env, ...stepEnv },
      timeout: 60000,
      killSignal: 'SIGKILL',
    });
    return { status: r.status, out: r.stdout + r.stderr };
  }
  const COMPARE = 'Compare npm advisories of the base and head trees';
  const stub = (body) => {
    const file = `${scratchFile(body)}.mjs`;
    fs.renameSync(file.slice(0, -4), file);
    return file;
  };

  for (const row of [
    { name: 'script exits 0 with its verdict line', script: SCRIPT, dirs: 'clean', exit: 0 },
    { name: 'script exits 1 with its NEW ADVISORY line', script: SCRIPT, dirs: 'hit', exit: 1, includes: ['NEW ADVISORY'] },
    { name: 'script path does not exist (node exits 1 itself) -> unclassified, not new advisory', script: path.join(SCRATCH, 'missing.mjs'), dirs: 'hit', exit: 3, includes: ['without printing a'] },
    { name: 'script throws before its handler (exit 1, no verdict) -> unclassified', script: stub("throw new Error('boom');"), dirs: 'hit', exit: 3, includes: ['without printing a'] },
    { name: 'script exits 0 without a verdict line -> unclassified', script: stub('process.exit(0);'), dirs: 'hit', exit: 3, includes: ['without printing a'] },
    { name: 'script exits 2 -> outage passes through', script: stub('process.exit(2);'), dirs: 'hit', exit: 2 },
    { name: 'script exits 3 -> unclassified passes through', script: stub('process.exit(3);'), dirs: 'hit', exit: 3 },
    { name: 'script exits with an unknown status -> unclassified', script: stub('process.exit(7);'), dirs: 'hit', exit: 3, includes: ['not one of its outcomes'] },
  ]) {
    test(`workflow compare step: ${row.name}`, () => {
      const { status, out } = runStep(COMPARE, {
        AUDIT_DIFF_SCRIPT: row.script,
        BASE_SHA: baseSha,
        DIRECTORIES: row.dirs,
      });
      assert.equal(status, row.exit, out);
      for (const text of row.includes ?? []) assert.ok(out.includes(text), `missing "${text}" in:\n${out}`);
    });
  }

  for (const [eventName, level] of [
    ['push', 'notice'],
    ['workflow_dispatch', 'notice'],
    ['pull_request_target', 'warning'],
    ['merge_group', 'warning'],
  ]) {
    test(`workflow skip step: ${eventName} prints a ${level}, not a gate, and succeeds`, () => {
      const { status, out } = runStep('Skip outside pull requests', { EVENT_NAME: eventName });
      assert.equal(status, 0, out);
      assert.ok(out.startsWith(`::${level}::audit-diff`), out);
      assert.ok(out.includes('NOT a gate'), out);
    });
  }
});

describe('resolve-base: the base is the first parent of the checked-out merge commit', () => {
  const git = (cwd, ...args) => {
    const r = spawnSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args],
      { cwd, encoding: 'utf8' },
    );
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const commit = (cwd, name) => {
    fs.writeFileSync(path.join(cwd, name), name);
    git(cwd, 'add', '-A');
    git(cwd, 'commit', '-q', '-m', name);
    return git(cwd, 'rev-parse', 'HEAD');
  };
  // main: A -> B; feature: A -> H; HEAD is the no-ff merge of feature into
  // main, whose first parent is B and second parent is H.
  const merged = path.join(SCRATCH, 'merged');
  fs.mkdirSync(merged);
  git(merged, 'init', '-q', '-b', 'main');
  commit(merged, 'a');
  git(merged, 'checkout', '-q', '-b', 'feature');
  const headParent = commit(merged, 'h');
  git(merged, 'checkout', '-q', 'main');
  const baseTip = commit(merged, 'b');
  git(merged, 'merge', '-q', '--no-ff', '-m', 'merge', 'feature');
  const single = path.join(SCRATCH, 'single');
  fs.mkdirSync(single);
  git(single, 'init', '-q', '-b', 'main');
  commit(single, 'a');
  const singleTip = commit(single, 'b');

  const resolve = (caller, eventSha) => {
    const outFile = scratchFile('');
    const r = runScript(['resolve-base', '--caller', caller, '--event-base-sha', eventSha, '--github-output', outFile]);
    return { ...r, output: fs.readFileSync(outFile, 'utf8') };
  };

  for (const row of [
    { name: 'event base sha equals the first parent -> output is that sha, no warning', caller: merged, event: baseTip, exit: 0, output: `sha=${baseTip}\n`, warns: false },
    { name: 'event base sha differs from the first parent -> first parent wins, warning names both', caller: merged, event: headParent, exit: 0, output: `sha=${baseTip}\n`, warns: true },
    { name: 'HEAD has one parent (not a merge commit) -> unclassified, no output', caller: single, event: singleTip, exit: 3, output: '', warns: false },
    { name: 'event base sha is not 40-hex -> unclassified, no output', caller: merged, event: 'main', exit: 3, output: '', warns: false },
  ]) {
    test(row.name, () => {
      const r = resolve(row.caller, row.event);
      assert.equal(r.status, row.exit, r.out);
      assert.equal(r.output, row.output, r.out);
      if (row.warns) {
        assert.ok(r.out.includes(`::warning::audit-diff:`) && r.out.includes(row.event) && r.out.includes(baseTip), r.out);
      } else {
        assert.ok(!r.out.includes('::warning::'), r.out);
      }
    });
  }
});

describe('workflow wiring', () => {
  test('the compare step gets the base from the resolve step; only the resolve step reads the event base sha', () => {
    const lines = fs.readFileSync(path.join(HERE, '..', 'workflows', 'audit-diff.yml'), 'utf8').split('\n');
    const uses = lines
      .map((line, i) => ({ line, i }))
      .filter(({ line }) => !line.trimStart().startsWith('#') && line.includes('pull_request.base.sha'));
    assert.equal(uses.length, 1, JSON.stringify(uses));
    const resolveAt = lines.findIndex((line) => line === '      - name: Resolve the base commit');
    const compareAt = lines.findIndex((line) => line === '      - name: Compare npm advisories of the base and head trees');
    assert.ok(resolveAt >= 0 && compareAt > resolveAt);
    assert.ok(uses[0].i > resolveAt && uses[0].i < compareAt, 'event base sha read outside the resolve step');
    assert.ok(lines.slice(compareAt).some((line) => line.trim() === 'BASE_SHA: ${{ steps.base.outputs.sha }}'));
  });
});
