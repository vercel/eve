import type { ToolResultPart } from "ai";

import { stepCatalog, type HarnessStack } from "#definitions/harness/stack.js";
import {
  findContinuation,
  replaceContinuation,
  settleContinuationCall,
  type ContinuationDriver,
} from "#execution/core/continuation-driver.js";
import {
  registrationOf,
  registrations,
  withRegistration,
  type DurableCancelProjection,
  type DurableCancelView,
  type DurableRegistration,
} from "#execution/core/tool-registration.js";
import { HitlHandlersRequiredError, resolveHitlHandlers } from "#execution/core/hitl-handlers.js";
import {
  parkSession,
  stepSourceOf,
  type SessionStore,
  type StepRuntime,
} from "#execution/core/step-session.js";
import {
  projectAndFinalizeToolOutput,
  toolOutputScope,
} from "#execution/tool-port/project-tool-output.js";
import { toolCallModelOutput } from "#execution/tool-port/tool-call-io.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import type { StepCoordinates } from "#harness/session-machine/view.js";
import type { StepResult } from "#harness/types.js";
import {
  answerOf,
  asksAbout,
  inspectHooked,
  openAsks,
  settleAsks,
  standingAnswer,
  withdrawAsks,
  type AskAnswer,
} from "#hosts/fenced/asks.js";
import type {
  ContinuationSteerPolicy,
  ContinuationWait,
  ToolContinuation,
} from "#kernel/continuation.js";
import { SUPERSEDED_BY_MESSAGE } from "#protocol/session-projection/reader.js";
import { TOOL_BRAND } from "#shared/dynamic-sentinel.js";
import { toErrorMessage } from "#shared/errors.js";
import { isObject } from "#shared/guards.js";
import { definedFields } from "#shared/objects.js";
import {
  EMPTY_TOOL_DIRECTORY,
  type ToolDirectory,
  type ToolVisibility,
} from "#shared/harness-definition.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import type { ToolDefinition } from "#tools/definition.js";
import type { ToolSchemaSource } from "#tools/schema.js";

const errorText = (value: string): ToolResultPart["output"] => ({ type: "error-text", value });
const continueResult = (store: SessionStore): StepResult => ({
  outcome: { kind: "continue" },
  session: store.session(),
});
const textEncoder = /*#__PURE__*/ new TextEncoder();
const NEVER_ABORTED_SIGNAL = /*#__PURE__*/ (() => new AbortController().signal)();
const never = (): Promise<never> => new Promise<never>(() => {});

export const BUILTIN_DURABLE_CONTINUATION_KIND = "builtin-durable";
export const DURABLE_CALL_CANCELLED = "The durable tool call was cancelled before it finished.";
export const DEFAULT_DURABLE_JOURNAL_MAX_BYTES = 16 * 1024 * 1024;

export class DurableJournalLimitError extends Error {
  readonly code = "DURABLE_JOURNAL_LIMIT_EXCEEDED";
  readonly actualBytes: number;
  readonly limitBytes: number;
  constructor(actualBytes: number, limitBytes: number) {
    super(`Durable journal exceeded ${limitBytes} bytes (${actualBytes}).`);
    this.name = "DurableJournalLimitError";
    this.actualBytes = actualBytes;
    this.limitBytes = limitBytes;
  }
}

function assertJournalWithinBudget(state: unknown, limitBytes: number): void {
  const serialized = JSON.stringify(state);
  if (serialized.length * 3 <= limitBytes) return;
  const bytes = textEncoder.encode(serialized).byteLength;
  if (bytes > limitBytes) throw new DurableJournalLimitError(bytes, limitBytes);
}

export interface BuiltinDurableQuestion {
  readonly prompt: string;
  readonly options?: readonly {
    readonly id: string;
    readonly label: string;
    readonly description?: string;
  }[];
  readonly allowFreeform?: boolean;
}

export type DurableToolQuestion = BuiltinDurableQuestion;
export type DurableToolAskOutcome = AskAnswer & { readonly unavailable?: true };

export interface DurableToolRequest {
  readonly id: string;
  readonly kind: "call";
  readonly name: string;
  readonly input: JsonValue;
  readonly outputSchema?: JsonObject;
}

export type DurableToolOutcome =
  | { readonly ok: true; readonly value: JsonValue }
  | {
      readonly ok: false;
      readonly code: string;
      readonly message: string;
      readonly outcome?: "rejected" | "interrupted" | "abandoned" | "failed";
    };

export class DurableBatchTimeoutError extends Error {
  readonly code = "DURABLE_BATCH_TIMEOUT";
  readonly timeoutMs: number;
  constructor(timeoutMs: number) {
    super(`Program timed out after ${String(timeoutMs)} ms.`);
    this.name = "DurableBatchTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

export interface DurableToolCallBatchOptions {
  readonly maxConcurrency?: number;
  readonly maxSubagents?: number;
  readonly timeoutMs?: number;
}

export interface DurableCursor {
  read<T extends JsonValue = JsonValue>(): T | undefined;
  save(
    value: JsonValue,
    options?: { readonly compactBatchesBefore?: readonly string[] },
  ): Promise<void>;
}

export interface CoreDurableToolContext {
  readonly callId: string;
  readonly signal: AbortSignal;
  readonly steeringSignal?: AbortSignal;
  readonly toolDirectory: ToolDirectory;
  step<T extends JsonValue>(id: string, fn: () => Promise<T> | T): Promise<T>;
  sleep(ms: number): Promise<void>;
  ask(question: DurableToolQuestion): Promise<DurableToolAskOutcome>;
  now(): number;
}

export type BuiltinDurableContext = CoreDurableToolContext;

export interface DurableToolBatchContext {
  readonly toolDirectory: ToolDirectory;
  readonly cursor: DurableCursor;
  callTools(
    batchId: string,
    requests: readonly DurableToolRequest[],
    options?: DurableToolCallBatchOptions,
  ): Promise<readonly DurableToolOutcome[]>;
  callTool(
    id: string,
    name: string,
    input: JsonValue,
    options?: DurableToolCallBatchOptions & { readonly outputSchema?: JsonObject },
  ): Promise<DurableToolOutcome>;
  fail(output: JsonValue, message?: string): never;
}

export interface DurableToolContext extends CoreDurableToolContext, DurableToolBatchContext {}

export type CoreDurableToolBody<Input = unknown> = (
  input: Input,
  ctx: CoreDurableToolContext,
) => Promise<JsonValue>;

export type BuiltinDurableBody<Input = unknown> = CoreDurableToolBody<Input>;

export type DurableToolBody<Input = unknown> = (
  input: Input,
  ctx: DurableToolContext,
) => Promise<JsonValue>;

export interface DurableToolConfig<Input = unknown> {
  readonly approval?: ToolDefinition<Input, JsonValue>["approval"];
  readonly description: string;
  readonly inputSchema: ToolSchemaSource;
  readonly onCancel?: (view: DurableCancelView) => DurableCancelProjection;
  readonly onSteer?: ContinuationSteerPolicy;
  readonly outputSchema?: ToolSchemaSource;
  readonly run: DurableToolBody<Input>;
  readonly toModelOutput?: ToolDefinition<Input, JsonValue>["toModelOutput"];
  readonly visibility?: ToolVisibility;
}

export interface DurableBatchEnv {
  readonly activeBatches: () => number;
  readonly activeSteps: () => number;
  readonly body: DurableToolBody<any>;
  readonly callId: string;
  readonly definition: HarnessToolDefinition | undefined;
  readonly enterBatch: () => void;
  readonly extra: Record<string, JsonValue>;
  readonly leaveBatch: () => void;
  readonly never: () => Promise<never>;
  readonly onSteer: ContinuationSteerPolicy;
  readonly persist: (waiting?: ContinuationWait) => Promise<void>;
  readonly runtime: StepRuntime;
  readonly setParkStep: (step: () => Promise<StepResult>) => void;
  readonly state: DurableContinuationRecord;
  readonly stopped: () => boolean;
  readonly store: SessionStore;
  readonly suspend: () => void;
}

export interface DurableBatchPlugin {
  readonly cancelDescendants?: (
    runtime: StepRuntime,
    store: SessionStore,
    callId: string,
  ) => Promise<void>;
  readonly createCallTools: (
    env: DurableBatchEnv,
  ) => Omit<DurableToolBatchContext, "toolDirectory">;
  readonly errorOutput?: (error: unknown) => JsonValue | undefined;
  readonly formatCancel?: (input: {
    readonly body: DurableToolBody<any> | undefined;
    readonly callId: string;
    readonly definition: HarnessToolDefinition | undefined;
    readonly runtime: StepRuntime;
    readonly state: DurableContinuationRecord;
    readonly store: SessionStore;
  }) => Promise<DurableCancelProjection | undefined>;
  readonly inspect?: ContinuationDriver["inspect"];
  readonly recoverInterrupted?: ContinuationDriver["recoverInterrupted"];
  readonly resumeBatch?: ContinuationDriver["resumeBatch"];
}

type JsonRecordOf<T> = { readonly [K in keyof T]: T[K] };

export type DurableContinuationRecord = {
  readonly answers: Readonly<Record<string, JsonRecordOf<AskAnswer>>>;
  readonly completedSteps: Readonly<Record<string, JsonValue>>;
  readonly event?: JsonRecordOf<StepCoordinates>;
  readonly excludedTools?: readonly string[];
  readonly input: JsonValue;
  readonly sleepWakeAtByIndex: Readonly<Record<string, number>>;
  readonly toolName: string;
  readonly turnId?: string;
  readonly [key: string]: JsonValue | undefined;
};

export function readDurableContinuationState(
  entry: ToolContinuation,
): DurableContinuationRecord | undefined {
  const s = entry.state;
  return isObject(s) &&
    typeof s.toolName === "string" &&
    (s.turnId === undefined || typeof s.turnId === "string") &&
    isObject(s.completedSteps) &&
    isObject(s.sleepWakeAtByIndex)
    ? {
        ...(s as DurableContinuationRecord),
        answers: (isObject(s.answers) ? s.answers : {}) as Readonly<Record<string, AskAnswer>>,
        input: (s.input ?? null) as JsonValue,
      }
    : undefined;
}

export function createBuiltinDurableDriver(
  bodies: Readonly<Record<string, DurableToolBody<any>>>,
  options: {
    readonly batching: DurableBatchPlugin;
    readonly definitions?: Readonly<Record<string, HarnessToolDefinition>>;
    readonly maxJournalBytes?: number;
    readonly now?: () => number;
  },
): ContinuationDriver;
export function createBuiltinDurableDriver(
  bodies: Readonly<Record<string, CoreDurableToolBody<any>>>,
  options?: {
    readonly batching?: undefined;
    readonly definitions?: Readonly<Record<string, HarnessToolDefinition>>;
    readonly maxJournalBytes?: number;
    readonly now?: () => number;
  },
): ContinuationDriver;
export function createBuiltinDurableDriver(
  bodies: Readonly<Record<string, CoreDurableToolBody<any> | DurableToolBody<any>>>,
  options: {
    readonly batching?: DurableBatchPlugin;
    readonly definitions?: Readonly<Record<string, HarnessToolDefinition>>;
    readonly maxJournalBytes?: number;
    readonly now?: () => number;
  } = {},
): ContinuationDriver {
  const now = options.now ?? (() => Date.now());
  const registeredDefinitions = options.definitions;
  const batching = options.batching;
  const maxJournalBytes = options.maxJournalBytes ?? DEFAULT_DURABLE_JOURNAL_MAX_BYTES;

  const resolveCatalog = (runtime: StepRuntime, store: SessionStore) =>
    runtime.ctx !== undefined && typeof store.session === "function"
      ? stepCatalog(stepSourceOf(runtime, store))
      : undefined;

  async function resolveDefinition(
    runtime: StepRuntime,
    store: SessionStore,
    toolName: string | undefined,
    input: unknown,
    catalog?: import("#shared/step-catalog.js").StepCatalog,
  ): Promise<HarnessToolDefinition | undefined> {
    if (toolName === undefined) return undefined;
    if (registeredDefinitions !== undefined && Object.hasOwn(registeredDefinitions, toolName)) {
      return registeredDefinitions[toolName];
    }
    const resolved = catalog ?? (await resolveCatalog(runtime, store));
    return resolved?.resolve({ input, toolName })?.definition;
  }

  const bodyOf = (name: string | undefined, def: HarnessToolDefinition | undefined) => {
    if (name !== undefined && Object.hasOwn(bodies, name)) return bodies[name];
    const reg = def === undefined ? undefined : registrationOf(def);
    return reg?.kind === "durable" && reg.mode !== "external" ? reg.run : undefined;
  };

  const settleValue = async (
    runtime: StepRuntime,
    store: SessionStore,
    callId: string,
    toolName: string | undefined,
    def: HarnessToolDefinition | undefined,
    output: JsonValue,
    isError: boolean,
  ) => {
    const p = def
      ? await toolCallModelOutput(runtime.ctx, def, output, callId)
      : { type: "json" as const, value: output };
    const settledOutput = isError
      ? p.type === "text"
        ? errorText(p.value)
        : ({ type: "error-json", value: output } as const)
      : toolName === undefined ||
          runtime.config?.harness === undefined ||
          runtime.hostPorts === undefined
        ? p
        : await projectAndFinalizeToolOutput(toolOutputScope(runtime, store), {
            authoredProjection: def?.toModelOutput !== undefined,
            callId,
            definition: def,
            output: p,
            toolName,
          });
    await settleContinuationCall(
      runtime,
      store,
      callId,
      toolName,
      settledOutput,
      undefined,
      toolName === undefined
        ? undefined
        : definedFields({
            callId,
            isError: isError ? (true as const) : undefined,
            kind: "tool-result" as const,
            output,
            toolName,
          }),
    );
  };

  const driver: ContinuationDriver & Record<symbol, unknown> = definedFields({
    async cancel(runtime, store, callId) {
      await batching?.cancelDescendants?.(runtime, store, callId);
      const current = findContinuation(store, callId, BUILTIN_DURABLE_CONTINUATION_KIND);
      const state = current && readDurableContinuationState(current);
      const work = store.view().turn.batches.find((b) => callId in b.work)?.work[callId];
      const toolName = state?.toolName ?? work?.call.toolName;
      const input = state?.input ?? (work?.call.input as JsonValue | undefined) ?? null;
      const definition = await resolveDefinition(runtime, store, toolName, input);
      const reg = definition === undefined ? undefined : registrationOf(definition);
      const interruptible =
        current?.onSteer === "cancel" || (reg?.kind === "durable" && reg.onSteer === "cancel");
      await withdrawAsks(
        store,
        asksAbout(store, callId),
        interruptible ? SUPERSEDED_BY_MESSAGE : DURABLE_CALL_CANCELLED,
      );
      const custom = state
        ? await batching?.formatCancel?.({
            body: bodyOf(toolName, definition),
            callId,
            definition,
            runtime,
            state,
            store,
          })
        : undefined;
      if (custom !== undefined) {
        await settleValue(
          runtime,
          store,
          callId,
          toolName,
          definition,
          custom.output,
          custom.isError === true,
        );
        return;
      }
      if (!interruptible) {
        return await settleContinuationCall(
          runtime,
          store,
          callId,
          toolName,
          errorText(DURABLE_CALL_CANCELLED),
        );
      }
      await settleValue(runtime, store, callId, toolName, definition, { interrupted: true }, false);
    },
    inspect:
      batching?.inspect ??
      ((_runtime, store) => inspectHooked(store, BUILTIN_DURABLE_CONTINUATION_KIND)),
    kind: BUILTIN_DURABLE_CONTINUATION_KIND,
    recoverInterrupted: batching?.recoverInterrupted,
    resumeBatch: batching?.resumeBatch,
    async resume(runtime: StepRuntime, store: SessionStore, callId: string): Promise<StepResult> {
      const current = findContinuation(store, callId, BUILTIN_DURABLE_CONTINUATION_KIND);
      const state = current && readDurableContinuationState(current);
      if (!current || !state) return continueResult(store);

      const withdraw = () => withdrawAsks(store, asksAbout(store, callId), "asker-ended");
      const finish = async (output: ToolResultPart["output"]): Promise<StepResult> => {
        await withdraw();
        await settleContinuationCall(runtime, store, callId, state.toolName, output);
        return continueResult(store);
      };
      const finishError = (error: unknown) => finish(errorText(toErrorMessage(error)));

      const baseCatalog = await resolveCatalog(runtime, store);
      const activeCatalog = state.excludedTools?.length
        ? baseCatalog?.narrow(new Set(state.excludedTools))
        : baseCatalog;
      const definition = await resolveDefinition(
        runtime,
        store,
        state.toolName,
        state.input,
        baseCatalog,
      );
      const body = bodyOf(state.toolName, definition);
      if (body === undefined)
        return await finish(errorText(`Unknown durable tool "${state.toolName}".`));

      const persisted = new Map(Object.entries(state.completedSteps));
      const completedSteps = new Map(persisted);
      const sleepWakeAtByIndex: Record<string, number> = { ...state.sleepWakeAtByIndex };
      const answers: Record<string, AskAnswer> = { ...state.answers };
      const extraState: Record<string, JsonValue> = { ...(state as Record<string, JsonValue>) };
      const asking: string[] = [];
      let parkStep: (() => Promise<StepResult>) | undefined;
      let sleepCounter = 0;
      let askCounter = 0;
      let saving = Promise.resolve();
      let activeBatches = 0;
      let batchesDrained: (() => void) | undefined;
      let activeSteps = 0;
      const running: Promise<unknown>[] = [];
      const inFlight = new Map<string, Promise<JsonValue>>();
      let wakeAt = Number.POSITIVE_INFINITY;
      let closed = false;
      let sleeping = false;
      const { promise: suspended, resolve: suspend } = Promise.withResolvers<void>();
      const { promise: faulted, reject: fault } = Promise.withResolvers<never>();
      faulted.catch(() => undefined);
      const signal = runtime.config.abortSignal;
      const aborted = new Promise<never>((_, reject) => {
        if (signal?.aborted) reject(signal.reason);
        else signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
      aborted.catch(() => undefined);
      const ended = () => closed || signal?.aborted === true;
      const { waiting: _stale, ...unparked } = current;

      const persist = (waiting?: ContinuationWait): Promise<void> => {
        const next = saving.then(async () => {
          if (ended()) return;
          const nextState: JsonObject = {
            ...extraState,
            answers: { ...answers },
            completedSteps: Object.fromEntries(persisted),
            input: state.input,
            sleepWakeAtByIndex: { ...sleepWakeAtByIndex },
            toolName: state.toolName,
            ...(state.turnId !== undefined && { turnId: state.turnId }),
          };
          assertJournalWithinBudget(nextState, maxJournalBytes);
          await replaceContinuation(
            store,
            definedFields({ ...unparked, state: nextState, waiting }),
          );
          if (waiting === undefined && !ended()) await runtime.config.checkpoint?.(store.session());
        });
        saving = next.catch(() => undefined);
        return next;
      };

      const batchApi = batching?.createCallTools({
        activeBatches: () => activeBatches,
        activeSteps: () => activeSteps,
        body,
        callId,
        definition,
        enterBatch: () => {
          activeBatches += 1;
        },
        extra: extraState,
        leaveBatch: () => {
          activeBatches -= 1;
          if (activeBatches === 0) {
            batchesDrained?.();
            batchesDrained = undefined;
          }
        },
        never,
        onSteer: current.onSteer ?? "keep",
        persist,
        runtime,
        setParkStep: (step) => {
          parkStep = step;
        },
        state,
        stopped: () =>
          ended() ||
          sleeping ||
          asking.length > 0 ||
          wakeAt < Number.POSITIVE_INFINITY ||
          parkStep !== undefined,
        store,
        suspend,
      });

      const overlapError = (op: string) =>
        new Error(
          `ctx.${op}() cannot be called while a ${activeSteps > 0 ? "ctx.step()" : "ctx.callTools() batch"} is in flight.`,
        );
      const guardOverlap = (op: string) => {
        if (activeSteps > 0 || activeBatches > 0) throw overlapError(op);
      };

      const coreCtx: CoreDurableToolContext = {
        async ask(question) {
          guardOverlap("ask");
          if (ended() || sleeping) return await never();
          const index = String(askCounter++);
          const recorded = answers[index];
          if (recorded !== undefined) return recorded;
          const interactionId = `${state.turnId === undefined ? "" : `${state.turnId}:`}${callId}:ask:${index}`;
          const answer = standingAnswer(store, interactionId);
          if (answer !== undefined) {
            answers[index] = answerOf(answer);
            await settleAsks(store, [answer]);
            await persist();
            return answers[index];
          }
          const row = store.view().projection.view.interactions[interactionId];
          if (row === undefined) {
            if (runtime.config.capabilities?.requestInput === false) return { unavailable: true };
            if (resolveHitlHandlers(runtime.config) === undefined) {
              throw new HitlHandlersRequiredError("interactive questions");
            }
            const { allowFreeform, options, prompt } = question;
            await openAsks(store, [
              {
                interactionId,
                request: {
                  allowFreeform: allowFreeform ?? options === undefined,
                  kind: "question",
                  prompt,
                  ...(options !== undefined && { display: "select", options }),
                },
                subject: { callId },
              },
            ]);
          } else if (row.status !== "open") {
            throw new Error(
              `The question "${question.prompt}" was withdrawn before it was answered.`,
            );
          }
          asking.push(interactionId);
          suspend();
          return await never();
        },
        callId,
        now,
        signal: signal ?? NEVER_ABORTED_SIGNAL,
        ...(runtime.config.steeringSignal !== undefined && {
          steeringSignal: runtime.config.steeringSignal,
        }),
        toolDirectory: activeCatalog?.directory ?? EMPTY_TOOL_DIRECTORY,
        async sleep(ms: number) {
          guardOverlap("sleep");
          if (!Number.isFinite(ms)) {
            throw new TypeError(`ctx.sleep() takes a finite number of milliseconds, not ${ms}.`);
          }
          const at = (sleepWakeAtByIndex[String(sleepCounter++)] ??= now() + Math.max(0, ms));
          if (now() < at) {
            wakeAt = Math.min(wakeAt, at);
            suspend();
            await never();
          }
        },
        step<T extends JsonValue>(id: string, fn: () => Promise<T> | T): Promise<T> {
          if (activeBatches > 0) return Promise.reject(overlapError("step"));
          if (ended() || sleeping) return never();
          const pending = inFlight.get(id);
          if (pending !== undefined) return pending as Promise<T>;
          if (completedSteps.has(id)) return Promise.resolve(completedSteps.get(id) as T);
          const run = (async () => {
            activeSteps += 1;
            let value: T;
            try {
              value = await fn();
            } finally {
              activeSteps -= 1;
            }
            if (ended()) return never();
            persisted.set(id, value);
            try {
              await persist();
            } catch (error: unknown) {
              persisted.delete(id);
              if (error instanceof DurableJournalLimitError) throw error;
              closed = true;
              fault(error);
              return never();
            }
            if (ended()) return never();
            completedSteps.set(id, value);
            return value;
          })();
          inFlight.set(id, run);
          const drop = () => inFlight.delete(id);
          void run.then(drop, drop);
          running.push(run);
          return run;
        },
      };

      const bodyPromise = (
        batchApi !== undefined
          ? (body as DurableToolBody<any>)(state.input, { ...coreCtx, ...batchApi })
          : (body as CoreDurableToolBody<any>)(state.input, coreCtx)
      ).then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );

      try {
        const outcome = await Promise.race([bodyPromise, suspended, faulted, aborted]);
        if (outcome === undefined) {
          sleeping = true;
          await Promise.race([Promise.allSettled(running), faulted, aborted]);
          try {
            if (parkStep !== undefined) return await parkStep();
            await persist(
              asking.length > 0 ? { hookTokens: asking as [string, ...string[]] } : { wakeAt },
            );
            return parkSession(runtime, store, asking.length > 0 ? undefined : wakeAt);
          } catch (error: unknown) {
            if (error instanceof DurableJournalLimitError) return await finishError(error);
            throw error;
          }
        }
        closed = true;
        const ok = "value" in outcome;
        const errOutput = ok ? undefined : batching?.errorOutput?.(outcome.error);
        if (ok || errOutput !== undefined) {
          try {
            await withdraw();
            await settleValue(
              runtime,
              store,
              callId,
              state.toolName,
              definition,
              ok ? outcome.value : errOutput!,
              !ok,
            );
            return continueResult(store);
          } catch (error) {
            return await finishError(error);
          }
        }
        if (!ok && outcome.error instanceof HitlHandlersRequiredError) throw outcome.error;
        return await finishError(outcome.error);
      } finally {
        closed = true;
        if (signal?.aborted === true && activeBatches > 0) {
          const drained = Promise.withResolvers<void>();
          batchesDrained = drained.resolve;
          const timer = setTimeout(drained.resolve, 5_000);
          try {
            await drained.promise;
          } finally {
            batchesDrained = undefined;
            clearTimeout(timer);
          }
        }
      }
    },
    start(input) {
      const def = input.definition;
      const reg = def === undefined ? undefined : registrationOf(def);
      if (reg?.kind !== "durable") return undefined;
      const attachedBody = reg.mode === "external" ? undefined : reg.run;
      if (Object.hasOwn(bodies, input.toolName)) {
        if (attachedBody !== undefined && attachedBody !== bodies[input.toolName]) return undefined;
      } else if (attachedBody === undefined) {
        return undefined;
      }
      const mergedExcluded = [
        ...(input.excludedTools ?? []),
        ...(def?.workflowProgram?.exclude ?? []),
      ];
      const excludedTools = mergedExcluded.length > 0 ? [...new Set(mergedExcluded)] : undefined;
      return {
        callId: input.callId,
        kind: BUILTIN_DURABLE_CONTINUATION_KIND,
        onSteer: reg.onSteer,
        state: {
          answers: {},
          completedSteps: {},
          event: { ...input.event },
          ...(excludedTools !== undefined && { excludedTools }),
          input: (input.input ?? null) as JsonValue,
          sleepWakeAtByIndex: {},
          toolName: input.toolName,
          turnId: input.event.turnId,
        },
        version: 1,
      };
    },
  });
  return driver;
}

export function withStackDurableContinuation(
  continuations: readonly ContinuationDriver[] | undefined,
  harness: HarnessStack,
  now?: () => number,
): readonly ContinuationDriver[] | undefined {
  if (continuations?.some((driver) => driver.kind === BUILTIN_DURABLE_CONTINUATION_KIND) === true) {
    return continuations;
  }
  const bodies: Record<string, CoreDurableToolBody<any>> = {};
  const definitions: Record<string, HarnessToolDefinition> = {};
  for (const { definition, name, registration } of registrations(harness)) {
    if (registration.kind !== "durable" || registration.mode !== "lean") continue;
    if (!Object.hasOwn(bodies, name)) {
      bodies[name] = registration.run;
      definitions[name] = definition;
    } else if (bodies[name] !== registration.run) {
      throw new Error(`Duplicate durable tool "${name}" provided in harness stack.`);
    }
  }
  if (Object.keys(bodies).length === 0) return continuations;
  return [...(continuations ?? []), createBuiltinDurableDriver(bodies, { definitions, now })];
}

export function defineBuiltinDurableTool<Input = unknown>(config: {
  readonly approval?: ToolDefinition<Input, JsonValue>["approval"];
  readonly description: string;
  readonly inputSchema: ToolSchemaSource;
  readonly onSteer?: ContinuationSteerPolicy;
  readonly outputSchema?: ToolSchemaSource;
  readonly run?: CoreDurableToolBody<Input>;
  readonly toModelOutput?: ToolDefinition<Input, JsonValue>["toModelOutput"];
}): ToolDefinition<Input, JsonValue> {
  const { onSteer, run, ...rest } = config;
  const registration: DurableRegistration =
    run === undefined
      ? { kind: "durable", mode: "external", onSteer: onSteer ?? "keep" }
      : {
          build: withStackDurableContinuation,
          kind: "durable",
          mode: "lean",
          onSteer: onSteer ?? "keep",
          run,
        };
  const tool: object = {
    ...rest,
    [TOOL_BRAND]: true,
    ...withRegistration(registration),
  };
  return tool as ToolDefinition<Input, JsonValue>;
}
