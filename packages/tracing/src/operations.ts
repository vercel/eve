import type {
  Attributes,
  CaptureDecision,
  ModelOptions,
  ModelResult,
  ScopeData,
  ScopeTerminal,
  StepOptions,
  ToolOptions,
  TraceErrorHandler,
  TraceLink,
  TraceReference,
} from "./core/types.js";

export type Completion = ScopeTerminal & { errorType?: string; result?: ModelResult };

/**
 * A handle to one traced operation, such as a turn, attempt, model call, or tool call.
 * Use it to run work inside the operation's span, add attributes, and complete or fail it.
 */
export interface Operation {
  readonly type: ScopeData["type"];
  readonly reference: TraceReference;
  readonly parent?: TraceReference;
  readonly startTimeMs: number;
  readonly finished: boolean;
  readonly capture: CaptureDecision;
  run<T>(execute: () => T, ceiling?: CaptureDecision): T;
  attributes(attributes: Attributes): void;
  complete(result?: Completion): Promise<void>;
  fail(error: unknown): Promise<void>;
  /** Records a failure without ending the operation; completion keeps it. */
  recordError(error: unknown, errorType?: string): void;
}

export interface WrappedOperation<I, H extends Operation> {
  (input: I): Promise<H>;
  <T>(
    input: I & { describe?: (value: T) => Completion },
    execute: (operation: H) => T | PromiseLike<T>,
  ): Promise<T>;
}

export type MemoryOpInput = Extract<ScopeData, { type: "memory" }>["options"];

/** Identifies one attempt of a turn's step by step index and attempt number, with optional runtime context, channel, and links. */
export interface AttemptInput {
  readonly stepIndex: number;
  readonly attempt: number;
  readonly runtimeContext?: StepOptions["runtimeContext"];
  readonly channel?: StepOptions["channel"];
  readonly links?: readonly TraceLink[];
}

/** A traced agent turn. Start attempts, memory calls, and turn-level approvals under it. */
export interface TurnOperation extends Operation {
  attempt: WrappedOperation<AttemptInput, AttemptOperation>;
  /** Returns an open attempt without starting one. Durable turns only. */
  findAttempt(input: { stepIndex: number; attempt: number }): AttemptOperation | undefined;
  /** Returns an open tool call from any attempt of this turn. Durable turns only. */
  findTool(callId: string): ToolOperation | undefined;
  /** Replaces the turn's links before its deferred span is exported. */
  links(links: readonly TraceLink[]): void;
  memory: WrappedOperation<MemoryOpInput, MemoryOperation>;
  /** A wait on a person that no tool call owns, such as a budget prompt or a sign-in. */
  approval: WrappedOperation<ApprovalInput, ApprovalOperation>;
  /** Returns an open turn-level approval without starting one. Durable turns only. */
  findApproval(requestId: string): ApprovalOperation | undefined;
  /** A model call no step makes, such as a context compaction's summary request. */
  modelCall(input: ModelOptions, key?: string): Promise<ModelOperation>;
}

/** What a person is asked. `kind` defaults to `tool-approval`. */
export interface ApprovalInput {
  readonly requestId: string;
  readonly request?: unknown;
  readonly kind?: string;
  readonly connectionName?: string;
}

/**
 * One tool call. In a durable turn, calling `tool` again with the same `callId`
 * returns the same call and fills in details it did not have, such as `kind`,
 * `arguments`, or an earlier `startTimeMs`.
 */
export interface ToolInput extends ToolOptions {
  readonly startTimeMs?: number;
}

/** A traced attempt of one turn step. Start model calls, model streams, tool calls, agent delegations, and memory calls under it. */
export interface AttemptOperation extends Operation {
  tool: WrappedOperation<ToolInput, ToolOperation>;
  callSubAgent: WrappedOperation<{ callId: string; agentName: string }, ToolOperation>;
  callRemoteAgent: WrappedOperation<{ callId: string; agentName: string }, ToolOperation>;
  modelCall(input: ModelOptions, key?: string): Promise<ModelOperation>;
  modelCall<T>(
    input: ModelOptions,
    execute: () => ModelCallReturn<T> | PromiseLike<ModelCallReturn<T>>,
  ): Promise<T>;
  modelStream<T>(
    input: ModelOptions,
    execute: () => ModelStreamReturn<T> | PromiseLike<ModelStreamReturn<T>>,
  ): Promise<T>;
  memory: WrappedOperation<MemoryOpInput, MemoryOperation>;
}

/** A traced tool call. Start approvals, nested tool calls, and memory calls under it. */
export interface ToolOperation extends Operation {
  approval: WrappedOperation<ApprovalInput, ApprovalOperation>;
  /** Returns an open approval without starting one. Durable turns only. */
  findApproval(requestId: string): ApprovalOperation | undefined;
  /** A tool call made while this tool runs, such as a connector's nested call. */
  tool: WrappedOperation<ToolInput, ToolOperation>;
  memory: WrappedOperation<MemoryOpInput, MemoryOperation>;
}

/** A traced model call, as returned by `AttemptOperation.modelCall` without a callback. */
export type ModelOperation = Operation;
/** A traced wait on a person, such as a tool approval or a sign-in. */
export type ApprovalOperation = Operation;
/** A traced memory search or write. */
export type MemoryOperation = Operation;
/** A traced call to a decision model, such as choosing a model for a turn. */
export type DecisionOperation = Operation;

/** What a `modelCall` callback returns: the call's `result` with its finish reason, usage, and optional response metadata and content. */
export interface ModelCallReturn<T> extends ModelResult {
  readonly result: T;
}

/** What a `modelStream` callback returns: the stream as `result`, returned unchanged, and a `completion` promise that settles with the model result when the stream ends. */
export interface ModelStreamReturn<T> {
  readonly result: T;
  readonly completion: PromiseLike<ModelResult>;
}

export function reportTracingError(
  onError: TraceErrorHandler | undefined,
  error: unknown,
  phase: "start" | "complete",
): void {
  try {
    onError?.(error, { phase });
  } catch {}
}

export function wrappedOperation<I, H extends Operation>(
  start: (input: I) => Promise<H>,
  fallback: Completion = { outcome: "completed" },
  onError?: TraceErrorHandler,
): WrappedOperation<I, H> {
  async function invoke<T>(
    input: I,
    execute?: (operation: H) => T | PromiseLike<T>,
  ): Promise<H | T> {
    if (execute === undefined) return start(input);
    const handle = await start(input);
    let completion = fallback;
    try {
      const value = await handle.run(() => execute(handle));
      try {
        completion =
          (input as I & { describe?: (value: T) => Completion }).describe?.(value) ?? fallback;
      } catch (error) {
        reportTracingError(onError, error, "complete");
      }
      return value;
    } catch (error) {
      completion = {
        outcome: "failed",
        errorType: error instanceof Error ? error.name : "_OTHER",
        error,
      };
      throw error;
    } finally {
      try {
        await handle.complete(completion);
      } catch (error) {
        reportTracingError(onError, error, "complete");
      }
    }
  }
  return invoke as WrappedOperation<I, H>;
}
