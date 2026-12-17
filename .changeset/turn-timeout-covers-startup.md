---
"@picco-agent/core": minor
---

Count worker start-up in a turn's `timeoutMs`. The clock starts when the turn leaves the queue, and
a timeout stops a worker that is still starting. Timed-out turns now fail with "Turn timed out after
…" instead of "Prompt timed out after …".
