/**
 * Every rule id the registry ships, as a sorted, dependency-free list.
 *
 * `config.ts` needs the list to refuse a typo'd key under `rules:` (an
 * override of `prose-slop/em-dsh` silently changes nothing), and it must not
 * get it from `packs/registry.ts`: `packs/review-slop.ts` imports `config.ts`,
 * so importing the registry back from `config.ts` would close an import cycle.
 * This module imports nothing, so it sits below both.
 *
 * `test/registry.test.ts` pins this list to the registry's own rule ids, so a
 * rule added, renamed or removed without updating this file fails a test
 * instead of turning the check below into a false refusal.
 */
export const RULE_IDS: readonly string[] = [
  "agent-tics/claude-code-footer",
  "agent-tics/coauthored-by-claude",
  "agent-tics/doubled-summary-heading",
  "agent-tics/ellipsis-promise",
  "agent-tics/placeholder-todo",
  "agent-tics/stray-invoke-tag",
  "agent-tics/stray-result-tag",
  "code-slop/async-without-await",
  "code-slop/backcompat-shim-unreleased",
  "code-slop/default-on-required-param",
  "code-slop/empty-or-rethrow-catch",
  "code-slop/phantom-import",
  "code-slop/single-callsite-helper",
  "code-slop/stub-body",
  "code-slop/try-catch-cannot-throw",
  "code-slop/unused-export",
  "comment-slop/ascii-banner",
  "comment-slop/comment-heavier-than-body",
  "comment-slop/comment-restates-next-line",
  "comment-slop/jsdoc-on-trivial-accessor",
  "comment-slop/orphan-markers",
  "placement-slop/dated-evidence",
  "placement-slop/home-path",
  "placement-slop/opaque-id",
  "placement-slop/org-marker",
  "placement-slop/tally-phrase",
  "prose-slop/delve-tapestry",
  "prose-slop/em-dash",
  "prose-slop/hedging-opener",
  "prose-slop/marketing-adjectives",
  "prose-slop/redundant-note",
  "prose-slop/tldr-at-end",
  "prose-slop/triple-adjective",
  "review-slop/finding-id",
  "review-slop/handoff-phrase",
  "review-slop/round-reference",
  "ui-slop/ai-color-palette",
  "ui-slop/animate-layout-properties",
  "ui-slop/flat-type-hierarchy",
  "ui-slop/focus-outline-removed",
  "ui-slop/gradient-text",
  "ui-slop/img-missing-alt",
  "ui-slop/lorem-ipsum-placeholder",
  "ui-slop/monospace-everywhere",
  "ui-slop/skipped-heading-levels",
  "ui-slop/viewport-zoom-disabled",
  "workflow-slop/audit-gate-missing",
  "workflow-slop/audit-gate-shape",
  "workflow-slop/node20-action-major",
  "workflow-slop/run-expression",
  "workflow-slop/unparseable-workflow",
  "workflow-slop/unsupported-yaml-construct",
];
