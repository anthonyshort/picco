---
"@picco-agent/connectors": minor
"@picco-agent/identity": minor
"@picco-agent/identity-sqlite": minor
"@picco-agent/plugin-agentmail": minor
"@picco-agent/plugin-cron": minor
"@picco-agent/plugin-github": minor
"@picco-agent/plugin-github-reviews": minor
"@picco-agent/plugin-notifications": minor
"@picco-agent/plugin-telegram": minor
"@picco-agent/runtime-bwrap": minor
"@picco-agent/runtime-local": minor
---

Use the app's copy of `@picco-agent/core` instead of installing a separate one. Core is now a peer
dependency, so the app must install it. Identity add-ons use the app's `@picco-agent/identity` the
same way, and the Telegram notification adapter uses the app's `@picco-agent/plugin-notifications`
when it is installed.
