import type { Logger } from "../types.js";
import type { ExecutionRef } from "./execution.js";

/**
 * Where a model call's usage was reported. `other` is a usage entry an extension recorded for a
 * call of its own.
 */
export const MODEL_CALL_TYPES = ["response", "compaction", "cache-warm", "tool", "other"] as const;
export type ModelCallType = (typeof MODEL_CALL_TYPES)[number];

/**
 * What one model call used, as Pi reported it.
 */
export interface ModelUsage {
  call: ModelCallType;
  /**
   * Pi's compaction and tool events name no model, so those carry the provider and model of the
   * session's last response, or null before the first one.
   */
  provider: string | null;
  /**
   * The model that was asked for.
   */
  model: string | null;
  /**
   * The model the provider says answered, when it names one.
   */
  responseModel: string | null;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /**
   * The part of `output` spent on reasoning, or null when not reported.
   */
  reasoning: number | null;
  /**
   * The provider's price for the call, or null when it reported none.
   */
  cost: number | null;
  thinkingLevel: string | null;
  /**
   * Why the response ended, such as `stop`, `error` or `aborted`.
   */
  stopReason: string | null;
  /**
   * The provider's own error text. It can quote the request, so treat it as session content.
   */
  errorMessage: string | null;
  /**
   * When the request started, in epoch milliseconds.
   */
  startedAt: number | null;
  /**
   * The tool that made the calls, for `tool` usage.
   */
  tool: string | null;
}

/**
 * Unbuffered worker events available to execution observers. A `usage` event arrives for each call
 * Pi reports counts for. A subagent's own calls are only seen as far as its tool reports them.
 */
export type WorkerEvent =
  | { type: "agent_start" }
  | { type: "agent_settled" }
  | { type: "tool_start"; tool: string; toolCallId: string; args: unknown }
  | { type: "tool_end"; tool: string; toolCallId: string; isError: boolean; result: unknown }
  | { type: "custom_message"; customType: string; details: unknown }
  | { type: "usage"; usage: ModelUsage };

/**
 * Work that must finish before its execution loses tool authority.
 */
export interface ExecutionHold {
  /**
   * Release this hold. The execution still waits for other holds and worker settlement.
   */
  complete(): void;
  fail(error: Error): void;
}

/**
 * Execution identity and cancellation shared with synchronous observers.
 */
export interface PrepareExecutionContext {
  execution: ExecutionRef;
  signal: AbortSignal;
  /**
   * Register immediately. Retire detached workers and revoke their token before the queue advances;
   * persisted conversation history remains available for the replacement worker.
   */
  hold(options: { name: string; retireWorker?: boolean }): ExecutionHold;
}

/**
 * Observe transport events synchronously; never await work in this callback.
 */
export interface ExecutionObserver {
  onEvent(event: WorkerEvent): void;
}

/**
 * Prepare execution-owned work and optionally return an event observer before the prompt starts.
 */
export type ExecutionObserverFactory = (ctx: PrepareExecutionContext) => ExecutionObserver | void;

/**
 * Tracks holds and worker settlement for one execution, without retaining result payloads.
 */
export class ExecutionWork {
  private readonly holds = new Set<object>();
  private readonly observers: ExecutionObserver[] = [];
  /**
   * Unknown until a lifecycle event or handled command response establishes worker state.
   */
  private workerSettled: boolean | undefined;
  private active = true;
  private failure?: Error;
  retireWorker = false;
  version = 0;
  onChange?: () => void;

  constructor(
    execution: ExecutionRef,
    signal: AbortSignal,
    factories: ExecutionObserverFactory[],
    logger?: Logger,
  ) {
    const ctx: PrepareExecutionContext = {
      execution,
      signal,
      hold: ({ name, retireWorker }) => {
        if (!this.active || signal.aborted) {
          throw new Error("Execution is no longer running");
        }
        const token = {};
        this.holds.add(token);
        this.retireWorker ||= Boolean(retireWorker);
        logger?.log("execution hold started", {
          executionId: execution.id,
          name,
          pending: this.holds.size,
        });
        this.changed();
        return {
          complete: () => {
            if (!this.active || !this.holds.delete(token)) {
              return;
            }
            logger?.log("execution hold completed", {
              executionId: execution.id,
              name,
              pending: this.holds.size,
            });
            this.changed();
          },
          fail: (error) => {
            if (!this.active || !this.holds.delete(token)) {
              return;
            }
            logger?.log("execution hold failed", {
              executionId: execution.id,
              name,
              pending: this.holds.size,
            });
            this.failure = error;
            this.changed();
          },
        };
      },
    };
    for (const factory of factories) {
      const observer = factory(ctx);
      if (observer) {
        this.observers.push(observer);
      }
    }
  }

  /**
   * True when every hold is released and the worker is settled.
   */
  ready(): boolean {
    if (this.failure) {
      throw this.failure;
    }
    return this.workerSettled === true && this.holds.size === 0;
  }

  /**
   * Mark an event-free command idle without overriding agent activity started by its handler.
   */
  settleWorker(): void {
    if (!this.active || this.workerSettled !== undefined) {
      return;
    }
    this.workerSettled = true;
    this.changed();
  }

  /**
   * Process observers before allowing this event to settle the execution.
   */
  emit(event: WorkerEvent): void {
    if (!this.active) {
      return;
    }
    if (event.type === "agent_start") {
      this.workerSettled = false;
    }
    if (event.type === "agent_settled") {
      this.workerSettled = true;
    }
    for (const observer of this.observers) {
      observer.onEvent(event);
    }
    this.changed();
  }

  /**
   * Reject further registration and forget all execution-owned observers.
   */
  close(): void {
    this.active = false;
    this.holds.clear();
    this.observers.length = 0;
    this.onChange = undefined;
  }

  private changed(): void {
    this.version++;
    this.onChange?.();
  }
}
