# @picco-agent/plugin-telegram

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
  - @picco-agent/plugin-notifications@0.3.6

## 0.3.5

### Patch Changes

- Updated dependencies [a963a4d]
- Updated dependencies [4ae69a8]
  - @picco-agent/core@0.6.0
  - @picco-agent/plugin-notifications@0.3.5

## 0.3.4

### Patch Changes

- Updated dependencies [5214fb6]
- Updated dependencies [9de084d]
  - @picco-agent/core@0.5.1
  - @picco-agent/plugin-notifications@0.3.4

## 0.3.3

### Patch Changes

- Updated dependencies [8237bf1]
  - @picco-agent/core@0.5.0
  - @picco-agent/plugin-notifications@0.3.3

## 0.3.2

### Patch Changes

- Updated dependencies [a6d3f12]
  - @picco-agent/core@0.4.0
  - @picco-agent/plugin-notifications@0.3.2

## 0.3.1

### Patch Changes

- Updated dependencies [c582315]
  - @picco-agent/core@0.3.2
  - @picco-agent/plugin-notifications@0.3.1

## 0.3.0

### Minor Changes

- b2e6fa6: Support editing an existing Telegram notification and expose its configured target identity for persistent message tracking.

### Patch Changes

- Updated dependencies [552a03a]
- Updated dependencies [5e3a62b]
  - @picco-agent/plugin-notifications@0.3.0

## 0.2.1

### Patch Changes

- @picco-agent/core@0.3.1
- @picco-agent/plugin-notifications@0.2.1

## 0.2.0

### Minor Changes

- 10eda2f: Add a default reload tool and session reload operation backed by an acknowledged Pi command without inference. Expose Telegram /reload and /reload status, and mark cron workers as one-shot so reload requests return not-needed.
- 2ace4f6: Move notification delivery into a plugin with named adapters, bounded in-memory deduplication and one notify tool for sending and inspecting receipts. Add a Telegram adapter that sends without starting the conversational gateway. Replace notificationChatId and the Telegram-specific notification tools with configured notification destinations.
- dd1c05f: Add an opt-in telegram_notify tool with a fixed allowlisted recipient for notifications from scheduled and other agent sessions.

### Patch Changes

- Updated dependencies [2ace4f6]
- Updated dependencies [10eda2f]
- Updated dependencies [4dda0ad]
- Updated dependencies [2ace4f6]
  - @picco-agent/core@0.3.0
  - @picco-agent/plugin-notifications@0.2.0

## 0.1.1

### Patch Changes

- 9b9730d: Pass the current session to plugin commands so identity's MCP reconnect command can load tools in an existing conversation.
- Updated dependencies [8e80eaa]
- Updated dependencies [9b9730d]
  - @picco-agent/core@0.2.0
