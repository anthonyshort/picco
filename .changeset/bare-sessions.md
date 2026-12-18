---
"@picco-agent/core": minor
"@picco-agent/runtime-local": minor
"@picco-agent/runtime-bwrap": minor
"@picco-agent/identity": patch
---

Add `pi.bare` for small one-off calls. A bare session starts Pi without context files, discovered or
settings-listed extensions, packages, skills, prompt templates or MCP servers, skips startup network
operations and keeps its transcript in memory. It inherits only the agent's model setup, and host
tools keep working. The identity plugin adds no connector servers to bare sessions.
