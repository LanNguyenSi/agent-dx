# Security Policy

## Supported Versions

Security fixes are applied to the latest released version.

## Reporting a Vulnerability

Please do not open a public issue for security-sensitive problems.

Report them through GitHub private vulnerability reporting for this repository. It is enabled,
so the "Report a vulnerability" form is the channel:
<https://github.com/LanNguyenSi/agent-dx/security/advisories/new>. The report reaches the
repository maintainers privately and is kept out of the public issue tracker. It is the only
channel configured for this package.

Include:

- the affected package, command or code path
- a minimal reproduction
- the potential impact
- any suggested remediation

Because `git-batch` runs git inside every repository it scans, a report that shows git starting
a program the repository chose is worth sending even when nothing outside that repository was
reached. The measured scope of that protection and what stays open are in the
[command reference](./docs/commands.md#repositories-git-batch-scans).
