import type { Logger } from "../types.js";
import type { ExecutionRef } from "./execution.js";

/**
 * What one model call used, as the provider reported it on its final message.
 */
export interface ModelUsage {
  /**
   * The model that answered, named the way the provider names it.
   */
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /**
   * The provider's price for the call, or null when it reported none.
   */
  cost: number | null;
}

/**
 * Unbuffered worker events available to execution observers. One `usage` event arrives per
 * assistant response, so a caller can attribute every model call.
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
