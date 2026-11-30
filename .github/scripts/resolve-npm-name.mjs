#!/usr/bin/env node
// Print the npm package name of a package directory under packages/.
//
// The operator workflows (npm-deprecate.yml, npm-dist-tag.yml) take a package
// DIRECTORY name as input, the same tokens as publish-npm.yml's PUBLISHABLE
// list, and call npm with the name read from packages/<dir>/package.json, so
// a package whose npm name differs from its directory (a scoped name) works
// and an unscoped one behaves as before. publish-npm.yml reads the name from
// package.json the same way.
//
// Modes:
//   <dir> [--root <path>]   print the name; on a bad directory name, a
//                           missing or unreadable package.json, or an empty
//                           or malformed name print ::error:: and exit 1
//   --self-test             exercise the resolver against fixtures and the
//                           unscoped packages of this repository

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DIR_RE = /^[a-z0-9][a-z0-9-]*$/;
const NAME_RE = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;

export function resolveNpmName(dir, root) {
  if (typeof dir !== "string" || !DIR_RE.test(dir)) {
    return { error: `'${dir}' is not a package directory name` };
  }
  let name;
  try {
    name = JSON.parse(readFileSync(join(root, "packages", dir, "package.json"), "utf8")).name;
  } catch {
    return { error: `cannot read packages/${dir}/package.json` };
  }
  if (typeof name !== "string" || name === "") {
    return { error: `packages/${dir}/package.json has no name` };
  }
  if (name.length > 214 || !NAME_RE.test(name)) {
    return { error: `packages/${dir}/package.json has a malformed name '${name}'` };
  }
  return { name };
}

function run(args) {
  const self = fileURLToPath(import.meta.url);
  const r = spawnSync(process.execPath, [self, ...args], { encoding: "utf8" });
  return { code: r.status, out: r.stdout.trim(), err: r.stderr };
}

function selfTest() {
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const tmp = mkdtempSync(join(tmpdir(), "resolve-npm-name-"));
  const failures = [];
  const put = (dir, pkg) => {
    mkdirSync(join(tmp, "packages", dir), { recursive: true });
    writeFileSync(join(tmp, "packages", dir, "package.json"), pkg);
  };
  try {
    put("scoped", JSON.stringify({ name: "@owner/scoped" }));
    put("plain", JSON.stringify({ name: "plain" }));
    put("empty", JSON.stringify({ name: "" }));
    put("noname", JSON.stringify({ version: "1.0.0" }));
    put("upper", JSON.stringify({ name: "Upper" }));
    put("space", JSON.stringify({ name: "a b" }));
    put("badjson", "{");
    put("long", JSON.stringify({ name: "a".repeat(215) }));
    // A readable package.json one level above packages/<dir>: only the
    // directory-name check keeps "../x" from reaching it.
    mkdirSync(join(tmp, "packages", "..", "outside"), { recursive: true });
    writeFileSync(join(tmp, "outside", "package.json"), JSON.stringify({ name: "outside" }));
    const cases = [
      ["scoped name", ["scoped"], 0, "@owner/scoped"],
      ["unscoped name", ["plain"], 0, "plain"],
      ["empty name is refused as having no name", ["empty"], 1, undefined, "has no name"],
      ["missing name is refused", ["noname"], 1],
      ["uppercase name is refused", ["upper"], 1],
      ["name with a space is refused", ["space"], 1],
      ["unparsable package.json is refused", ["badjson"], 1],
      ["missing directory is refused", ["nope"], 1],
      ["a name over 214 characters is refused", ["long"], 1],
      ["path traversal is refused", ["../outside"], 1],
      ["empty directory name is refused", [""], 1],
    ];
    for (const [label, args, code, out, message] of cases) {
      const r = run([...args, "--root", tmp]);
      if (r.code !== code || (out !== undefined && r.out !== out)) {
        failures.push(`${label}: exit ${r.code}, output '${r.out}'`);
      }
      if (message !== undefined && !r.err.includes(message)) {
        failures.push(`${label}: the refusal does not say '${message}': ${r.err.trim()}`);
      }
      if (code === 1 && (r.out !== "" || !r.err.includes("::error::"))) {
        failures.push(`${label}: a refusal must print ::error:: on stderr and nothing on stdout`);
      }
    }
    // The packages that are unscoped today keep resolving to their directory name.
    for (const dir of ["orchestrator-workflow", "okf-kit", "agent-primitives", "friction-log"]) {
      const r = run([dir, "--root", repoRoot]);
      if (r.code !== 0 || r.out !== dir) failures.push(`${dir} resolves to '${r.out}', not ${dir}`);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  if (failures.length > 0) {
    for (const f of failures) console.error(`self-test FAILED: ${f}`);
    process.exit(1);
  }
  console.log("resolve-npm-name self-test ok");
}

const args = process.argv.slice(2);
if (args[0] === "--self-test") {
  selfTest();
} else {
  const rootAt = args.indexOf("--root");
  const root = rootAt >= 0 ? args[rootAt + 1] : ".";
  const result = resolveNpmName(args[0], root);
  if (result.error !== undefined) {
    console.error(`::error::${result.error}`);
    process.exit(1);
  }
  console.log(result.name);
}
