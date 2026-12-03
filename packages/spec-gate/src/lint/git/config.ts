/**
 * `.spec-gate/config.yaml` at the reference commit: the settings come from
 * the default branch or the pull request base, never from the working tree
 * and never from the head of the spec pull request.
 */
import {
  DEFAULT_APPROVAL,
  DEFAULT_SPECS_ROOT,
  parseConfig,
  type ApprovalLevel,
  type SpecGateConfig,
} from "../../formats/index.js";
import type { FindingSink } from "../load.js";
import { formatFindings } from "../load.js";
import type { GitInputs, Loaded } from "../types.js";
import { LintGitError, readBlobAtCommit } from "./index.js";

export const CONFIG_PATH = ".spec-gate/config.yaml";

const FILE = `repo:${CONFIG_PATH}`;

/** The `file` finding codes of the loader, for the failures a git read has. */
const FILE_CODE = {
  "path-not-regular": ["input-not-regular", "is not a regular file"],
  "path-not-utf8": ["input-not-utf8", "is not valid UTF-8"],
  "output-too-large": ["input-too-large", "is too large"],
} as const;

/**
 * Reads and parses the config at `git.reference`. A config that does not
 * exist there is `absent` and the rules use the format defaults, as for a
 * repository without one; a config that cannot be read or does not parse is
 * a `file` or `format` finding and the rules still run on their defaults.
 */
export function loadConfigAtReference(
  git: Pick<GitInputs, "repo" | "reference">,
  sink: FindingSink,
): Loaded<SpecGateConfig> {
  let text: string;
  try {
    text = readBlobAtCommit(git.repo, git.reference, CONFIG_PATH);
  } catch (err) {
    if (!(err instanceof LintGitError)) throw err;
    if (err.code === "path-missing") return { state: "absent" };
    const known = (FILE_CODE as Record<string, readonly [string, string]>)[
      err.code
    ];
    const [code, what] = known ?? ["input-unreadable", "could not be read"];
    sink.add("file", {
      file: FILE,
      path: "$",
      code,
      message: `${CONFIG_PATH} at the reference commit ${what}`,
    });
    return { state: "failed" };
  }
  const parsed = parseConfig(text);
  if (!parsed.ok) {
    formatFindings(sink, FILE, parsed.errors);
    return { state: "failed" };
  }
  return { state: "ok", value: parsed.value };
}

/**
 * What `.spec-gate/config.yaml` at `commit` says about `approval`, for the
 * verbs that are not gated on an approval and say so in their output
 * (`export`, `closure`): the level of the file, the default for a
 * repository without one, and `unreadable` for a file that cannot be read
 * or does not parse. `unreadable` is never read as a level.
 */
export type ApprovalSetting = ApprovalLevel | "unreadable";

export function approvalSettingAt(
  repo: string,
  commit: string,
): ApprovalSetting {
  const loaded = loadConfigAtReference(
    { repo, reference: commit },
    { add: () => {} },
  );
  if (loaded.state === "failed") return "unreadable";
  return loaded.state === "ok" ? loaded.value.approval : DEFAULT_APPROVAL;
}

/**
 * The spec root `.spec-gate/config.yaml` at `commit` names: its
 * `specs_root`, or the default `specs` for a repository without a config
 * and for a file that cannot be read or does not parse (the verbs that judge
 * a spec report such a file themselves, and a root is never taken from
 * anywhere else). The commit is the reference of the verb: the tip of the
 * default branch or the pull request base, never the head of the spec pull
 * request.
 */
export function specsRootAt(repo: string, commit: string): string {
  const loaded = loadConfigAtReference(
    { repo, reference: commit },
    { add: () => {} },
  );
  return loaded.state === "ok" ? loaded.value.specs_root : DEFAULT_SPECS_ROOT;
}
