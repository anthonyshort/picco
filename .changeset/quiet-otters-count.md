---
"@picco-agent/core": minor
---

Say more about each model call in the `usage` event: the provider, the model that answered, reasoning tokens, thinking level, how and why it ended, and when it started. Compaction, cache warming and tool usage are now reported too, marked by `call`. `model` can now be null, for compaction before a session's first response.
