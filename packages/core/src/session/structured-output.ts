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
 * Bind a result tool to one ephemeral worker and validate its submission count at turn end.
 */
export function createStructuredOutput<Output>(
  schema: z.ZodType<Output>,
  session?: SessionOptions,
) {
  let submission: { output: Output } | undefined;
  let duplicate = false;
  const finish = tool({
    name: "structured_output",
    description: "Submit the final structured result for the current turn exactly once.",
    input: z.strictObject({ output: schema }),
    execute({ output }, ctx) {
      ctx.signal?.throwIfAborted();
      if (submission) {
        duplicate = true;
        throw new Error("Structured output was already submitted");
      }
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
      if (duplicate) throw new Error("Turn submitted structured output more than once");
      if (!submission) throw new Error("Turn ended without a valid structured output");
      return { ...result, output: submission.output };
    },
  };
}
