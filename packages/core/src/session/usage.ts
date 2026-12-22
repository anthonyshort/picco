import * as z from "zod";
import type { JsonObject } from "./jsonl.js";
import type { ModelUsage } from "./work.js";

const tokens = z.number().int().nonnegative();

const CountsSchema = z.object({
  input: tokens,
  output: tokens,
  cacheRead: tokens,
  cacheWrite: tokens,
  reasoning: tokens.optional(),
  cost: z.object({ total: z.number().nonnegative() }).optional(),
});

const ResponseSchema = z.object({
  type: z.literal("message_end"),
  message: z.object({
    role: z.literal("assistant"),
    provider: z.string().optional(),
    model: z.string().min(1),
    responseModel: z.string().optional(),
    thinkingLevel: z.string().optional(),
    stopReason: z.string().optional(),
    errorMessage: z.string().optional(),
    timestamp: z.number().optional(),
    usage: CountsSchema,
  }),
});

const ToolSchema = z.object({
  type: z.literal("message_end"),
  message: z.object({ role: z.literal("toolResult"), toolName: z.string(), usage: CountsSchema }),
});

const CompactionSchema = z.object({
  type: z.literal("compaction_end"),
  result: z.object({ usage: CountsSchema }),
});

const EntrySchema = z.object({
  type: z.literal("entry_appended"),
  entry: z.object({
    type: z.literal("usage"),
    kind: z.string(),
    provider: z.string(),
    model: z.string().min(1),
    usage: CountsSchema,
  }),
});

/**
 * What an event says about a call beyond its token counts.
 */
type CallDetails = Partial<
  Omit<ModelUsage, "call" | "input" | "output" | "cacheRead" | "cacheWrite" | "reasoning" | "cost">
>;

/**
 * Create a reader that turns one worker's RPC messages into model usage. It returns null for a
 * message that reports none, and remembers the last response's model for the events that name
 * none.
 */
export function createUsageReader(): (msg: JsonObject) => ModelUsage | null {
  let last: Pick<ModelUsage, "provider" | "model"> = { provider: null, model: null };
  let compactionStarted: number | null = null;

  return (msg) => {
    if (msg.type === "compaction_start") {
      compactionStarted = Date.now();
      return null;
    }
    if (msg.type === "compaction_end") {
      const startedAt = compactionStarted;
      compactionStarted = null;
      const compaction = CompactionSchema.safeParse(msg);
      return compaction.success
        ? buildUsage("compaction", compaction.data.result.usage, { ...last, startedAt })
        : null;
    }
    if (msg.type === "entry_appended") {
      const appended = EntrySchema.safeParse(msg);
      if (!appended.success) return null;
      const { kind, provider, model, usage } = appended.data.entry;
      return buildUsage(kind === "cache_warm" ? "cache-warm" : "other", usage, { provider, model });
    }
    if (msg.type !== "message_end") return null;
    const response = ResponseSchema.safeParse(msg);
    if (response.success) {
      const message = response.data.message;
      last = { provider: message.provider ?? null, model: message.model };
      return buildUsage("response", message.usage, {
        ...last,
        responseModel: message.responseModel,
        thinkingLevel: message.thinkingLevel,
        stopReason: message.stopReason,
        errorMessage: message.errorMessage,
        startedAt: message.timestamp,
      });
    }
    const tool = ToolSchema.safeParse(msg);
    return tool.success
      ? buildUsage("tool", tool.data.message.usage, { ...last, tool: tool.data.message.toolName })
      : null;
  };
}

function buildUsage(
  call: ModelUsage["call"],
  counts: z.infer<typeof CountsSchema>,
  details: CallDetails,
): ModelUsage {
  return {
    call,
    provider: details.provider ?? null,
    model: details.model ?? null,
    responseModel: details.responseModel ?? null,
    thinkingLevel: details.thinkingLevel ?? null,
    stopReason: details.stopReason ?? null,
    errorMessage: details.errorMessage ?? null,
    startedAt: details.startedAt ?? null,
    tool: details.tool ?? null,
    input: counts.input,
    output: counts.output,
    cacheRead: counts.cacheRead,
    cacheWrite: counts.cacheWrite,
    reasoning: counts.reasoning ?? null,
    cost: counts.cost?.total ?? null,
  };
}
