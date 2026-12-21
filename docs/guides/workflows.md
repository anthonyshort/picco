# Build workflows

A workflow is an async function in your application. It prepares inputs, runs model steps through Picco and saves their results. Your code chooses the order and keeps state between steps. No task registry, slash command or pi-subagents extension is needed.

## Call a workflow directly

After [installing Picco](../getting-started.md), save this as `workflow.ts`. Create a `notes.md` input file and configure `ANTHROPIC_API_KEY` as described in [Providers](./providers.md).

This example uses `local()` for trusted development work. It provides no isolation: Pi and its tools run with the host’s permissions. For isolated model steps, use the Linux [bubblewrap runtime](./runtimes/bwrap.md).

```ts
import { readFile, writeFile } from "node:fs/promises";
import { createAgent } from "@picco-agent/core";
import { local } from "@picco-agent/runtime-local";

const agent = createAgent({
  name: "notes-workflow",
  runtime: local(),
  pi: { model: "anthropic/claude-sonnet-4-5" },
});

async function summariseNotes(file: string) {
  const notes = await readFile(file, "utf8");
  const { text } = await agent.run(`Summarise these notes in plain English:\n${notes}`);
  await writeFile(`${file}.summary.md`, text);
  return text;
}

await agent.start();
try {
  console.log(await summariseNotes("notes.md"));
} finally {
  await agent.stop();
}
```

Run it with `npx tsx workflow.ts`. The application’s file reads and writes run on the host. Only `agent.run()` starts a Pi session through the configured runtime. Each call gets a fresh conversation; pass prior results explicitly when another step needs them.

Use ordinary `await` calls for dependent steps. Independent steps can run together, but the workflow must cancel and await any remaining work if a sibling fails. Picco’s `sessions.maxRuns` limits concurrent one-shot model calls across the application.

## Capture a structured answer

Pass a Zod schema to `agent.runStructured()` when the result becomes input to another step or gets saved by the application. Picco supplies a session tool named `structured_output` and returns the parsed value as `output`.

```ts
import { z } from "zod";

const Assessment = z.strictObject({
  summary: z.string().min(1),
  questions: z.array(z.string()).max(10),
});

const turn = agent.runStructured("Assess these notes and submit the result.", {
  schema: Assessment,
  timeoutMs: 120_000,
});
const { output } = await turn;
```

The turn takes the first schema-valid result. Once Picco accepts it, Pi ends the turn without asking the model for a closing reply, and a second submission goes back to the model as a tool error without disturbing the first. An invalid result goes back to the model as a tool error so it can try again. A turn that ends without a valid result rejects the call with `StructuredOutputMissingError`, so a host can tell that the model answered without submitting. A failed turn rejects as it always has. Picco resolves the output after execution finalisers and worker cleanup.

To continue the same conversation across structured turns, use a stable session key. Each structured turn closes its worker and the next turn opens the saved transcript. You can use a different schema on the next turn.

```ts
const { output } = await agent.sessions.runStructured("assessment", "Revisit the open questions.", {
  schema: Assessment,
});
```

### Make quick calls

Small jobs, such as writing a chat title, do not need the agent's instructions, context files, skills, extensions or MCP servers. Set `pi.bare` to start Pi with only what the call lists:

```ts
const { output } = await agent.runStructured(`Write a short title for this chat:\n\n${chat}`, {
  schema: z.object({ title: z.string().min(1).max(80) }),
  timeoutMs: 20_000,
  pi: {
    bare: true,
    model: "anthropic/claude-haiku-4-5",
    thinking: "off",
    systemPrompt: "You write short, plain titles for chat conversations.",
    allowedTools: ["structured_output"],
  },
});
```

A bare session uses the agent's model setup (`model`, `thinking`, `models` and `settings`) and nothing else from the agent-wide `pi` options. It keeps Pi's built-in llama.cpp provider, so a llama.cpp model works, but turns off Pi's other built-in extensions, including MCP. Pi keeps its transcript in memory, so a bare session cannot be resumed with a stable key. Host tools, including `structured_output`, keep working. Each call still starts a Pi process; `timeoutMs` covers that start-up as well as the model turn.

## Keep session ownership with Picco

`agent.run()` provides the session’s bridge credentials, configured tools, runtime and lifecycle hooks. Session tools are added to agent-wide tools and must have unique names. MCP services remain available through the normal Pi configuration. Use `pi.excludedTools` or your tool policy to restrict a stage’s access; adding one output tool does not restrict the other tools.

Within a plugin, use `ctx.run()` for the same one-shot lifecycle. Its session source is that plugin’s name; `agent.run()` uses `host`. Global session hooks apply to both, while owner-specific hooks apply to the plugin’s own sessions. See [Plugins](./plugins.md) for hook configuration.

## Await cancellation and cleanup

Connect the workflow’s cancellation signal to `turn.abort()` and await the turn. Picco waits for the process to stop, running host tool calls and required cleanup hooks before the turn settles. Returning as soon as the result tool runs, or racing the turn against cancellation, can let the workflow finish before that cleanup.

Your application also owns any work it starts outside Picco. Cancel it where supported and wait for it to finish before the workflow returns or throws. Use `agent.stop()` when the application shuts down, not after every stage.

## Choose where operations run

Pi’s native tools, such as `read` and `bash`, execute inside the selected runtime. A tool defined with Picco’s `tool()` executes in the host process over the session bridge, even when Pi runs in bubblewrap. Host tools therefore need their own permission checks; the sandbox does not isolate their implementation.

See [Tools](./tools.md) for host capabilities and [GitHub reviews](./github-reviews.md) for a service that calls an application workflow and saves its outcome.
