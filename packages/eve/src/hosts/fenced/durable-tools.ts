import type { ToolResultPart } from "ai";

const BUILTIN_DURABLE_BODY = Symbol.for("eve:builtin-durable-body");
const BUILTIN_DURABLE_ON_STEER = Symbol.for("eve:builtin-durable-on-steer");
const BUILTIN_DURABLE_TOOL = Symbol.for("eve:builtin-durable-tool");

import { stepCatalog, type HarnessStack } from "#definitions/harness/stack.js";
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
import {
  findContinuation,
  replaceContinuation,
  settleContinuationCall,
  STACK_CONTINUATION_BUILDER,
  type ContinuationDriver,
} from "#execution/core/continuation-driver.js";
import {
  parkSession,
  stepSourceOf,
  type SessionStore,
  type StepRuntime,
} from "#execution/core/step-session.js";
import { toolCallModelOutput } from "#execution/tool-port/tool-call-io.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import type { StepResult } from "#harness/types.js";
import type {
  ContinuationSteerPolicy,
  ContinuationWait,
  ToolContinuation,
} from "#kernel/continuation.js";
import { SUPERSEDED_BY_MESSAGE } from "#protocol/session-projection/reader.js";
import { TOOL_BRAND } from "#shared/dynamic-sentinel.js";
import { isObject } from "#shared/guards.js";
import type { JsonValue } from "#shared/json.js";
import type { RuntimeActionResult } from "#shared/runtime-action-types.js";
import type { ToolSchemaSource } from "#tools/schema.js";
import type { ToolDefinition } from "#tools/definition.js";

const errMsg = (error: unknown) => (error instanceof Error ? error.message : String(error));

export const BUILTIN_DURABLE_CONTINUATION_KIND = "builtin-durable";

const DURABLE_CALL_CANCELLED = "The durable tool call was cancelled before it finished.";

export interface BuiltinDurableQuestion {
  readonly prompt: string;
  readonly options?: readonly {
    readonly id: string;
    readonly label: string;
    readonly description?: string;
  }[];
  readonly allowFreeform?: boolean;
}

export interface BuiltinDurableContext {
  step<T extends JsonValue>(id: string, fn: () => Promise<T> | T): Promise<T>;
  sleep(ms: number): Promise<void>;
  ask(question: BuiltinDurableQuestion): Promise<AskAnswer>;
  now(): number;
}

export type BuiltinDurableBody<Input = unknown> = (
  input: Input,
  ctx: BuiltinDurableContext,
) => Promise<JsonValue>;

interface DurableContinuationState {
  readonly answers: Readonly<Record<string, AskAnswer>>;
  readonly completedSteps: Readonly<Record<string, JsonValue>>;
  readonly input: JsonValue;
  readonly sleepWakeAtByIndex: Readonly<Record<string, number>>;
  readonly toolName: string;
  readonly turnId?: string;
}

export function createBuiltinDurableDriver(
  bodies: Readonly<Record<string, BuiltinDurableBody<any>>>,
  options: {
    readonly definitions?: Readonly<Record<string, HarnessToolDefinition>>;
    readonly now?: () => number;
  } = {},
): ContinuationDriver {
  const now = options.now ?? (() => Date.now());
  const registeredDefinitions = options.definitions;

  function readState(entry: ToolContinuation): DurableContinuationState | undefined {
    if (!isObject(entry.state)) return undefined;
    const { answers, completedSteps, input, sleepWakeAtByIndex, toolName, turnId } = entry.state;
    if (
      typeof toolName !== "string" ||
      (turnId !== undefined && typeof turnId !== "string") ||
      !isObject(completedSteps) ||
      !isObject(sleepWakeAtByIndex)
    ) {
      return undefined;
    }
    return {
      answers: (isObject(answers) ? answers : {}) as Readonly<Record<string, AskAnswer>>,
      completedSteps: completedSteps as Readonly<Record<string, JsonValue>>,
      input: (input ?? null) as JsonValue,
      sleepWakeAtByIndex: sleepWakeAtByIndex as Readonly<Record<string, number>>,
      toolName,
      ...(turnId !== undefined && { turnId }),
    };
  }

  async function resolveDefinition(
    runtime: StepRuntime,
    store: SessionStore,
    toolName: string | undefined,
    input: unknown,
  ): Promise<HarnessToolDefinition | undefined> {
    if (toolName === undefined) return undefined;
    if (registeredDefinitions !== undefined && Object.hasOwn(registeredDefinitions, toolName)) {
      return registeredDefinitions[toolName];
    }
    if (runtime.ctx === undefined || typeof store.session !== "function") return undefined;
    return (await stepCatalog(stepSourceOf(runtime, store))).resolve({ input, toolName })
      ?.definition;
  }

  return {
    async cancel(runtime, store, callId) {
      const current = findContinuation(store, callId, BUILTIN_DURABLE_CONTINUATION_KIND);
      const state = current === undefined ? undefined : readState(current);
      const work = store
        .view()
        .turn.batches.map((batch) => batch.work[callId])
        .find((entry) => entry !== undefined);
      const toolName = state?.toolName ?? work?.call.toolName;
      const definition = await resolveDefinition(
        runtime,
        store,
        toolName,
        state?.input ?? work?.call.input ?? null,
      );
      const interruptible =
        current?.onSteer === "cancel" ||
        (definition !== undefined &&
          Reflect.get(definition, BUILTIN_DURABLE_ON_STEER) === "cancel");
      await withdrawAsks(
        store,
        asksAbout(store, callId),
        interruptible ? SUPERSEDED_BY_MESSAGE : DURABLE_CALL_CANCELLED,
      );
      if (interruptible) {
        const interrupted: JsonValue = { interrupted: true };
        const projected: ToolResultPart["output"] =
          definition !== undefined
            ? await toolCallModelOutput(runtime.ctx, definition, interrupted, callId)
            : { type: "json", value: interrupted };
        await settleContinuationCall(
          runtime,
          store,
          callId,
          toolName,
          projected,
          undefined,
          toolName === undefined
            ? undefined
            : {
                callId,
                kind: "tool-result",
                output: interrupted,
                toolName,
              },
        );
        return;
      }
      await settleContinuationCall(runtime, store, callId, toolName, {
        type: "error-text",
        value: DURABLE_CALL_CANCELLED,
      });
    },
    inspect: (_runtime, store) => inspectHooked(store, BUILTIN_DURABLE_CONTINUATION_KIND),
    kind: BUILTIN_DURABLE_CONTINUATION_KIND,
    async resume(runtime: StepRuntime, store: SessionStore, callId: string): Promise<StepResult> {
      const current = findContinuation(store, callId, BUILTIN_DURABLE_CONTINUATION_KIND);
      const state = current === undefined ? undefined : readState(current);
      if (current === undefined || state === undefined) {
        return { outcome: { kind: "continue" }, session: store.session() };
      }

      const finish = async (
        output: ToolResultPart["output"],
        result?: RuntimeActionResult,
      ): Promise<StepResult> => {
        await withdrawAsks(store, asksAbout(store, callId), "asker-ended");
        await settleContinuationCall(
          runtime,
          store,
          callId,
          state.toolName,
          output,
          undefined,
          result,
        );
        return { outcome: { kind: "continue" }, session: store.session() };
      };

      const body = Object.hasOwn(bodies, state.toolName) ? bodies[state.toolName] : undefined;
      if (body === undefined) {
        return await finish({
          type: "error-text",
          value: `Unknown durable tool "${state.toolName}".`,
        });
      }

      const persisted = new Map(Object.entries(state.completedSteps));
      const completedSteps = new Map(persisted);
      const sleepWakeAtByIndex: Record<string, number> = { ...state.sleepWakeAtByIndex };
      const answers: Record<string, AskAnswer> = { ...state.answers };
      const asking: string[] = [];
      let sleepCounter = 0;
      let askCounter = 0;
      let saving = Promise.resolve();
      let activeSteps = 0;
      const running: Promise<unknown>[] = [];
      const inFlight = new Map<string, Promise<JsonValue>>();
      let wakeAt = Number.POSITIVE_INFINITY;
      let closed = false;
      let sleeping = false;
      let suspend!: () => void;
      const suspended = new Promise<undefined>((resolve) => (suspend = () => resolve(undefined)));
      let fault!: (error: unknown) => void;
      const faulted = new Promise<never>((_, reject) => (fault = reject));
      faulted.catch(() => undefined);
      const signal = runtime.config.abortSignal;
      const aborted = new Promise<never>((_, reject) => {
        if (signal?.aborted === true) reject(signal.reason);
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
      aborted.catch(() => undefined);
      const ended = () => closed || signal?.aborted === true;
      const never = () => new Promise<never>(() => {});
      const { waiting: _stale, ...unparked } = current;

      const persist = (waiting?: ContinuationWait): Promise<void> =>
        (saving = saving.then(async () => {
          if (ended()) return;
          const updated: ToolContinuation = {
            ...unparked,
            state: {
              answers: { ...answers },
              completedSteps: Object.fromEntries(persisted),
              input: state.input,
              sleepWakeAtByIndex: { ...sleepWakeAtByIndex },
              toolName: state.toolName,
              ...(state.turnId !== undefined && { turnId: state.turnId }),
            },
            ...(waiting !== undefined && { waiting }),
          };
          await replaceContinuation(store, updated);
          if (waiting === undefined && !ended()) await runtime.config.checkpoint?.(store.session());
        }));

      const ctx: BuiltinDurableContext = {
        async ask(question) {
          if (activeSteps > 0) {
            throw new Error("ctx.ask() cannot be called while a ctx.step() is in flight.");
          }
          if (ended() || sleeping) return await never();
          const index = String(askCounter++);
          const recorded = answers[index];
          if (recorded !== undefined) return recorded;
          const interactionId =
            state.turnId !== undefined
              ? `${state.turnId}:${callId}:ask:${index}`
              : `${callId}:ask:${index}`;
          const answer = standingAnswer(store, interactionId);
          if (answer !== undefined) {
            answers[index] = answerOf(answer);
            await settleAsks(store, [answer]);
            await persist();
            return answers[index];
          }
          const row = store.view().projection.view.interactions[interactionId];
          if (row === undefined) {
            if (runtime.config.capabilities?.requestInput === false) {
              throw new Error("ctx.ask() needs a session that can request input.");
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
        now,
        async sleep(ms: number) {
          if (activeSteps > 0) {
            throw new Error("ctx.sleep() cannot be called while a ctx.step() is in flight.");
          }
          if (!Number.isFinite(ms)) {
            throw new TypeError(`ctx.sleep() takes a finite number of milliseconds, not ${ms}.`);
          }
          const at = (sleepWakeAtByIndex[String(sleepCounter++)] ??= now() + Math.max(0, ms));
          if (now() < at) {
            wakeAt = Math.min(wakeAt, at);
            suspend();
            await new Promise<never>(() => {});
          }
        },
        step<T extends JsonValue>(id: string, fn: () => Promise<T> | T): Promise<T> {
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
            await persist().catch((error: unknown) => {
              closed = true;
              fault(error);
              return never();
            });
            if (ended()) return never();
            completedSteps.set(id, value);
            return value;
          })();
          inFlight.set(id, run);
          void run.then(
            () => inFlight.delete(id),
            () => inFlight.delete(id),
          );
          running.push(run);
          return run;
        },
      };

      try {
        const outcome = await Promise.race([
          body(state.input, ctx).then(
            (value) => ({ value }),
            (error: unknown) => ({ error }),
          ),
          suspended,
          faulted,
          aborted,
        ]);
        if (outcome === undefined) {
          sleeping = true;
          await Promise.race([Promise.allSettled(running), faulted, aborted]);
          const [hook, ...hooks] = asking;
          await persist(hook === undefined ? { wakeAt } : { hookTokens: [hook, ...hooks] });
          return parkSession(runtime, store, hook === undefined ? wakeAt : undefined);
        }
        closed = true;
        if ("value" in outcome) {
          const definition = await resolveDefinition(runtime, store, state.toolName, state.input);
          let projected: ToolResultPart["output"];
          try {
            projected =
              definition !== undefined
                ? await toolCallModelOutput(runtime.ctx, definition, outcome.value, callId)
                : { type: "json", value: outcome.value };
          } catch (error) {
            return await finish({ type: "error-text", value: errMsg(error) });
          }
          return await finish(projected, {
            callId,
            kind: "tool-result",
            output: outcome.value,
            toolName: state.toolName,
          });
        }
        return await finish({ type: "error-text", value: errMsg(outcome.error) });
      } finally {
        closed = true;
      }
    },
    start(input) {
      if (!Object.hasOwn(bodies, input.toolName) || input.definition === undefined) {
        return undefined;
      }
      if (Reflect.get(input.definition, BUILTIN_DURABLE_TOOL) !== true) return undefined;
      const attachedBody = Reflect.get(input.definition, BUILTIN_DURABLE_BODY);
      if (attachedBody !== undefined && attachedBody !== bodies[input.toolName]) return undefined;
      const rawOnSteer = Reflect.get(input.definition, BUILTIN_DURABLE_ON_STEER);
      const onSteer: ContinuationSteerPolicy =
        rawOnSteer === "cancel" || rawOnSteer === "keep" ? rawOnSteer : "keep";
      const state = {
        answers: {},
        completedSteps: {},
        input: (input.input ?? null) as JsonValue,
        sleepWakeAtByIndex: {},
        toolName: input.toolName,
        turnId: input.event.turnId,
      };
      return {
        callId: input.callId,
        kind: BUILTIN_DURABLE_CONTINUATION_KIND,
        onSteer,
        state,
        version: 1,
      };
    },
  };
}

function extractBuiltinDurableRegistrationsFromStack(stack: HarnessStack): {
  readonly bodies: Record<string, BuiltinDurableBody<any>>;
  readonly definitions: Record<string, HarnessToolDefinition>;
} {
  const bodies: Record<string, BuiltinDurableBody<any>> = {};
  const definitions: Record<string, HarnessToolDefinition> = {};
  for (const layer of [...stack.layers].reverse()) {
    if (layer.staticTools === undefined) continue;
    for (const [name, entry] of layer.staticTools.entries()) {
      const definition = entry.definition;
      const body = Reflect.get(definition, BUILTIN_DURABLE_BODY);
      if (typeof body !== "function") continue;
      if (Object.hasOwn(bodies, name) && bodies[name] !== body) {
        throw new Error(`Duplicate durable tool "${name}" provided in harness stack.`);
      }
      bodies[name] = body as BuiltinDurableBody<any>;
      definitions[name] = definition;
    }
  }
  return { bodies, definitions };
}

export function withStackDurableContinuation(
  continuations: readonly ContinuationDriver[] | undefined,
  harness: HarnessStack,
  now?: () => number,
): readonly ContinuationDriver[] | undefined {
  if (continuations?.some((driver) => driver.kind === BUILTIN_DURABLE_CONTINUATION_KIND) === true) {
    return continuations;
  }
  const { bodies, definitions } = extractBuiltinDurableRegistrationsFromStack(harness);
  if (Object.keys(bodies).length === 0) return continuations;
  return [...(continuations ?? []), createBuiltinDurableDriver(bodies, { definitions, now })];
}

export function defineBuiltinDurableTool<Input = unknown>(config: {
  readonly approval?: ToolDefinition<Input, JsonValue>["approval"];
  readonly description: string;
  readonly inputSchema: ToolSchemaSource;
  readonly onSteer?: ContinuationSteerPolicy;
  readonly run?: BuiltinDurableBody<Input>;
  readonly toModelOutput?: ToolDefinition<Input, JsonValue>["toModelOutput"];
}): ToolDefinition<Input, JsonValue> {
  const tool = {
    ...(config.approval !== undefined && { approval: config.approval }),
    description: config.description,
    inputSchema: config.inputSchema,
    ...(config.toModelOutput !== undefined && { toModelOutput: config.toModelOutput }),
  } as ToolDefinition<Input, JsonValue> & Record<symbol, unknown>;
  tool[BUILTIN_DURABLE_TOOL] = true;
  tool[TOOL_BRAND] = true;
  if (config.onSteer !== undefined) tool[BUILTIN_DURABLE_ON_STEER] = config.onSteer;
  if (config.run !== undefined) {
    tool[BUILTIN_DURABLE_BODY] = config.run;
    tool[STACK_CONTINUATION_BUILDER] = withStackDurableContinuation;
  }
  return tool;
}
