import fs from "node:fs";
import path from "node:path";
import YAML, { isScalar } from "yaml";
import {
  describeLimit,
  FileTooLargeError,
  readFileBounded,
} from "./bounded-read.js";
import { isV03OrLater } from "./spec-version.js";
import { isRecord } from "./util.js";
import type {
  BundleContext,
  BundleDoc,
  FrontmatterInfo,
  OversizedDoc,
  RunGit,
  SpecVersion,
} from "./types.js";

const RESERVED_BASENAMES = new Set(["index.md", "log.md"]);

/**
 * The OKF spec versions this tool knows, in the exact spelling a bundle-root
 * `index.md` must use for them (also what a finding names as supported).
 */
export const SUPPORTED_OKF_VERSION_TEXTS = ["0.1", "0.2", "0.3"] as const;

export function loadBundle(
  bundleDir: string,
  repoRoot?: string,
  runGit?: RunGit,
): BundleContext {
  const files = walkMarkdownFiles(bundleDir);
  const docs: BundleDoc[] = [];
  const oversizedDocs: OversizedDoc[] = [];
  for (const absPath of files) {
    const relPath = path.relative(bundleDir, absPath).split(path.sep).join("/");
    const basename = path.basename(absPath);
    let raw: string;
    try {
      raw = readFileBounded(absPath);
    } catch (err) {
      // An oversized document is reported, not read: it stays out of `docs`
      // so no rule draws a conclusion from content that is not there. Any
      // other read failure propagates exactly as it always has.
      if (err instanceof FileTooLargeError) {
        oversizedDocs.push({ relPath, size: err.size, limit: err.limit });
        continue;
      }
      throw err;
    }
    const { frontmatter, body } = parseFrontmatter(raw);
    docs.push({
      relPath,
      basename,
      isReserved: RESERVED_BASENAMES.has(basename),
      raw,
      frontmatter,
      body,
    });
  }
  docs.sort((a, b) => a.relPath.localeCompare(b.relPath));
  oversizedDocs.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return {
    bundleDir,
    repoRoot,
    docs,
    oversizedDocs,
    oversizedTargets: [],
    specUnknownBy: oversizedDocs.find((doc) => doc.relPath === "index.md"),
    runGit,
    specVersion: detectSpecVersion(docs),
  };
}

/** One bundle-root `okf_version` value, as read from a doc's frontmatter. */
export interface OkfVersionRead {
  /** The supported version the value declares, undefined when it declares none (an unrecognized value, a non-scalar, no frontmatter, an unparseable block). */
  version?: (typeof SUPPORTED_OKF_VERSION_TEXTS)[number];
  /** The value as the frontmatter spells it, for naming in a finding. */
  text: string;
}

/**
 * Reads the `okf_version` value of a bundle-root `index.md` frontmatter,
 * accepting both the quoted-string form (`okf_version: "0.2"`) and the YAML
 * number form (`okf_version: 0.2`). A NUMBER is recognized only when the raw
 * frontmatter spells one of the supported versions exactly: YAML resolves
 * `0.20` (or `0.200`) to the number `0.2`, so the parsed value alone would
 * read a misspelling as a v0.2 declaration. A string needs no such check
 * because YAML keeps its text, quotes and all.
 */
export function readOkfVersion(frontmatter: FrontmatterInfo): OkfVersionRead {
  const value = isRecord(frontmatter.parsed)
    ? frontmatter.parsed.okf_version
    : undefined;
  if (typeof value === "string") return asOkfVersion(value.trim());
  if (typeof value === "number") {
    const raw = rawOkfVersionText(frontmatter.yaml);
    const text = raw === undefined || raw.trim() === "" ? String(value) : raw;
    return asOkfVersion(text);
  }
  return { text: describeOkfVersionValue(value) };
}

function asOkfVersion(text: string): OkfVersionRead {
  const version = SUPPORTED_OKF_VERSION_TEXTS.find((v) => v === text);
  return version === undefined ? { text } : { version, text };
}

/**
 * The raw `okf_version` scalar as the frontmatter spells it, read through the
 * YAML AST rather than a line regex, so a trailing comment (`0.2 # current`),
 * a flow-style block (`{ okf_version: 0.2 }`) and an `okf_version:` line
 * anywhere outside this block never confuse it. Undefined when the key is
 * absent or is not a scalar.
 */
function rawOkfVersionText(yamlText: string | undefined): string | undefined {
  if (yamlText === undefined) return undefined;
  try {
    const node = YAML.parseDocument(yamlText).getIn(["okf_version"], true);
    if (!isScalar(node) || !node.range) return undefined;
    return yamlText.slice(node.range[0], node.range[1]);
  } catch {
    // A block this reader cannot walk declares nothing; the caller falls back
    // to the parsed value's text.
    return undefined;
  }
}

/** How an `okf_version` value that is neither a string nor a number is named in a finding. */
function describeOkfVersionValue(value: unknown): string {
  if (value === null) return "(no value)";
  if (value === undefined) return "(absent)";
  if (typeof value === "object")
    return Array.isArray(value) ? "(a list)" : "(a mapping)";
  return String(value);
}

/**
 * The OKF spec version declared by the bundle: the bundle-root `index.md`
 * frontmatter's `okf_version` key (OKF v0.2), accepted in both the YAML
 * number form (`okf_version: 0.2`, spelled exactly that -- see
 * `readOkfVersion`) and the quoted-string form (`okf_version: "0.2"`). No key,
 * no frontmatter, an unparseable block, a non-root `index.md` (only the BUNDLE
 * ROOT declares the version), or a value that is none of `0.1`, `0.2`, `0.3`
 * all resolve to `v0.1`: the absent case is the entire existing corpus, which
 * predates the key, and an unrecognized value (a future `0.4`, a typo, a `0.20`
 * that YAML parses to 0.2) must not silently promote the bundle to v0.2 rule
 * semantics -- `reserved-files-bare` reports it by name, so the author is not
 * left with the generic "reserved file must not carry a frontmatter block"
 * error as the only hint. `runCheck` may replace this with the explicit
 * `--spec` override.
 */
function detectSpecVersion(docs: BundleDoc[]): SpecVersion {
  const rootIndex = docs.find((doc) => doc.relPath === "index.md");
  if (!rootIndex) return "v0.1";
  const declared = readOkfVersion(rootIndex.frontmatter).version;
  return declared === undefined ? "v0.1" : `v${declared}`;
}

function walkMarkdownFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkMarkdownFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Whether any segment of a bundle-relative, forward-slash-separated path
 * starts with `.`: OKF v0.3 keeps dot files (`.foo.md`) and dot directories
 * (`.hidden/x.md`) out of the bundle, and `runCheck` uses this to exclude
 * such docs from every rule under v0.3 (after the `--spec` override, which
 * is what decides the spec generation; see `src/cli.ts`).
 *
 * The filter lives HERE (a predicate over the loaded doc list) and NOT in
 * `walkMarkdownFiles`: the walk is shared by every spec version and by
 * every `loadBundle` caller, v0.1 and v0.2 bundles keep being checked
 * against their dot files exactly as before, and the walk has no spec
 * version to gate on.
 */
export function hasDotPathSegment(relPath: string): boolean {
  return relPath.split("/").some((segment) => segment.startsWith("."));
}

/**
 * The docs that belong to the bundle under the given spec version: under
 * OKF v0.3 and later every doc with a dot path segment is dropped, under
 * v0.1 and v0.2 the list is returned unchanged. `check` (after its
 * `--spec` override), `restamp`, `docs-for` and `repoint` all take their
 * doc list from here, so no command sees a doc `check` does not.
 */
export function bundleDocsFor(
  docs: BundleDoc[],
  specVersion: SpecVersion,
): BundleDoc[] {
  return isV03OrLater(specVersion)
    ? docs.filter((doc) => !hasDotPathSegment(doc.relPath))
    : docs;
}

/**
 * Why the spec version of the bundle is unknown, or undefined when it is not:
 * the bundle-root `index.md` is over the file size limit, so the `okf_version`
 * it declares was not read, and `v0.1` would be a guess that turns errors into
 * warnings or the other way round. One text for `check`, `docs-for`, `repoint`
 * and `restamp`.
 */
export function unknownSpecReason(
  ctx: BundleContext,
  hasSpecOption = false,
): string | undefined {
  const doc = ctx.specUnknownBy;
  if (doc === undefined) return undefined;
  return `the OKF version of the bundle is unknown: its index.md is ${doc.size} bytes, over the ${describeLimit(doc.limit)} limit, so its okf_version was not read; ${hasSpecOption ? "pass --spec <version> to name it" : "bring index.md under the limit"}`;
}

/**
 * `bundleDocsFor`, applied to a loaded bundle: narrows both its readable docs
 * and its oversized docs to the ones that belong to the bundle under the
 * context's spec version. Every command that loads a bundle calls it once.
 */
export function scopeBundleDocs(ctx: BundleContext): void {
  ctx.docs = bundleDocsFor(ctx.docs, ctx.specVersion);
  ctx.oversizedDocs = isV03OrLater(ctx.specVersion)
    ? ctx.oversizedDocs.filter((doc) => !hasDotPathSegment(doc.relPath))
    : ctx.oversizedDocs;
}

/**
 * A frontmatter block is the first line being exactly `---` up to the next
 * line that is exactly `---`. Anything else (no opening delimiter, or an
 * opening delimiter with no matching close) counts as no frontmatter block
 * at all, per the OKF v0.1 shape rule.
 *
 * Exported so `sources-fresh` can apply the IDENTICAL parse to a historical
 * blob (`git show <sha>:<path>`) that `loadBundle` applies to the working-tree
 * file: the rule's re-stamp test compares the parsed frontmatter `timestamp`
 * VALUE across a commit boundary, and a second, subtly different parser there
 * would decide freshness by a different notion of "frontmatter" than the rest
 * of the tool.
 */
export function parseFrontmatter(raw: string): {
  frontmatter: FrontmatterInfo;
  body: string;
} {
  const lines = raw.split(/\r?\n/);
  if (lines[0] !== "---") {
    return { frontmatter: { present: false }, body: raw };
  }
  let closingIndex = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === "---") {
      closingIndex = i;
      break;
    }
  }
  if (closingIndex === -1) {
    return { frontmatter: { present: false }, body: raw };
  }
  const yamlText = lines.slice(1, closingIndex).join("\n");
  const body = lines.slice(closingIndex + 1).join("\n");
  try {
    const parsed = YAML.parse(yamlText);
    return { frontmatter: { present: true, parsed, yaml: yamlText }, body };
  } catch (err) {
    const parseError = err instanceof Error ? err.message : String(err);
    return { frontmatter: { present: true, parseError, yaml: yamlText }, body };
  }
}
