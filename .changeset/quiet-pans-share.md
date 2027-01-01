---
"@picco-agent/runtime-bwrap": minor
---

Add `sessionAgentDir`, which gives each session its own Pi profile with chosen entries of `agentDir` mounted read-only, so sessions cannot change the shared profile.
