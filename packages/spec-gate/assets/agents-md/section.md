## Entry rule: spec-gate or the delivery workflow

Decide where a request goes before any work starts.

- New behaviour with open questions goes to spec-gate first. It turns the request into a checked spec and a test plan, and the delivery workflow starts once that spec is approved.
- Tasks that are already specified, bug fixes with a clear target, docs, releases and trivial changes go directly to the delivery workflow.
- When it is not clear which of the two applies, run the intake and the triage of spec-gate first. A triage result of `no-spec-needed` goes back to the delivery workflow.

This section is kept by `spec-gate init --agents-md`. Text outside the two marker lines around it is never touched.
