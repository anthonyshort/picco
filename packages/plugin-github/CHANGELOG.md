# @picco-agent/plugin-github

## 0.3.0

### Minor Changes

- 6888636: Use the app's copy of `@picco-agent/core` instead of installing a separate one. Core is now a peer
  dependency, so the app must install it. Identity add-ons use the app's `@picco-agent/identity` the
  same way, and the Telegram notification adapter uses the app's `@picco-agent/plugin-notifications`
  when it is installed.

## 0.2.6

### Patch Changes

- Updated dependencies [cf27ff7]
  - @picco-agent/core@0.7.0

## 0.2.5

### Patch Changes

- Updated dependencies [a963a4d]
- Updated dependencies [4ae69a8]
  - @picco-agent/core@0.6.0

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

- 3b14b95: Add standalone GitHub tools for creating and updating PR conversation comments, adding inline diff comments, and submitting comment, approval or changes-requested reviews without starting the mention gateway.

## 0.1.3

### Patch Changes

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
