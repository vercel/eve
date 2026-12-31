import type { Approval } from "#approval/definition.js";
import type { HarnessStack } from "#definitions/harness/stack.js";
import type { CoreSubagentDefinition } from "#embed/bare-core-agent.js";
import type { AwaitingTask } from "#protocol/task-calls.js";
/** The method a workflow tool defines, which decides how its calls run. */
export type WorkflowToolEntryPoint = "execute" | "task" | "serve";

export const WORKFLOW_TOOL_ENTRY_POINTS: readonly WorkflowToolEntryPoint[] = [
  "execute",
  "task",
  "serve",
];

export interface WorkflowProgramOptions {
  readonly exclude?: readonly string[];
  readonly maxSubagents: number;
  readonly tools?: true;
}
import type { SessionContext } from "#context/session-context.js";
import type { ChildSessionEvent, ChildSessionsPort } from "#execution/core/sessions-port.js";
import type { SessionStore, StepRuntime } from "#execution/core/step-session.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import type { StepCoordinates, StepResult } from "#harness/types.js";
import type {
  ContinuationSteerPolicy,
  ContinuationWait,
  DetachedTaskWaitingOn,
  ToolContinuation,
} from "#kernel/continuation.js";
import { eveGlobal } from "#shared/eve-global.js";
import { isObject } from "#shared/guards.js";
import type { ToolDirectory } from "#shared/harness-definition.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import type { Route, StepCatalog } from "#shared/step-catalog.js";
import type { TokenUsage } from "#shared/token-usage.js";
import type { ToolDefinition } from "#tools/definition.js";
import type { ToolSchema } from "#tools/schema.js";

export interface DurableToolRequest {
  readonly id: string;
  readonly input: JsonValue;
  readonly kind?: "call";
  readonly name: string;
  readonly outputSchema?: JsonObject;
}

export type DurableToolOutcome =
  | { readonly ok: true; readonly value: JsonValue }
  | {
      readonly code?: string;
      readonly message: string;
      readonly ok: false;
      readonly outcome?:
        | "abandoned"
        | "cancelled"
        | "denied"
        | "failed"
        | "interrupted"
        | "rejected";
    };

/** Interactive question payload a resumable tool can present to a human via `{ ask }`. */
export interface ToolQuestion {
  readonly allowFreeform?: boolean;
  readonly options?: readonly {
    readonly description?: string;
    readonly id: string;
    readonly label: string;
  }[];
  readonly prompt: string;
}

export type DurableToolQuestion = ToolQuestion;

export interface DurableToolAskOutcome {
  readonly optionId?: string;
  readonly text?: string;
  readonly unavailable?: true;
}

export interface DurableToolCallBatchOptions {
  readonly maxConcurrency?: number;
  readonly maxSubagents?: number;
  readonly timeoutMs?: number;
}

export interface SettledTaskWaitEntry {
  readonly [key: string]: JsonValue;
  readonly block: string;
  readonly id: string;
  readonly status: "completed" | "failed";
}

export interface DetachedTasksSnapshot {
  readonly awaiting: readonly AwaitingTask[];
  readonly earliestWakeAt?: number;
  readonly working: readonly string[];
}

export interface DetachedTaskCancelResult {
  readonly resumable: boolean;
  readonly status: "already_finished" | "cancelled";
  readonly tool: string;
}

export interface DetachedTasksPort {
  readonly cancel: (taskId: string) => Promise<DetachedTaskCancelResult | undefined>;
  readonly deliverResultsAfterSettle: (blocks: readonly string[]) => void;
  readonly settled?: readonly SettledTaskWaitEntry[];
  readonly snapshot: () => DetachedTasksSnapshot;
}

/** Durable wait condition returned by a resumable tool's `start` or `resume` handler. */
export type ToolWait =
  | { readonly wakeAt: number }
  | { readonly ask: ToolQuestion }
  | { readonly hook: string }
  | {
      readonly callTools: readonly DurableToolRequest[];
      readonly options?: DurableToolCallBatchOptions;
    }
  | { readonly child: readonly string[]; readonly wakeAt?: number }
  | { readonly tasks: true; readonly wakeAt?: number };

/** Event delivered to a resumable tool's `resume` handler when its {@link ToolWait} condition resolves. */
export type ToolWakeEvent =
  | { readonly kind: "resume" }
  | { readonly kind: "wake"; readonly now: number }
  | { readonly kind: "answer"; readonly answer: DurableToolAskOutcome }
  | { readonly kind: "hook"; readonly payload?: JsonValue }
  | {
      readonly kind: "tools";
      readonly outcomes: readonly DurableToolOutcome[];
      readonly timedOut?: true;
    }
  | {
      readonly kind: "child";
      readonly childEvents: readonly ChildSessionEvent[];
      readonly timedOut?: true;
    }
  | { readonly kind: "tasks"; readonly settled: readonly SettledTaskWaitEntry[] };

export interface ToolDetach<TState extends JsonValue = JsonValue> {
  readonly holdsTurn?: boolean;
  readonly keepTaskOpen?: true;
  readonly receipt: string;
  readonly state: TState;
  readonly taskId?: string;
  readonly taskKind?: "tool" | "agent";
  readonly wait?: ToolWait;
  readonly waitingOn?: DetachedTaskWaitingOn;
}

/** State transition returned by a resumable tool: settle (`done`), park (`wait`), or detach (`detach`). */
export type ToolTransition<TState extends JsonValue = JsonValue, TOutput = JsonValue> =
  | { readonly done: TOutput; readonly isError?: boolean; readonly usage?: TokenUsage }
  | { readonly pendingOutput?: TOutput; readonly state: TState; readonly wait: ToolWait }
  | { readonly detach: ToolDetach<TState>; readonly pendingOutput?: TOutput };

/** Runtime context passed to a resumable tool's `start`, `resume`, `onCancel`, and `onDetach` handlers. */
export interface ResumableToolContext {
  readonly callId: string;
  readonly getSandbox?: SessionContext["getSandbox"];
  readonly now: () => number;
  readonly pendingBatchCalls?: readonly DurableBatchCallRecord[];
  readonly programCall?: boolean;
  readonly runOpenTool?: (
    name: string,
    input: unknown,
  ) => Promise<{ readonly value: JsonValue } | undefined>;
  readonly sessions?: ChildSessionsPort;
  readonly signal: AbortSignal;
  readonly steeringSignal?: AbortSignal;
  readonly tasks?: DetachedTasksPort;
  readonly toolDirectory: ToolDirectory;
  readonly toolName?: string;
  readonly toolPolicy?: (name: string) => "excluded" | "gated" | "open";
  readonly yieldSignal?: AbortSignal;
}

/** State-machine handlers (`start`, `resume`, optional `onCancel` and `onDetach`) for a resumable tool. */
export interface ResumableToolSpec<
  TInput = unknown,
  TState extends JsonValue = JsonValue,
  TOutput = JsonValue,
> {
  readonly canBackground?: boolean;
  readonly detaches?: true;
  readonly onCancel?: (
    state: TState,
    ctx: ResumableToolContext,
  ) =>
    | Promise<JsonValue | DurableCancelProjection | void>
    | JsonValue
    | DurableCancelProjection
    | void;
  readonly onDetach?: (
    state: TState,
    ctx: ResumableToolContext,
  ) => Promise<ToolDetach<TState>> | ToolDetach<TState>;
  readonly onDiscardPending?: (
    result: TOutput,
    pendingOutput: TOutput,
    transition: Exclude<ToolTransition<TState, TOutput>, { readonly done: TOutput }>,
  ) => TOutput;
  readonly resume: (
    state: TState,
    event: ToolWakeEvent,
    ctx: ResumableToolContext,
  ) => Promise<ToolTransition<TState, TOutput>> | ToolTransition<TState, TOutput>;
  readonly start: (
    input: TInput,
    ctx: ResumableToolContext,
  ) => Promise<ToolTransition<TState, TOutput>> | ToolTransition<TState, TOutput>;
}

export type DurableToolPolicy = ContinuationSteerPolicy;

/** Configuration object accepted by {@link defineResumableTool} and {@link defineBatchResumableTool}. */
export type ResumableToolConfig<
  TInput = unknown,
  TState extends JsonValue = JsonValue,
  TOutput = JsonValue,
> = Omit<ToolDefinition<TInput, TOutput>, "execute" | "inputSchema" | "outputSchema"> & {
  readonly admission?: DurableToolAdmission;
  readonly builtinId?: string;
  readonly canBackground?: boolean;
  readonly delegation?: DelegateRegistration["delegation"];
  readonly detaches?: true;
  readonly execute?: ToolDefinition<TInput, TOutput>["execute"];
  readonly inputSchema: ToolSchema | JsonObject;
  readonly onCancel?: ResumableToolSpec<TInput, TState, TOutput>["onCancel"];
  readonly onDetach?: ResumableToolSpec<TInput, TState, TOutput>["onDetach"];
  readonly onDiscardPending?: ResumableToolSpec<TInput, TState, TOutput>["onDiscardPending"];
  readonly onSteer?: ContinuationSteerPolicy;
  readonly outputSchema?: ToolSchema | JsonObject;
  readonly program?: WorkflowProgramOptions & { readonly tools: true };
  readonly resume?: ResumableToolSpec<TInput, TState, TOutput>["resume"];
  readonly start?: ResumableToolSpec<TInput, TState, TOutput>["start"];
  readonly visibility?: "deferred" | "eager";
};

export interface DurableBatchCallRecord {
  readonly callId: string;
  readonly id: string;
  readonly input: JsonValue;
  readonly name: string;
  readonly outcome: DurableToolOutcome;
}

export interface DurableCancelProjection {
  readonly isError?: boolean;
  readonly output: JsonValue;
  readonly usage?: import("#shared/token-usage.js").TokenUsage;
}

export interface DurableToolAdmission {
  readonly checkEntry?: (
    catalog: StepCatalog,
    name: string,
    input: unknown,
  ) =>
    | {
        readonly entry: HarnessToolDefinition;
        readonly input: unknown;
        readonly isAgent?: boolean;
        readonly outputSchema?: JsonObject;
      }
    | { readonly code?: string; readonly issue: string };
  readonly formatInputIssue?: (
    catalog: StepCatalog,
    entry: HarnessToolDefinition,
    message: string,
  ) => string;
  readonly resolveOutputSchema?: (
    catalog: StepCatalog,
    name: string,
    entry: HarnessToolDefinition | undefined,
    value: JsonValue,
  ) => Promise<HarnessToolDefinition["outputSchema"]>;
}

export interface DurableRegistration {
  readonly admission?: DurableToolAdmission;
  readonly batch?: true;
  readonly builtinId?: string;
  readonly canBackground?: boolean;
  readonly delegation?: DelegateRegistration["delegation"];
  readonly detaches?: true;
  readonly execute?: unknown;
  readonly external?: true;
  readonly kind: "durable";
  readonly onSteer: ContinuationSteerPolicy;
  readonly program?: WorkflowProgramOptions & { readonly tools: true };
  readonly spec?: ResumableToolSpec<any, any, any>;
  readonly tasks?: true;
}

export interface DelegateRegistration {
  readonly delegation: {
    readonly parentApproval?: Approval;
    readonly targets: Readonly<Record<string, CoreSubagentDefinition>>;
  };
  readonly kind: "delegate";
}

export interface RouteRegistration {
  readonly kind: "route";
  readonly route: Route;
}

export type ToolRegistration = DurableRegistration | DelegateRegistration | RouteRegistration;

export interface RegisteredToolEntry {
  readonly definition: HarnessToolDefinition;
  readonly name: string;
  readonly registration: ToolRegistration;
}

export const FRAMEWORK_TOOL: unique symbol = /*#__PURE__*/ Symbol.for("eve.framework-tool");
export const INTERACTION_ONLY: unique symbol = /*#__PURE__*/ Symbol.for("eve.interaction-only");
export const TOOL_REGISTRATION: unique symbol = /*#__PURE__*/ Symbol.for("eve:tool-registration");

export function isInteractionOnly(value: unknown): boolean {
  return (
    (typeof value === "function" || (typeof value === "object" && value !== null)) &&
    Reflect.get(value, INTERACTION_ONLY) === true
  );
}

export const isDelegateRegistration = (registration: ToolRegistration | undefined): boolean =>
  registration?.kind === "delegate" ||
  (registration?.kind === "durable" && registration.delegation !== undefined);

export const isAgentDelegationBuiltin = (registration: ToolRegistration | undefined): boolean =>
  registration?.kind === "durable" &&
  (registration.builtinId === "eve:agent" || registration.builtinId === "eve:agent_router");

export const registrationOf = (value: object): ToolRegistration | undefined =>
  (value as { readonly registration?: ToolRegistration }).registration ??
  (value as { readonly [TOOL_REGISTRATION]?: ToolRegistration })[TOOL_REGISTRATION];

export const withRegistration = (
  registration: ToolRegistration,
): { readonly [TOOL_REGISTRATION]: ToolRegistration } => ({
  [TOOL_REGISTRATION]: registration,
});

export const programOf = (
  registration: ToolRegistration | undefined,
): WorkflowProgramOptions | undefined =>
  registration?.kind === "durable" ? registration.program : undefined;

export const liveRegistrationFields = (
  registration: ToolRegistration | undefined,
): {
  readonly [TOOL_REGISTRATION]?: ToolRegistration;
  readonly registration?: ToolRegistration;
  readonly workflowProgram?: WorkflowProgramOptions;
} => {
  const workflowProgram = programOf(registration);
  return {
    ...(registration !== undefined && { [TOOL_REGISTRATION]: registration, registration }),
    ...(workflowProgram !== undefined && { workflowProgram }),
  };
};

export const BUILTIN_DURABLE_CONTINUATION_KIND = "builtin-durable";
export const DEFAULT_DURABLE_JOURNAL_MAX_BYTES = 16 * 1024 * 1024;
export const DURABLE_CALL_CANCELLED = "The durable tool call was cancelled before it completed.";

export class DurableJournalLimitError extends Error {
  readonly bytes: number;
  readonly limit: number;
  constructor(bytes: number, limit: number) {
    super(`Durable tool journal exceeded ${String(limit)} bytes (${String(bytes)} bytes).`);
    this.name = "DurableJournalLimitError";
    this.bytes = bytes;
    this.limit = limit;
  }
}

export type ResumableContinuationRecord = JsonObject & {
  readonly askCount?: number;
  readonly builtinId?: string;
  readonly builtinMeta?: JsonObject;
  readonly event?: { readonly [K in keyof StepCoordinates]: StepCoordinates[K] };
  readonly excludedTools?: readonly string[];
  readonly input: JsonValue;
  readonly pending?: JsonObject;
  readonly programCall?: boolean;
  readonly reentries?: number;
  readonly round?: number;
  readonly started?: boolean;
  readonly state: JsonValue;
  readonly toolName: string;
  readonly turnId?: string;
};

export interface ResumableStepEnv {
  readonly callId: string;
  readonly catalog: StepCatalog | undefined;
  readonly definition: HarnessToolDefinition | undefined;
  readonly detached?: boolean;
  readonly onSteer: ContinuationSteerPolicy;
  readonly persist: (
    w?: ContinuationWait,
    patch?: Record<string, JsonValue | undefined>,
  ) => Promise<void>;
  readonly runtime: StepRuntime;
  readonly state: ResumableContinuationRecord;
  readonly store: SessionStore;
  readonly taskId?: string;
  readonly yieldSignal?: AbortSignal;
}

export type ResumableWaitResult =
  | { readonly event: ToolWakeEvent; readonly kind: "event" }
  | { readonly kind: "parked"; readonly stepResult: StepResult };

export const readResumableContinuationState = (
  entry: ToolContinuation,
): ResumableContinuationRecord | undefined => {
  const s = entry.state;
  return isObject(s) &&
    typeof s.toolName === "string" &&
    (s.turnId === undefined || typeof s.turnId === "string")
    ? (s as ResumableContinuationRecord)
    : undefined;
};

type BuiltinResumableFallbackResolver = (meta?: JsonObject) => ToolDefinition<any, any> | undefined;

const builtinResumableFallbacks = /*#__PURE__*/ eveGlobal(
  "eve.builtin-resumable-fallbacks",
  () => new Map<string, BuiltinResumableFallbackResolver>(),
);

export function registerBuiltinResumableFallback(
  id: string,
  resolve: BuiltinResumableFallbackResolver,
): void {
  builtinResumableFallbacks.set(id, resolve);
}

export function resolveBuiltinResumableFallback(
  id: string,
  meta?: JsonObject,
): ToolDefinition<any, any> | undefined {
  return builtinResumableFallbacks.get(id)?.(meta);
}

export function* registrations(stack: HarnessStack): IterableIterator<RegisteredToolEntry> {
  for (const layer of stack.layers) {
    if (layer.staticTools === undefined) continue;
    for (const [name, { definition }] of layer.staticTools) {
      const registration = registrationOf(definition);
      if (registration !== undefined) yield { definition, name, registration };
    }
  }
}

interface ResumableStartHooks {
  readonly createCancelContext?: () => ResumableToolContext;
  readonly onProgress?: (partial: unknown) => Promise<void> | void;
  readonly onSettled?: () => void;
  readonly runAuth?: (fn: () => unknown) => unknown;
}

const ACTIVE_START_BRIDGE = new WeakMap<object, (input: unknown) => Promise<unknown>>();
const WRAPPED_BASE_SPEC = new WeakMap<
  ResumableToolSpec<any, any, any>,
  ResumableToolSpec<any, any, any>
>();
const TOOL_START_HOOKS = new WeakMap<object, ResumableStartHooks>();

export const readActiveResumableStart = (
  ctx: unknown,
): ((input: unknown) => Promise<unknown>) | undefined =>
  typeof ctx === "object" && ctx !== null ? ACTIVE_START_BRIDGE.get(ctx) : undefined;

export const attachResumableStartHooks = (ctx: object, hooks: ResumableStartHooks): void => {
  TOOL_START_HOOKS.set(ctx, hooks);
};

export const settleResumableStart = (ctx: object): void => {
  TOOL_START_HOOKS.get(ctx)?.onSettled?.();
};

export function wrapResumableSpecStart<
  TInput = unknown,
  TState extends JsonValue = JsonValue,
  TOutput = JsonValue,
>(
  spec: ResumableToolSpec<TInput, TState, TOutput>,
  userExecute: (input: unknown, ctx: unknown) => unknown,
): ResumableToolSpec<TInput, TState, TOutput> {
  const base = (WRAPPED_BASE_SPEC.get(spec) ?? spec) as ResumableToolSpec<TInput, TState, TOutput>;
  const wrapped: ResumableToolSpec<TInput, TState, TOutput> = {
    ...base,
    start: async (input, tCtx) => {
      const hooks = TOOL_START_HOOKS.get(tCtx);
      const signal = tCtx.signal ?? (tCtx as { readonly abortSignal?: AbortSignal }).abortSignal;
      const pending: Array<{
        readonly hasPendingOutput: boolean;
        readonly sentinel: object;
        readonly transition: Exclude<ToolTransition<TState, TOutput>, { readonly done: TOutput }>;
      }> = [];
      const cancelledTransitions = new Set<
        Exclude<ToolTransition<TState, TOutput>, { readonly done: TOutput }>
      >();
      let doneError: { readonly output: TOutput } | undefined;
      let settled = false;
      let aborted = false;
      const cancelTransition = async (
        transition: Exclude<ToolTransition<TState, TOutput>, { readonly done: TOutput }>,
      ): Promise<void> => {
        if (base.onCancel === undefined || cancelledTransitions.has(transition)) return;
        cancelledTransitions.add(transition);
        const state = "detach" in transition ? transition.detach.state : transition.state;
        const cancelCtx =
          signal?.aborted && hooks?.createCancelContext !== undefined
            ? hooks.createCancelContext()
            : tCtx;
        await Promise.resolve(base.onCancel(state, cancelCtx)).catch(() => {});
      };
      const cancelPending = async (entries: readonly (typeof pending)[number][]): Promise<void> => {
        for (const { transition } of entries) await cancelTransition(transition);
      };
      const onAbort = () => {
        aborted = true;
        settled = true;
        hooks?.onSettled?.();
        void cancelPending([...pending]);
      };
      if (signal?.aborted) {
        onAbort();
      } else {
        signal?.addEventListener("abort", onAbort, { once: true });
      }
      ACTIVE_START_BRIDGE.set(tCtx, async (innerInput) => {
        if (settled) {
          throw new Error("Cannot start a resumable tool after its wrapper has settled.");
        }
        const tr = await base.start(innerInput as TInput, tCtx);
        if ("done" in tr) {
          if (!settled) doneError = tr.isError === true ? { output: tr.done } : undefined;
          return tr.done;
        }
        const hasPendingOutput =
          tr.pendingOutput !== undefined &&
          typeof tr.pendingOutput === "object" &&
          tr.pendingOutput !== null;
        const sentinel = hasPendingOutput ? (tr.pendingOutput as object) : {};
        if (settled) {
          await cancelTransition(tr);
          return sentinel;
        }
        pending.push({ hasPendingOutput, sentinel, transition: tr });
        return sentinel;
      });
      try {
        const runUser = async () => {
          const raw = userExecute(input, tCtx);
          const resolved =
            typeof (raw as AsyncIterable<unknown> | null)?.[Symbol.asyncIterator] === "function"
              ? raw
              : await raw;
          if (
            typeof (resolved as AsyncIterable<unknown> | null)?.[Symbol.asyncIterator] ===
            "function"
          ) {
            let last: unknown;
            for await (const chunk of resolved as AsyncIterable<unknown>) {
              last = chunk;
              await hooks?.onProgress?.(chunk);
            }
            return last;
          }
          return resolved;
        };
        const result = await (hooks?.runAuth !== undefined ? hooks.runAuth(runUser) : runUser());
        settled = true;
        const adopted = aborted ? undefined : pending.find((entry) => entry.sentinel === result);
        const discarded = pending.filter((entry) => entry !== adopted);
        await cancelPending(discarded);
        if (adopted !== undefined) return adopted.transition;
        let finalOutput = result as TOutput;
        if (base.onDiscardPending !== undefined) {
          for (const entry of discarded) {
            if (entry.hasPendingOutput) {
              finalOutput = base.onDiscardPending(
                finalOutput,
                entry.sentinel as TOutput,
                entry.transition,
              );
            }
          }
        }
        if (doneError !== undefined && finalOutput === doneError.output) {
          return { done: doneError.output, isError: true };
        }
        return { done: finalOutput };
      } catch (error) {
        settled = true;
        await cancelPending(pending);
        throw error;
      } finally {
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        hooks?.onSettled?.();
        ACTIVE_START_BRIDGE.delete(tCtx);
      }
    },
  };
  WRAPPED_BASE_SPEC.set(wrapped, base);
  return wrapped;
}
