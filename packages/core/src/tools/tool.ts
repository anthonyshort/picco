import type * as z from "zod";
import type { ExecutionRef } from "../session/execution.js";
import type { Logger, SessionIdentity, SessionRef } from "../types.js";

/**
 * Structurally compatible with MCP content blocks — no SDK dependency.
 */
export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "resource"; resource: { uri: string; mimeType?: string; text?: string } };

/**
 * What a tool's `execute` returns: a bare string (the common case) or MCP content blocks for rich
 * results (images, resources, mixed).
 */
export type ToolResult =
  | string
  | {
      content: ContentBlock[];
      /**
       * End the Pi turn if every result in this tool batch also requests termination.
       */
      terminate?: boolean;
    };

/**
 * One of this agent's sessions, calling a tool over the bridge.
 */
export type SessionCaller = { kind: "session"; ref: SessionRef };

/**
 * Host code calling a tool directly, outside any session.
 */
export type HostCaller = { kind: "host" };

/**
 * Who invoked a tool: a session, host code, or an authenticated external MCP client.
 */
export type Caller = SessionCaller | HostCaller | McpCaller;

/**
 * Authenticated external MCP client, outside any session or attributed user.
 */
export type McpCaller = { kind: "mcp" };

/**
 * Everything a tool's `execute` receives besides its validated input: who is calling, a logger, and
 * (connector tools only) the caller's resolved credential.
 */
export interface ToolContext {
  /**
   * Trusted owning execution and cancellation signal for bridged calls.
   */
  execution?: ExecutionRef;
  signal?: AbortSignal;
  /**
   * Structured logger for use inside the tool.
   */
  logger: Logger;
  /**
   * Who called: a session, host code, or an authenticated external MCP client.
   */
  caller: Caller;
  /**
   * The person behind the calling session's turn — the session's sticky current-user pin, resolved
   * per call. Absent for host callers, for sessions whose turns never carried a user (cron), and
   * before any attributed turn dequeues.
   */
  user?: SessionIdentity;
  /**
   * CONNECTOR TOOLS ONLY: the current sender's credential, resolved per call and injected by the
   * identity plugin's wrapper. Absent from every other tool — credentials never reach the plugin
   * tool surface.
   */
  token?: string;
}

/**
 * A validated operation contributed to agent sessions or external MCP clients, or called by host
 * code. Plugin.tools and Plugin.mcpTools choose where each definition is available.
 */
export interface Tool<Input extends z.ZodType = z.ZodType> {
  /**
   * Snake_case, unique within its agent-session or external MCP tool collection.
   */
  name: string;
  /**
   * Written for the model — say when to use it, not just what it does.
   */
  description: string;
  /**
   * Zod schema for the tool's arguments — the single source of truth for the input shape. `execute`
   * receives `z.infer<Input>`; the bridge and MCP server publish the schema for their callers.
   */
  input: Input;
  /**
   * Run the tool with validated input and the call context; return a string or content blocks.
   */
  execute(input: z.infer<Input>, ctx: ToolContext): Promise<ToolResult> | ToolResult;
}

/**
 * Define a tool. Identity at runtime; exists to pin `execute`'s input type to the schema's inferred
 * type.
 */
export function tool<Input extends z.ZodType>(def: Tool<Input>): Tool<Input> {
  return def;
}
