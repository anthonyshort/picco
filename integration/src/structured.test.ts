/**
 * Structured runs through the production agent on real local() workers, with a shared profile that
 * carries a context file, a skill and an extension. A scripted model stands in for the provider.
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import * as z from "zod";
import { afterEach, describe, expect, test } from "vitest";
import { createAgent, type AgentHandle } from "@picco-agent/core";
import { local } from "@picco-agent/runtime-local";
import {
  startFakeModel,
  type ChatRequest,
  type FakeModelServer,
  type ModelScript,
} from "./fake-model.js";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const Title = z.object({ title: z.string().min(1) });

describe("structured runs with real workers", () => {
  test("a bare run skips the profile, writes no transcript and makes one model request", async () => {
    const { agent, server, root } = await startHarness(() => [
      { toolCall: { name: "structured_output", args: { output: { title: "Fix login" } } } },
    ]);
    const cwd = path.join(root, "quick");

    const result = await agent.runStructured("Write a title for this chat.", {
      schema: Title,
      cwd,
      timeoutMs: 60_000,
      pi: { bare: true, thinking: "off", systemPrompt: "You write short chat titles." },
    });

    expect(result.output).toEqual({ title: "Fix login" });
    expect(server.requests).toHaveLength(1);
    const request = server.requests[0]!.params;
    const system = systemText(request);
    expect(system).toContain("You write short chat titles.");
    expect(system).not.toContain("PROFILE-CONTEXT-MARKER");
    expect(system).not.toContain("AGENT-WIDE-MARKER");
    expect(system).not.toContain("profile-marker-skill");
    expect(toolNames(request)).toContain("structured_output");
    expect(toolNames(request)).not.toContain("profile_tool");
    expect(files(cwd).filter((file) => file.endsWith(".jsonl"))).toEqual([]);
  }, 120_000);

  test("an invalid answer goes back to the model, which can try again", async () => {
    const { agent, server, root } = await startHarness((params) => [
      {
        toolCall: {
          name: "structured_output",
          args: {
            output: { title: params.messages.some(({ role }) => role === "tool") ? "Ok" : "" },
          },
        },
      },
    ]);

    const result = await agent.runStructured("Write a title for this chat.", {
      schema: Title,
      cwd: path.join(root, "retry"),
      timeoutMs: 60_000,
      pi: { bare: true, allowedTools: ["structured_output"] },
    });

    expect(result.output).toEqual({ title: "Ok" });
    expect(server.requests).toHaveLength(2);
  }, 120_000);

  test("a default run keeps the profile and its transcript, and also ends after the answer", async () => {
    const { agent, server, root } = await startHarness(() => [
      { toolCall: { name: "structured_output", args: { output: { title: "Fix login" } } } },
    ]);
    const cwd = path.join(root, "full");

    const result = await agent.runStructured("Write a title for this chat.", {
      schema: Title,
      cwd,
      timeoutMs: 60_000,
    });

    expect(result.output).toEqual({ title: "Fix login" });
    expect(server.requests).toHaveLength(1);
    const request = server.requests[0]!.params;
    expect(systemText(request)).toContain("PROFILE-CONTEXT-MARKER");
    expect(systemText(request)).toContain("AGENT-WIDE-MARKER");
    expect(toolNames(request)).toContain("profile_tool");
    expect(files(cwd).filter((file) => file.endsWith(".jsonl"))).toHaveLength(1);
  }, 120_000);
});

/**
 * Start the production agent with a shared profile and a scripted model.
 */
async function startHarness(
  script: ModelScript,
): Promise<{ agent: AgentHandle; server: FakeModelServer; root: string }> {
  const root = mkdtempSync(path.join(os.tmpdir(), "structured-int-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const server = await startFakeModel(script);
  cleanups.push(() => server.close());

  const profile = path.join(root, "profile");
  mkdirSync(path.join(profile, "skills", "profile-marker-skill"), { recursive: true });
  mkdirSync(path.join(profile, "extensions"), { recursive: true });
  writeFileSync(path.join(profile, "AGENTS.md"), "PROFILE-CONTEXT-MARKER\n");
  writeFileSync(
    path.join(profile, "skills", "profile-marker-skill", "SKILL.md"),
    "---\nname: profile-marker-skill\ndescription: A skill from the shared profile.\n---\n\nUnused.\n",
  );
  writeFileSync(
    path.join(profile, "extensions", "profile-tool.js"),
    [
      "export default function (pi) {",
      "  pi.registerTool({",
      '    name: "profile_tool", label: "profile_tool", description: "A profile tool.",',
      '    parameters: { type: "object", properties: {} },',
      '    async execute() { return { content: [{ type: "text", text: "ok" }], details: undefined }; },',
      "  });",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    path.join(profile, "models.json"),
    JSON.stringify({
      providers: {
        fake: {
          baseUrl: server.url,
          api: "openai-completions",
          apiKey: "test-key",
          models: [{ id: "fake-1" }],
        },
      },
    }),
  );

  const agent = createAgent({
    name: "structured-integration",
    dataDir: path.join(root, "data"),
    runtime: local({ agentDir: profile }),
    pi: { model: "fake/fake-1", instructions: "AGENT-WIDE-MARKER" },
  });
  cleanups.push(() => agent.stop());
  await agent.start({ handleSignals: false });
  return { agent, server, root };
}

/**
 * The system message text of one model request.
 */
function systemText(request: ChatRequest): string {
  return JSON.stringify(request.messages.find(({ role }) => role === "system")?.content ?? "");
}

/**
 * The names of the tools offered in one model request.
 */
function toolNames(request: ChatRequest): string[] {
  return (request.tools ?? []).map((entry) => entry.function.name);
}

/**
 * Every file below a directory, relative to it.
 */
function files(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)));
}
