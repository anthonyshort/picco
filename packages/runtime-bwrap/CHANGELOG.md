# @picco-agent/runtime-bwrap

## 0.6.0

### Minor Changes

- e63921b: Add `sessionAgentDir`, which gives each session its own Pi profile with chosen entries of `agentDir` mounted read-only, so sessions cannot change the shared profile.

## 0.5.0

### Minor Changes

- 8b2a0dc: Keep a session's transcript outside its working directory. `SessionOptions.sessionDir` says where Pi writes the transcript, so a host can delete everything a session left behind without touching the conversation. Under `bwrap()` the directory is mounted read-write, because Pi writes to it from inside the sandbox.

## 0.4.1

### Patch Changes

- b93256e: Keep Pi's built-in llama.cpp provider in bare sessions, so an agent whose model runs on llama.cpp
  can make quick calls. Pi's other built-in extensions, including MCP, stay off. `pi.extensions` also
  accepts Pi built-in names such as `builtin:llama.cpp`: core no longer turns them into file paths,
  and the bwrap runtime passes them to Pi instead of dropping them.

## 0.4.0

### Minor Changes

- bbe629b: Add `pi.bare` for small one-off calls. A bare session starts Pi without context files, discovered or
  settings-listed extensions, packages, skills, prompt templates or MCP servers, skips startup network
  operations and keeps its transcript in memory. It inherits only the agent's model setup, and host
  tools keep working. The identity plugin adds no connector servers to bare sessions.
- 6888636: Use the app's copy of `@picco-agent/core` instead of installing a separate one. Core is now a peer
  dependency, so the app must install it. Identity add-ons use the app's `@picco-agent/identity` the
  same way, and the Telegram notification adapter uses the app's `@picco-agent/plugin-notifications`
  when it is installed.

## 0.3.1

### Patch Changes

- Updated dependencies [cf27ff7]
  - @picco-agent/core@0.7.0

## 0.3.0

### Minor Changes

- 2441c89: Allow `bwrap({ tmpDir: "cwd" })` to default `TMPDIR` to the working directory for sessions and shell commands.
- a963a4d: Allow a bubblewrap session to mount its own workspace independently of the agent's shared mounts.

### Patch Changes

- Updated dependencies [a963a4d]
- Updated dependencies [4ae69a8]
  - @picco-agent/core@0.6.0

## 0.2.5

### Patch Changes

- c00198d: Keep explicit read-only mounts inside a shared Pi profile read-only for sessions and commands.

## 0.2.4

### Patch Changes

- Updated dependencies [5214fb6]
- Updated dependencies [9de084d]
  - @picco-agent/core@0.5.1

## 0.2.3

### Patch Changes

- Updated dependencies [8237bf1]
  - @picco-agent/core@0.5.0

## 0.2.2

### Patch Changes

- Updated dependencies [a6d3f12]
  - @picco-agent/core@0.4.0

## 0.2.1

### Patch Changes

- Updated dependencies [c582315]
  - @picco-agent/core@0.3.2

## 0.2.0

### Minor Changes

- 4139ec6: Add an optional agentDir to share an agent-owned Pi profile across workers. Keep worker settings,
  transcripts and bridge credentials session-specific, with shared provider/MCP authentication and
  refresh locks. Reject per-worker model definitions and provider-backed MCP authentication in shared
  mode; configure those in the profile instead.

## 0.1.3

### Patch Changes

- 1124ac6: Store each worker’s Picco connection in `{session}/.picco/bridge.json`, independently of its Pi profile. The bridge extension reads this fixed path from the worker’s working directory without another environment variable.

  Upgrade the bridge extension and runtime together. Custom runtimes must write the connection file at the new location with mode `0600`.

  - @picco-agent/core@0.3.1

## 0.1.2

### Patch Changes

- Updated dependencies [2ace4f6]
- Updated dependencies [10eda2f]
- Updated dependencies [4dda0ad]
  - @picco-agent/core@0.3.0

## 0.1.1

### Patch Changes

- Updated dependencies [8e80eaa]
- Updated dependencies [9b9730d]
  - @picco-agent/core@0.2.0
