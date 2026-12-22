import { enforceDurableContinuationStepLimit } from "#execution/core/max-steps-harness.js";

import { stepCatalog, type HarnessStack } from "#definitions/harness/stack.js";
import { agentSettings } from "#execution/core/effective-agent-config.js";
import {
  findContinuation,
  replaceContinuation,
  settleContinuationCall,
  type ContinuationDriver,
} from "#execution/core/continuation-driver.js";
import { HitlHandlersRequiredError, resolveHitlHandlers } from "#execution/core/hitl-handlers.js";
import {
  parkSession,
  stepSourceOf,
  type SessionStore,
  type StepRuntime,
} from "#execution/core/step-session.js";
import {
  registrationOf,
  registrations,
  withRegistration,
  type DurableCancelProjection,
  type DurableCancelView,
  type DurableRegistration,
  type DurableToolAdmission,
} from "#execution/core/tool-registration.js";
import type { WorkflowProgramOptions } from "#execution/core/workflow-entry-point.js";
import {
  projectToolSettlement,
  toolOutputScope,
} from "#execution/tool-port/project-tool-output.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import type { StepCoordinates } from "#harness/session-machine/view.js";
import { throwIfSessionStreamDead } from "#harness/session-stream-write-error.js";
import type { StepResult } from "#harness/types.js";
import {
  answerOf,
  asksAbout,
  expireAsks,
  inspectHooked,
  openAsks,
  settleAsks,
  standingAnswer,
  withdrawAsks,
  type AskAnswer,
} from "#hosts/fenced/asks.js";
import { interactionExpiresAt, isInteractionExpired } from "#harness/hitl/index.js";
import type {
  ContinuationSteerPolicy,
  ContinuationWait,
  ToolContinuation,
} from "#kernel/continuation.js";
import { SUPERSEDED_BY_MESSAGE } from "#protocol/session-projection/reader.js";
import { TOOL_BRAND } from "#shared/dynamic-sentinel.js";
import { toErrorMessage } from "#shared/errors.js";
import { isObject } from "#shared/guards.js";
import {
  EMPTY_TOOL_DIRECTORY,
  type ToolDirectory,
  type ToolVisibility,
} from "#shared/harness-definition.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import { definedFields } from "#shared/objects.js";
import type { StepCatalog } from "#shared/step-catalog.js";
import type { ToolDefinition } from "#tools/definition.js";
import type { ToolSchemaSource } from "#tools/schema.js";

const textEncoder = /*#__PURE__*/ new TextEncoder();
const NEVER_ABORTED_SIGNAL = /*#__PURE__*/ (() => new AbortController().signal)();
const parkForever = (): Promise<never> => new Promise<never>(() => {});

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

export interface BuiltinDurableQuestion {
  readonly allowFreeform?: boolean;
  readonly options?: readonly {
    readonly description?: string;
    readonly id: string;
    readonly label: string;
  }[];
  readonly prompt: string;
}

export type DurableToolQuestion = BuiltinDurableQuestion;
export type DurableToolAskOutcome = AskAnswer & { readonly unavailable?: true };
export type DurableToolPolicy = "excluded" | "gated" | "open";

export interface DurableToolRequest {
  readonly id: string;
  readonly input: JsonValue;
  readonly kind: "call";
  readonly name: string;
  readonly outputSchema?: JsonObject;
}

export type DurableToolOutcome =
  | { readonly ok: true; readonly value: JsonValue }
  | {
      readonly code: string;
      readonly message: string;
      readonly ok: false;
      readonly outcome?: "abandoned" | "failed" | "interrupted" | "rejected";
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
  ask(question: DurableToolQuestion): Promise<DurableToolAskOutcome>;
  now(): number;
  sleep(ms: number): Promise<void>;
  step<T extends JsonValue>(id: string, fn: () => Promise<T> | T): Promise<T>;
}

export type BuiltinDurableContext = CoreDurableToolContext;

export interface DurableToolBatchContext {
  readonly cursor: DurableCursor;
  readonly toolDirectory: ToolDirectory;
  callTool(
    id: string,
    name: string,
    input: JsonValue,
    options?: DurableToolCallBatchOptions & { readonly outputSchema?: JsonObject },
  ): Promise<DurableToolOutcome>;
  callTools(
    batchId: string,
    requests: readonly DurableToolRequest[],
    options?: DurableToolCallBatchOptions,
  ): Promise<readonly DurableToolOutcome[]>;
  fail(output: JsonValue, message?: string): never;
  runOpenTool?(name: string, input: unknown): Promise<{ readonly value: JsonValue } | undefined>;
  toolPolicy(name: string): DurableToolPolicy;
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
  readonly admission?: DurableToolAdmission;
  readonly approval?: ToolDefinition<Input, JsonValue>["approval"];
  readonly description: string;
  readonly inputSchema: ToolSchemaSource;
  readonly onCancel?: (view: DurableCancelView) => DurableCancelProjection;
  readonly onSteer?: ContinuationSteerPolicy;
  readonly outputSchema?: ToolSchemaSource;
  readonly program?: WorkflowProgramOptions & { readonly tools: true };
  readonly run: DurableToolBody<Input>;
  readonly toModelOutput?: ToolDefinition<Input, JsonValue>["toModelOutput"];
  readonly visibility?: ToolVisibility;
}

export interface DurableBatchEnv {
  readonly callId: string;
  readonly catalog: StepCatalog | undefined;
  readonly definition: HarnessToolDefinition | undefined;
  readonly enterBatch: () => "batch" | "step" | (() => void);
  readonly extra: Record<string, JsonValue>;
  readonly onSteer: ContinuationSteerPolicy;
  readonly park: (step: () => Promise<StepResult>) => Promise<never>;
  readonly persist: (waiting?: ContinuationWait) => Promise<void>;
  readonly runtime: StepRuntime;
  readonly state: DurableContinuationRecord;
  readonly stop: () => Promise<never>;
  readonly stopped: () => boolean;
  readonly store: SessionStore;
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

export const readDurableContinuationState = (
  entry: ToolContinuation,
): DurableContinuationRecord | undefined => {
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
};

function collectDurableRegistrations<T extends CoreDurableToolBody<any> | DurableToolBody<any>>(
  harness: HarnessStack,
  include: (reg: DurableRegistration) => boolean,
): {
  readonly bodies: Record<string, T>;
  readonly definitions: Record<string, HarnessToolDefinition>;
} {
  const bodies: Record<string, T> = {};
  const definitions: Record<string, HarnessToolDefinition> = {};
  for (const { definition, name, registration } of registrations(harness)) {
    if (
      registration.kind !== "durable" ||
      registration.mode === "external" ||
      !include(registration)
    )
      continue;
    if (!Object.hasOwn(bodies, name)) {
      bodies[name] = registration.run as T;
      definitions[name] = definition;
    } else if (bodies[name] !== registration.run) {
      throw new Error(`Duplicate durable tool "${name}" provided in harness stack.`);
    }
  }
  return { bodies, definitions };
}

interface BuiltinDurableDriverOptions {
  readonly batching?: DurableBatchPlugin;
  readonly definitions?: Readonly<Record<string, HarnessToolDefinition>>;
  readonly maxJournalBytes?: number;
  readonly now?: () => number;
}

export function createBuiltinDurableDriver(
  bodies: Readonly<Record<string, DurableToolBody<any>>>,
  options: BuiltinDurableDriverOptions & { readonly batching: DurableBatchPlugin },
): ContinuationDriver;
export function createBuiltinDurableDriver(
  bodies: Readonly<Record<string, CoreDurableToolBody<any>>>,
  options?: BuiltinDurableDriverOptions,
): ContinuationDriver;
export function createBuiltinDurableDriver(
  bodies: Readonly<Record<string, CoreDurableToolBody<any> | DurableToolBody<any>>>,
  options: BuiltinDurableDriverOptions = {},
): ContinuationDriver {
  const now = options.now ?? (() => Date.now());
  const { batching, definitions: registeredDefinitions } = options;
  const maxJournalBytes = options.maxJournalBytes ?? DEFAULT_DURABLE_JOURNAL_MAX_BYTES;
  const resolveCatalog = (runtime: StepRuntime, store: SessionStore) =>
    runtime.ctx !== undefined && typeof store.session === "function"
      ? stepCatalog(stepSourceOf(runtime, store))
      : undefined;
  const resolveDefinition = async (
    runtime: StepRuntime,
    store: SessionStore,
    toolName: string | undefined,
    input: unknown,
    catalog?: StepCatalog,
  ) =>
    toolName === undefined
      ? undefined
      : registeredDefinitions && Object.hasOwn(registeredDefinitions, toolName)
        ? registeredDefinitions[toolName]
        : (catalog ?? (await resolveCatalog(runtime, store)))?.resolve({ input, toolName })
            ?.definition;

  const settleFrameworkError = async (
    runtime: StepRuntime,
    store: SessionStore,
    callId: string,
    toolName: string | undefined,
    message: string,
  ): Promise<void> => {
    const projected = await projectToolSettlement({
      callId,
      ctx: runtime.ctx,
      isError: true,
      output: message,
      scope:
        runtime.config.harness && runtime.hostPorts ? toolOutputScope(runtime, store) : undefined,
      toolName: toolName ?? "",
    });
    await settleContinuationCall(runtime, store, callId, toolName, projected);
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
    const settledOutput = await projectToolSettlement({
      callId,
      ctx: runtime.ctx,
      definition: def,
      isError,
      output,
      projectErrorOutput: true,
      scope:
        toolName !== undefined && runtime.config?.harness && runtime.hostPorts
          ? toolOutputScope(runtime, store)
          : undefined,
      toolName: toolName ?? "",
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

  return definedFields<ContinuationDriver>({
    async cancel(runtime, store, callId) {
      await batching?.cancelDescendants?.(runtime, store, callId);
      const current = findContinuation(store, callId, BUILTIN_DURABLE_CONTINUATION_KIND);
      const state = current && readDurableContinuationState(current);
      const work = store.view().turn.batches.find((b) => callId in b.work)?.work[callId];
      const toolName = state?.toolName ?? work?.call.toolName;
      const definition = await resolveDefinition(
        runtime,
        store,
        toolName,
        state?.input ?? (work?.call.input as JsonValue | undefined) ?? null,
      );
      const reg = definition && registrationOf(definition);
      const interruptible =
        current?.onSteer === "cancel" || (reg?.kind === "durable" && reg.onSteer === "cancel");
      await withdrawAsks(
        store,
        asksAbout(store, callId),
        interruptible ? SUPERSEDED_BY_MESSAGE : DURABLE_CALL_CANCELLED,
      );
      const custom =
        state && (await batching?.formatCancel?.({ callId, definition, runtime, state, store }));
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
        return await settleFrameworkError(runtime, store, callId, toolName, DURABLE_CALL_CANCELLED);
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
      const cont = (): StepResult => ({ outcome: { kind: "continue" }, session: store.session() });
      if (!current || !state) return cont();

      const withdraw = () => withdrawAsks(store, asksAbout(store, callId), "asker-ended");
      const finishError = async (error: unknown): Promise<StepResult> => {
        await withdraw();
        await settleFrameworkError(
          runtime,
          store,
          callId,
          state.toolName,
          typeof error === "string" ? error : toErrorMessage(error),
        );
        return cont();
      };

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
      const reg = definition && registrationOf(definition);
      const body = Object.hasOwn(bodies, state.toolName)
        ? bodies[state.toolName]
        : reg?.kind === "durable" && reg.mode !== "external"
          ? reg.run
          : undefined;
      if (body === undefined) return await finishError(`Unknown durable tool "${state.toolName}".`);

      const persisted = new Map(Object.entries(state.completedSteps));
      const completedSteps = new Map(persisted);
      const sleepWakeAtByIndex: Record<string, number> = { ...state.sleepWakeAtByIndex };
      const answers: Record<string, AskAnswer> = { ...state.answers };
      const extraState: Record<string, JsonValue> = { ...(state as Record<string, JsonValue>) };
      const reentries = (typeof extraState.reentries === "number" ? extraState.reentries : 0) + 1;
      const limitError = enforceDurableContinuationStepLimit(runtime.ctx, reentries);
      if (limitError !== undefined) return await finishError(limitError);
      extraState.reentries = reentries;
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
      let wakeAt = Infinity;
      let closed = false;
      let sleeping = false;
      let parked = false;
      const { promise: suspended, resolve: resolveSuspend } = Promise.withResolvers<void>();
      const { promise: faulted, reject: fault } = Promise.withResolvers<never>();
      faulted.catch(() => undefined);
      const signal = runtime.config.abortSignal;
      if (signal?.aborted) fault(signal.reason);
      else signal?.addEventListener("abort", () => fault(signal.reason), { once: true });
      const ended = () => closed || signal?.aborted === true;
      const { waiting: _stale, ...unparked } = current;
      const suspend = (): Promise<never> => {
        parked = true;
        resolveSuspend();
        return parkForever();
      };

      const persist = (waiting?: ContinuationWait): Promise<void> => {
        const next = saving.then(async () => {
          if (ended()) return;
          const nextState: JsonObject = {
            ...extraState,
            answers: { ...answers },
            completedSteps: Object.fromEntries(persisted),
            sleepWakeAtByIndex: { ...sleepWakeAtByIndex },
          };
          const serialized = JSON.stringify(nextState);
          if (serialized.length * 3 > maxJournalBytes) {
            const bytes = textEncoder.encode(serialized).byteLength;
            if (bytes > maxJournalBytes) throw new DurableJournalLimitError(bytes, maxJournalBytes);
          }
          await replaceContinuation(
            store,
            definedFields({ ...unparked, state: nextState, waiting }),
          );
          if (waiting === undefined && !ended()) await runtime.config.checkpoint?.(store.session());
        });
        saving = next.catch(() => undefined);
        return next;
      };

      const persistDuringBody = async (waiting?: ContinuationWait): Promise<void> => {
        if (waiting !== undefined) return await persist(waiting);
        try {
          await persist();
        } catch (error: unknown) {
          if (error instanceof DurableJournalLimitError) throw error;
          closed = true;
          fault(error);
          return await parkForever();
        }
      };

      const batchApi = batching?.createCallTools({
        callId,
        catalog: activeCatalog,
        definition,
        enterBatch: () => {
          if (activeSteps > 0) return "step";
          if (activeBatches > 0) return "batch";
          activeBatches += 1;
          return () => {
            if (--activeBatches === 0) {
              batchesDrained?.();
              batchesDrained = undefined;
            }
          };
        },
        extra: extraState,
        onSteer: current.onSteer ?? "keep",
        park: (step) => {
          parkStep = step;
          return suspend();
        },
        persist: persistDuringBody,
        runtime,
        state,
        stop: parkForever,
        stopped: () =>
          ended() || sleeping || asking.length > 0 || wakeAt < Infinity || parkStep !== undefined,
        store,
      });

      const overlapError = (op: string) =>
        new Error(
          `ctx.${op}() cannot be called while a ${activeSteps > 0 ? "ctx.step()" : "ctx.callTools() batch"} is in flight.`,
        );
      const guard = (op: string) => {
        if (activeSteps > 0 || activeBatches > 0) throw overlapError(op);
      };

      const coreCtx: CoreDurableToolContext = {
        async ask(question) {
          guard("ask");
          if (ended() || sleeping) return parkForever();
          const index = String(askCounter++);
          if (answers[index] !== undefined) return answers[index];
          const interactionId = `${state.turnId ? `${state.turnId}:` : ""}${callId}:ask:${index}`;
          const answer = standingAnswer(store, interactionId);
          if (answer !== undefined) {
            answers[index] = answerOf(answer);
            await settleAsks(store, [answer]);
            await persistDuringBody();
            return answers[index];
          }
          const row = store.view().projection.view.interactions[interactionId];
          if (row === undefined) {
            if (runtime.config.capabilities?.requestInput === false) return { unavailable: true };
            if (!resolveHitlHandlers(runtime.config)) {
              throw new HitlHandlersRequiredError("interactive questions");
            }
            const { allowFreeform, options, prompt } = question;
            const expiresAt = interactionExpiresAt(
              now(),
              agentSettings(runtime).interactionTimeoutMs,
            );
            await openAsks(store, [
              {
                interactionId,
                request: {
                  allowFreeform: allowFreeform ?? options === undefined,
                  ...(expiresAt !== undefined && { expiresAt }),
                  kind: "question",
                  prompt,
                  ...(options !== undefined && { display: "select", options }),
                },
                subject: { callId },
              },
            ]);
          } else if (row.status !== "open") {
            if (row.outcome === "expired") {
              answers[index] = { expired: true };
              await persistDuringBody();
              return answers[index];
            }
            throw new Error(
              `The question "${question.prompt}" was withdrawn before it was answered.`,
            );
          } else if (isInteractionExpired(row, now())) {
            await expireAsks(store, [interactionId], "The question expired.");
            answers[index] = { expired: true };
            await persistDuringBody();
            return answers[index];
          }
          asking.push(interactionId);
          return suspend();
        },
        callId,
        now,
        signal: signal ?? NEVER_ABORTED_SIGNAL,
        ...(runtime.config.steeringSignal && { steeringSignal: runtime.config.steeringSignal }),
        toolDirectory: activeCatalog?.directory ?? EMPTY_TOOL_DIRECTORY,
        async sleep(ms: number) {
          guard("sleep");
          if (ended() || sleeping) return parkForever();
          if (!Number.isFinite(ms)) {
            throw new TypeError(`ctx.sleep() takes a finite number of milliseconds, not ${ms}.`);
          }
          const at = (sleepWakeAtByIndex[String(sleepCounter++)] ??= now() + Math.max(0, ms));
          if (now() < at) {
            wakeAt = Math.min(wakeAt, at);
            return suspend();
          }
        },
        step<T extends JsonValue>(id: string, fn: () => Promise<T> | T): Promise<T> {
          if (activeBatches > 0) return Promise.reject(overlapError("step"));
          if (ended() || sleeping) return parkForever();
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
            if (ended()) return parkForever();
            persisted.set(id, value);
            try {
              await persist();
            } catch (error: unknown) {
              persisted.delete(id);
              if (error instanceof DurableJournalLimitError) throw error;
              closed = true;
              fault(error);
              return parkForever();
            }
            if (ended()) return parkForever();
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

      const bodyPromise = (body as DurableToolBody<any>)(
        state.input,
        batchApi ? { ...coreCtx, ...batchApi } : (coreCtx as DurableToolContext),
      ).then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );

      try {
        const outcome = await Promise.race([bodyPromise, suspended, faulted]);
        if (parked || outcome === undefined) {
          if (ended()) throw signal?.reason;
          sleeping = true;
          await Promise.race([Promise.allSettled(running), faulted]);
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
            return cont();
          } catch (error) {
            throwIfSessionStreamDead(error);
            return await finishError(error);
          }
        }
        if (!ok) {
          throwIfSessionStreamDead(outcome.error);
          if (outcome.error instanceof HitlHandlersRequiredError) throw outcome.error;
        }
        return await finishError(outcome.error);
      } finally {
        closed = true;
        if (signal?.aborted === true && activeBatches > 0) {
          await new Promise<void>((resolve) => {
            const done = () => {
              batchesDrained = undefined;
              clearTimeout(timer);
              resolve();
            };
            const timer = setTimeout(done, 5_000);
            batchesDrained = done;
          });
        }
      }
    },
    start({ callId, definition, event, excludedTools, input, toolName }) {
      const reg = definition && registrationOf(definition);
      if (reg?.kind !== "durable") return undefined;
      const attached = reg.mode === "external" ? undefined : reg.run;
      if (Object.hasOwn(bodies, toolName) ? attached && attached !== bodies[toolName] : !attached) {
        return undefined;
      }
      return {
        callId,
        kind: BUILTIN_DURABLE_CONTINUATION_KIND,
        onSteer: reg.onSteer,
        state: {
          answers: {},
          completedSteps: {},
          event: { ...event },
          ...(excludedTools?.length && { excludedTools }),
          input: (input ?? null) as JsonValue,
          sleepWakeAtByIndex: {},
          toolName,
          turnId: event.turnId,
        },
        version: 1,
      };
    },
  });
}

export function withStackDurableContinuation(
  continuations: readonly ContinuationDriver[] | undefined,
  harness: HarnessStack,
  now?: () => number,
  batching?: DurableBatchPlugin,
): readonly ContinuationDriver[] | undefined {
  if (
    continuations?.some(
      (d) =>
        d.kind === BUILTIN_DURABLE_CONTINUATION_KIND && (!batching || d.resumeBatch !== undefined),
    )
  ) {
    return continuations;
  }
  const { bodies, definitions } = collectDurableRegistrations<CoreDurableToolBody<any>>(
    harness,
    batching ? () => true : (reg) => reg.mode === "lean",
  );
  if (!batching && Object.keys(bodies).length === 0) return continuations;
  const base = batching
    ? (continuations ?? []).filter((d) => d.kind !== BUILTIN_DURABLE_CONTINUATION_KIND)
    : (continuations ?? []);
  return [...base, createBuiltinDurableDriver(bodies, { batching, definitions, now })];
}

export function createDurableTool<Input = unknown>(
  fields: {
    readonly approval?: ToolDefinition<Input, JsonValue>["approval"];
    readonly deferred?: boolean;
    readonly description: string;
    readonly inputSchema: ToolSchemaSource;
    readonly outputSchema?: ToolSchemaSource;
    readonly toModelOutput?: ToolDefinition<Input, JsonValue>["toModelOutput"];
  },
  registration: DurableRegistration,
): ToolDefinition<Input, JsonValue> {
  return {
    ...fields,
    execute: undefined as never,
    [TOOL_BRAND]: true,
    ...withRegistration(registration),
  } as ToolDefinition<Input, JsonValue>;
}

export function defineBuiltinDurableTool<Input = unknown>({
  onSteer = "keep",
  run,
  ...rest
}: {
  readonly approval?: ToolDefinition<Input, JsonValue>["approval"];
  readonly description: string;
  readonly inputSchema: ToolSchemaSource;
  readonly onSteer?: ContinuationSteerPolicy;
  readonly outputSchema?: ToolSchemaSource;
  readonly run?: CoreDurableToolBody<Input>;
  readonly toModelOutput?: ToolDefinition<Input, JsonValue>["toModelOutput"];
}): ToolDefinition<Input, JsonValue> {
  return createDurableTool<Input>(
    rest,
    run
      ? { build: withStackDurableContinuation, kind: "durable", mode: "lean", onSteer, run }
      : { kind: "durable", mode: "external", onSteer },
  );
}
