---
"@picco-agent/core": patch
"@picco-agent/runtime-bwrap": patch
---

Keep Pi's built-in llama.cpp provider in bare sessions, so an agent whose model runs on llama.cpp
can make quick calls. Pi's other built-in extensions, including MCP, stay off. `pi.extensions` also
accepts Pi built-in names such as `builtin:llama.cpp`: core no longer turns them into file paths,
and the bwrap runtime passes them to Pi instead of dropping them.
