# Where this fits

`slop-detector` and the workshop around it contribute the authoring-side
tooling to the [Project OS](https://github.com/LanNguyenSi#architecture)
human-agent dev lifecycle. It sits alongside:

- [agent-tasks](https://github.com/LanNguyenSi/agent-tasks) coordinates
- [agent-grounding](https://github.com/LanNguyenSi/agent-grounding) verifies
  (evidence ledger, claim gate, hypothesis tracker)
- [agent-preflight](https://github.com/LanNguyenSi/agent-preflight) gates
  pushes
- [harness](https://github.com/LanNguyenSi/harness) declares an agent's
  configuration in one manifest and blocks tool calls that violate its
  declared policies at runtime; it can register agent-tasks and
  agent-grounding's `grounding-mcp` as MCP servers and queries
  `grounding-mcp`'s evidence ledger
