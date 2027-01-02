import type { LanguageModel, ModelMessage } from "ai";

import { estimateTokens } from "#execution/model-port/token-estimate.js";
import { SandboxKey } from "#context/keys.js";
import { changeHistory } from "#harness/session-machine/history.js";
import { checkHistory } from "#execution/compaction/check.js";
import { requestPrefix, type RequestPrefix } from "#execution/compaction/request-prefix.js";
import { assertThreshold } from "#execution/compaction/strategies/budget.js";
import { fromAiSdkMessages, toAiSdkMessages } from "#execution/model-port/message-codec.js";
import { CompactionOverflowError, DEFAULT_COMPACTION_THRESHOLD } from "#shared/compaction.js";
import type { EveModelMessage } from "#shared/eve-message.js";
import { harnessObserverContext, partsOf, toPublicTools } from "#definitions/harness/context.js";
import {
  chooseModel,
  hasStage,
  once,
  runOnion,
  resolveStep,
  takeBlockingFailure,
} from "#definitions/harness/stack.js";
import {
  normalizeInstructionsInput,
  type HarnessCompactContext,
  type HarnessCompactionCallRequest,
  type HarnessCompactionCallResult,
  type HarnessModelSnapshot,
  type HarnessNativeCompaction,
  type HarnessObserverContext,
  type HarnessTool,
  type InstructionBlock,
} from "#shared/harness-definition.js";
import type { PublicAgentStaticModelDefinition } from "#shared/agent-definition.js";
import { definedFields } from "#shared/objects.js";
import { checksSessionEvents } from "#shared/dev-checks.js";
import { deepEqual } from "#shared/deep-equal.js";
import { CompactionOverLimitError } from "#shared/compaction-over-limit-error.js";
import type { CompactionConfig } from "#harness/types.js";
import {
  type HarnessModelMessage,
  isUserModelMessage,
  validateHarnessModelMessages,
} from "#harness/messages.js";
import { stepSourceOf, type SessionStore, type StepRuntime } from "#execution/core/step-session.js";
import { agentSettings } from "#execution/core/effective-agent-config.js";
import { compactionConfig } from "#execution/compaction/engine.js";
import { activeTurnId } from "#harness/session-machine/view.js";
import type { CredentialedModel, NativeCompactionPort } from "#context/core-host.js";
import { createDirectModelCaller } from "#execution/model-port/call/direct-call.js";
import { isDefinedModel } from "#models/definition.js";
import type { RuntimeModel, RuntimeModelReference } from "#shared/agent-definition.js";
import { estimateRatio, estimateScale, getInputTokenCount } from "#execution/compaction/engine.js";
import type { Usage } from "#protocol/session-events/envelope.js";
import { nextChangeId, nextRunId } from "#protocol/session-projection.js";
import { isContextOverflowError } from "#execution/model-port/call/errors.js";
import type { TokenUsageDelta } from "#execution/model-port/call/usage.js";
import { modelIdentity } from "#execution/model-port/prompt-cache.js";
import { markUsageReported, NO_USAGE } from "#harness/session-usage.js";
import { addTokenUsage } from "#shared/token-usage-math.js";
import { usageOf } from "#harness/facts.js";
import {
  completeCompaction,
  failChange,
  startChange,
  startSummaryRun,
} from "#harness/session-machine/context-changes.js";
import { throwIfSessionStreamDead } from "#harness/session-stream-write-error.js";

export interface StrategyRun extends Pick<
  HarnessCompactContext,
  | "abortSignal"
  | "changeId"
  | "fixedTokens"
  | "getSandbox"
  | "overflow"
  | "requested"
  | "triggerInputTokens"
> {
  readonly base: () => HarnessObserverContext;
  readonly defaultThreshold?: number;
  readonly estimateRatio: number;
  readonly getInstructions: () => Promise<readonly InstructionBlock[]>;
  readonly getTools: () => Promise<Readonly<Record<string, HarnessTool>>>;
  readonly summaryRatio: number;
  readonly model: Pick<
    HarnessModelSnapshot,
    "contextWindowTokens" | "maxOutputTokens" | "reasoning"
  >;
  readonly nativeCompaction?: NativeCompactionPort;
  readonly recompacting: boolean;
  call(request: HarnessCompactionCallRequest): Promise<HarnessCompactionCallResult>;
  identity(): Promise<{
    readonly allowNative?: boolean;
    readonly isNativeEnabled?: () => Promise<boolean>;
    readonly modelId: string;
    readonly provider: string;
  }>;
}

export async function compactionContext(
  run: StrategyRun,
  input: {
    readonly history: readonly HarnessModelMessage[];
    readonly promptMessages?: readonly ModelMessage[];
    readonly tokens: number;
  },
): Promise<HarnessCompactContext> {
  if (run.requested && run.overflow) {
    throw new Error("A compaction is either requested or an overflow retry, never both.");
  }
  const { allowNative, isNativeEnabled, modelId, provider } = await run.identity();
  const base = run.base();
  const baseNative =
    allowNative === false ? undefined : run.nativeCompaction?.nativeFor({ modelId, provider });
  const nativeCompaction =
    baseNative === undefined || isNativeEnabled === undefined
      ? baseNative
      : { ...baseNative, isEnabled: isNativeEnabled };
  const getHistory = once((): readonly EveModelMessage[] =>
    cloneValue(fromAiSdkMessages(input.history)),
  );
  const getPromptMessages = once((): readonly EveModelMessage[] | undefined =>
    input.promptMessages === undefined
      ? undefined
      : cloneValue(fromAiSdkMessages(input.promptMessages)),
  );
  const native: HarnessNativeCompaction | undefined = nativeCompaction && {
    compact: async (options) => {
      const fraction = options?.threshold ?? DEFAULT_COMPACTION_THRESHOLD;
      assertThreshold(fraction);
      return await nativeCompaction.compact(ctx, fraction);
    },
    isEnabled: async () => (nativeCompaction.isEnabled ? await nativeCompaction.isEnabled() : true),
    preserveNativeRecords: async (summarize) => await nativeCompaction.keepRecord(summarize)(ctx),
  };
  const ctx: HarnessCompactContext = {
    ...base,
    abortSignal: run.abortSignal,
    call: (request) => run.call(request),
    ...(run.changeId !== undefined && { changeId: run.changeId }),
    estimate: (messages) =>
      estimateTokens(toAiSdkMessages(messages) as HarnessModelMessage[], run.estimateRatio),
    fixedTokens: run.fixedTokens,
    getHistory,
    getInstructions: run.getInstructions,
    getPromptMessages,
    ...(run.getSandbox !== undefined && { getSandbox: run.getSandbox }),
    getTools: run.getTools,
    model: {
      ...run.model,
      id: modelId,
      provider,
    },
    ...(native !== undefined && { native }),
    overflow: run.overflow,
    requested: run.requested,
    ...(run.defaultThreshold !== undefined && { threshold: run.defaultThreshold }),
    tokens: input.tokens,
    ...(run.triggerInputTokens !== undefined && { triggerInputTokens: run.triggerInputTokens }),
    tuning: {
      estimateRatio: run.estimateRatio,
      recompacting: run.recompacting,
      summaryRatio: run.summaryRatio,
    },
  };
  return ctx;
}

function setOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === "__proto__") {
    Object.defineProperty(target, key, {
      configurable: true,
      enumerable: true,
      value,
      writable: true,
    });
  } else {
    target[key] = value;
  }
}

function cloneValue<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (value instanceof URL) return new URL(value.href) as T;
  if (value instanceof Uint8Array) return Uint8Array.prototype.slice.call(value) as T;
  const rootProto = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && rootProto !== Object.prototype && rootProto !== null) {
    return structuredClone(value);
  }

  const seen = new Map<object, unknown>();
  const rootClone: unknown = Array.isArray(value)
    ? Array.from({ length: value.length })
    : rootProto === null
      ? Object.create(null)
      : {};
  seen.set(value as object, rootClone);
  const stack: Array<{ readonly source: object; readonly target: object }> = [
    { source: value as object, target: rootClone as object },
  ];

  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (Array.isArray(frame.source)) {
      const targetArr = frame.target as unknown[];
      for (let i = 0; i < frame.source.length; i += 1) {
        const item = frame.source[i];
        if (item === null || typeof item !== "object") {
          targetArr[i] = item;
        } else if (item instanceof URL) {
          targetArr[i] = new URL(item.href);
        } else if (item instanceof Uint8Array) {
          targetArr[i] = Uint8Array.prototype.slice.call(item);
        } else if (seen.has(item)) {
          targetArr[i] = seen.get(item);
        } else {
          const proto = Object.getPrototypeOf(item);
          if (!Array.isArray(item) && proto !== Object.prototype && proto !== null) {
            targetArr[i] = structuredClone(item);
          } else {
            const child: object = Array.isArray(item)
              ? Array.from({ length: item.length })
              : proto === null
                ? Object.create(null)
                : {};
            seen.set(item, child);
            targetArr[i] = child;
            stack.push({ source: item, target: child });
          }
        }
      }
    } else {
      const targetObj = frame.target as Record<string, unknown>;
      for (const [key, item] of Object.entries(frame.source)) {
        if (item === null || typeof item !== "object") {
          setOwnProperty(targetObj, key, item);
        } else if (item instanceof URL) {
          setOwnProperty(targetObj, key, new URL(item.href));
        } else if (item instanceof Uint8Array) {
          setOwnProperty(targetObj, key, Uint8Array.prototype.slice.call(item));
        } else if (seen.has(item)) {
          setOwnProperty(targetObj, key, seen.get(item));
        } else {
          const proto = Object.getPrototypeOf(item);
          if (!Array.isArray(item) && proto !== Object.prototype && proto !== null) {
            setOwnProperty(targetObj, key, structuredClone(item));
          } else {
            const child: object = Array.isArray(item)
              ? Array.from({ length: item.length })
              : proto === null
                ? Object.create(null)
                : {};
            seen.set(item, child);
            setOwnProperty(targetObj, key, child);
            stack.push({ source: item, target: child });
          }
        }
      }
    }
  }

  return rootClone as T;
}

interface CompactionStageSnapshot {
  readonly instructions: readonly InstructionBlock[];
  readonly tools: Readonly<Record<string, HarnessTool>>;
}

export const OVERFLOW_UNCOMPACTED_MESSAGE =
  "The model rejected the request as longer than its context window, and the compaction strategy kept the history as it was.";

interface HistoryBeforeCallInput {
  readonly messages: readonly HarnessModelMessage[];
  readonly projectedPromptMessages?: readonly ModelMessage[];
  readonly promptMessages: readonly HarnessModelMessage[];
  readonly model: LanguageModel;
  readonly reference: RuntimeModelReference;
  readonly renew?: (rejection: unknown) => Promise<void>;
  readonly requestEnvelopeTokens: number;
  readonly request: RequestPrefix;
  readonly snapshot?: CompactionStageSnapshot;
  readonly overflow?: true;
  readonly turnSourceModel?: RuntimeModel;
}

export async function historyBeforeCall(
  runtime: StepRuntime,
  store: SessionStore,
  input: HistoryBeforeCallInput,
): Promise<HarnessModelMessage[] | undefined> {
  const prompt = validateHarnessModelMessages(input.promptMessages);
  const compaction = compactionConfig(store.session().compaction, input.reference, {
    messages: prompt,
    requestEnvelopeTokens: input.requestEnvelopeTokens,
  });
  const size = getInputTokenCount(
    prompt,
    compaction,
    input.requestEnvelopeTokens,
    compaction.requestEnvelopeTokens,
  );
  const { projection } = store.view();
  return await decideHistory(
    runtime,
    store,
    definedFields({
      change: lazyChange(runtime, store, {
        changeId: nextChangeId(projection),
        prompt,
        runId: nextRunId(projection),
        started: {
          kind: "compaction" as const,
          trigger: { inputTokens: size },
          turnId: store.position().turnId,
        },
      }),
      compaction,
      messages: input.messages,
      overflow: input.overflow === true,
      projectedPromptMessages: input.projectedPromptMessages,
      promptMessages: prompt,
      request: input.request,
      requestEnvelopeTokens: input.requestEnvelopeTokens,
      size,
      snapshot: input.snapshot,
      telemetryTurnId: activeTurnId(store.position()),
      turnLiveModel: input.model,
      turnModel: async () => ({ model: input.model, renew: input.renew }),
      turnReference: input.reference,
      turnSourceModel: input.turnSourceModel,
    }),
  );
}

interface LazyChange {
  readonly changeId: string;
  readonly runId: string;
  readonly triggerInputTokens: number | null;
  readonly opened: boolean;
  open(): Promise<void>;
}

export function lazyChange(
  runtime: StepRuntime,
  store: SessionStore,
  input: {
    readonly changeId: string;
    readonly runId: string;
    readonly started: Omit<Parameters<typeof startChange>[0], "changeId">;
    readonly prompt: readonly HarnessModelMessage[];
  },
): LazyChange {
  let opened = false;
  return {
    changeId: input.changeId,
    runId: input.runId,
    triggerInputTokens: input.started.trigger?.inputTokens ?? null,
    get opened() {
      return opened;
    },
    async open() {
      if (opened) return;
      opened = true;
      await store.publish(
        startChange({ changeId: input.changeId, ...input.started }),
        input.prompt,
      );
      const captureFailure = takeBlockingFailure(runtime.ctx);
      if (captureFailure !== undefined) throw captureFailure;
    },
  };
}

const beforeCompactionCalls = new WeakMap<object, Set<() => Promise<void>>>();

export function onBeforeCompactionCall(container: object, fn: () => Promise<void>): () => void {
  const set = beforeCompactionCalls.get(container) ?? new Set();
  beforeCompactionCalls.set(container, set);
  set.add(fn);
  return () => {
    set.delete(fn);
  };
}

async function runBeforeCompactionCalls(container: object): Promise<void> {
  const set = beforeCompactionCalls.get(container);
  if (set === undefined) return;
  for (const fn of set) await fn();
}

export async function decideHistory(
  runtime: StepRuntime,
  store: SessionStore,
  input: {
    readonly betweenTurns?: true;
    readonly change: LazyChange;
    readonly compaction: CompactionConfig;
    readonly messages: readonly HarnessModelMessage[];
    readonly overflow?: boolean;
    readonly turnLiveModel?: RuntimeModel;
    readonly turnModel: () => Promise<CredentialedModel>;
    readonly turnReference: RuntimeModelReference;
    readonly turnSourceModel?: RuntimeModel;
    readonly projectedPromptMessages?: readonly ModelMessage[];
    readonly promptMessages: readonly HarnessModelMessage[];
    readonly request?: RequestPrefix;
    readonly requested?: boolean;
    readonly requestEnvelopeTokens: number | undefined;
    readonly size: number;
    readonly snapshot?: CompactionStageSnapshot;
    readonly telemetryTurnId?: string;
  },
): Promise<HarnessModelMessage[] | undefined> {
  const {
    betweenTurns,
    change,
    compaction,
    overflow,
    request: fixedRequest,
    snapshot: initialSnapshot,
    telemetryTurnId,
    turnLiveModel,
    turnReference,
    turnSourceModel,
  } = input;
  const { config, ctx } = runtime;
  const before = validateHarnessModelMessages(input.messages);
  const summaryUsage: (TokenUsageDelta | undefined)[] = [];
  let responseModelId: string | undefined;
  let runOpen = false;
  const turnModel = once(input.turnModel);
  const stack = config.harness;
  if (!hasStage(stack, "compact")) {
    if (overflow === true) throw new CompactionOverLimitError(OVERFLOW_UNCOMPACTED_MESSAGE);
    return undefined;
  }
  const compactionChoice = once(() =>
    chooseModel(stack, ctx, {
      container: ctx,
      mode: "evaluate",
      where: {
        history: before,
        model: {
          purpose: "compaction",
          ...(turnLiveModel !== undefined && { turnLiveModel }),
          turnModel: turnReference,
        },
        signal: config.abortSignal,
      },
    }),
  );
  const cachedPrefixes = new Map<LanguageModel, Promise<RequestPrefix>>();
  const requestOf = (model: LanguageModel): Promise<RequestPrefix> => {
    if (fixedRequest !== undefined) return Promise.resolve(fixedRequest);
    let cached = cachedPrefixes.get(model);
    if (cached === undefined) {
      cached = requestPrefix(
        stepSourceOf(runtime, store),
        model,
        runtime.hostPorts.provider.nativeCompaction,
      );
      cachedPrefixes.set(model, cached);
    }
    return cached;
  };
  const callFailures: unknown[] = [];
  const executors = new Map<
    PublicAgentStaticModelDefinition | undefined,
    ReturnType<typeof createDirectModelCaller>
  >();
  const call = async (
    request: HarnessCompactionCallRequest,
  ): Promise<HarnessCompactionCallResult> => {
    callFailures.forEach(throwIfSessionStreamDead);
    await change.open();
    await runBeforeCompactionCalls(ctx);
    const defaultChoice = await compactionChoice();
    const executor =
      executors.get(request.model) ??
      createDirectModelCaller(runtime, store, {
        defaultChoice,
        model: request.model,
        runId: change.runId,
        telemetryTurnId,
        ...(turnLiveModel !== undefined && { turnLiveModel }),
        turnModel,
        turnReference,
        ...(turnSourceModel !== undefined && { turnSourceModel }),
      });
    executors.set(request.model, executor);
    const { model, modelId, run } = await executor;
    await openRun(modelId);
    const instructions =
      request.instructions === undefined
        ? (await loadSnapshot()).instructions
        : normalizeInstructionsInput(request.instructions, 'Compaction call "instructions"');
    const turnTools =
      request.tools === "turn"
        ? await (async () => {
            const [snapshot, prefix] = await Promise.all([loadSnapshot(), requestOf(model)]);
            const publicTools =
              prefix.tools === undefined
                ? {}
                : Object.fromEntries(
                    Object.entries(snapshot.tools).filter(([name]) =>
                      Object.hasOwn(prefix.tools!, name),
                    ),
                  );
            return { publicTools, tools: prefix.tools };
          })()
        : undefined;
    const promptCache =
      request.promptCache ??
      (request.instructions === undefined && request.tools === "turn" ? "turn" : "none");
    let called: Awaited<ReturnType<typeof run>>;
    try {
      called = await run(
        definedFields({
          instructions,
          maxOutputTokens: request.maxOutputTokens,
          messages: toAiSdkMessages(request.messages),
          promptCache,
          providerOptions: request.providerOptions,
          publicTools: turnTools?.publicTools,
          reasoning: request.reasoning,
          timeout: request.timeout,
          toolChoice: request.toolChoice,
          tools: turnTools?.tools,
        }),
      );
    } catch (error) {
      callFailures.push(error);
      if (isContextOverflowError(error)) throw new CompactionOverflowError({ cause: error });
      throw error;
    }
    summaryUsage.push(called.usage);
    responseModelId = called.responseModelId ?? responseModelId;
    return {
      finishReason: called.finishReason,
      messages: fromAiSdkMessages(validateHarnessModelMessages(called.messages)),
      text: called.text,
    };
  };
  const openRun = async (modelId: string) => {
    if (runOpen) return;
    runOpen = true;
    await store.publish(
      startSummaryRun({ changeId: change.changeId, modelId, runId: change.runId }),
    );
  };
  const scale = estimateScale(compaction);
  const fixedTokens =
    (input.requestEnvelopeTokens ?? 0) * scale +
    Math.max(
      0,
      estimateTokens(input.promptMessages, scale) - estimateTokens(input.messages, scale),
    );
  const isSameTurnModel = (model: RuntimeModel | undefined): boolean =>
    model === undefined ||
    model === turnLiveModel ||
    (turnSourceModel !== undefined && model === turnSourceModel);
  const allowsNative = (choice: Awaited<ReturnType<typeof compactionChoice>>): boolean =>
    choice === undefined ||
    (choice.reference.id === turnReference.id &&
      choice.reference.sourceField !== "compaction.model" &&
      (isSameTurnModel(choice.model) || !isDefinedModel(choice.model)));
  const turnIdentity = async () => modelIdentity((await turnModel()).model);
  const identity = once(async () => {
    if (betweenTurns !== true) {
      return {
        ...(await turnIdentity()),
        isNativeEnabled: async () => allowsNative(await compactionChoice()),
      };
    }
    const choice = await compactionChoice();
    const allowNative = allowsNative(choice);
    if (choice?.model !== undefined && !isSameTurnModel(choice.model)) {
      return isDefinedModel(choice.model)
        ? { allowNative: false, modelId: choice.reference.id, provider: "compaction.model" }
        : { allowNative, ...modelIdentity(choice.model) };
    }
    if (allowNative) return { allowNative: true, ...(await turnIdentity()) };
    if (choice !== undefined) {
      return { allowNative: false, modelId: choice.reference.id, provider: "compaction.model" };
    }
    return { allowNative: false, ...(await turnIdentity()) };
  });
  const loadSnapshot = once(async (): Promise<CompactionStageSnapshot> => {
    if (initialSnapshot !== undefined) return initialSnapshot;
    const { draft } = await resolveStep(stepSourceOf(runtime, store));
    const [sections, table] = await Promise.all([draft.system(), draft.tools()]);
    return {
      instructions: partsOf(sections),
      tools: toPublicTools(table, store.session().rootSessionId !== undefined),
    };
  });
  const getInstructions = once(async () => (await loadSnapshot()).instructions);
  const getTools = once(async () => (await loadSnapshot()).tools);
  const defaultThreshold = agentSettings(runtime).thresholdPercent;
  const nativeCompaction = runtime.hostPorts.provider.nativeCompaction;
  const runAt = (run: DecideRun, history: readonly HarnessModelMessage[]): StrategyRun =>
    definedFields<StrategyRun>({
      abortSignal: config.abortSignal ?? new AbortController().signal,
      base: () => {
        const session = store.session();
        return harnessObserverContext(
          ctx,
          definedFields({
            history,
            outputSchema: session.outputSchema,
            sessionId: session.sessionId,
            view: store.view().projection.view,
          }),
        );
      },
      call: run.call,
      changeId: change.changeId,
      defaultThreshold,
      estimateRatio: scale,
      fixedTokens,
      getInstructions,
      getTools,
      triggerInputTokens: change.triggerInputTokens,
      getSandbox: async (options) => {
        const access = ctx.get(SandboxKey);
        return (options?.start === true ? await access?.get() : access?.peek?.()) ?? undefined;
      },
      identity,
      model: definedFields({
        contextWindowTokens: compaction.contextWindowTokens,
        maxOutputTokens: turnReference.maxOutputTokens,
        reasoning: turnReference.reasoning,
      }),
      nativeCompaction,
      overflow: run.overflow,
      recompacting: compaction.recentRewrite === true,
      requested: run.requested,
      summaryRatio: estimateRatio(compaction),
    });
  const compactLayers = stack.layers.flatMap((layer) =>
    typeof layer.definition?.compact === "function" ? [layer.definition.compact] : [],
  );
  const decide = (
    run: DecideRun,
    history: readonly HarnessModelMessage[],
    tokens: number,
    promptMessages: readonly ModelMessage[],
  ): Promise<readonly EveModelMessage[] | undefined> =>
    runOnion(
      compactLayers,
      undefined,
      async (compact, _, below) =>
        compact(
          await compactionContext(runAt(run, history), { history, promptMessages, tokens }),
          () => below(),
        ),
      (): readonly EveModelMessage[] | undefined => undefined,
    );
  const spendUsage = () => {
    const spent = summaryUsage.filter((delta) => delta !== undefined);
    const usage =
      spent.length === 0
        ? undefined
        : spent.reduce<Usage>((total, delta) => addTokenUsage(total, usageOf(delta)), NO_USAGE);
    if (usage !== undefined && betweenTurns === true) {
      const modelId = store.view().projection.view.runs[change.runId]?.modelId ?? responseModelId;
      store.setSession(markUsageReported(store.session(), usage, modelId));
    }
    return usage;
  };
  const finishChange = async (messages: readonly HarnessModelMessage[]) => {
    await store.publish(
      completeCompaction({
        changeId: change.changeId,
        responseModelId,
        runId: change.runId,
        runOpen,
        summarized: summaryUsage.length > 0,
        usage: spendUsage(),
      }),
      messages,
    );
  };

  let messages: HarnessModelMessage[];
  try {
    if (input.requested === true || overflow === true) {
      await change.open();
    }
    const kept = await decide(
      { call, overflow: overflow === true, requested: input.requested === true },
      before,
      input.size,
      input.projectedPromptMessages ?? input.promptMessages,
    );
    callFailures.forEach(throwIfSessionStreamDead);
    const next = kept === undefined ? undefined : (toAiSdkMessages(kept) as HarnessModelMessage[]);
    if (next === undefined || deepEqual(next, before)) {
      if (overflow === true) throw new CompactionOverLimitError(OVERFLOW_UNCOMPACTED_MESSAGE);
      if (change.opened) await finishChange(before);
      return undefined;
    }
    await change.open();
    const limit =
      compaction.contextWindowTokens === undefined
        ? Number.POSITIVE_INFINITY
        : Math.max(1, compaction.contextWindowTokens - fixedTokens);
    messages = checkHistory(before, next, { limit, scale });
    if (checksSessionEvents()) {
      const again = await decide(
        {
          call: () => {
            throw new Error("The compaction strategy compacts what it already returned.");
          },
          overflow: false,
          requested: false,
        },
        messages,
        estimateTokens(messages, scale) + fixedTokens,
        messages,
      );
      if (again !== undefined && !deepEqual(toAiSdkMessages(again), messages)) {
        throw new Error(
          "The compaction strategy changes what it returned when asked again. Return the history as it is when nothing needs to change.",
        );
      }
    }
  } catch (error) {
    callFailures.forEach(throwIfSessionStreamDead);
    throwIfSessionStreamDead(error);
    const usage = spendUsage();
    if (change.opened) {
      await store.publish(
        failChange(store.view().projection.view, {
          changeId: change.changeId,
          error,
          ...(usage !== undefined && { spent: { runId: change.runId, usage } }),
        }),
      );
    }
    throw error;
  }
  await finishChange(messages);
  const rewritten = changeHistory(store.session(), { rewrite: messages });
  store.setSession({ ...rewritten, compaction: { ...rewritten.compaction, recentRewrite: true } });
  return messages;
}

interface DecideRun {
  readonly call: StrategyRun["call"];
  readonly overflow: boolean;
  readonly requested: boolean;
}

export function compactedTurnInput<Message extends ModelMessage>(
  messages: readonly Message[],
): Message | undefined {
  return messages.findLast((message) => isUserModelMessage(message) && message.kind === "user");
}
