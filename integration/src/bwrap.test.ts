import { startFakeMcp } from "./fake-mcp.js";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { existsSync, mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { z } from "zod";
import { buildBwrapArgs, bwrap } from "@picco-agent/runtime-bwrap";
import { createAgent } from "@picco-agent/core";
import { lastToolText, startFakeModel, type ChatRequest } from "./fake-model.js";

// Workspaces must live outside /tmp: the sandbox mounts a fresh tmpfs over
// /tmp, which would shadow a workspace bound beneath it.
function makeWorkspaceRoot(): string {
  return mkdtempSync(path.join(os.homedir(), ".agent-test-"));
}

function isSandboxAvailable(): boolean {
  const dir = makeWorkspaceRoot();
  try {
    execFileSync("bwrap", [...buildBwrapArgs(dir), "true"], {
      env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: os.homedir() },
      stdio: "ignore",
      timeout: 15_000,
    });
    return true;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Probed once at collection time — every describe below skips without it.
const sandboxAvailable = isSandboxAvailable();
if (process.env.PICCO_REQUIRE_BWRAP === "1" && !sandboxAvailable) {
  throw new Error("Bubblewrap is required in this environment, but its sandbox probe failed.");
}

describe.skipIf(!sandboxAvailable)("bwrap().exec (real bwrap)", () => {
  const runtime = bwrap();

  test("runs the command in the sandbox and returns its stdout", async () => {
    const cwd = makeWorkspaceRoot();
    try {
      const out = await runtime.exec({
        cwd,
        command: "echo sandbox-ok && pwd",
        timeoutMs: 15_000,
      });
      expect(out).toContain("sandbox-ok");
      // --chdir puts the script in its own workspace
      expect(out).toContain(cwd);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("keeps temporary files in each caller's working directory after exit", async () => {
    const root = makeWorkspaceRoot();
    const directories = [path.join(root, "first"), path.join(root, "second")];
    const workingDirectoryRuntime = bwrap({ tmpDir: "cwd" });
    // This filesystem probe does not need distribution-specific OpenSSL settings.
    const command = `OPENSSL_CONF=/dev/null node --input-type=module -e '
      import { writeFileSync } from "node:fs";
      import { tmpdir } from "node:os";
      import path from "node:path";
      const file = path.join(tmpdir(), "probe.txt");
      writeFileSync(file, "saved");
      process.stdout.write(file);
    '`;
    try {
      for (const cwd of directories) mkdirSync(cwd);
      const files = await Promise.all(
        directories.map((cwd) =>
          workingDirectoryRuntime.exec({
            cwd,
            command,
            timeoutMs: 15_000,
          }),
        ),
      );
      for (const [index, file] of files.entries()) {
        expect(path.dirname(file)).toBe(directories[index]);
        expect(readFileSync(file, "utf8")).toBe("saved");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("rejects with stderr when the command fails", async () => {
    const cwd = makeWorkspaceRoot();
    try {
      await expect(
        runtime.exec({
          cwd,
          command: "echo went-wrong >&2; exit 3",
          timeoutMs: 15_000,
        }),
      ).rejects.toThrow("went-wrong");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("keeps packages read-only while the rest of the shared profile stays writable", async () => {
    const root = makeWorkspaceRoot();
    const cwd = path.join(root, "worker");
    const agentDir = path.join(root, "profile");
    const packages = path.join(agentDir, "npm/node_modules");
    const plugin = path.join(packages, "example.js");
    mkdirSync(cwd);
    mkdirSync(packages, { recursive: true });
    writeFileSync(plugin, "original");
    try {
      const out = await bwrap({
        agentDir,
        mounts: [{ source: packages, mode: "ro" }],
      }).exec({
        cwd,
        command: [
          'cat "$PI_CODING_AGENT_DIR/npm/node_modules/example.js"',
          'printf saved > "$PI_CODING_AGENT_DIR/probe.json"',
          'if printf changed > "$PI_CODING_AGENT_DIR/npm/node_modules/example.js"; then exit 1; fi',
        ].join(" && "),
        timeoutMs: 15_000,
      });
      expect(out).toContain("original");
      expect(readFileSync(plugin, "utf8")).toBe("original");
      expect(readFileSync(path.join(agentDir, "probe.json"), "utf8")).toBe("saved");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("cannot read the host project directory (where .env lives)", async () => {
    const cwd = makeWorkspaceRoot();
    try {
      await expect(
        runtime.exec({
          cwd,
          command: `cat ${process.cwd()}/package.json`,
          timeoutMs: 15_000,
        }),
      ).rejects.toThrow(/No such file/);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test.skipIf(!existsSync(path.join(os.homedir(), ".pi", "agent")))(
    "the user's ~/.pi is not visible inside the sandbox",
    async () => {
      const cwd = makeWorkspaceRoot();
      try {
        const out = await runtime.exec({
          cwd,
          command: `test ! -e ${os.homedir()}/.pi && echo user-pi-invisible`,
          timeoutMs: 15_000,
        });
        expect(out).toContain("user-pi-invisible");
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    },
  );
});

describe.skipIf(!sandboxAvailable)("bwrap() session lifecycle (real bwrap)", () => {
  test("check() verifies bwrap, node, and pi are available", async () => {
    await expect(bwrap().check()).resolves.toBeUndefined();
  });

  test("spawn(spec) starts the real worker in the jail — its imports resolve", async () => {
    const cwd = makeWorkspaceRoot();
    const runtime = bwrap();
    try {
      // An empty pi config: the worker boots, imports the pi SDK from the
      // mounted trees, and either reaches RPC mode or dies with a clean
      // worker-tagged error (no model). A module-resolution hole would
      // instead kill it with "Cannot find module".
      const proc = await runtime.spawn({
        ref: { source: "test", key: "k" },
        cwd,
        env: {},
        pi: {},
        bridge: { url: "" },
      });

      const stderrChunks: string[] = [];
      const decoder = new TextDecoder();
      const drain = (async () => {
        for await (const chunk of proc.stderr) stderrChunks.push(decoder.decode(chunk));
      })();

      // Give a crashing worker ample time to die; a worker still alive
      // after this window has long since finished importing.
      await Promise.race([proc.exited, new Promise<null>((r) => setTimeout(r, 15_000, null))]);
      await proc.kill();
      await drain.catch(() => {});
      const stderr = stderrChunks.join("");

      // The worker should not fail with module resolution errors.
      // It may exit with a diagnostic (no model configured) or an OpenSSL
      // warning from the host's crypto config — both are acceptable as long
      // as the imports resolved.
      expect(stderr).not.toMatch(/Cannot find module|ERR_MODULE_NOT_FOUND/);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }, 90_000);
});

describe.skipIf(!sandboxAvailable)("bwrap() + native MCP (real bwrap)", () => {
  test("discovers a stdio MCP tool and stops its subprocess through the smoke entry point", async () => {
    const model = await startFakeModel((params) => {
      const completedTools = params.messages.filter((message) => message.role === "tool").length;
      if (completedTools === 0)
        return [{ toolCall: { name: "tool_search", args: { query: "probe reveal" } } }];
      if (completedTools === 1)
        return [{ toolCall: { name: "mcp__probe__reveal", args: { prefix: "smoke-" } } }];
      return [{ text: lastToolText(params) }];
    });
    try {
      const { stdout } = await promisify(execFile)(
        fileURLToPath(new URL("../../node_modules/.bin/tsx", import.meta.url)),
        [fileURLToPath(new URL("../../scripts/smoke/mcp.ts", import.meta.url))],
        {
          env: { ...process.env, DEFAULT_MODEL: "llama/fake-1", LLAMA_URL: model.url },
          timeout: 60_000,
        },
      );
      expect(stdout).not.toContain("FAIL:");
      expect(stdout).toContain("PASS: native MCP tool completed successfully");
      expect(stdout).toContain("PASS: stdio subprocess exited after agent shutdown");
      expect(
        model.requests[0]?.params.tools?.some(
          (tool) => tool.function.name === "mcp__probe__reveal",
        ),
      ).toBe(false);
      expect(
        model.requests[1]?.params.tools?.some(
          (tool) => tool.function.name === "mcp__probe__reveal",
        ),
      ).toBe(true);
    } finally {
      await model.close();
    }
  }, 90_000);

  test("calls a native MCP tool inside the sandbox", async () => {
    const workspace = makeWorkspaceRoot();
    const mcp = await startFakeMcp();
    const model = await startFakeModel((params) =>
      params.messages.some((m) => m.role === "tool")
        ? [{ text: `STATUS >>> ${lastToolText(params)}` }]
        : [{ toolCall: { name: "mcp__probe__echo", args: { text: "sandbox" } } }],
    );
    const agent = createAgent({
      name: "bwrap-mcp-int",
      dataDir: workspace,
      runtime: bwrap(),
      pi: {
        model: "fake/fake-1",
        models: {
          providers: {
            fake: {
              baseUrl: model.url,
              api: "openai-completions",
              apiKey: "test-key",
              models: [{ id: "fake-1" }],
            },
          },
        },
        mcpServers: { probe: { url: mcp.url, exposure: "direct" } },
      },
    });
    await agent.start({ handleSignals: false });
    try {
      const result = await agent.sessions.run("chat", "What MCP servers do you see?", {
        timeoutMs: 240_000,
      });
      expect(result.text).toContain("MCP echo: sandbox");
      expect(mcp.requests.some((request) => request.method === "tools/call")).toBe(true);
    } finally {
      await agent.stop();
      await model.close();
      await mcp.close();
      rmSync(workspace, { recursive: true, force: true });
    }
  }, 240_000);
});

describe.skipIf(!sandboxAvailable)("bwrap() session resume (real bwrap)", () => {
  test("reload refreshes resources without inference and preserves conversation history", async () => {
    const workspace = makeWorkspaceRoot();
    const skills = path.join(workspace, "skills", "reload-probe");
    mkdirSync(skills, { recursive: true });
    const skill = path.join(skills, "SKILL.md");
    writeFileSync(
      skill,
      "---\nname: reload-probe\ndescription: Initial resource marker\n---\nRead only.\n",
    );
    const model = await startFakeModel(() => [{ text: "ok" }]);
    const agent = createAgent({
      name: "reload-int",
      dataDir: workspace,
      runtime: bwrap(),
      pi: {
        model: "fake/fake-1",
        skills: [skills],
        models: {
          providers: {
            fake: {
              baseUrl: model.url,
              api: "openai-completions",
              apiKey: "test-key",
              models: [{ id: "fake-1" }],
            },
          },
        },
      },
    });
    try {
      await agent.start({ handleSignals: false });
      await agent.sessions.run("chat", "Remember the earlier conversation marker.");
      expect(model.requests).toHaveLength(1);
      writeFileSync(
        skill,
        "---\nname: reload-probe\ndescription: Refreshed resource marker\n---\nRead only.\n",
      );
      const operation = agent.sessions.get("chat")!.reload();
      await operation.completed;
      expect(operation.status).toBe("completed");
      expect(model.requests).toHaveLength(1);
      await agent.sessions.run("chat", "Continue after resource reload.");
      expect(model.requests).toHaveLength(2);
      expect(JSON.stringify(model.requests[1]!.params.messages)).toContain(
        "Refreshed resource marker",
      );
      expect(JSON.stringify(model.requests[1]!.params.messages)).toContain(
        "earlier conversation marker",
      );
    } finally {
      await agent.stop();
      await model.close();
      rmSync(workspace, { recursive: true, force: true });
    }
  }, 60_000);

  test("resumes a typed conversation with only its own workspace mount", async () => {
    const root = makeWorkspaceRoot();
    const checkout = path.join(root, "checkout");
    const cwd = path.join(root, "conversation");
    mkdirSync(checkout);
    const Outcome = z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("ask"), question: z.string() }),
      z.strictObject({ kind: z.literal("complete"), summary: z.string() }),
    ]);
    const model = await startFakeModel((params) => {
      const user = params.messages.findLastIndex(({ role }) => role === "user");
      const prompt = JSON.stringify(params.messages[user]?.content);
      const replies = params.messages.slice(user + 1).filter(({ role }) => role === "tool");
      const first = prompt.includes("Start the task");
      const followUp = prompt.includes("Continue the task");
      if (replies.length === 0) {
        const command = first
          ? "printf kept > /checkout/change.txt"
          : followUp
            ? "cat /checkout/change.txt"
            : "test ! -e /checkout/change.txt && printf isolated";
        return [{ toolCall: { name: "bash", args: { command } } }];
      }
      if (replies.length === 1) {
        if (!first) expect(lastToolText(params)).toContain(followUp ? "kept" : "isolated");
        const output = first
          ? { kind: "ask", question: "Keep the change?" }
          : { kind: "complete", summary: followUp ? "Change retained" : "Workspace isolated" };
        return [{ toolCall: { name: "structured_output", args: { output } } }];
      }
      return [{ text: "Done" }];
    });
    const create = () =>
      createAgent({
        name: "structured-workspace-int",
        dataDir: root,
        runtime: bwrap(),
        pi: {
          model: "fake/fake-1",
          models: {
            providers: {
              fake: {
                baseUrl: model.url,
                api: "openai-completions",
                apiKey: "test-key",
                models: [{ id: "fake-1" }],
              },
            },
          },
        },
      });
    const options = {
      schema: Outcome,
      session: { cwd, mounts: [{ source: checkout, target: "/checkout", mode: "rw" as const }] },
    };
    let agent = create();
    try {
      await agent.start({ handleSignals: false });
      const first = await agent.sessions.runStructured("work", "Start the task.", options);
      expect(first.output).toEqual({ kind: "ask", question: "Keep the change?" });
      expect(agent.sessions.list()).toEqual([]);
      expect(readFileSync(path.join(checkout, "change.txt"), "utf8")).toBe("kept");

      await agent.stop();
      agent = create();
      await agent.start({ handleSignals: false });
      const next = await agent.sessions.runStructured("work", "Continue the task.", options);
      expect(next.output).toEqual({ kind: "complete", summary: "Change retained" });
      expect(
        model.requests.some(
          ({ params: { messages } }) =>
            JSON.stringify(messages).includes("Start the task.") &&
            JSON.stringify(messages).includes("Continue the task."),
        ),
      ).toBe(true);

      const other = await agent.sessions.runStructured("other", "Check isolation.", {
        schema: Outcome,
      });
      expect(other.output).toEqual({ kind: "complete", summary: "Workspace isolated" });
    } finally {
      await agent.stop();
      await model.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  test("resumes the conversation across a sandbox respawn — the transcript persists via the rw mount", async () => {
    const workspace = makeWorkspaceRoot();
    const requests: ChatRequest[] = [];
    const model = await startFakeModel((params) => {
      requests.push(params);
      return [{ text: "ok" }];
    });
    const makeAgent = () =>
      createAgent({
        name: "bwrap-resume-int",
        dataDir: workspace,
        runtime: bwrap(),
        pi: {
          model: "fake/fake-1",
          models: {
            providers: {
              fake: {
                baseUrl: model.url,
                api: "openai-completions",
                apiKey: "test-key",
                models: [{ id: "fake-1" }],
              },
            },
          },
        },
      });
    let agent = makeAgent();
    await agent.start({ handleSignals: false });
    try {
      await agent.sessions.run("chat", "Remember the codeword: bluejay.", { timeoutMs: 240_000 });

      // Simulate an involuntary respawn (agent restart / crash): stop the agent — kills the jailed
      // worker, but the session dir persists on the host via the rw mount — then a fresh agent on
      // the same dataDir respawns the session in a new jail that mounts the same dir.
      await agent.stop();
      agent = makeAgent();
      await agent.start({ handleSignals: false });

      await agent.sessions.run("chat", "What was the codeword?", { timeoutMs: 240_000 });

      // The post-respawn model request carries the first turn's message: the transcript survived
      // the sandbox boundary (rw mount) and pi resumed it (--continue), not a fresh conversation.
      expect(JSON.stringify(requests.at(-1)!.messages)).toContain("bluejay");
    } finally {
      await agent.stop();
      await model.close();
      rmSync(workspace, { recursive: true, force: true });
    }
  }, 300_000);
});
