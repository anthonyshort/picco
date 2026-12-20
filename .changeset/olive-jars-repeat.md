---
"@picco-agent/core": minor
"@picco-agent/runtime-bwrap": minor
"@picco-agent/runtime-local": minor
---

Keep a session's transcript outside its working directory. `SessionOptions.sessionDir` says where Pi writes the transcript, so a host can delete everything a session left behind without touching the conversation. Under `bwrap()` the directory is mounted read-write, because Pi writes to it from inside the sandbox.
