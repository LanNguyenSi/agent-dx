# `init`

`spec-gate init` installs the skill and the three role files of the package
(see [roles.md](roles.md)) into the directories a coding agent reads them
from, for Claude Code, Codex and opencode. It reads them from the package's
`assets/` directory and writes them below a target directory, which is the
working directory unless `--target-dir` names another.

```bash
spec-gate init
spec-gate init --harness claude,codex --target-dir /path/to/some/repo
spec-gate init -H all --force
spec-gate init --github-repo acme/widgets --branch main
```

| Option | Meaning |
|---|---|
| `-H, --harness <list>` | `all`, or a comma separated list of `claude`, `codex` and `opencode`; default `claude`. Any other value is a usage error. |
| `-t, --target-dir <dir>` | the directory the paths below are resolved under; it must exist. Default: the working directory. |
| `--force` | replace a file whose content differs (`conflicted` or `outdated`). |
| `--github-repo <owner/name>` | with `--branch`: ask this GitHub repository whether a review is enforced on the branch, and add a `proposal` for `review_enforcement` to the report (see [Proposing `review_enforcement`](#proposing-review_enforcement)). |
| `--branch <name>` | with `--github-repo`: the branch that is asked about, usually the default branch. |
| `--api-url <url>` | with `--github-repo`: the API root of the host; default `https://api.github.com`. `https`, or `http` for a loopback host. |

## What is written

| Harness | Skill | Roles (`<role>` is `discoverer`, `translator` or `cold-reader`) |
|---|---|---|
| `claude` | `.claude/skills/spec-gate/SKILL.md` | `.claude/agents/spec-gate-<role>.md` |
| `codex` | `.agents/skills/spec-gate/SKILL.md` | `.codex/agents/spec-gate-<role>.toml` |
| `opencode` | `.opencode/skills/spec-gate/SKILL.md` | `.opencode/agents/spec-gate-<role>.md` |

These are the only paths `init` writes. The list of roles is read from
`assets/agents/`; the installer also knows what each role may do, and it
refuses to run when the directory holds a role it does not know or lacks one
it does.

- The skill is `assets/skill/SKILL.md`, byte for byte, in every harness.
- Every role file is named `spec-gate-<role>`, so it never meets a role of
  another kit (orchestrator-workflow installs `explorer`, `reviewer` and the
  like into the same directories). `init` writes nothing else under
  `.claude/agents/`, `.codex/agents/` or `.opencode/agents/`.
- A Claude role file is the frontmatter `name`, `description` and, for a
  read-only role, `disallowedTools: Edit, Write, NotebookEdit`, then the text
  of the asset. An opencode role file has `description`, `mode: subagent` and,
  for a read-only role, `permission: edit: deny`. A Codex role file is TOML
  with `name`, `description`, `sandbox_mode = "read-only"` for a read-only role
  and `developer_instructions`; every value is a TOML basic string with the quote,
  the backslash and every control character escaped, so no text of a role can
  end the string or start another key.
- The only read-only role is the cold-reader: it writes no file, and its return
  holds the text the main agent saves (see [roles.md](roles.md)). The discoverer
  and the translator write their own files. How far "read-only" reaches depends
  on the host. In Claude Code and opencode the cold-reader's file tools (edit
  and write) are denied, but it keeps the shell, so a write through the shell is
  held back by the role text alone. Codex requests a read-only sandbox, which is
  a boundary of the host.
- A model is never pinned: a role runs on the model the host picks.

## Write rules

For each file, below the target directory:

| What is there | Result | Exit |
|---|---|---|
| nothing | the file is written (`written`) | 0 |
| a regular file with the same bytes | nothing is done (`unchanged`) | 0 |
| a regular file with other bytes that an earlier release of the package rendered for this path (see [Updating](#updating)) | the file is left as it is (`outdated`, with `from_version`) | 1 |
| a regular file with other bytes that no release rendered | the file is left as it is (`conflicted`) | 1 |
| a regular file with other bytes, with `--force` | the file is replaced and keeps its permission bits (`written`) | 0 |
| a link, anything that is not a regular file, a path that leaves the target, a file or link where a directory belongs, an entry that cannot be read | refusal | 2 |

- The files of a run are decided one by one: a conflicted file does not stop
  the others from being written. The report lists every file with its status,
  and the run exits 1 when one is `conflicted` or `outdated`.
- A refusal (exit 2) known from the state of the tree is decided before the
  first file is written: every requested path of every requested harness is
  inspected first, so one bad path on the last harness leaves the first ones
  unwritten. The refusals are an unknown harness, a target directory that does
  not exist or is not a directory, a link at a file or at any directory on its
  path, a real path that lies outside the target directory, a directory, FIFO,
  socket or device where a file belongs, a file where a directory belongs, a
  file that cannot be read when its bytes might equal the text, and a file or
  directory that cannot be written when a write is due. A missing directory
  below the target is created one level at a time and checked right after it is
  created; the target directory itself is never created.
- A link that is there when a file is inspected is never followed, whether it
  dangles, points inside the target or points outside, and whether or not
  `--force` is given (a link that appears later is the window described
  below). The target directory itself may be a link: it is resolved once, and
  everything below it is checked against that real location. The check for a path that leaves the target comes
  before the check for a link, so the refusal names the first one that holds.
- A file is created by linking a finished temporary file to a name that must
  not exist yet, and replaced by renaming one over it, so a reader sees the old
  file or the new one whole. An existing file is read without following a link
  and without blocking, and a file of another size than the text is not read.
- The window between the inspection of a file and its write is not closed. A
  link or file planted before the write of a file is still refused (each file is
  inspected again right before it is written), but the files written before it
  stay, and the message lists them. A directory that is replaced by a link after
  its last check is followed, because `node:fs` has no open relative to a
  directory: the write can land outside the target directory. After each write
  `init` checks the file by three path lookups: the path is resolved to its real
  location, then the device and inode of what the resolved path names are
  taken, and the file is read back at its path without following a link at its
  own name. The file read back must have that device and inode, the planned
  size (a file of another size is not read) and the planned bytes. A file that
  lies outside the target, that cannot be read back (it is gone, a link, not a
  regular file, unreadable), that is another file than the one whose identity
  was taken or that holds other bytes ends the run with `write_failed` for that
  file (its relative path and the files already written are named); a swap that
  falls after the identity is taken is caught this way. The checks are made by
  path after the write, so they show what is at the path now and not where the
  write went: `O_NOFOLLOW` covers the file's own name only, and a link at a
  directory above it is followed. What stays unnoticed is: a directory that
  becomes a link between the resolution and the taking of the identity and
  stays one for the read-back, after which the run can report `written` with
  any bytes at the path inside; and the planned bytes put at the checked path
  by the same party (planted, or hard-linked to the file that was written
  outside), after which the run reports `written` for a file that also landed
  outside. A directory replaced by a link that leads to another place inside
  the target is followed as well and not reported. The file outside the target
  may exist by then: the checks come after the write, and an existing file of
  the same name outside is replaced under `--force`. A directory that `init`
  creates in that window is checked after it is created, so a link that leads
  outside ends the run with a refusal, but the directory it created outside
  stays. The content and the file names are fixed
  by the package.
- A hard link at a target path is not detected. Without `--force` the file is
  `conflicted` when its bytes differ (`outdated` when they are an earlier
  release's). With `--force` the name is replaced by a
  rename, and the other name of the file keeps the old content.
- Option values are never echoed: an error names a path below the target
  directory, never the directory itself or a value that was typed.

## Output and exit codes

One JSON line on stdout, `spec-gate-init/1`:

```json
{"schema":"spec-gate-init/1","ok":true,"status":"written","targets":[{"path":".claude/skills/spec-gate/SKILL.md","harness":"claude","status":"written"}],"gate_version":"<version>"}
```

`gate_version` is the version of the spec-gate that wrote the report, always the
last field. `status` is the worst of the targets (`conflicted`, then `outdated`,
then `written`, then `unchanged`); `ok` is false exactly when it is `conflicted`
or `outdated`. A target with the status `outdated` also carries `from_version`,
the first release in the ledger that rendered exactly its bytes for its path. When the
ledger cannot be used (see [Updating](#updating)) and a file is `conflicted`, the
report carries `warnings`, a list of one text, before `gate_version`. With
`--github-repo` and `--branch` it carries `proposal` there as well (see
[Proposing `review_enforcement`](#proposing-review_enforcement)). The paths
are relative to the target directory. Exit 0 when every file is `written` or
`unchanged`, 1 when one is `conflicted` or `outdated`, 2 on a usage error or
refusal, and nothing on stdout. A refusal of `init` itself (an unknown harness, a link, a path
outside the target, a failed write) prints one line
`spec-gate: init: <code>: <message>` on stderr. An error of the command line
parser (an unknown option, an extra argument, a missing option value) prints its
error line and the help text instead; an unknown option's value is replaced
there, never echoed. `init` refuses with `platform_unsupported` on a platform
without `O_NOFOLLOW` (Windows, for one), because it could not refuse a link when
it opens a file. When the working directory no longer exists and no
`--target-dir` is given, the refusal is `target_not_found`.

## Proposing `review_enforcement`

Condition 6 of `approve-check` asks the host whether a review is enforced on
the target branch, and `review_enforcement` in `.spec-gate/config.yaml` says
what the check does when the host cannot tell (see condition 6 in
[approve.md](approve.md) and `config.yaml` in [formats.md](formats.md)). With
`--github-repo <owner>/<name>` and `--branch <name>`, `init` asks the same
question for that branch, without a pull request, and adds a `proposal` to
its report:

| What the host says | `enforcement` | `review_enforcement` proposed |
|---|---|---|
| a ruleset or the classic branch protection requires an approving review | `enforced` | `require` |
| rulesets and protection can be read and neither requires an approving review | `not-enforced` | `require`; the reason says that a review rule is needed, because `report` would change nothing: a host that reads as not enforcing fails condition 6 under both levels |
| anything else: a source that cannot be read and no source that proves the review. A branch with no ruleset and no classic protection at all reads this way too | `unknown` | `report`; the reason says what an approval no longer says then, that a branch nothing protects holds under `report` as well, and that a ruleset requiring a review (readable with any token that can read the repository) keeps `require` working |

```json
{"schema":"spec-gate-init/1","ok":true,"status":"unchanged","targets":[{"path":".claude/skills/spec-gate/SKILL.md","harness":"claude","status":"unchanged"}],"proposal":{"branch":"main","enforcement":"unknown","review_enforcement":"report","reason":"<text>"},"gate_version":"<version>"}
```

`proposal` holds `branch` (the name that was asked about), `enforcement` (the
adapter's answer), `review_enforcement` (the value proposed) and `reason`. It
stands after `targets` and `warnings`, before `gate_version`. It changes
neither `ok`, `status` nor the exit code.

It is a proposal and nothing more:

- `init` never writes `.spec-gate/config.yaml`, with the flags or without. A
  person puts the value into the settings, in a pull request of its own.
- `init` never proposes a value for `approval`. Switching the approval off
  is a decision no answer of a host stands for.
- `report` is proposed only for a host that cannot be read. It lowers what an
  approval says, so read condition 6 in [approve.md](approve.md) before
  taking it over; enforcing the review through a ruleset the token can read
  keeps `require`.

The token is read from the environment variable `GITHUB_TOKEN` only, as for
`approve-check` (whitespace around it is dropped, and the time one request may
take is 10 seconds or `SPEC_GATE_GITHUB_TIMEOUT`): no option takes it, and a run whose output would hold it
prints nothing of that output (`output_withheld`). The read needs what
condition 6 needs (see "Token and permissions" in [approve.md](approve.md)),
is read-only and asks for two things at most: the rules of the branch and,
when they do not prove the review, its classic protection. It does not check
that the branch exists: a
mistyped name is asked about as it was typed, and `proposal.branch` shows it.

The answer depends on the token: run `init` with the token the
`approve-check` job uses. A token with more rights may read a classic
protection and yield `require`, while the token of the job reads `unknown`
there and condition 6 then fails.

Incomplete host flags (`host_flags_incomplete`) are refused first. Next
comes what the install itself refuses about the harness and the target
directory (an unknown harness, a target directory that is missing, empty or
no directory), with the install's own line, before a missing token is
refused and before any request is sent. Then the host is asked, before
anything is written. These end with exit 2, one
line `spec-gate: init: <code>: <message>` on stderr, and no file written:

| Code | When |
|---|---|
| `host_flags_incomplete` | `--github-repo` without `--branch`, `--branch` without `--github-repo`, or `--api-url` without both |
| `token_missing` | `GITHUB_TOKEN` is not set, empty or only whitespace |
| `host_failed` | the adapter refuses the repository, the branch, the API root or the token (the line names `GITHUB_TOKEN`, never its value), `SPEC_GATE_GITHUB_TIMEOUT` is set to a value that is not a whole number of seconds from 1 to 3600, or a request fails; the line carries the adapter's message, which names the request and so the repository and branch that were asked about |

One more code, `output_withheld` (exit 2, nothing on stdout), stands for an
output that would have held the token. Its line says what can have happened
by then: `nothing was written` when the run ended before the install, `files
may have been written` when the install had run.

Without `--github-repo`, `--branch` and `--api-url` no host is asked, no token
is read and the report has no `proposal`.

## Updating

After a new version of the package, run `init` again. A file whose text the
new version changed is `outdated` when its bytes are exactly what an earlier
release rendered for that path, so nobody edited it, and `conflicted` when they
are not. The two are only reported: nothing is written without `--force`, and
both exit 1. For `outdated` the target names the release in `from_version`:
the first release in the ledger that rendered those bytes (a later release,
up to the next ledger entry, rendered them too, and an install of 0.1.1 is
named 0.1.0). Run `init --force` (for one harness with `-H`) to
replace the files; a file the person edited and wants to keep is left alone by
every run without `--force`, and `conflicted` files are worth a comparison with
the asset first.

The ledger is `assets/init-ledger.json`, shipped with the package. It holds,
for each release in which the rendered text of any file changed, the version
that introduced it and the SHA-256 of the rendered bytes for every harness and
every path in the table above. A release that changes no rendered file adds no
entry; the entry of an earlier release stays in force until the next one. Each
file is looked up on its own, so a tree with one old role file and a current
skill reports the role file as `outdated` and the skill as `unchanged`.

- A file is hashed only when it differs from the text, is a regular file
  reached without following a link, and is at most 1 MiB. A larger file, one
  that cannot be read and any file when there is no ledger is `conflicted`
  (a file of the same size as the text that cannot be read stays a refusal, as
  before). With `--force` nothing is hashed: the file is replaced.
- A ledger that is missing, not a regular file, larger than 1 MiB, not valid
  JSON or not of the shape described here never stops a run. Every file that
  differs is then `conflicted`, as it was before the ledger existed, and the
  report carries one warning in `warnings`. Without a differing file there is
  no warning.
- The ledger only tells a release's output from an edit by the bytes, so a file
  somebody edited into exactly the text of an old release is `outdated`.
- The last entry is the output of the assets in the package; a test fails when
  it is not. `npm run init-ledger -- --version <next release>` in
  `packages/spec-gate` rewrites it, and `CONTRIBUTING.md` has the release step.
