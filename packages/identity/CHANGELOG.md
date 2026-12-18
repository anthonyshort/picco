# @picco-agent/identity

## 0.3.0

### Minor Changes

- 6888636: Use the app's copy of `@picco-agent/core` instead of installing a separate one. Core is now a peer
  dependency, so the app must install it. Identity add-ons use the app's `@picco-agent/identity` the
  same way, and the Telegram notification adapter uses the app's `@picco-agent/plugin-notifications`
  when it is installed.

### Patch Changes

- bbe629b: Add `pi.bare` for small one-off calls. A bare session starts Pi without context files, discovered or
  settings-listed extensions, packages, skills, prompt templates or MCP servers, skips startup network
  operations and keeps its transcript in memory. It inherits only the agent's model setup, and host
  tools keep working. The identity plugin adds no connector servers to bare sessions.

## 0.2.8

### Patch Changes

- Updated dependencies [cf27ff7]
  - @picco-agent/core@0.7.0

## 0.2.7

### Patch Changes

- Updated dependencies [a963a4d]
- Updated dependencies [4ae69a8]
  - @picco-agent/core@0.6.0

## 0.2.6

### Patch Changes

- Updated dependencies [5214fb6]
- Updated dependencies [9de084d]
  - @picco-agent/core@0.5.1

## 0.2.5

### Patch Changes

- Updated dependencies [8237bf1]
  - @picco-agent/core@0.5.0

## 0.2.4

### Patch Changes

- Updated dependencies [a6d3f12]
  - @picco-agent/core@0.4.0

## 0.2.3

### Patch Changes

- Updated dependencies [c582315]
  - @picco-agent/core@0.3.2

## 0.2.2

### Patch Changes

- @picco-agent/core@0.3.1

## 0.2.1

### Patch Changes

- Updated dependencies [2ace4f6]
- Updated dependencies [10eda2f]
- Updated dependencies [4dda0ad]
  - @picco-agent/core@0.3.0

## 0.2.0

### Minor Changes

- 8e80eaa: Lazy store factory for connections plugin — pass a function instead of a store instance

### Patch Changes

- 9b9730d: Support Pi v1 with native MCP server configuration and settled RPC turns. Remove the MCP adapter and use native reconnect commands for per-user connections.
- Updated dependencies [8e80eaa]
- Updated dependencies [9b9730d]
  - @picco-agent/core@0.2.0
