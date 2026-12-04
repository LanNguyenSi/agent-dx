/**
 * The git reads of the spec state verbs. The readers themselves live in
 * `lint/git/blobs.ts` (the lint rules need them, and a lint module imports
 * nothing from `state/`); this module re-exports them under the path the
 * state, approve, repo and closure modules have always imported.
 */
export { isSpecLayoutPath } from "../formats/specs-root.js";
export * from "../lint/git/blobs.js";
