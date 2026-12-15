import type { LanguageModel, ModelMessage } from "ai";

import { estimateTokens } from "#execution/model-port/token-estimate.js";
import { SandboxKey } from "#context/keys.js";
import { changeHistory } from "#harness/session-machine/history.js";
import {
  type CompactionCallOptions,
  type RequestPrefix,
  type StrategyRun,
  compactionContext,
} from "#execution/compaction/strategy.js";
import { checkHistory } from "#execution/compaction/check.js";
import { requestPrefix } from "#execution/compaction/request-prefix.js";
import { fromAiSdkMessages, toAiSdkMessages } from "#execution/model-port/message-codec.js";
import { CompactionOverflowError } from "#shared/compaction-strategy.js";
import type { EveModelMessage } from "#shared/eve-message.js";
import { harnessContext, partsOf, toPublicTools } from "#definitions/harness/context.js";
import {
  chooseModel,
  hasStage,
  modelSnapshotOf,
  once,
  runOnion,
  sessionHarness,
  stepDraft,
  takeBlockingFailure,
} from "#definitions/harness/stack.js";
import {
  normalizeInstructionsInput,
  type HarnessCompactionCallRequest,
  type HarnessCompactionCallResult,
  type HarnessTool,
  type InstructionBlock,
} from "#shared/harness-definition.js";
import type { PublicAgentStaticModelDefinition } from "#shared/agent-definition.js";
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
import { compactionConfig } from "#execution/compaction/config.js";
import { activeTurnId } from "#harness/session-machine/view.js";
import type { CredentialedModel } from "#context/core-host.js";
import { createDirectModelCaller } from "#execution/model-port/call/direct-call.js";
import { isDefinedModel } from "#models/definition.js";
import type { RuntimeModelReference } from "#shared/agent-definition.js";
import { estimateRatio, estimateScale, getInputTokenCount } from "#execution/compaction/engine.js";
import type { Usage } from "#protocol/session-events/envelope.js";
import { nextChangeId, nextRunId } from "#protocol/session-projection.js";
import { isContextOverflowError } from "#execution/model-port/call/errors.js";
import type { TokenUsageDelta } from "#execution/model-port/call/usage.js";
import { modelIdentity } from "#execution/model-port/model-profile.js";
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

interface CompactionStageSnapshot {
  readonly instructions: readonly InstructionBlock[];
  readonly tools: Readonly<Record<string, HarnessTool>>;
}

interface HistoryBeforeCallInput {
  readonly messages: readonly HarnessModelMessage[];
  readonly promptMessages: readonly HarnessModelMessage[];
  readonly model: LanguageModel;
  readonly reference: RuntimeModelReference;
  readonly renew?: (rejection: unknown) => Promise<void>;
  readonly requestEnvelopeTokens: number;
  readonly request: RequestPrefix;
  readonly snapshot?: CompactionStageSnapshot;
  readonly overflow?: true;
}

export async function historyBeforeCall(
  runtime: StepRuntime,
  store: SessionStore,
  input: HistoryBeforeCallInput,
): Promise<HarnessModelMessage[] | undefined> {
  const prompt = validateHarnessModelMessages(input.promptMessages);
  const config = compactionConfig(store.session().compaction, input.reference, {
    messages: prompt,
    requestEnvelopeTokens: input.requestEnvelopeTokens,
  });
  return await compactUnder(runtime, store, input, prompt, config);
}

async function compactUnder(
  runtime: StepRuntime,
  store: SessionStore,
  input: HistoryBeforeCallInput,
  prompt: HarnessModelMessage[],
  config: CompactionConfig,
): Promise<HarnessModelMessage[] | undefined> {
  const previousEnvelope = config.requestEnvelopeTokens;
  const tokens = getInputTokenCount(prompt, config, input.requestEnvelopeTokens, previousEnvelope);
  const { projection } = store.view();
  const turnId = store.position().turnId;
  const change = lazyChange(runtime, store, {
    changeId: nextChangeId(projection),
    prompt,
    runId: nextRunId(projection),
    started: { kind: "compaction", trigger: { inputTokens: tokens }, turnId },
  });
  return await decideHistory(runtime, store, {
    change,
    compaction: config,
    messages: input.messages,
    overflow: input.overflow === true,
    turnLiveModel: input.model,
    turnModel: async () => ({ model: input.model, renew: input.renew }),
    turnReference: input.reference,
    promptMessages: prompt,
    request: input.request,
    requestEnvelopeTokens: input.requestEnvelopeTokens,
    size: tokens,
    ...(input.snapshot !== undefined && { snapshot: input.snapshot }),
    telemetryTurnId: activeTurnId(store.position()),
  });
}

interface LazyChange {
  readonly changeId: string;
  readonly runId: string;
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

export async function decideHistory(
  runtime: StepRuntime,
  store: SessionStore,
  input: {
    readonly betweenTurns?: true;
    readonly change: LazyChange;
    readonly compaction: CompactionConfig;
    readonly messages: readonly HarnessModelMessage[];
    readonly overflow?: boolean;
    readonly turnLiveModel?: LanguageModel;
    readonly turnModel: () => Promise<CredentialedModel>;
    readonly turnReference: RuntimeModelReference;
    readonly promptMessages: readonly HarnessModelMessage[];
    readonly request?: RequestPrefix;
    readonly requested?: boolean;
    readonly requestEnvelopeTokens: number | undefined;
    readonly size: number;
    readonly snapshot?: CompactionStageSnapshot;
    readonly telemetryTurnId?: string;
  },
): Promise<HarnessModelMessage[] | undefined> {
  const { change, compaction } = input;
  const before = validateHarnessModelMessages(input.messages);
  const summaryUsage: (TokenUsageDelta | undefined)[] = [];
  let responseModelId: string | undefined;
  let runOpen = false;
  const turnModel = once(input.turnModel);
  const stack = await sessionHarness(runtime.ctx);
  if (!hasStage(stack, "compact")) {
    if (input.overflow === true) {
      throw new CompactionOverLimitError(
        "The model rejected the request as longer than its context window, and the compaction strategy kept the history as it was.",
      );
    }
    return undefined;
  }
  const compactionChoice = once(() =>
    chooseModel(stack, runtime.ctx, {
      container: runtime.ctx,
      mode: "evaluate",
      where: {
        history: before,
        model: {
          purpose: "compaction",
          ...(input.turnLiveModel !== undefined && { turnLiveModel: input.turnLiveModel }),
          turnModel: input.turnReference,
        },
        signal: runtime.config.abortSignal,
      },
    }),
  );
  const cachedPrefixes = new Map<LanguageModel, Promise<RequestPrefix>>();
  const requestOf = (model: LanguageModel): Promise<RequestPrefix> => {
    if (input.request !== undefined) return Promise.resolve(input.request);
    let cached = cachedPrefixes.get(model);
    if (cached === undefined) {
      cached = requestPrefix(stepSourceOf(runtime, store), model);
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
    options?: CompactionCallOptions,
  ): Promise<HarnessCompactionCallResult> => {
    callFailures.forEach(throwIfSessionStreamDead);
    await openChange();
    const defaultChoice = await compactionChoice();
    const executor =
      executors.get(request.model) ??
      createDirectModelCaller(runtime, store, {
        defaultChoice,
        model: request.model,
        runId: change.runId,
        telemetryTurnId: input.telemetryTurnId,
        ...(input.turnLiveModel !== undefined && { turnLiveModel: input.turnLiveModel }),
        turnModel,
        turnReference: input.turnReference,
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
      options?.promptCache ??
      (request.instructions === undefined && request.tools === "turn" ? "turn" : "none");
    let called: Awaited<ReturnType<typeof run>>;
    try {
      called = await run({
        instructions,
        ...(request.maxOutputTokens !== undefined && { maxOutputTokens: request.maxOutputTokens }),
        ...(request.maxTextTokens !== undefined && { maxTextTokens: request.maxTextTokens }),
        messages: toAiSdkMessages(request.messages),
        promptCache,
        ...(request.providerOptions !== undefined && { providerOptions: request.providerOptions }),
        ...(request.reasoning !== undefined && { reasoning: request.reasoning }),
        ...(turnTools !== undefined && turnTools),
      });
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
  const openChange = () => change.open();
  const fixedTokens = aroundHistory(input);
  const allowsNative = (choice: Awaited<ReturnType<typeof compactionChoice>>): boolean =>
    choice === undefined ||
    (choice.reference.id === input.turnReference.id &&
      choice.reference.sourceField !== "compaction.model" &&
      (choice.model === undefined || !isDefinedModel(choice.model)));
  const turnIdentity = async () => modelIdentity((await turnModel()).model);
  const identity = once(async () => {
    if (input.betweenTurns !== true) {
      return {
        ...(await turnIdentity()),
        isNativeEnabled: async () => allowsNative(await compactionChoice()),
      };
    }
    const choice = await compactionChoice();
    if (choice === undefined) return { allowNative: true, ...(await turnIdentity()) };
    const allowNative = allowsNative(choice);
    if (choice.model !== undefined && !isDefinedModel(choice.model)) {
      return { allowNative, ...modelIdentity(choice.model) };
    }
    if (allowNative) return { allowNative: true, ...(await turnIdentity()) };
    return {
      allowNative: false,
      modelId: choice.reference.id,
      provider: "compaction.model",
    };
  });
  const loadSnapshot = once(async (): Promise<CompactionStageSnapshot> => {
    if (input.snapshot !== undefined) return input.snapshot;
    const draft = await stepDraft(stepSourceOf(runtime, store));
    return {
      instructions: partsOf(await draft.system()),
      tools: toPublicTools(await draft.tools()),
    };
  });
  const baseFor = (history: readonly HarnessModelMessage[]) => async () => {
    const { instructions, tools } = await loadSnapshot();
    return harnessContext(runtime.ctx, {
      history,
      instructions,
      model: modelSnapshotOf(input.turnReference),
      sessionId: store.session().sessionId,
      tools,
      view: store.view().projection.view,
    });
  };
  const defaultThreshold = agentSettings(runtime).thresholdPercent;
  const runAt = (run: DecideRun, history: readonly HarnessModelMessage[]): StrategyRun => ({
    abortSignal: runtime.config.abortSignal ?? new AbortController().signal,
    base: baseFor(history),
    call: run.call,
    ...(defaultThreshold !== undefined && { defaultThreshold }),
    estimateRatio: estimateScale(compaction),
    fixedTokens,
    getSandbox: async (options) => {
      const access = runtime.ctx.get(SandboxKey);
      return (options?.start === true ? await access?.get() : access?.peek?.()) ?? undefined;
    },
    identity,
    overflow: run.overflow,
    requested: run.requested,
    summaryRatio: estimateRatio(compaction),
    model: {
      ...(compaction.contextWindowTokens !== undefined && {
        contextWindowTokens: compaction.contextWindowTokens,
      }),
      ...(input.turnReference.maxOutputTokens !== undefined && {
        maxOutputTokens: input.turnReference.maxOutputTokens,
      }),
      ...(input.turnReference.reasoning !== undefined && {
        reasoning: input.turnReference.reasoning,
      }),
    },
    recompacting: compaction.recentRewrite === true,
  });
  const compactLayers = stack.layers.flatMap((layer) =>
    typeof layer.definition?.compact === "function" ? [layer.definition.compact] : [],
  );
  const decide = (
    run: DecideRun,
    history: readonly HarnessModelMessage[],
    tokens: number,
  ): Promise<readonly EveModelMessage[] | undefined> =>
    runOnion(
      compactLayers,
      undefined,
      async (compact, _, below) =>
        compact(await compactionContext(runAt(run, history), { history, tokens }), () => below()),
      (): readonly EveModelMessage[] | undefined => undefined,
    );
  const attempt = async (): Promise<HarnessModelMessage[] | undefined> => {
    const kept = await decide(
      {
        call,
        overflow: input.overflow === true,
        requested: input.requested === true,
      },
      before,
      input.size,
    );
    callFailures.forEach(throwIfSessionStreamDead);
    if (kept === undefined) return undefined;
    const next = toAiSdkMessages(kept) as HarnessModelMessage[];
    if (deepEqual(next, before)) return undefined;
    await openChange();
    const checked = checkHistory(before, next, {
      limit: fitLimit(input),
    });
    await assertFixpoint(
      checked,
      (history, tokens) =>
        decide(
          {
            call: refuseCall,
            overflow: false,
            requested: false,
          },
          history,
          tokens,
        ),
      input,
    );
    return checked;
  };

  const failOpenChange = async (error: unknown) => {
    const usage = summaryUsageOf(summaryUsage);
    countSummaryUsage(store, input.betweenTurns, usage);
    if (change.opened) {
      await store.publish(
        failChange(store.view().projection.view, {
          changeId: change.changeId,
          error,
          ...(usage !== undefined && { spent: { runId: change.runId, usage } }),
        }),
      );
    }
  };

  let messages: HarnessModelMessage[];
  try {
    const kept = await attempt();
    if (kept === undefined) {
      if (input.overflow === true) {
        throw new CompactionOverLimitError(
          "The model rejected the request as longer than its context window, and the compaction strategy kept the history as it was.",
        );
      }
      if (change.opened)
        await settleChange(store, { ...input, responseModelId, runOpen, summaryUsage }, before);
      return undefined;
    }
    messages = kept;
  } catch (error) {
    callFailures.forEach(throwIfSessionStreamDead);
    throwIfSessionStreamDead(error);
    await failOpenChange(error);
    throw error;
  }
  await settleChange(store, { ...input, responseModelId, runOpen, summaryUsage }, messages);
  const rewritten = changeHistory(store.session(), { rewrite: messages });
  store.setSession({ ...rewritten, compaction: { ...rewritten.compaction, recentRewrite: true } });
  return messages;
}

interface DecideRun {
  readonly call: StrategyRun["call"];
  readonly overflow: boolean;
  readonly requested: boolean;
}

function refuseCall(): never {
  throw new Error("The compaction strategy compacts what it already returned.");
}

function fitLimit(input: {
  readonly compaction: CompactionConfig;
  readonly messages: readonly HarnessModelMessage[];
  readonly promptMessages: readonly HarnessModelMessage[];
  readonly requestEnvelopeTokens: number | undefined;
}): number {
  const window = input.compaction.contextWindowTokens;
  if (window === undefined) return Number.POSITIVE_INFINITY;
  return Math.max(1, window / estimateScale(input.compaction) - aroundHistory(input));
}

function aroundHistory(input: {
  readonly messages: readonly HarnessModelMessage[];
  readonly promptMessages: readonly HarnessModelMessage[];
  readonly requestEnvelopeTokens: number | undefined;
}): number {
  const around = Math.max(0, estimateTokens(input.promptMessages) - estimateTokens(input.messages));
  return (input.requestEnvelopeTokens ?? 0) + around;
}

async function assertFixpoint(
  history: HarnessModelMessage[],
  again: (
    history: readonly HarnessModelMessage[],
    tokens: number,
  ) => Promise<readonly EveModelMessage[] | undefined>,
  input: {
    readonly compaction: CompactionConfig;
    readonly messages: readonly HarnessModelMessage[];
    readonly promptMessages: readonly HarnessModelMessage[];
    readonly requestEnvelopeTokens: number | undefined;
  },
): Promise<void> {
  if (!checksSessionEvents()) return;
  const kept = await again(
    history,
    estimateTokens(history) * estimateScale(input.compaction) + aroundHistory(input),
  );
  if (kept !== undefined && !deepEqual(toAiSdkMessages(kept), history)) {
    throw new Error(
      "The compaction strategy changes what it returned when asked again. Return the history as it is when nothing needs to change.",
    );
  }
}

async function settleChange(
  store: SessionStore,
  input: {
    readonly betweenTurns?: true;
    readonly change: LazyChange;
    readonly responseModelId: string | undefined;
    readonly runOpen: boolean;
    readonly summaryUsage: readonly (TokenUsageDelta | undefined)[];
  },
  messages: readonly HarnessModelMessage[],
): Promise<void> {
  const { change } = input;
  const usage = summaryUsageOf(input.summaryUsage);
  countSummaryUsage(store, input.betweenTurns, usage);
  await store.publish(
    completeCompaction({
      changeId: change.changeId,
      responseModelId: input.responseModelId,
      runId: change.runId,
      runOpen: input.runOpen,
      summarized: input.summaryUsage.length > 0,
      usage,
    }),
    messages,
  );
}

function countSummaryUsage(
  store: SessionStore,
  betweenTurns: true | undefined,
  usage: Usage | undefined,
) {
  if (usage !== undefined && betweenTurns === true) {
    store.setSession(markUsageReported(store.session(), usage));
  }
}

function summaryUsageOf(deltas: readonly (TokenUsageDelta | undefined)[]): Usage | undefined {
  const spent = deltas.filter((delta) => delta !== undefined);
  if (spent.length === 0) return undefined;
  return spent.reduce<Usage>((total, delta) => addTokenUsage(total, usageOf(delta)), NO_USAGE);
}

export function compactedTurnInput<Message extends ModelMessage>(
  messages: readonly Message[],
): Message | undefined {
  return messages.findLast((message) => isUserModelMessage(message) && message.kind === "user");
}
