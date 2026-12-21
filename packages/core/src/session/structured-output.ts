import { z } from "zod";
import { tool } from "../tools/tool.js";
import type { SessionOptions } from "../types.js";
import type { TurnResult } from "./turn.js";

/**
 * A completed turn with the parsed result submitted by its worker.
 */
export interface StructuredTurnResult<Output> extends TurnResult {
  output: Output;
}

/**
 * The worker ended its turn without submitting a result the schema accepts. Its own words are in
 * the transcript, so a host can pick the turn up again.
 */
export class StructuredOutputMissingError extends Error {
  constructor() {
    super("Turn ended without a valid structured output");
    this.name = "StructuredOutputMissingError";
  }
}

/**
 * Bind a result tool to one ephemeral worker, and take the first result it submits as the turn's.
 */
export function createStructuredOutput<Output>(
  schema: z.ZodType<Output>,
  session?: SessionOptions,
) {
  let submission: { output: Output } | undefined;
  const finish = tool({
    name: "structured_output",
    description: "Submit the final structured result for the current turn exactly once.",
    input: z.strictObject({ output: schema }),
    execute({ output }, ctx) {
      ctx.signal?.throwIfAborted();
      // A worker that submits twice is told to stop, and keeps its first result.
      if (submission) throw new Error("Structured output was already submitted");
      submission = { output };
      // Ends the turn without another model request once Pi has the result.
      return { content: [{ type: "text", text: "Structured output received." }], terminate: true };
    },
  });
  return {
    session: {
      ...session,
      ephemeral: true,
      pi: {
        ...session?.pi,
        instructions: [
          session?.pi?.instructions,
          "Submit the result by calling structured_output exactly once.",
        ]
          .filter(Boolean)
          .join("\n"),
      },
      tools: [...(session?.tools ?? []), finish],
    } satisfies SessionOptions,
    complete(result: TurnResult): StructuredTurnResult<Output> {
      if (!submission) throw new StructuredOutputMissingError();
      return { ...result, output: submission.output };
    },
  };
}
