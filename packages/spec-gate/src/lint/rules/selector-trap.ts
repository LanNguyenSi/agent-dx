/**
 * The selector-trap rule: a command set whose `{selector}` command cannot
 * accept what its discovery command prints.
 *
 * - `selector-command-trap` (error, needs git, both profiles): a command of
 *   `.spec-gate/commands.yaml` at `commands_ref` passes `{selector}` as the
 *   value of a test-name option (`-t`, `--testNamePattern`,
 *   `--test-name-pattern`) while the
 *   discovery command is a list form whose lines are not name patterns. A
 *   selector copied from such a line matches no test, the runner skips
 *   every test and exits 0, and the run records a pass. The check is a
 *   list of known traps (`SELECTOR_TRAPS`), not a proof: a pair that is not
 *   in the list gets no finding.
 *
 * The lint never runs discovery, so the shape of a selector at run time is
 * unknowable here; the command set is known at `commands_ref`, and that is
 * all the rule reads. A command set that cannot be read there (not a
 * trusted reference, missing, invalid) is the other rules' finding, not this
 * one's.
 */
import { LintGitError } from "../git/index.js";
import { COMMANDS_PATH, templatesAtCommandsRef } from "../commands-at-ref.js";
import { valueOf } from "../inputs.js";
import type { GitInputs, RuleContext, RuleDef, RuleFinding } from "../types.js";

const SELECTOR = "{selector}";

/** One known pair of a discovery form and a name-pattern option that cannot work together. */
export interface SelectorTrap {
  /** The finding's `code`. */
  id: string;
  /** The runner: an argv element of the command and of the discovery argv. */
  runner: string;
  /** Elements that must also appear in the discovery argv: the list form. */
  discovery: readonly string[];
  /** The options whose value is a test-name pattern, not a path or a node id. */
  nameOptions: readonly string[];
  /** Why the pair fails and what to write instead. */
  message: string;
}

/** The known traps; one entry per runner and list form. */
export const SELECTOR_TRAPS: readonly SelectorTrap[] = [
  {
    id: "vitest-name-pattern",
    runner: "vitest",
    discovery: ["list"],
    nameOptions: ["-t", "--testNamePattern", "--test-name-pattern"],
    message:
      "vitest list prints a file path or a `file > describe > name` line, and -t takes a test-name pattern that such a line does not match, so a selector taken from discovery selects no test and vitest exits 0 with every test skipped; use `vitest list --filesOnly` as discovery and `vitest run {selector}` as the command (the pair works only when no vitest project has a name: otherwise `vitest list` prefixes each line with `[name] ` and `vitest run` does not accept that line)",
  },
  {
    id: "jest-name-pattern",
    runner: "jest",
    discovery: ["--listTests"],
    nameOptions: ["-t", "--testNamePattern", "--test-name-pattern"],
    message:
      "jest --listTests prints test file paths, and -t takes a test-name pattern that a path does not match, so a selector taken from discovery selects no test; use `jest {selector}`, which takes a path",
  },
];

/** A trailing `@<version>` after a non-empty name: `vitest@4.1.12`, not `@scope/pkg`. */
const VERSION_SUFFIX_RE = /^(.+)@[\^~]?\d[0-9A-Za-z.+-]*$/;

/**
 * Whether `token` is an element of `argv`: an exact element, or the
 * basename of the first element (`node_modules/.bin/vitest`), in either case
 * without one trailing `@<version>` (`vitest@4`). Never a match on a joined
 * string.
 */
function hasToken(argv: readonly string[], token: string): boolean {
  return argv.some((raw, i) => {
    const element = raw.replace(VERSION_SUFFIX_RE, "$1");
    return (
      element === token || (i === 0 && element.split(/[\\/]/).pop() === token)
    );
  });
}

/**
 * The option of `trap` that receives `{selector}` in `argv`, or `undefined`.
 * The `option={selector}` form is matched too, although the command set
 * parser refuses a placeholder inside an element today
 * (`selector-embedded`): a set that spells it never reaches this rule, and
 * the match stays correct if the parser ever accepts the form.
 */
function selectorOption(
  trap: SelectorTrap,
  argv: readonly string[],
): string | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    const element = argv[i]!;
    for (const option of trap.nameOptions) {
      if (element === SELECTOR && argv[i - 1] === option) {
        return option;
      }
      if (element === `${option}=${SELECTOR}`) return option;
    }
  }
  return undefined;
}

/**
 * The traps `command` falls into given the `discovery` argv, each with the
 * option that carries the selector. Empty when the command set has no
 * discovery entry.
 */
export function trapsOf(
  command: readonly string[],
  discovery: readonly string[] | undefined,
): { trap: SelectorTrap; option: string }[] {
  if (discovery === undefined) return [];
  const found: { trap: SelectorTrap; option: string }[] = [];
  for (const trap of SELECTOR_TRAPS) {
    if (!hasToken(command, trap.runner)) continue;
    if (!hasToken(discovery, trap.runner)) continue;
    if (!trap.discovery.every((token) => discovery.includes(token))) continue;
    const option = selectorOption(trap, command);
    if (option !== undefined) found.push({ trap, option });
  }
  return found;
}

/** The repository of a rule that declared `needsGit`; the engine skips the rule otherwise. */
function gitOf(ctx: RuleContext): GitInputs {
  if (ctx.git === undefined) {
    throw new Error("a rule read git inputs it did not declare in needsGit");
  }
  return ctx.git;
}

const FILE = `repo:${COMMANDS_PATH}`;

export function checkSelectorCommandTrap(ctx: RuleContext): RuleFinding[] {
  const git = gitOf(ctx);
  try {
    const templates = templatesAtCommandsRef(
      git.repo,
      valueOf(ctx.inputs.spec).frontmatter.commands_ref,
      git.reference,
      ctx.probe?.text,
    );
    if (!templates.ok) return [];
    const findings: RuleFinding[] = [];
    for (const [name, argv] of templates.byName) {
      for (const { trap, option } of trapsOf(argv, templates.discoveryArgv)) {
        findings.push({
          file: FILE,
          path: `commands.${name}`,
          id: name,
          code: trap.id,
          message: `command ${name} passes {selector} to ${option}: ${trap.message}`,
        });
      }
    }
    return findings;
  } catch (err) {
    if (!(err instanceof LintGitError)) throw err;
    return [
      {
        file: FILE,
        path: "$",
        code: err.code,
        message: `the check could not read the repository (${err.code}); the command set was not checked for selector traps`,
      },
    ];
  }
}

/** The selector-trap rules, in the order of `docs/lint.md`. */
export const SELECTOR_TRAP_RULES: readonly RuleDef[] = [
  {
    id: "selector-command-trap",
    level: "error",
    profiles: ["light", "full"],
    gated: false,
    ackable: false,
    needsGit: true,
    summary:
      "A command of .spec-gate/commands.yaml at commands_ref passes {selector} as the value of a test-name option (-t, --testNamePattern) while the discovery command is a list form whose lines are not name patterns: vitest list (any flags), jest --listTests. A selector taken from such a line matches no test and the runner records a pass with every test skipped. A known-trap list, not a proof: a pair not in the list gets no finding.",
    needs: ["spec"],
    check: checkSelectorCommandTrap,
  },
];
