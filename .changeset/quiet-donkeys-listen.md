---
"@picco-agent/core": minor
---

Queue messages into a running session turn. `Session.queue()` sends Pi's follow-up or steering message to the live worker, so a message that arrives mid-turn is delivered inside the running turn instead of waiting for the session. Queueing throws unless a turn is in flight.