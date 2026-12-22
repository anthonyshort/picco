---
"@picco-agent/core": minor
---

Report what each model call used. Pi's final assistant message carries the model and its token counts, and `message_end` now reaches execution observers as a `usage` event, so a host can attribute every call to a session instead of reading transcripts afterwards. The cost is included when the provider reported one.