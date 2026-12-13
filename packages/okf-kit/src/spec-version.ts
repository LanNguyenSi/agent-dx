import type { SpecVersion } from "./types.js";

/** Every OKF spec version this tool knows, oldest first. */
const SPEC_VERSION_ORDER: readonly SpecVersion[] = ["v0.1", "v0.2", "v0.3"];

/**
 * True for OKF v0.2 and every later spec version. Every rule that changed
 * behavior at v0.2 (the `generated` block, footnote citations, the stricter
 * reserved-file structure, the `okf_version` exception on the bundle-root
 * index.md) gates on this instead of comparing against one version literal,
 * so a later spec version inherits the v0.2 rules until it deliberately
 * changes one.
 */
export function isV02OrLater(spec: SpecVersion): boolean {
  return SPEC_VERSION_ORDER.indexOf(spec) >= SPEC_VERSION_ORDER.indexOf("v0.2");
}

/**
 * True for OKF v0.3 and every later spec version. v0.3 inherits every v0.2
 * rule unchanged EXCEPT the ones it deliberately relaxes; a rule that
 * deviates from v0.2 at v0.3 gates on this instead of `isV02OrLater`, so
 * the deviation starts exactly where the spec introduces it and a later
 * spec version inherits the deviation until it deliberately changes one.
 */
export function isV03OrLater(spec: SpecVersion): boolean {
  return SPEC_VERSION_ORDER.indexOf(spec) >= SPEC_VERSION_ORDER.indexOf("v0.3");
}

/**
 * The `okf_version` frontmatter text that declares a spec version, e.g.
 * `v0.3` -> `0.3`.
 */
export function okfVersionText(spec: SpecVersion): string {
  return spec.slice(1);
}
