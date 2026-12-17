#!/usr/bin/env node
// Assert that the moving tag `v1` (the major tag the slop-detector action is
// pinned by) points at the same commit as the highest stable
// `slop-detector/v*` release tag. A release cut moves `v1` by hand (see
// CONTRIBUTING.md, "Releasing a published package"); this check is what makes
// a forgotten move visible.
//
// Both tags are peeled to the commit they name (`<tag>^{commit}`), so an
// annotated and a lightweight tag compare by commit. "Highest stable" means
// the highest `slop-detector/vMAJOR.MINOR.PATCH` by numeric comparison
// (0.11.0 is above 0.9.0); a tag with a prerelease or any other suffix, and a
// tag that is not that shape, is ignored. The check fails closed: no stable
// release tag, a missing `v1`, a tag that cannot be peeled to a commit, or a
// failing git command all exit 1 with an ::error:: line, never a pass.
//
// Usage: node check-v1-tag.mjs [--repo <dir>]
//   exit 0 when v1 is on the release commit, 1 on a mismatch or any failure,
//   2 on a usage error.

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const RELEASE = /^slop-detector\/v(\d+)\.(\d+)\.(\d+)$/;
const MOVING = "v1";

function git(repo, args) {
  const r = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
  if (r.error || r.status !== 0) {
    const why = r.error ? r.error.message : (r.stderr || "").trim() || `exit ${r.status}`;
    throw new Error(`git ${args.join(" ")} failed: ${why}`);
  }
  return r.stdout.trim();
}

function commitOf(repo, tag) {
  return git(repo, ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`]);
}

export function check(repo) {
  const names = git(repo, ["tag", "--list", "slop-detector/v*"]).split("\n").filter(Boolean);
  let best = null;
  for (const name of names) {
    const m = RELEASE.exec(name);
    if (!m) continue;
    const parts = [Number(m[1]), Number(m[2]), Number(m[3])];
    const higher =
      !best ||
      parts[0] > best.parts[0] ||
      (parts[0] === best.parts[0] &&
        (parts[1] > best.parts[1] || (parts[1] === best.parts[1] && parts[2] > best.parts[2])));
    if (higher) best = { name, parts };
  }
  if (!best) throw new Error("no stable slop-detector/v<major>.<minor>.<patch> tag found (are tags fetched?)");
  const release = commitOf(repo, best.name);
  const moving = commitOf(repo, MOVING);
  if (release !== moving) {
    throw new Error(
      `${MOVING} points at ${moving} but ${best.name} points at ${release}; move ${MOVING} as described in CONTRIBUTING.md, "Releasing a published package".`,
    );
  }
  return `${MOVING} and ${best.name} both point at ${release}`;
}

function main(argv) {
  let repo = ".";
  if (argv.length === 2 && argv[0] === "--repo") repo = argv[1];
  else if (argv.length !== 0) {
    console.error("usage: check-v1-tag.mjs [--repo <dir>]");
    return 2;
  }
  try {
    console.log(check(repo));
    return 0;
  } catch (e) {
    console.log(`::error::${String(e.message).replace(/[%\r\n]/g, (c) => ({ "%": "%25", "\r": "%0D", "\n": "%0A" })[c])}`);
    return 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
