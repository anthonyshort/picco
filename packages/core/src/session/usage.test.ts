import { describe, expect, test, vi } from "vitest";
import { createUsageReader } from "./usage.js";

const counts = { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 };

const response = {
  type: "message_end",
  message: {
    role: "assistant",
    provider: "openai-codex",
    model: "gpt-6.1-terra",
    responseModel: "gpt-6.1-terra-2026-12",
    thinkingLevel: "high",
    stopReason: "error",
    errorMessage: "usage limit reached",
    timestamp: 1000,
    usage: { ...counts, reasoning: 1, cost: { total: 0.5 } },
  },
};

describe("createUsageReader", () => {
  test("reads everything a response says about its call", () => {
    expect(createUsageReader()(response)).toEqual({
      call: "response",
      provider: "openai-codex",
      model: "gpt-6.1-terra",
      responseModel: "gpt-6.1-terra-2026-12",
      ...counts,
      reasoning: 1,
      cost: 0.5,
      thinkingLevel: "high",
      stopReason: "error",
      errorMessage: "usage limit reached",
      startedAt: 1000,
      tool: null,
    });
  });

  test("gives compaction and tool usage the last response's model", () => {
    const read = createUsageReader();
    read(response);
    vi.useFakeTimers({ now: 5000 });
    expect(read({ type: "compaction_start" })).toBeNull();
    vi.useRealTimers();
    expect(read({ type: "compaction_end", result: { usage: counts } })).toMatchObject({
      call: "compaction",
      provider: "openai-codex",
      model: "gpt-6.1-terra",
      startedAt: 5000,
      reasoning: null,
      cost: null,
    });
    expect(
      read({
        type: "message_end",
        message: { role: "toolResult", toolName: "ask", usage: counts },
      }),
    ).toMatchObject({ call: "tool", tool: "ask", model: "gpt-6.1-terra" });
  });

  test("names no model before the first response", () => {
    expect(
      createUsageReader()({ type: "compaction_end", result: { usage: counts } }),
    ).toMatchObject({ provider: null, model: null, startedAt: null });
  });

  test("reads usage entries, naming cache warming", () => {
    const read = createUsageReader();
    const entry = { type: "usage", provider: "anthropic", model: "claude", usage: counts };
    expect(read({ type: "entry_appended", entry: { ...entry, kind: "cache_warm" } })).toMatchObject(
      { call: "cache-warm", provider: "anthropic", model: "claude" },
    );
    expect(read({ type: "entry_appended", entry: { ...entry, kind: "judge" } })).toMatchObject({
      call: "other",
    });
  });

  test("ignores messages that report no usage", () => {
    const read = createUsageReader();
    expect(read({ type: "agent_start" })).toBeNull();
    expect(read({ type: "message_end", message: { role: "user" } })).toBeNull();
    expect(read({ type: "compaction_end", aborted: true })).toBeNull();
    expect(read({ type: "entry_appended", entry: { type: "message" } })).toBeNull();
  });
});
