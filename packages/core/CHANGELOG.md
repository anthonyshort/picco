# @picco-agent/core

## 0.13.0

### Minor Changes

- 6194001: Say more about each model call in the `usage` event: the provider, the model that answered, reasoning tokens, thinking level, how and why it ended, and when it started. Compaction, cache warming and tool usage are now reported too, marked by `call`. `model` can now be null, for compaction before a session's first response.

## 0.12.0

### Minor Changes

- c38d08b: Report what each model call used. Pi's final assistant message carries the model and its token counts, and `message_end` now reaches execution observers as a `usage` event, so a host can attribute every call to a session instead of reading transcripts afterwards. The cost is included when the provider reported one.

## 0.11.0

### Minor Changes

- cd8084b: Keep the first result a structured turn accepted. A worker that submits twice is still told to stop, but the turn now finishes with the result it already took instead of being refused. A turn that ends without a valid result rejects with the new `StructuredOutputMissingError`, so a host can tell that the model answered without submitting and act on it.

## 0.10.0

### Minor Changes

- 8b2a0dc: Keep a session's transcript outside its working directory. `SessionOptions.sessionDir` says where Pi writes the transcript, so a host can delete everything a session left behind without touching the conversation. Under `bwrap()` the directory is mounted read-write, because Pi writes to it from inside the sandbox.

## 0.9.0

### Minor Changes

- c785e39: Queue messages into a running session turn. `Session.queue()` sends Pi's follow-up or steering message to the live worker, so a message that arrives mid-turn is delivered inside the running turn instead of waiting for the session. Queueing throws unless a turn is in flight.
- 143e71f: Send images with a turn. `TurnOptions.images` carries base64 images through to Pi's prompt command, so a session run, a structured run and a one-shot run can all show the model a picture beside the message text. Picco keeps no copy of the bytes.

## 0.8.1

### Patch Changes

- b93256e: Keep Pi's built-in llama.cpp provider in bare sessions, so an agent whose model runs on llama.cpp
  can make quick calls. Pi's other built-in extensions, including MCP, stay off. `pi.extensions` also
  accepts Pi built-in names such as `builtin:llama.cpp`: core no longer turns them into file paths,
  and the bwrap runtime passes them to Pi instead of dropping them.

## 0.8.0

### Minor Changes

- bbe629b: Add `pi.bare` for small one-off calls. A bare session starts Pi without context files, discovered or
  settings-listed extensions, packages, skills, prompt templates or MCP servers, skips startup network
  operations and keeps its transcript in memory. It inherits only the agent's model setup, and host
  tools keep working. The identity plugin adds no connector servers to bare sessions.
- bbe629b: Count worker start-up in a turn's `timeoutMs`. The clock starts when the turn leaves the queue, and
  a timeout stops a worker that is still starting. Timed-out turns now fail with "Turn timed out after
  …" instead of "Prompt timed out after …".

### Patch Changes

- bbe629b: End a structured turn as soon as its answer is accepted, without another model request.

## 0.7.0

### Minor Changes

- cf27ff7: Allow successful host tools to end a Pi turn by returning `terminate: true`. Pi finishes the turn
  without another model request when every tool result in the batch requests termination.

### Patch Changes

- Updated dependencies [cf27ff7]
  - @picco-agent/bridge-extension@0.2.0

## 0.6.0

### Minor Changes

- a963a4d: Allow a bubblewrap session to mount its own workspace independently of the agent's shared mounts.
- 4ae69a8: Add typed structured turns that resolve after execution cleanup.

## 0.5.1

### Patch Changes

- 5214fb6: Distinguish agent shutdown from manual execution cancellation while retaining the cancelled outcome passed to execution finalisers.
- 9de084d: Keep failed worker termination handles so cancellation cannot falsely confirm teardown. Retain workers from startup through idle eviction and report failed resets to concurrent callers.

## 0.5.0

### Minor Changes

- 8237bf1: Expose plugin-declared MCP tools through an optional authenticated loopback server, independently of tools available to agent sessions.

## 0.4.0

### Minor Changes

- a6d3f12: Allow plugins to observe worker events and hold an execution open until background work and its continuation finish. Keep tool calls under the original execution and optionally retire detached workers before the next queued turn.

## 0.3.2

### Patch Changes

- c582315: Describe tool inputs in JSON Schema so transforms such as repository-name normalisation do not prevent sessions from starting. Runtime validation and transforms still apply when tools execute.

## 0.3.1

### Patch Changes

- Updated dependencies [1124ac6]
  - @picco-agent/bridge-extension@0.1.3

## 0.3.0

### Minor Changes

- 2ace4f6: Give submitted executions trusted identities, propagate provider failures, and await bounded plugin finalisation before completion. Fence tool admission and quarantine ownership when host work cannot settle safely.
- 10eda2f: Add a default reload tool and session reload operation backed by an acknowledged Pi command without inference. Expose Telegram /reload and /reload status, and mark cron workers as one-shot so reload requests return not-needed.

### Patch Changes

- 4dda0ad: Accept a host logger for Picco and its plugins, and log direct subagent calls, reported models and errors from existing Pi RPC events.
- Updated dependencies [10eda2f]
  - @picco-agent/bridge-extension@0.1.2

## 0.2.0

### Minor Changes

- 8e80eaa: Lazy store factory for connections plugin — pass a function instead of a store instance
- 9b9730d: Support Pi v1 with native MCP server configuration and settled RPC turns. Remove the MCP adapter and use native reconnect commands for per-user connections.

### Patch Changes

- Updated dependencies [9b9730d]
  - @picco-agent/bridge-extension@0.1.1
