# @picco-agent/plugin-notifications

## 0.4.0

### Minor Changes

- 6888636: Use the app's copy of `@picco-agent/core` instead of installing a separate one. Core is now a peer
  dependency, so the app must install it. Identity add-ons use the app's `@picco-agent/identity` the
  same way, and the Telegram notification adapter uses the app's `@picco-agent/plugin-notifications`
  when it is installed.

## 0.3.6

### Patch Changes

- Updated dependencies [cf27ff7]
  - @picco-agent/core@0.7.0

## 0.3.5

### Patch Changes

- Updated dependencies [a963a4d]
- Updated dependencies [4ae69a8]
  - @picco-agent/core@0.6.0

## 0.3.4

### Patch Changes

- Updated dependencies [5214fb6]
- Updated dependencies [9de084d]
  - @picco-agent/core@0.5.1

## 0.3.3

### Patch Changes

- 8237bf1: Expose plugin-declared MCP tools through an optional authenticated loopback server, independently of tools available to agent sessions.
- Updated dependencies [8237bf1]
  - @picco-agent/core@0.5.0

## 0.3.2

### Patch Changes

- Updated dependencies [a6d3f12]
  - @picco-agent/core@0.4.0

## 0.3.1

### Patch Changes

- Updated dependencies [c582315]
  - @picco-agent/core@0.3.2

## 0.3.0

### Minor Changes

- 552a03a: Broadcast notifications to host-bound channels and maintain scoped messages with stable keys. Preserve directed sends, isolate per-channel failures, and add optional adapter update support.
- 5e3a62b: Persist scoped notification message handles across restarts. Commit recipient-bound reservations before transport and prevent uncertain or concurrently reserved writes from being replayed automatically.

## 0.2.1

### Patch Changes

- @picco-agent/core@0.3.1

## 0.2.0

### Minor Changes

- 2ace4f6: Move notification delivery into a plugin with named adapters, bounded in-memory deduplication and one notify tool for sending and inspecting receipts. Add a Telegram adapter that sends without starting the conversational gateway. Replace notificationChatId and the Telegram-specific notification tools with configured notification destinations.

### Patch Changes

- Updated dependencies [2ace4f6]
- Updated dependencies [10eda2f]
- Updated dependencies [4dda0ad]
  - @picco-agent/core@0.3.0
