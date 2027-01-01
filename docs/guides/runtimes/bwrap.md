# `bwrap()`

`bwrap()` starts each Pi session in a separate
[bubblewrap](https://github.com/containers/bubblewrap) sandbox on Linux.

```ts
import { createAgent } from "@picco-agent/core";
import { bwrap } from "@picco-agent/runtime-bwrap";

const agent = createAgent({
  name: "assistant",
  runtime: bwrap(),
});
```

Use it when prompts or in-session code should not receive the host user's filesystem access.

## Requirements

Install bubblewrap 0.8 or later. The `node` and `pi` executables must be available under `/usr`,
which is the system tree mounted inside the sandbox. Toolchains installed only under the host home
directory are not visible.

The runtime checks `bwrap`, `node`, and `pi` during agent startup.

## Filesystem boundary

Each sandbox contains:

- a minimal system tree mounted read-only from `/usr`;
- virtual `/dev` and `/proc`;
- TLS and resolver configuration;
- the session directory as its writable `$HOME`;
- a private `/tmp`;
- configured resources and explicit mounts.

The host home, SSH keys, credentials, unrelated files, and other session directories are hidden by
default.

The network is shared with the host. Bubblewrap limits filesystem and process access; it does not
prevent internet or host-network connections.

## Forward environment variables

The sandbox starts with a minimal environment. Forward variables that Pi or session code needs:

```ts
runtime: bwrap({
  env: ["ANTHROPIC_API_KEY", "SEARXNG_URL"],
});
```

Forwarded values are visible to every session. Model provider credentials must reach Pi; credentials
used only by host-side tools should remain in the host.

## Keep temporary files in the workspace

Use `tmpDir: "cwd"` when a tool writes scratch files that the host or a later turn needs to read:

```ts
runtime: bwrap({ tmpDir: "cwd" });
```

Picco defaults `TMPDIR` to the working directory for both Pi sessions and shell commands.
Forwarding a host `TMPDIR` overrides that default. A session can override either value through its
explicit environment. The sandbox keeps its private `/tmp`. Files written to the working directory
remain available for as long as the host keeps that directory.

## Add filesystem access

Use mounts for reference data, extension state, or other deliberate host access:

```ts
runtime: bwrap({
  mounts: [{ source: "/srv/assistant/reference", target: "/data/reference", mode: "ro" }],
});
```

Prefer read-only mounts. See [Mounts](./bwrap/mounts.md) for persistence and shared-state patterns.

## Share an agent-owned Pi profile

Create and configure a dedicated Pi profile, then select its existing absolute directory:

```ts
runtime: bwrap({ agentDir: "/srv/assistant/pi" });
```

The runtime mounts this directory read-write at the same path and sets `PI_CODING_AGENT_DIR` for
workers and runtime commands. All workers share its settings, model definitions, provider and MCP
credentials, and authentication refresh locks. Use this only for workers trusted with the same
credentials. Keep the profile outside session directories and their ancestors, and outside `/tmp`,
which the sandbox replaces with a private filesystem.

Configure defaults and authentication in the profile. Pass only deliberate worker overrides through
`pi.settings`; copying the profile's defaults into each worker would override later shared changes.
Picco writes worker settings, injected extensions and MCP overrides to `{session}/.pi/`, without
rewriting shared configuration on spawn. Custom model definitions (`pi.models`) and provider-backed
MCP authentication must be configured in the shared profile; passing either as a worker override
fails before launch. Mount any external resources referenced by the profile separately.

Working directories and `$HOME` remain separate. Parent transcripts stay in the session directory,
child transcript defaults use `{session}/subagents`, and each worker reads its own
`{session}/.picco/bridge.json`. In-process subagents still share the parent's filesystem and identity.
No bridge environment variable is needed. Omitting `agentDir` keeps the default per-session profile.

## Keep the shared profile read-only

A shared profile is writable by every worker. A worker can change the credentials, settings and
packages that later workers load, and any host process that reads the profile. To prevent that, give
each session a profile of its own:

```ts
runtime: bwrap({
  agentDir: "/srv/assistant/pi",
  sessionAgentDir: {
    shared: ["settings.json", "models.json", "mcp.json", "skills", "extensions", "npm"],
    create: async (spec) => {
      const directory = await mkdtemp("/srv/assistant/sessions-pi/");
      await writeSignIns(directory, spec);
      return directory;
    },
  },
});
```

`writeSignIns` is your code. The runtime calls `create` before every spawn, mounts the directory it
returns read-write and mounts the `shared` entries of `agentDir` into it read-only. The rest of
`agentDir` is not mounted, and a writable mount that reaches it is rejected. Commands run through
`exec` get no profile.

The host owns everything else:

- **Sign-ins.** Copy what the session may use into `auth.json` and `mcp-auth.json`, without refresh
  tokens. Do the refreshing in the host and rewrite the files while the session runs; Pi reads them
  again when they change. Pi tries to refresh an OAuth sign-in within five minutes of its `expires`,
  so set that far in the future in the copy.
- **Safe writes.** The session can write its directory, so never follow what is there: write a new
  file with an exclusive create, then rename it over the old one.
- **Cleanup.** Remove the directory when the worker exits. A reused directory carries one worker's
  writes to the next.

Keep these directories outside `/tmp`, session directories and `agentDir`.

## Load extensions

Pi package sources install their dependencies inside Pi's agent directory:

```ts
pi: {
  packages: ["npm:context-mode@1.0.169"],
}
```

A bundled file-path extension needs no additional configuration because Picco mounts the file
read-only:

```ts
pi: {
  extensions: ["/srv/assistant/extensions/recall.js"],
}
```

An unbundled file may need one or more read-only `node_modules` mounts. Package managers with
non-flat layouts can split a dependency between a symlink tree and a workspace store, so both
locations may be required.

Bundle an extension when possible. See [Extensions](../extensions.md) for the delivery choices.

## Troubleshoot startup

`bwrap: execvp pi: No such file or directory` means the Pi CLI is not on the sandbox `PATH` or is
outside the mounted system tree.

`Cannot find module` while loading an extension means its dependency is not reachable. Bundle the
extension, install it as a Pi package, or mount the required dependency directories read-only.
