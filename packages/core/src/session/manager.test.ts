import { ToolBridge } from "../tools/bridge.js";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi, onTestFinished } from "vitest";
import { FakeRuntime } from "../testing/index.js";
import { createAgentPaths } from "../utils/agent-paths.js";
import { parseDuration, SessionManager, type SessionManagerOptions } from "./manager.js";
import type { TurnEvent } from "./turn.js";
import type { PiOptions, SessionIdentity, SessionMount } from "../types.js";
import type { ExecutionHold } from "./work.js";

let workspace: string;
let managers: SessionManager[];

beforeEach(() => {
  workspace = mkdtempSync(path.join(os.tmpdir(), "sessions-test-"));
  managers = [];
});

afterEach(async () => {
  for (const mgr of managers) await mgr.stopAll();
  rmSync(workspace, { recursive: true, force: true });
});

function manager(runtime: FakeRuntime, opts: Partial<SessionManagerOptions> = {}): SessionManager {
  const mgr = new SessionManager({
    paths: createAgentPaths(workspace, "test"),
    runtime,
    readyDelayMs: 0,
    requestTimeoutMs: 1000,
    ...opts,
  });
  managers.push(mgr);
  return mgr;
}

async function collect(events: AsyncIterable<TurnEvent>): Promise<TurnEvent[]> {
  const out: TurnEvent[] = [];
  for await (const e of events) out.push(e);
  return out;
}

describe("parseDuration", () => {
  test("parses units and numbers", () => {
    expect(parseDuration(500)).toBe(500);
    expect(parseDuration("1500ms")).toBe(1500);
    expect(parseDuration("45s")).toBe(45_000);
    expect(parseDuration("30m")).toBe(1_800_000);
    expect(parseDuration("2h")).toBe(7_200_000);
  });
  test("rejects junk", () => {
    expect(() => parseDuration("soon")).toThrow("Invalid duration");
  });
});

describe("SessionManager", () => {
  describe("execution holds", () => {
    test("handled commands keep authority and queue ownership until their hold completes", async () => {
      let hold!: ExecutionHold;
      let signal!: AbortSignal;
      let preparations = 0;
      const finalised: string[] = [];
      const runtime = new FakeRuntime({ handlePrompt: true });
      const mgr = manager(runtime, {
        observers: [
          (ctx) => {
            preparations++;
            if (preparations === 1) {
              hold = ctx.hold({ name: "command-work" });
              signal = ctx.signal;
            }
          },
        ],
        finalisers: [
          {
            name: "record",
            run: ({ execution }) => {
              finalised.push(execution.id);
            },
          },
        ],
      });
      const first = mgr.namespace("test").run("chat", "/command");
      await vi.waitFor(() => expect(runtime.spawns[0]?.process.prompts).toEqual(["/command"]));
      const second = mgr.namespace("test").run("chat", "/next");
      expect(signal.aborted).toBe(false);
      expect(mgr.currentExecution({ source: "test", key: "chat" })?.execution.id).toBe(
        first.execution!.id,
      );
      expect(preparations).toBe(1);
      expect(finalised).toEqual([]);
      hold.complete();
      expect((await first).text).toBe("");
      expect((await second).text).toBe("");
      expect(signal.aborted).toBe(true);
      expect(finalised).toEqual([first.execution!.id, second.execution!.id]);
      expect(runtime.spawns[0]!.process.prompts).toEqual(["/command", "/next"]);
    });

    test.each(["error", "aborted"])(
      "terminal %s cancels held work and preserves the outcome",
      async (stopReason) => {
        let signal!: AbortSignal;
        const outcomes: string[] = [];
        const runtime = new FakeRuntime({
          eventsFor: () => [{ type: "message_end", message: { role: "assistant", stopReason } }],
        });
        const mgr = manager(runtime, {
          observers: [
            (ctx) => {
              signal = ctx.signal;
              ctx.hold({ name: "unfinished" });
            },
          ],
          finalisers: [
            {
              name: "record",
              run: ({ outcome }) => {
                outcomes.push(outcome.status);
              },
            },
          ],
        });
        await expect(
          mgr.namespace("test").run("chat", "hello", { timeoutMs: 1000 }),
        ).rejects.toThrow(stopReason === "error" ? "provider request failed" : "aborted");
        expect(signal.aborted).toBe(true);
        expect(runtime.spawns[0]!.process.killed).toBe(true);
        expect(outcomes).toEqual([stopReason === "error" ? "error" : "cancelled"]);
        expect(mgr.currentExecution({ source: "test", key: "chat" })).toBeUndefined();
      },
    );

    test("retires detached workers before admitting another sender", async () => {
      const settled = Promise.withResolvers<void>();
      const secondStarted = Promise.withResolvers<void>();
      let observed = 0;
      let complete!: () => void;
      const runtime = new FakeRuntime();
      const revocations: string[] = [];
      const tokens: string[] = [];
      const bridge = new ToolBridge({ tools: new Map() });
      await bridge.start();
      onTestFinished(() => bridge.stop());
      const mgr = manager(runtime, {
        setupSession: ({ ref }) => {
          const token = bridge.issueToken(ref);
          tokens.push(token);
          return { pi: {}, bridgeToken: token };
        },
        revokeSession: (ref) => {
          revocations.push(ref.key);
          bridge.releaseSession(ref);
        },
        observers: [
          (ctx) => {
            if (ctx.execution.session.key !== "review") return;
            if (++observed === 2) secondStarted.resolve();
            const hold = ctx.hold({ name: "background", retireWorker: true });
            complete = () => hold.complete();
            return {
              onEvent(event) {
                if (event.type === "agent_settled") settled.resolve();
              },
            };
          },
        ],
      });
      const first = mgr
        .namespace("test")
        .run("review", "first", { user: { source: "test", id: "first-user" } });
      await settled.promise;
      const second = mgr
        .namespace("test")
        .run("review", "second", { user: { source: "test", id: "second-user" } });
      expect(mgr.currentUser("test", "review")).toEqual({ source: "test", id: "first-user" });
      complete();
      await first;
      expect(runtime.spawns[0]!.process.killed).toBe(true);
      expect(revocations).toContain("review");
      // The second prompt registers a distinct hold and worker after the first is retired.
      await secondStarted.promise;
      const staleCall = await fetch(bridge.callUrl(), {
        method: "POST",
        headers: { authorization: `Bearer ${tokens[0]}` },
        body: JSON.stringify({ tool: "stale", args: {} }),
      });
      expect(staleCall.status).toBe(401);
      expect(mgr.currentUser("test", "review")).toEqual({ source: "test", id: "second-user" });
      complete();
      await second;
      expect(runtime.spawns).toHaveLength(2);
      expect(first.execution!.id).not.toBe(second.execution!.id);
    });

    test.each(["abort", "reset"])(
      "cancels held work on %s and rejects late registration",
      async (operation) => {
        const settled = Promise.withResolvers<void>();
        let register!: () => void;
        const runtime = new FakeRuntime();
        const mgr = manager(runtime, {
          observers: [
            (ctx) => {
              ctx.hold({ name: "background" });
              register = () => {
                ctx.hold({ name: "late" });
              };
              return {
                onEvent(event) {
                  if (event.type === "agent_settled") settled.resolve();
                },
              };
            },
          ],
        });
        const turn = mgr.namespace("test").run("review", "first");
        const rejected = expect(turn).rejects.toThrow();
        await settled.promise;
        if (operation === "reset") await mgr.reset("test", "review");
        else turn.abort("cancel review");
        await rejected;
        expect(runtime.spawns[0]!.process.killed).toBe(true);
        expect(mgr.currentExecution({ source: "test", key: "review" })).toBeUndefined();
        expect(register).toThrow("no longer running");
      },
    );
  });

  test("lazily spawns the session worker in the session cwd", async () => {
    const runtime = new FakeRuntime();
    const sessions = manager(runtime).namespace("telegram");

    const result = await sessions.run("42-general", "hello");

    expect(result.text).toBe("echo: hello");
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    expect(runtime.spawns).toHaveLength(1);
    const { spec } = runtime.spawns[0]!;
    expect(spec.ref).toEqual({ source: "telegram", key: "42-general" });
    expect(spec.cwd).toBe(path.resolve(workspace, "test", "sessions", "telegram", "42-general"));
    // No setupSession → an empty resolved pi config and a blank bridge.
    expect(spec.pi).toEqual({});
    expect(spec.bridge).toEqual({ url: "" });
  });

  test("mount grants are isolated across sessions and ephemeral respawns", async () => {
    const runtime = new FakeRuntime();
    const mgr = manager(runtime);
    const sessions = mgr.namespace("host");
    const cwd = path.join(workspace, "conversation");
    const mount = { source: "/repo/first", mode: "rw" } satisfies SessionMount;
    const first = sessions.run("work", "first", {
      session: { cwd, ephemeral: true, mounts: [mount] },
    });
    mount.source = "/repo/changed";
    await first;
    await sessions.run("another", "second");
    await sessions.run("work", "resume", {
      session: { cwd, ephemeral: true, mounts: [mount] },
    });
    await mgr.runOnce("host", "one shot", { mounts: [{ source: "/repo/one-shot", mode: "ro" }] });
    expect(runtime.spawns.map(({ spec }) => spec.mounts)).toEqual([
      [{ source: "/repo/first", mode: "rw" }],
      undefined,
      [{ source: "/repo/changed", mode: "rw" }],
      [{ source: "/repo/one-shot", mode: "ro" }],
    ]);
    expect(runtime.spawns[2]?.spec.cwd).toBe(cwd);
    expect(runtime.spawns[2]?.spec.resume).toBe(true);
  });

  test("a live worker accepts the same mounts and rejects an explicit change", async () => {
    const runtime = new FakeRuntime();
    const sessions = manager(runtime).namespace("host");
    const mounts: SessionMount[] = [{ source: "/repo", mode: "ro" }];
    const session = await sessions.open("work", { mounts });
    await session.run("first");
    await sessions.run("work", "second", { session: { mounts: [...mounts] } });
    await expect(sessions.run("work", "third", { session: { mounts: [] } })).rejects.toThrow(
      "Cannot change mounts on a live session",
    );
    expect(runtime.spawns).toHaveLength(1);
    expect(runtime.spawns[0]?.process.prompts).toEqual(["first", "second"]);
  });

  test("the spawn spec carries the resolved pi and bridge; the token rides env, never pi", async () => {
    const runtime = new FakeRuntime();
    const mgr = manager(runtime, {
      bridge: { url: "http://127.0.0.1:7777/call" },
      setupSession: () => ({
        pi: {
          model: "anthropic/claude-sonnet-4-5",
          instructions: "be kind",
          auth: { anthropic: { env: "ANTHROPIC_API_KEY" } },
        },
        env: { BRIDGE_TOKEN: "tok-sekret" },
      }),
    });

    await mgr.namespace("telegram").run("42", "hi");

    const { spec } = runtime.spawns[0]!;
    expect(spec.bridge).toEqual({ url: "http://127.0.0.1:7777/call" });
    expect(spec.pi).toEqual({
      model: "anthropic/claude-sonnet-4-5",
      instructions: "be kind",
      auth: { anthropic: { env: "ANTHROPIC_API_KEY" } },
    });
    expect(spec.env.BRIDGE_TOKEN).toBe("tok-sekret");
    // The spec's pi config may end up in argv — the secret must not be in it.
    expect(JSON.stringify(spec.pi)).not.toContain("tok-sekret");
  });

  test("turn brackets events and forwards tool/text events from the RPC stream", async () => {
    const runtime = new FakeRuntime({
      eventsFor: () => [
        { type: "tool_execution_start", toolName: "read", toolCallId: "t1" },
        {
          type: "message_update",
          assistantMessageEvent: { type: "text_delta", delta: "hi " },
        },
        { type: "tool_execution_end", toolName: "read", toolCallId: "t1", isError: false },
      ],
    });
    const sessions = manager(runtime).namespace("slack");

    const turn = sessions.run("c1", "go");
    const events = await collect(turn.events);
    await turn;

    expect(events).toEqual([
      { type: "turn_start" },
      { type: "tool_start", tool: "read", toolCallId: "t1" },
      { type: "text", text: "hi " },
      { type: "tool_end", tool: "read", toolCallId: "t1", isError: false },
      { type: "turn_end" },
    ]);
  });

  test("prompts to the same key run FIFO on one session process", async () => {
    const runtime = new FakeRuntime();
    const sessions = manager(runtime).namespace("telegram");

    const [a, b] = await Promise.all([sessions.run("42", "first"), sessions.run("42", "second")]);

    expect(a.text).toBe("echo: first");
    expect(b.text).toBe("echo: second");
    expect(runtime.spawns).toHaveLength(1);
    expect(runtime.spawns[0]!.process.prompts).toEqual(["first", "second"]);
  });

  test("prompts to different keys run on separate session processes", async () => {
    const runtime = new FakeRuntime();
    const sessions = manager(runtime).namespace("telegram");

    await Promise.all([sessions.run("1", "a"), sessions.run("2", "b")]);

    expect(runtime.spawns).toHaveLength(2);
  });

  test("plugins are namespaced — same key, separate sessions and cwds", async () => {
    const runtime = new FakeRuntime();
    const mgr = manager(runtime);

    await mgr.namespace("telegram").run("42", "a");
    await mgr.namespace("github").run("42", "b");

    expect(runtime.spawns).toHaveLength(2);
    expect(runtime.spawns[0]!.spec.cwd).toContain(path.join("sessions", "telegram", "42"));
    expect(runtime.spawns[1]!.spec.cwd).toContain(path.join("sessions", "github", "42"));
  });

  test("session options apply only when the call creates the session", async () => {
    const runtime = new FakeRuntime();
    const systems: (string | undefined)[] = [];
    const sessions = manager(runtime, {
      setupSession: ({ pi }) => {
        systems.push(pi?.instructions);
      },
    }).namespace("email");

    await sessions.run("t1", "a", { session: { pi: { instructions: "EMAIL RULES" } } });
    await sessions.run("t1", "b", { session: { pi: { instructions: "OTHER RULES" } } });

    expect(runtime.spawns).toHaveLength(1);
    expect(systems).toEqual(["EMAIL RULES"]);
  });

  test("prepareSession runs with the cwd created, before setupSession", async () => {
    const runtime = new FakeRuntime();
    const calls: string[] = [];
    let prepared: { ref: { source: string; key: string }; cwd: string } | undefined;
    const sessions = manager(runtime, {
      prepareSession: (info) => {
        calls.push("prepare");
        prepared = info;
        expect(existsSync(info.cwd)).toBe(true);
      },
      setupSession: () => {
        calls.push("setup");
      },
    }).namespace("telegram");

    await sessions.run("chat-1", "hi");

    expect(calls).toEqual(["prepare", "setup"]);
    expect(prepared).toEqual({
      ref: { source: "telegram", key: "chat-1" },
      cwd: path.join(workspace, "test", "sessions", "telegram", "chat-1"),
    });
  });

  test("a throwing prepareSession fails the spawn (the turn rejects)", async () => {
    const runtime = new FakeRuntime();
    const sessions = manager(runtime, {
      prepareSession: () => {
        throw new Error("seed write failed");
      },
    }).namespace("telegram");

    await expect(sessions.run("chat-1", "hi")).rejects.toThrow("seed write failed");
    expect(runtime.spawns).toHaveLength(0);
  });

  test("per-session env merges over the base env (bare-manager fallback)", async () => {
    const runtime = new FakeRuntime();
    const sessions = manager(runtime, {
      env: { ANTHROPIC_API_KEY: "base-key", GH_TOKEN: "base-token" },
    }).namespace("github");

    await sessions.run("r-pr-1", "go", { session: { env: { GH_TOKEN: "tok123" } } });

    expect(runtime.spawns[0]!.spec.env).toEqual({
      ANTHROPIC_API_KEY: "base-key",
      GH_TOKEN: "tok123", // per-session override wins
    });
  });

  test("setupSession receives the per-session env; a setup-provided env is the complete spawn environment", async () => {
    const runtime = new FakeRuntime();
    const seen: (Record<string, string> | undefined)[] = [];
    const sessions = manager(runtime, {
      env: { BASE: "excluded" },
      setupSession: ({ env }) => {
        seen.push(env);
        return { pi: {}, env: { ONLY: "this" } };
      },
    }).namespace("github");

    await sessions.run("pr-1", "go", { session: { env: { GH_TOKEN: "tok" } } });

    expect(seen).toEqual([{ GH_TOKEN: "tok" }]);
    // The agent host's fold owns the whole environment — no base/per-session
    // merge on top of what setupSession returns.
    expect(runtime.spawns[0]!.spec.env).toEqual({ ONLY: "this" });
  });

  test("a failed turn rejects and auto-resets: the next run gets a fresh session process", async () => {
    const runtime = new FakeRuntime((i) => (i === 0 ? { dieOnPrompt: true } : {}));
    const sessions = manager(runtime).namespace("github");

    await expect(sessions.run("pr-1", "first")).rejects.toThrow();
    const result = await sessions.run("pr-1", "second");

    expect(result.text).toBe("echo: second");
    expect(runtime.spawns).toHaveLength(2);
    expect(runtime.spawns[0]!.process.killed).toBe(true);
  });

  test("a turn timeout rejects and resets the session", async () => {
    const runtime = new FakeRuntime((i) => (i === 0 ? { neverFinish: true } : {}));
    const sessions = manager(runtime).namespace("telegram");

    await expect(sessions.run("42", "slow", { timeoutMs: 1000 })).rejects.toThrow(
      "Turn timed out after 1s",
    );
    const result = await sessions.run("42", "next");

    expect(result.text).toBe("echo: next");
    expect(runtime.spawns).toHaveLength(2);
  });

  test("the turn timeout covers worker start-up and stops the starting worker", async () => {
    const runtime = new FakeRuntime();
    const outcomes: string[] = [];
    const mgr = manager(runtime, {
      readyDelayMs: 60_000,
      finalisers: [{ name: "record", run: ({ outcome }) => void outcomes.push(outcome.status) }],
    });

    await expect(mgr.runOnce("host", "quick", { timeoutMs: 50 })).rejects.toMatchObject({
      code: "timeout",
      message: "Turn timed out after 0.05s",
    });

    expect(runtime.spawns).toHaveLength(1);
    expect(runtime.spawns[0]!.process.killed).toBe(true);
    expect(runtime.spawns[0]!.process.prompts).toEqual([]);
    expect(outcomes).toEqual(["timeout"]);
  });

  test("a finished turn clears its timeout and keeps its worker", async () => {
    const runtime = new FakeRuntime();
    const sessions = manager(runtime).namespace("telegram");

    await sessions.run("42", "first", { timeoutMs: 50 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const result = await sessions.run("42", "second");

    expect(result.text).toBe("echo: second");
    expect(runtime.spawns).toHaveLength(1);
    expect(runtime.spawns[0]!.process.killed).toBe(false);
  });

  test("queued turns still run (fresh process) after the turn ahead of them fails", async () => {
    const runtime = new FakeRuntime((i) => (i === 0 ? { dieOnPrompt: true } : {}));
    const sessions = manager(runtime).namespace("telegram");

    const first = sessions.run("42", "boom");
    const second = sessions.run("42", "after");

    await expect(first).rejects.toThrow();
    expect((await second).text).toBe("echo: after");
    expect(runtime.spawns).toHaveLength(2);
  });

  test("abort() rejects the awaited turn", async () => {
    const runtime = new FakeRuntime({ neverFinish: true });
    const sessions = manager(runtime).namespace("slack");

    const turn = sessions.run("c1", "long task");
    // Give the prompt a beat to get in flight, then abort.
    await new Promise((r) => setTimeout(r, 10));
    turn.abort("user cancelled");

    await expect(turn).rejects.toThrow("Turn aborted: user cancelled");
  });

  test("reset() kills the session process; the next run starts fresh", async () => {
    const runtime = new FakeRuntime();
    const sessions = manager(runtime).namespace("telegram");

    await sessions.run("42", "a");
    await sessions.reset("42");
    await sessions.run("42", "b");

    expect(runtime.spawns).toHaveLength(2);
    expect(runtime.spawns[0]!.process.killed).toBe(true);
  });

  test("reset() is a no-op for sessions that aren't live", async () => {
    const runtime = new FakeRuntime();
    const sessions = manager(runtime).namespace("telegram");
    await expect(sessions.reset("nope")).resolves.toBeUndefined();
  });

  test("open() spawns without prompting and returns a handle with the cwd", async () => {
    const runtime = new FakeRuntime();
    const sessions = manager(runtime).namespace("github");

    const session = await sessions.open("pr-7", { env: { GH_TOKEN: "t" } });

    expect(session.key).toBe("pr-7");
    expect(session.cwd).toBe(path.resolve(workspace, "test", "sessions", "github", "pr-7"));
    expect(runtime.spawns).toHaveLength(1);
    expect(runtime.spawns[0]!.process.prompts).toHaveLength(0);

    const result = await session.run("now go");
    expect(result.text).toBe("echo: now go");
    expect(runtime.spawns).toHaveLength(1); // reused
  });

  test("get() returns a handle only while live; stats reports usage and turns", async () => {
    const runtime = new FakeRuntime({ tokens: 777 });
    const sessions = manager(runtime).namespace("telegram");

    expect(sessions.get("42")).toBeUndefined();
    await sessions.run("42", "a");
    await sessions.run("42", "b");

    const stats = await sessions.get("42")!.stats();
    expect(stats.tokens).toBe(777);
    expect(stats.turns).toBe(2);
    expect(stats.startedAt).toBeInstanceOf(Date);
  });

  test("queues messages into the live session while a turn runs", async () => {
    const gate = Promise.withResolvers<string>();
    const runtime = new FakeRuntime({ reply: () => gate.promise });
    const sessions = manager(runtime).namespace("telegram");
    const turn = sessions.run("chat", "first");
    await vi.waitFor(() => expect(runtime.spawns[0]?.process.prompts).toEqual(["first"]));
    const session = sessions.get("chat")!;
    await session.queue("also check the tests");
    await session.queue("change direction", { steer: true });
    expect(runtime.spawns[0]!.process.queued).toEqual([
      { type: "follow_up", message: "also check the tests" },
      { type: "steer", message: "change direction" },
    ]);
    gate.resolve("done");
    expect((await turn).text).toBe("done");
    // Queued messages are delivered inside the running turn, not as new prompts.
    expect(runtime.spawns[0]!.process.prompts).toEqual(["first"]);
  });

  test("refuses to queue into a live session with no turn running", async () => {
    const runtime = new FakeRuntime();
    const sessions = manager(runtime).namespace("telegram");
    await sessions.open("chat");
    await expect(sessions.get("chat")!.queue("hello")).rejects.toThrow("no prompt in flight");
  });

  test("sends images with a session turn's prompt", async () => {
    const runtime = new FakeRuntime();
    const sessions = manager(runtime).namespace("telegram");
    const images = [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }] as const;

    await sessions.run("chat", "what is this?", { images });

    expect(runtime.spawns[0]!.process.requests[0]).toMatchObject({
      type: "prompt",
      message: "what is this?",
      images: [...images],
    });
  });

  test("sends images with a one-shot turn's prompt", async () => {
    const runtime = new FakeRuntime();
    const mgr = manager(runtime);
    const images = [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }] as const;

    await mgr.runOnce("cron", "what is this?", { images });

    expect(runtime.spawns[0]!.process.requests[0]).toMatchObject({
      type: "prompt",
      message: "what is this?",
      images: [...images],
    });
  });

  test("leaves a prompt without images bare", async () => {
    const runtime = new FakeRuntime();
    const sessions = manager(runtime).namespace("telegram");

    await sessions.run("chat", "hello");

    expect(runtime.spawns[0]!.process.requests[0]).not.toHaveProperty("images");
  });

  test("list() is scoped per namespace; runtime.list() sees everything", async () => {
    const runtime = new FakeRuntime();
    const mgr = manager(runtime);
    await mgr.namespace("telegram").run("42", "a");
    await mgr.namespace("github").run("pr-1", "b");

    expect(mgr.namespace("telegram").list()).toMatchObject([
      { ref: { key: "42", source: "telegram" } },
    ]);
    expect(mgr.list()).toHaveLength(2);
  });

  test("idle sessions are evicted after the idle timeout", async () => {
    vi.useFakeTimers();
    try {
      const runtime = new FakeRuntime();
      const mgr = manager(runtime, { idleTimeout: "2h" });
      const sessions = mgr.namespace("telegram");

      const turn = sessions.run("42", "a");
      await vi.advanceTimersByTimeAsync(5);
      await turn;
      expect(mgr.list()).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(parseDuration("2h") + parseDuration("2m"));

      expect(mgr.list()).toHaveLength(0);
      expect(runtime.spawns[0]!.process.killed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  test("failed idle eviction retains the worker for a confirmed reset", async () => {
    vi.useFakeTimers();
    let restore: (() => Promise<void>) | undefined;
    try {
      const runtime = new FakeRuntime();
      const mgr = manager(runtime, { idleTimeout: "1m" });
      const sessions = mgr.namespace("github-reviews");
      const turn = sessions.run("job", "review");
      await vi.advanceTimersByTimeAsync(5);
      await turn;
      const process = runtime.spawns[0]!.process;
      const kill = process.kill.bind(process);
      restore = async () => {
        process.kill = kill;
        await sessions.reset("job");
      };
      process.kill = async () => {
        throw new Error("Idle worker termination failed");
      };
      await vi.advanceTimersByTimeAsync(parseDuration("2m"));
      expect(process.alive).toBe(true);
      expect(mgr.list()).toHaveLength(1);
      await expect(sessions.reset("job")).rejects.toThrow("Idle worker termination failed");
      process.kill = kill;
      await sessions.reset("job");
      expect(process.alive).toBe(false);
      expect(mgr.list()).toHaveLength(0);
    } finally {
      await restore?.();
      vi.useRealTimers();
    }
  });

  test("work queued during idle eviction keeps its session registered", async () => {
    vi.useFakeTimers();
    const termination = Promise.withResolvers<void>();
    try {
      const runtime = new FakeRuntime();
      const mgr = manager(runtime, { idleTimeout: "1m" });
      const sessions = mgr.namespace("chat");
      const first = sessions.run("one", "first");
      await vi.advanceTimersByTimeAsync(5);
      await first;
      const process = runtime.spawns[0]!.process;
      const kill = process.kill.bind(process);
      process.kill = async () => {
        await termination.promise;
        await kill();
      };
      await vi.advanceTimersByTimeAsync(parseDuration("2m"));
      const next = sessions.run("one", "next");
      termination.resolve();
      await vi.advanceTimersByTimeAsync(5);
      expect((await next).text).toBe("echo: next");
      expect(runtime.spawns).toHaveLength(2);
      expect(mgr.list()).toHaveLength(1);
      const third = sessions.run("one", "third");
      await vi.advanceTimersByTimeAsync(5);
      await third;
      expect(runtime.spawns).toHaveLength(2);
    } finally {
      termination.resolve();
      vi.useRealTimers();
    }
  });

  test("idleTimeout: false disables eviction", async () => {
    vi.useFakeTimers();
    try {
      const runtime = new FakeRuntime();
      const mgr = manager(runtime, { idleTimeout: false });
      const turn = mgr.namespace("telegram").run("42", "a");
      await vi.advanceTimersByTimeAsync(5);
      await turn;

      await vi.advanceTimersByTimeAsync(parseDuration("6h"));

      expect(mgr.list()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test("runOnce spawns a fresh session under sessions/host/ and tears it down", async () => {
    const runtime = new FakeRuntime();
    const mgr = manager(runtime);

    const turn = mgr.runOnce("cron", "do the thing");
    const events = await collect(turn.events);
    const result = await turn;

    expect(result.text).toBe("echo: do the thing");
    expect(events[0]).toEqual({ type: "turn_start" });
    expect(events.at(-1)).toEqual({ type: "turn_end" });
    expect(runtime.spawns).toHaveLength(1);
    expect(runtime.spawns[0]!.spec.cwd).toContain(path.join(workspace, "test", "sessions", "host"));
    expect(runtime.spawns[0]!.process.killed).toBe(true);
    expect(mgr.list()).toHaveLength(0);
  });

  test("runOnce honors cwd and hands its pi override + env to setupSession", async () => {
    const runtime = new FakeRuntime();
    const setups: { pi?: Partial<PiOptions>; env?: Record<string, string> }[] = [];
    const mgr = manager(runtime, {
      setupSession: ({ pi, env }) => {
        setups.push({ pi, env });
      },
    });
    const cwd = path.join(workspace, "custom-run");

    await mgr.runOnce("cron", "go", {
      cwd,
      pi: { model: "override/model", thinking: "high", instructions: "CRON RULES" },
      env: { JOB_ID: "42" },
    });

    expect(runtime.spawns[0]!.spec.cwd).toBe(cwd);
    expect(setups).toEqual([
      {
        pi: { model: "override/model", thinking: "high", instructions: "CRON RULES" },
        env: { JOB_ID: "42" },
      },
    ]);
  });

  test("one-shot runs above maxRuns queue FIFO until a slot frees", async () => {
    const until = async (cond: () => boolean) => {
      for (let i = 0; i < 500 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
      expect(cond()).toBe(true);
    };
    // Gates are keyed by prompt: "a" and "b" spawn concurrently, so their
    // prompts can arrive in either order.
    const gates = new Map<string, () => void>();
    const runtime = new FakeRuntime({
      reply: (prompt) =>
        new Promise<string>((resolve) => gates.set(prompt, () => resolve(`done: ${prompt}`))),
    });
    const mgr = manager(runtime, { maxRuns: 2 });

    const first = mgr.runOnce("cron", "a");
    const second = mgr.runOnce("cron", "b");
    const third = mgr.runOnce("cron", "c");

    // Two runs get in flight; the third stays queued — no third spawn.
    await until(() => gates.size === 2);
    expect(runtime.spawns).toHaveLength(2);
    expect(gates.has("c")).toBe(false);

    gates.get("a")!(); // finish "a" → its slot goes to "c"
    expect((await first).text).toBe("done: a");
    await until(() => runtime.spawns.length === 3 && gates.has("c"));

    gates.get("b")!();
    gates.get("c")!();
    expect((await second).text).toBe("done: b");
    expect((await third).text).toBe("done: c");
  });

  test("a worker that exits before the ready check surfaces stderr with the execvp hint", async () => {
    const runtime = new FakeRuntime({
      exitOnSpawn: { code: 1, stderr: "bwrap: execvp pi: No such file or directory" },
    });
    const sessions = manager(runtime, { readyDelayMs: 5 }).namespace("telegram");

    await expect(sessions.run("42", "hi")).rejects.toThrow(
      /session worker exited prematurely.*command not found inside the session environment/s,
    );
  });

  test("a module-not-found worker death teaches the node_modules mount rule", async () => {
    const runtime = new FakeRuntime({
      exitOnSpawn: {
        code: 1,
        stderr: "error: Cannot find module '@earendil-works/pi-coding-agent' from worker.ts",
      },
    });
    const sessions = manager(runtime, { readyDelayMs: 5 }).namespace("telegram");

    await expect(sessions.run("42", "hi")).rejects.toThrow(
      /extension's dependency is not visible inside the session.*bundle.*bwrap\(\{ mounts \}\)/s,
    );
  });

  test("shutdown has a distinct reason while execution finalisers retain cancelled outcome", async () => {
    const runtime = new FakeRuntime({ neverFinish: true });
    const outcomes: string[] = [];
    const mgr = manager(runtime, {
      finalisers: [
        {
          name: "record",
          run: (ctx) => {
            outcomes.push(ctx.outcome.status);
          },
        },
      ],
    });
    const turn = mgr.namespace("reviews").run("shutdown", "Review");
    const rejection = expect(turn).rejects.toMatchObject({ code: "shutdown" });
    await vi.waitFor(() => expect(runtime.spawns).toHaveLength(1));
    await mgr.stopAll();
    await rejection;
    expect(outcomes).toEqual(["cancelled"]);
  });

  test("stopAll kills every live session and refuses new work", async () => {
    const runtime = new FakeRuntime();
    const mgr = manager(runtime);
    const sessions = mgr.namespace("telegram");
    await sessions.run("1", "a");
    await sessions.run("2", "b");

    await mgr.stopAll();

    expect(runtime.spawns[0]!.process.killed).toBe(true);
    expect(runtime.spawns[1]!.process.killed).toBe(true);
    await expect(sessions.run("1", "again")).rejects.toThrow("stopped");
  });

  test("setupSession runs before spawn, after the session cwd exists", async () => {
    const runtime = new FakeRuntime();
    const setups: string[] = [];
    const mgr = manager(runtime, {
      setupSession: async ({ ref, cwd }) => {
        expect(runtime.spawns).toHaveLength(0);
        setups.push(`${ref.source}/${ref.key}:${cwd}`);
      },
    });

    await mgr.namespace("telegram").run("42", "hi");

    expect(setups).toEqual([
      `telegram/42:${path.resolve(workspace, "test", "sessions", "telegram", "42")}`,
    ]);
    expect(runtime.spawns).toHaveLength(1);
  });

  describe("current-user pin", () => {
    const userA = { source: "telegram", id: "123" };
    const userB = { source: "telegram", id: "456" };

    const until = async (cond: () => boolean) => {
      for (let i = 0; i < 500 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
      expect(cond()).toBe(true);
    };

    test("the pin is set before the session process spawns on a session's first turn", async () => {
      const runtime = new FakeRuntime();
      const pinsAtSetup: (SessionIdentity | undefined)[] = [];
      const mgr = manager(runtime, {
        setupSession: ({ ref }) => {
          pinsAtSetup.push(mgr.currentUser(ref.source, ref.key));
        },
      });

      await mgr.namespace("telegram").run("42", "hi", { user: userA });

      expect(pinsAtSetup).toEqual([userA]);
    });

    test("with queued turns A then B, the pin reads A for the whole of A's turn (FIFO)", async () => {
      // Gate each turn mid-flight so the pin is observable while it runs.
      const gates = new Map<string, () => void>();
      const runtime = new FakeRuntime({
        reply: (prompt) =>
          new Promise<string>((resolve) => gates.set(prompt, () => resolve(`done: ${prompt}`))),
      });
      const mgr = manager(runtime);
      const sessions = mgr.namespace("telegram");

      const turnA = sessions.run("42", "from-a", { user: userA });
      const turnB = sessions.run("42", "from-b", { user: userB });

      // A is in flight, B is queued behind it — the pin is A, not B.
      await until(() => gates.has("from-a"));
      expect(gates.has("from-b")).toBe(false);
      expect(mgr.currentUser("telegram", "42")).toEqual(userA);

      gates.get("from-a")!();
      await turnA;

      // Only when B's turn dequeues does the pin become B.
      await until(() => gates.has("from-b"));
      expect(mgr.currentUser("telegram", "42")).toEqual(userB);

      gates.get("from-b")!();
      await turnB;
    });

    test("the pin is sticky: it remains set between turns (last sender)", async () => {
      const runtime = new FakeRuntime();
      const mgr = manager(runtime);

      await mgr.namespace("telegram").run("42", "hi", { user: userA });

      expect(mgr.currentUser("telegram", "42")).toEqual(userA);
    });

    test("turns with no user leave the previous pin intact", async () => {
      const runtime = new FakeRuntime();
      const mgr = manager(runtime);
      const sessions = mgr.namespace("telegram");

      await sessions.run("42", "attributed", { user: userA });
      await sessions.run("42", "anonymous");

      expect(mgr.currentUser("telegram", "42")).toEqual(userA);
    });

    test("unknown sessions have no pin", () => {
      const mgr = manager(new FakeRuntime());
      expect(mgr.currentUser("telegram", "never-ran")).toBeUndefined();
    });
  });

  test("teardownSession fires on reset, failure, and stopAll", async () => {
    const runtime = new FakeRuntime((i) => (i === 1 ? { dieOnPrompt: true } : {}));
    const teardowns: string[] = [];
    const mgr = manager(runtime, {
      teardownSession: ({ source, key }) => teardowns.push(`${source}/${key}`),
    });
    const sessions = mgr.namespace("telegram");

    await sessions.run("a", "hi");
    await sessions.reset("a"); // teardown 1
    await sessions.run("a", "boom").catch(() => {}); // failed turn → teardown 2
    await sessions.run("b", "hi");
    await mgr.stopAll(); // teardown 3 (b)

    expect(teardowns).toEqual(["telegram/a", "telegram/a", "telegram/b"]);
  });
  test("awaits every critical finaliser before completion and separates executions in one session", async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const seen: string[] = [];
    const mgr = manager(new FakeRuntime(), {
      finalisers: [
        {
          name: "resource",
          async run({ execution }) {
            seen.push(execution.id);
            entered.resolve();
            await release.promise;
          },
        },
      ],
    });
    const first = mgr.namespace("telegram").run("chat", "first");
    let completed = false;
    void first.then(() => {
      completed = true;
      return undefined;
    });
    await entered.promise;
    expect(completed).toBe(false);
    expect(first.execution?.id).toBe(seen[0]);
    release.resolve();
    await first;
    const second = mgr.namespace("telegram").run("chat", "second");
    await second;
    expect(second.execution?.id).not.toBe(first.execution?.id);
    expect(seen).toHaveLength(2);
  });

  test("preserves the primary failure and runs later finalisers after a cleanup failure", async () => {
    const seen: string[] = [];
    const mgr = manager(new FakeRuntime({ dieOnPrompt: true }), {
      finalisers: [
        {
          name: "first",
          run() {
            seen.push("first");
            throw new Error("cleanup one");
          },
        },
        {
          name: "second",
          run() {
            seen.push("second");
            throw new Error("cleanup two");
          },
        },
      ],
    });
    const failure = await mgr
      .namespace("cron")
      .run("job", "fail")
      .catch((error) => error);
    expect(failure.primary.message).toMatch(/exited/);
    expect(failure.finalisationErrors).toHaveLength(2);
    expect(seen).toEqual(["first", "second"]);
  });

  test("cancelling queued work neither prompts it nor aborts the active turn", async () => {
    const gate = Promise.withResolvers<string>();
    const runtime = new FakeRuntime({ reply: () => gate.promise });
    const mgr = manager(runtime);
    const first = mgr.namespace("telegram").run("chat", "first");
    await vi.waitFor(() => expect(runtime.spawns[0]?.process.prompts).toEqual(["first"]));
    const second = mgr.namespace("telegram").run("chat", "second");
    second.abort("not needed");
    expect(runtime.spawns[0]!.process.requests.some((request) => request.type === "abort")).toBe(
      false,
    );
    gate.resolve("done");
    expect((await first).text).toBe("done");
    await expect(second).rejects.toThrow("not needed");
    expect(runtime.spawns[0]!.process.prompts).toEqual(["first"]);
  });

  test("bounds a finaliser, aborts its signal and still runs remaining cleanup", async () => {
    let timedOut: AbortSignal | undefined;
    let next = false;
    const mgr = manager(new FakeRuntime(), {
      finalisationTimeoutMs: 10,
      finalisers: [
        {
          name: "blocked",
          run({ signal }) {
            timedOut = signal;
            return new Promise(() => {});
          },
        },
        {
          name: "next",
          run() {
            next = true;
          },
        },
      ],
    });
    await expect(mgr.namespace("host").run("chat", "hi")).rejects.toThrow("finalisation");
    expect(timedOut?.aborted).toBe(true);
    expect(next).toBe(true);
  });

  test("a deferred reload runs before an already queued next prompt without losing history", async () => {
    const gate = Promise.withResolvers<string>();
    const runtime = new FakeRuntime({
      reply: (prompt) => (prompt === "first" ? gate.promise : "second"),
    });
    const mgr = manager(runtime);
    const sessions = mgr.namespace("telegram");
    const first = sessions.run("chat", "first");
    await vi.waitFor(() => expect(runtime.spawns[0]?.process.prompts).toEqual(["first"]));
    const second = sessions.run("chat", "second");
    const reload = sessions.get("chat")!.reload();
    expect(reload.status).toBe("scheduled");
    expect(sessions.get("chat")!.reload()).toBe(reload);
    gate.resolve("first");
    await first;
    await reload.completed;
    await second;
    expect(reload.status).toBe("completed");
    expect(runtime.spawns).toHaveLength(1);
    expect(runtime.spawns[0]!.process.prompts).toEqual(["first", "/picco-reload", "second"]);
  });
  test("reload immediately after awaiting a turn is not lost in the queue settlement window", async () => {
    const runtime = new FakeRuntime();
    const sessions = manager(runtime).namespace("host");
    await sessions.run("chat", "first");
    const reload = sessions.get("chat")!.reload();
    await reload.completed;
    expect(reload.status).toBe("completed");
    expect(runtime.spawns[0]!.process.prompts).toEqual(["first", "/picco-reload"]);
  });
  test("cancelled preparation cannot later mint credentials or spawn a worker", async () => {
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const minted = Promise.withResolvers<void>();
    let credentials = 0;
    let released = 0;
    const runtime = new FakeRuntime();
    const mgr = manager(runtime, {
      finalisationTimeoutMs: 10,
      async setupSession() {
        entered.resolve();
        await gate.promise;
        credentials++;
        minted.resolve();
        return { pi: {}, bridgeToken: "late-token" };
      },
      revokeSession() {
        credentials = 0;
      },
      teardownSession() {
        released++;
      },
    });
    const turn = mgr.namespace("host").run("chat", "hello");
    await entered.promise;
    turn.abort("cancel during setup");
    await expect(turn).rejects.toThrow("cancel during setup");
    expect(runtime.spawns).toHaveLength(0);
    expect(released).toBe(0);
    gate.resolve();
    await minted.promise;
    await vi.waitFor(() => expect(credentials).toBe(0));
    expect(runtime.spawns).toHaveLength(0);
    await expect(mgr.namespace("host").run("chat", "retry")).rejects.toThrow("quarantined");
  });

  test("reset during successful finalisation revokes and releases the session once", async () => {
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    let released = 0;
    const runtime = new FakeRuntime();
    const mgr = manager(runtime, {
      finalisers: [
        {
          name: "cleanup",
          async run() {
            entered.resolve();
            await gate.promise;
          },
        },
      ],
      teardownSession() {
        released++;
      },
    });
    const turn = mgr.namespace("host").run("chat", "hello");
    await entered.promise;
    const reset = mgr.namespace("host").reset("chat");
    gate.resolve();
    await turn;
    await reset;
    expect(released).toBe(1);
    expect(runtime.spawns[0]!.process.alive).toBe(false);
  });

  test("failed resets reject every caller and retry terminating the same worker", async () => {
    const runtime = new FakeRuntime({ reply: () => "ready" });
    const sessions = manager(runtime).namespace("github-reviews");
    await sessions.run("job", "review");
    const process = runtime.spawns[0]!.process;
    const kill = process.kill.bind(process);
    const stopping = Promise.withResolvers<void>();
    const failed = Promise.withResolvers<void>();
    process.kill = async () => {
      stopping.resolve();
      await failed.promise;
      throw new Error("termination failed");
    };
    const first = sessions.reset("job");
    const firstFailure = expect(first).rejects.toThrow("termination failed");
    await stopping.promise;
    const secondFailure = expect(sessions.reset("job")).rejects.toThrow("termination failed");
    failed.resolve();
    await Promise.all([firstFailure, secondFailure]);
    expect(process.alive).toBe(true);
    await expect(sessions.reset("job")).rejects.toThrow("termination failed");
    expect(process.alive).toBe(true);
    process.kill = kill;
    await sessions.reset("job");
    expect(process.alive).toBe(false);
    expect(runtime.spawns).toHaveLength(1);
  });

  test("reset waits for worker exit without waiting for or closing the queued successor", async () => {
    const stopped = Promise.withResolvers<void>();
    const stopping = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<string>();
    const runtime = new FakeRuntime((index) =>
      index === 0 ? { neverFinish: true } : { reply: () => reply.promise },
    );
    const sessions = manager(runtime).namespace("telegram");
    const first = sessions.run("chat", "first");
    const cancelled = first.catch((err: unknown) => err);
    await vi.waitFor(() => expect(runtime.spawns[0]?.process.prompts).toEqual(["first"]));
    const previous = runtime.spawns[0]!.process;
    const kill = previous.kill.bind(previous);
    previous.kill = async () => {
      stopping.resolve();
      await stopped.promise;
      await kill();
    };
    const next = sessions.run("chat", "next");
    let finished = false;
    void first.catch(() => {
      finished = true;
    });
    const reset = sessions.reset("chat");
    try {
      await stopping.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(runtime.spawns).toHaveLength(1);
      expect(finished).toBe(false);
      stopped.resolve();
      await reset;
      expect(await cancelled).toMatchObject({ message: expect.stringContaining("session reset") });
      await vi.waitFor(() => expect(runtime.spawns).toHaveLength(2));
      expect(runtime.spawns[1]!.process.alive).toBe(true);
      expect(runtime.spawns[1]!.spec.resume).toBe(false);
      reply.resolve("next response");
      expect((await next).text).toBe("next response");
      expect(runtime.spawns[1]!.process.alive).toBe(true);
    } finally {
      stopped.resolve();
      reply.resolve("next response");
      await Promise.allSettled([first, next, reset]);
    }
  });

  test("quarantined host work revokes access without invoking ownership-release hooks", async () => {
    let revoked = 0;
    let released = 0;
    let finalised = 0;
    const runtime = new FakeRuntime();
    const mgr = manager(runtime, {
      finalisationTimeoutMs: 10,
      quiesceExecution: () => new Promise(() => {}),
      revokeSession() {
        revoked++;
      },
      teardownSession() {
        released++;
      },
      finalisers: [
        {
          name: "release",
          run() {
            finalised++;
          },
        },
      ],
    });
    await expect(mgr.namespace("host").run("chat", "hi")).rejects.toThrow("finalisation");
    expect(revoked).toBeGreaterThan(0);
    expect(released).toBe(0);
    expect(finalised).toBe(0);
    expect(runtime.spawns[0]!.process.alive).toBe(false);
  });
  test("a failed reload closes the worker and preserves resumable history", async () => {
    const runtime = new FakeRuntime({ reloadError: true });
    const sessions = manager(runtime).namespace("host");
    await sessions.run("chat", "before");
    const reload = sessions.get("chat")!.reload();
    await reload.completed;
    expect(reload.status).toBe("failed");
    expect(runtime.spawns[0]!.process.alive).toBe(false);
    await sessions.run("chat", "after");
    expect(runtime.spawns).toHaveLength(2);
    expect(runtime.spawns[1]!.spec.resume).toBe(true);
  });

  test.each(["reset", "shutdown"])(
    "%s keeps an interrupted reload result stable after late completion",
    async (action) => {
      const acknowledgement = Promise.withResolvers<void>();
      const termination = Promise.withResolvers<void>();
      const runtime = new FakeRuntime();
      const mgr = manager(runtime);
      const sessions = mgr.namespace("host");
      await sessions.run("chat", "before");
      const process = runtime.spawns[0]!.process;
      const push = process.push.bind(process);
      let acknowledge: (() => void) | undefined;
      process.push = (message) => {
        if (message.type === "response" && message.command === "prompt") {
          acknowledge = () => push(message);
          acknowledgement.resolve();
        } else push(message);
      };
      const kill = process.kill.bind(process);
      process.kill = async () => {
        await termination.promise;
        await kill();
      };
      const reload = sessions.get("chat")!.reload();
      await acknowledgement.promise;
      const close = action === "reset" ? sessions.reset("chat") : mgr.stopAll();
      try {
        await reload.completed;
        expect(reload.status).toBe("interrupted");
        if (action === "reset") acknowledge!();
        termination.resolve();
        await close;
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(reload.status).toBe("interrupted");
        expect(reload.error).toBeUndefined();
      } finally {
        termination.resolve();
        await close;
      }
    },
  );

  test.each(["run", "open"])(
    "later %s options cannot turn a persistent conversation into an ephemeral session",
    async (creation) => {
      const runtime = new FakeRuntime();
      const sessions = manager(runtime).namespace("host");
      if (creation === "run") await sessions.run("chat", "first");
      else await sessions.open("chat");
      await sessions.open("chat", { ephemeral: true });
      await sessions.run("chat", "next", { session: { ephemeral: true } });
      expect(runtime.spawns).toHaveLength(1);
      expect(runtime.spawns[0]!.process.alive).toBe(true);
      const reload = sessions.get("chat")!.reload();
      expect(reload.status).toBe("scheduled");
      await reload.completed;
      expect(reload.status).toBe("completed");
    },
  );

  test("an ephemeral session does not schedule reload and closes before completion", async () => {
    const gate = Promise.withResolvers<string>();
    const runtime = new FakeRuntime({ reply: () => gate.promise });
    const sessions = manager(runtime).namespace("cron");
    const turn = sessions.run("job", "work", { session: { ephemeral: true } });
    await vi.waitFor(() => expect(runtime.spawns[0]?.process.prompts).toHaveLength(1));
    expect(sessions.get("job")!.reload().status).toBe("not-needed");
    gate.resolve("done");
    await turn;
    expect(runtime.spawns[0]!.process.alive).toBe(false);
    expect(sessions.get("job")).toBeUndefined();
  });
  test("a queued one-shot can cancel before the active run releases capacity", async () => {
    const gate = Promise.withResolvers<string>();
    const runtime = new FakeRuntime({ reply: () => gate.promise });
    const mgr = manager(runtime, { maxRuns: 1 });
    const first = mgr.runOnce("host", "first");
    await vi.waitFor(() => expect(runtime.spawns).toHaveLength(1));
    const second = mgr.runOnce("host", "second");
    second.abort("queued cancellation");
    await expect(second).rejects.toThrow("queued cancellation");
    expect(runtime.spawns).toHaveLength(1);
    gate.resolve("done");
    await first;
    expect((await mgr.runOnce("host", "third")).text).toBe("done");
    expect(runtime.spawns).toHaveLength(2);
  });
});
