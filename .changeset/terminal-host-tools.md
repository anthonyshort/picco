---
"@picco-agent/core": minor
"@picco-agent/bridge-extension": minor
---

Allow successful host tools to end a Pi turn by returning `terminate: true`. Pi finishes the turn
without another model request when every tool result in the batch requests termination.
