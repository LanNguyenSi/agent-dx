// Tests for check-v1-tag.mjs. Every case builds a throwaway git repository,
// runs the script as a process the way the workflow does, and asserts the exit
// code and the log line.
//
// Run: node --test .github/scripts/

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'check-v1-tag.mjs');
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'check-v1-tag-test-'));
after(() => fs.rmSync(SCRATCH, { recursive: true, force: true }));

const ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
let counter = 0;

function git(repo, ...args) {
  const r = spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
    '-c', 'tag.gpgsign=false', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', env: ENV });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

// tags: list of [name, kind, commitIndex]; kind is 'annotated' or 'light'.
function makeRepo(tags) {
  const repo = path.join(SCRATCH, `r${counter++}`);
  fs.mkdirSync(repo);
  git(repo, 'init', '-q');
  const commits = [];
  for (let i = 0; i < 3; i++) {
    git(repo, 'commit', '-q', '--allow-empty', '-m', `c${i}`);
    commits.push(git(repo, 'rev-parse', 'HEAD'));
  }
  for (const [name, kind, idx] of tags) {
    if (kind === 'annotated') git(repo, 'tag', '-a', '-m', name, name, commits[idx]);
    else git(repo, 'tag', name, commits[idx]);
  }
  return repo;
}

function run(repo) {
  const r = spawnSync(process.execPath, [SCRIPT, '--repo', repo], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout };
}

const OK = 0;
const FAIL = 1;
const cases = [
  ['equal, both annotated', [['slop-detector/v0.11.0', 'annotated', 2], ['v1', 'annotated', 2]], OK, /both point at/],
  ['equal, lightweight v1 on annotated release tag', [['slop-detector/v0.11.0', 'annotated', 2], ['v1', 'light', 2]], OK, /both point at/],
  ['equal, lightweight release tag and annotated v1', [['slop-detector/v0.11.0', 'light', 2], ['v1', 'annotated', 2]], OK, /both point at/],
  ['v1 behind the release tag', [['slop-detector/v0.10.0', 'annotated', 1], ['slop-detector/v0.11.0', 'annotated', 2], ['v1', 'annotated', 1]], FAIL, /move v1/],
  ['v1 missing', [['slop-detector/v0.11.0', 'annotated', 2]], FAIL, /::error::/],
  ['release tag missing', [['v1', 'annotated', 2]], FAIL, /no stable/],
  ['only a pre-release tag', [['slop-detector/v1.0.0-rc.1', 'annotated', 2], ['v1', 'annotated', 2]], FAIL, /no stable/],
  ['pre-release higher than stable is ignored', [['slop-detector/v0.11.0', 'annotated', 1], ['slop-detector/v0.12.0-rc.1', 'annotated', 2], ['v1', 'annotated', 1]], OK, /v0\.11\.0/],
  ['0.11 is above 0.9 numerically', [['slop-detector/v0.9.0', 'annotated', 2], ['slop-detector/v0.11.0', 'annotated', 1], ['v1', 'annotated', 1]], OK, /v0\.11\.0/],
  ['0.9 above 0.11 would be a string-order bug', [['slop-detector/v0.9.0', 'annotated', 2], ['slop-detector/v0.11.0', 'annotated', 1], ['v1', 'annotated', 2]], FAIL, /v0\.11\.0/],
  ['patch decides when major and minor are equal', [['slop-detector/v0.11.2', 'annotated', 2], ['slop-detector/v0.11.10', 'annotated', 1], ['v1', 'annotated', 1]], OK, /v0\.11\.10/],
  ['patch decides, v1 on the lower patch', [['slop-detector/v0.11.2', 'annotated', 2], ['slop-detector/v0.11.10', 'annotated', 1], ['v1', 'annotated', 2]], FAIL, /v0\.11\.10/],
  ['major decides over a higher minor', [['slop-detector/v0.20.0', 'annotated', 2], ['slop-detector/v1.0.0', 'annotated', 1], ['v1', 'annotated', 1]], OK, /v1\.0\.0/],
  ['lower minor with higher patch does not win', [['slop-detector/v0.9.5', 'annotated', 2], ['slop-detector/v0.11.0', 'annotated', 1], ['v1', 'annotated', 1]], OK, /v0\.11\.0/],
  ['lower major with higher minor does not win', [['slop-detector/v2.5.0', 'annotated', 2], ['slop-detector/v10.0.0', 'annotated', 1], ['v1', 'annotated', 1]], OK, /v10\.0\.0/],
  ['other packages tags are ignored', [['slop-detector/v0.11.0', 'annotated', 1], ['okf-kit/v9.0.0', 'annotated', 2], ['v1', 'annotated', 1]], OK, /v0\.11\.0/],
];

describe('check-v1-tag', () => {
  for (const [name, tags, code, pattern] of cases) {
    test(name, () => {
      const r = run(makeRepo(tags));
      assert.equal(r.code, code, r.out);
      assert.match(r.out, pattern);
    });
  }

  test('not a git repository fails closed', () => {
    const dir = path.join(SCRATCH, 'plain');
    fs.mkdirSync(dir);
    const r = run(dir);
    assert.equal(r.code, FAIL);
    assert.match(r.out, /::error::git /);
  });

  test('usage error exits 2', () => {
    const r = spawnSync(process.execPath, [SCRIPT, '--bogus'], { encoding: 'utf8' });
    assert.equal(r.status, 2);
  });
});
