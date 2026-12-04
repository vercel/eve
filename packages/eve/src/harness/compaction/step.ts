import { type LanguageModel, type ModelMessage, streamText, type ToolSet } from "ai";

import { estimateTokens } from "#harness/token-estimate.js";
import { createLogger, logError } from "#internal/logging.js";
import { AuthKey, ModelMaxOutputTokensKey } from "#context/keys.js";
import { changeHistory } from "#harness/session-machine/history.js";
import {
  type RequestInstructions,
  type RequestPrefix,
  type StrategyRun,
  compactionContext,
} from "#harness/compaction/strategy.js";
import { checkHistory } from "#harness/compaction/check.js";
import { requestPrefix } from "#harness/compaction/request-prefix.js";
import {
  type CompactionCallRequest,
  type CompactionCallResult,
  CompactionOverflowError,
} from "#shared/compaction-strategy.js";
import type { StoredHistoryMessage } from "#shared/history-message.js";
import { defaultCompaction } from "#public/experimental/compaction/default.js";
import type { JsonObject } from "#shared/json.js";
import type { PublicAgentStaticModelDefinition } from "#shared/agent-definition.js";
import { checksSessionEvents } from "#shared/dev-checks.js";
import { CompactionOverLimitError } from "#shared/compaction-over-limit-error.js";
import { hydrateSandboxAttachments } from "#harness/attachment-staging.js";
import { type CompactionConfig, type StepResult } from "#harness/types.js";
import {
  type HarnessModelMessage,
  isUserModelMessage,
  validateHarnessModelMessages,
} from "#harness/messages.js";
import { type Step, stepReference } from "#harness/step/context.js";
import { agentSettings } from "#execution/effective-agent-config.js";
import { compactionConfig } from "#harness/compaction/config.js";
import { activeTurnId } from "#harness/session-machine/view.js";
import {
  buildGatewayAttributionHeaders,
  resolveEffectiveRuntimeModel,
  withGatewayTraceContext,
} from "#harness/model-call/model.js";
import { type CredentialedModel, credentialedModel } from "#harness/model-call/credential.js";
import type { RuntimeModelReference } from "#runtime/agent/bootstrap.js";
import type { RuntimeModel } from "#runtime/agent/resolve-model.js";
import { estimateRatio, estimateScale, getInputTokenCount } from "#harness/compaction/engine.js";
import { takeBlockingFailure } from "#definitions/kernel.js";
import type { ModelChoice } from "#definitions/model.js";
import { chooseCompactionModel, hasDynamicCompactionModel } from "#definitions/step.js";
import type { ContextContainer } from "#context/container.js";
import { isDeepStrictEqual } from "node:util";
import type { Usage } from "#protocol/session-events/envelope.js";
import { nextChangeId, nextRunId } from "#protocol/session-projection.js";
import {
  isContextOverflowError,
  normalizeModelStreamError,
  rejectsCredential,
} from "#harness/model-call/errors.js";
import {
  nextMaxOutputTokensOverride,
  resolveMaxOutputTokens,
} from "#harness/model-call/recovery.js";
import { runModelCallWithRetries } from "#harness/model-call/retry.js";
import {
  extractGatewayCostUsd,
  extractTokenUsageDelta,
  gatewayModelId,
  type TokenUsageDelta,
} from "#harness/model-call/usage.js";
import {
  modelIdentity,
  resolveModelProfile,
  prepareNativeCompactionRequest,
} from "#harness/model-profile.js";
import { markUsageReported, NO_USAGE } from "#harness/session-usage.js";
import { addTokenUsage } from "#shared/token-usage-math.js";
import { controlDeliveryFor } from "#harness/session-machine/transitions.js";
import { usageOf } from "#harness/facts.js";
import {
  completeCompaction,
  failChange,
  startChange,
  startSummaryRun,
} from "#harness/session-machine/context-changes.js";
import { admitControl, settleDelivery } from "#harness/session-machine/deliveries.js";
import { resolveCallProviderOptions } from "#harness/provider-safety.js";
import { throwIfSessionStreamDead } from "#harness/session-stream-write-error.js";

const log = createLogger("harness.tool-loop");
const DYNAMIC_COMPACTION_MODEL = "compaction.model";
export async function compactHistory(step: Step): Promise<StepResult> {
  const { config } = step;
  const delivery = controlDeliveryFor(step.view(), config.controlDelivery);
  const { deliveryId } = delivery;
  if (step.session.history.length === 0) {
    await step.apply(admitControl(delivery, "compact", { applied: true }));
    return { next: null, session: step.session };
  }
  const messages = validateHarnessModelMessages(step.session.history);
  await step.apply(admitControl(delivery, "compact"), messages);
  const { projection } = step.view();
  const change = lazyChange(step, {
    changeId: nextChangeId(projection),
    prompt: messages,
    runId: nextRunId(projection),
    started: { cause: { deliveryId }, kind: "compaction" },
  });
  let outcome: "applied" | "failed" = "applied";
  try {
    const resolvedModel = await resolveEffectiveRuntimeModel(step, {
      abortSignal: config.abortSignal,
      conversation: messages,
    });
    step.model = resolvedModel.choice;
    const compaction = compactionConfig(step);
    await decideHistory(step, {
      compaction,
      betweenTurns: true,
      change,
      messages,
      turnModel: () => credentialedModel(resolvedModel.model),
      promptMessages: messages,
      requested: true,
      requestEnvelopeTokens: compaction.requestEnvelopeTokens,
      size: getInputTokenCount(
        messages,
        compaction,
        compaction.requestEnvelopeTokens,
        compaction.requestEnvelopeTokens,
      ),
    });
  } catch (error) {
    outcome = "failed";
    logError(log, "manual session compaction failed", error, {
      sessionId: step.session.sessionId,
    });
  }
  const reason = outcome === "failed" ? "compaction-failed" : undefined;
  await step.apply(settleDelivery(deliveryId, outcome, reason));
  return { next: null, session: step.session };
}

interface HistoryBeforeCallInput {
  readonly messages: readonly HarnessModelMessage[];
  readonly promptMessages: readonly HarnessModelMessage[];
  readonly model: LanguageModel;
  readonly renew?: (rejection: unknown) => Promise<void>;
  readonly requestEnvelopeTokens: number;
  readonly request: RequestPrefix;
  readonly overflow?: true;
}

export async function historyBeforeCall(
  step: Step,
  input: HistoryBeforeCallInput,
): Promise<HarnessModelMessage[] | undefined> {
  const prompt = validateHarnessModelMessages(input.promptMessages);
  const config = compactionConfig(step, {
    messages: prompt,
    requestEnvelopeTokens: input.requestEnvelopeTokens,
  });
  return await compactUnder(step, input, prompt, config);
}

async function compactUnder(
  step: Step,
  input: HistoryBeforeCallInput,
  prompt: HarnessModelMessage[],
  config: CompactionConfig,
): Promise<HarnessModelMessage[] | undefined> {
  const previousEnvelope = config.requestEnvelopeTokens;
  const tokens = getInputTokenCount(prompt, config, input.requestEnvelopeTokens, previousEnvelope);
  const { projection } = step.view();
  const turnId = step.position().turnId;
  const change = lazyChange(step, {
    changeId: nextChangeId(projection),
    prompt,
    runId: nextRunId(projection),
    started: { kind: "compaction", trigger: { inputTokens: tokens }, turnId },
  });
  return await decideHistory(step, {
    change,
    compaction: config,
    messages: input.messages,
    overflow: input.overflow === true,
    turnModel: async () => ({ model: input.model, renew: input.renew }),
    promptMessages: prompt,
    request: input.request,
    requestEnvelopeTokens: input.requestEnvelopeTokens,
    size: tokens,
    telemetryTurnId: activeTurnId(step.position()),
  });
}

interface LazyChange {
  readonly changeId: string;
  readonly runId: string;
  readonly opened: boolean;
  open(): Promise<void>;
}

function lazyChange(
  step: Step,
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
      await step.publish(startChange({ changeId: input.changeId, ...input.started }), input.prompt);
      const captureFailure = takeBlockingFailure(step.ctx);
      if (captureFailure !== undefined) throw captureFailure;
    },
  };
}

async function decideHistory(
  step: Step,
  input: {
    readonly betweenTurns?: true;
    readonly change: LazyChange;
    readonly compaction: CompactionConfig;
    readonly messages: readonly HarnessModelMessage[];
    readonly overflow?: boolean;
    readonly turnModel: () => Promise<CredentialedModel>;
    readonly promptMessages: readonly HarnessModelMessage[];
    readonly request?: RequestPrefix;
    readonly requested?: boolean;
    readonly requestEnvelopeTokens: number | undefined;
    readonly size: number;
    readonly telemetryTurnId?: string;
  },
): Promise<HarnessModelMessage[] | undefined> {
  const { change, compaction } = input;
  const before = validateHarnessModelMessages(input.messages);
  const summaryUsage: (TokenUsageDelta | undefined)[] = [];
  let runOpen = false;
  const turnModel = once(input.turnModel);
  const requestOf = once(
    async (): Promise<RequestPrefix> =>
      input.request ?? (await requestPrefix(step, (await turnModel()).model)),
  );
  const callFailures: unknown[] = [];
  const settings = agentSettings(step);
  const dynamicModel = once(() => hasDynamicCompactionModel(step.ctx as ContextContainer));
  const dynamicChoice = once(() =>
    chooseCompactionModel(step.ctx as ContextContainer, {
      abortSignal: step.config.abortSignal,
      conversation: input.messages,
    }),
  );
  const executors = new Map<
    PublicAgentStaticModelDefinition | undefined,
    ReturnType<typeof modelExecutor>
  >();
  const call = async (request: CompactionCallRequest): Promise<CompactionCallResult> => {
    callFailures.forEach(throwIfSessionStreamDead);
    await openChange();
    const executor =
      executors.get(request.model) ??
      modelExecutor(
        step,
        { ...input, dynamicChoice, turnModel },
        request.model,
        settings.compactionModel,
      );
    executors.set(request.model, executor);
    const { modelId, run } = await executor;
    await openRun(modelId);
    const system =
      request.system === undefined ? (await requestOf()).instructions : request.system || undefined;
    let called: Awaited<ReturnType<typeof run>>;
    try {
      called = await run({
        messages: await hydrateSandboxAttachments(request.messages as HarnessModelMessage[]),
        promptCache: request.promptCache,
        providerOptions: request.providerOptions,
        system,
        ...(request.tools === "turn" && { tools: (await requestOf()).tools }),
      });
    } catch (error) {
      callFailures.push(error);
      if (isContextOverflowError(error)) throw new CompactionOverflowError({ cause: error });
      throw error;
    }
    summaryUsage.push(called.usage);
    return {
      messages: validateHarnessModelMessages(called.messages) as StoredHistoryMessage[],
      text: called.text,
    };
  };
  const openRun = async (modelId: string) => {
    if (runOpen) return;
    runOpen = true;
    await step.publish(
      startSummaryRun({ changeId: change.changeId, modelId, runId: change.runId }),
    );
  };
  const openChange = () => change.open();
  const strategy = settings.compactionStrategy;
  const builtInModel = once(async () =>
    settings.compactionModel !== undefined
      ? settings.compactionModel.id
      : (await dynamicModel())
        ? DYNAMIC_COMPACTION_MODEL
        : undefined,
  );
  const builtIn = once(async () => {
    const model = await builtInModel();
    return defaultCompaction({
      ...(model !== undefined && { model }),
      threshold: settings.thresholdPercent,
    });
  });
  const fixedTokens = fixedPartTokens(input);
  const turnIdentity = async () => modelIdentity((await turnModel()).model);
  const builtInIdentity = async () => {
    const model = await builtInModel();
    return model === undefined
      ? await turnIdentity()
      : { modelId: model, provider: "compaction.model" };
  };
  const runAt = (run: DecideRun, identity: StrategyRun["identity"]): StrategyRun => ({
    abortSignal: step.config.abortSignal ?? new AbortController().signal,
    call: run.call,
    estimateRatio: estimateScale(compaction),
    fixedTokens,
    identity,
    overflow: run.overflow,
    requested: run.requested,
    summaryRatio: estimateRatio(compaction),
    model: {
      ...(compaction.contextWindowTokens !== undefined && {
        contextWindowTokens: compaction.contextWindowTokens,
      }),
      ...(stepReference(step).maxOutputTokens !== undefined && {
        maxOutputTokens: stepReference(step).maxOutputTokens,
      }),
    },
    recompacting: compaction.recentRewrite === true,
    sessionId: step.session.sessionId,
  });
  const decide = async (
    run: DecideRun,
    history: readonly HarnessModelMessage[],
    tokens: number,
  ): Promise<readonly StoredHistoryMessage[] | undefined> => {
    const below = once(async () =>
      (await builtIn())(await compactionContext(runAt(run, builtInIdentity), { history, tokens })),
    );
    return strategy === undefined
      ? await below()
      : await strategy(
          await compactionContext(runAt(run, turnIdentity), { history, tokens }),
          below,
        );
  };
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
    if (kept === undefined || isDeepStrictEqual(kept, before)) return undefined;
    await openChange();
    const checked = checkHistory(before, kept, { limit: fitLimit(input) });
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
    countSummaryUsage(step, input.betweenTurns, usage);
    if (change.opened) {
      await step.publish(
        failChange(step.view().projection.view, {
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
      if (change.opened) await settleChange(step, { ...input, runOpen, summaryUsage }, before);
      return undefined;
    }
    messages = kept;
  } catch (error) {
    callFailures.forEach(throwIfSessionStreamDead);
    throwIfSessionStreamDead(error);
    await failOpenChange(error);
    throw error;
  }
  await settleChange(step, { ...input, runOpen, summaryUsage }, messages);
  const rewritten = changeHistory(step.session, { rewrite: messages });
  step.session = { ...rewritten, compaction: { ...rewritten.compaction, recentRewrite: true } };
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

function once<T>(produce: () => Promise<T>): () => Promise<T> {
  let value: Promise<T> | undefined;
  return () => (value ??= produce());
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
  ) => Promise<readonly HarnessModelMessage[] | undefined>,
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
  if (kept !== undefined && !isDeepStrictEqual(kept, history)) {
    throw new Error(
      "The compaction strategy changes what it returned when asked again. Return the history as it is when nothing needs to change.",
    );
  }
}

async function settleChange(
  step: Step,
  input: {
    readonly betweenTurns?: true;
    readonly change: LazyChange;
    readonly runOpen: boolean;
    readonly summaryUsage: readonly (TokenUsageDelta | undefined)[];
  },
  messages: readonly HarnessModelMessage[],
): Promise<void> {
  const { change } = input;
  const usage = summaryUsageOf(input.summaryUsage);
  countSummaryUsage(step, input.betweenTurns, usage);
  await step.publish(
    completeCompaction({
      changeId: change.changeId,
      runId: change.runId,
      runOpen: input.runOpen,
      summarized: input.summaryUsage.length > 0,
      usage,
    }),
    messages,
  );
}

function fixedPartTokens(input: {
  readonly messages: readonly HarnessModelMessage[];
  readonly promptMessages: readonly HarnessModelMessage[];
  readonly requestEnvelopeTokens: number | undefined;
}): number {
  const protectedTokens = Math.max(
    0,
    estimateTokens(input.promptMessages) - estimateTokens(input.messages),
  );
  return (input.requestEnvelopeTokens ?? 0) + protectedTokens;
}

async function compactionModel(
  step: Step,
  reference: RuntimeModelReference,
  live: RuntimeModel | undefined,
): Promise<CredentialedModel> {
  return await credentialedModel(live ?? (await step.config.resolveModel(reference)));
}

interface ModelRequest {
  readonly messages: ModelMessage[];
  readonly tools?: ToolSet;
  readonly system: RequestInstructions;
  readonly providerOptions?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly promptCache?: "turn" | "none";
}

async function modelExecutor(
  step: Step,
  input: {
    readonly change: { readonly runId: string };
    readonly dynamicChoice: () => Promise<ModelChoice | undefined>;
    readonly turnModel: () => Promise<CredentialedModel>;
    readonly telemetryTurnId?: string;
  },
  which: PublicAgentStaticModelDefinition | undefined,
  defaultReference: RuntimeModelReference | undefined,
): Promise<{
  readonly modelId: string;
  run(prompt: ModelRequest): ReturnType<typeof streamCompactionCall>;
}> {
  const { config, session } = step;
  const turnReference = stepReference(step);
  const dynamic = which === DYNAMIC_COMPACTION_MODEL;
  const chosen = dynamic ? await input.dynamicChoice() : undefined;
  const reference: RuntimeModelReference | undefined = dynamic
    ? (chosen?.reference ?? turnReference)
    : typeof which === "string"
      ? defaultReference?.id === which
        ? defaultReference
        : { id: which }
      : which !== undefined
        ? undefined
        : turnReference;
  const { model, renew } =
    which !== undefined && typeof which !== "string"
      ? { model: which as LanguageModel, renew: undefined }
      : reference === turnReference
        ? await input.turnModel()
        : await compactionModel(step, reference!, chosen?.model);
  const profile = resolveModelProfile(model);
  const callFor = (providerOptions: ModelRequest["providerOptions"]) => {
    const attempt = step.instrumentation?.prepareAttempt({
      attempt: 0,
      runId: input.change.runId,
      runtimeContext: {
        "eve.compaction.request":
          profile.nativeCompaction?.isTrigger(providerOptions) === true ? "native" : "summary",
      },
      ...(input.telemetryTurnId !== undefined && { turnId: input.telemetryTurnId }),
    });
    return {
      abortSignal: config.abortSignal,
      headers: buildGatewayAttributionHeaders(profile, config.runtimeIdentity),
      model: withGatewayTraceContext(
        model,
        profile,
        step.instrumentation?.gatewayTraceContextHeaders,
      ),
      onLanguageModelCallEnd: attempt?.onLanguageModelCallEnd,
      telemetry: attempt?.telemetry,
    };
  };
  const retryScope = { sessionId: session.sessionId, turnId: step.position().turnId };
  let maxOutputTokensOverride =
    reference === undefined ? undefined : step.ctx.get(ModelMaxOutputTokensKey)?.[reference.id];
  const run = async (prompt: ModelRequest) => {
    const { promptCache, providerOptions, tools, ...rest } = prompt;
    const call = callFor(providerOptions);
    const callProviderOptions = resolveCallProviderOptions({
      auth: step.ctx.get(AuthKey) ?? null,
      profile,
      ...(promptCache !== "turn" && { promptCache: "none" as const }),
      providerOptions: reference?.providerOptions,
      session,
    }) as Parameters<typeof streamText>[0]["providerOptions"];
    for (;;) {
      const maxOutputTokens = resolveMaxOutputTokens(
        reference?.contextWindowTokens,
        estimateTokens(prompt.system ?? "") + estimateTokens(prompt.messages),
        maxOutputTokensOverride,
        COMPACTION_SUMMARY_MAX_OUTPUT_TOKENS,
      );
      try {
        return await runModelCallWithRetries(
          () =>
            streamCompactionCall({
              ...call,
              ...rest,
              ...(maxOutputTokens !== undefined && { maxOutputTokens }),
              ...prepareNativeCompactionRequest(profile, {
                messages: rest.messages,
                providerOptions: mergeProviderOptions(callProviderOptions, providerOptions) as
                  | Record<string, JsonObject>
                  | undefined,
              }),
              ...(tools !== undefined && { tools: withoutExecutors(tools) }),
            }),
          retryScope,
          config.abortSignal,
        );
      } catch (error) {
        if (renew !== undefined && rejectsCredential(error)) {
          await renew(error);
          continue;
        }
        const adjustment = nextMaxOutputTokensOverride(
          error,
          maxOutputTokensOverride,
          maxOutputTokens,
        );
        if (adjustment === undefined) throw error;
        log.warn("compaction model rejected maxOutputTokens; retrying with adjusted cap", {
          ...retryScope,
          maxAllowed: adjustment.next,
        });
        maxOutputTokensOverride = adjustment.next;
        if (reference !== undefined) {
          const previous = step.ctx.get(ModelMaxOutputTokensKey) ?? {};
          step.ctx.set(ModelMaxOutputTokensKey, { ...previous, [reference.id]: adjustment.next });
        }
      }
    }
  };
  return { modelId: gatewayModelId(model) ?? "unknown", run };
}

function mergeProviderOptions(
  base: Parameters<typeof streamText>[0]["providerOptions"],
  extra: ModelRequest["providerOptions"],
): Parameters<typeof streamText>[0]["providerOptions"] {
  if (extra === undefined) return base;
  const merged: Record<string, Record<string, unknown>> = { ...base };
  for (const [provider, options] of Object.entries(extra)) {
    merged[provider] = { ...merged[provider], ...options };
  }
  return merged as Parameters<typeof streamText>[0]["providerOptions"];
}

function withoutExecutors(tools: ToolSet): ToolSet {
  return Object.fromEntries(
    Object.entries(tools).map(([name, tool]) => [name, { ...tool, execute: undefined }]),
  ) as ToolSet;
}

function countSummaryUsage(step: Step, betweenTurns: true | undefined, usage: Usage | undefined) {
  if (usage !== undefined && betweenTurns === true) {
    step.session = markUsageReported(step.session, usage);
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

const COMPACTION_SUMMARY_MAX_OUTPUT_TOKENS = 8_192;
const COMPACTION_SUMMARY_TIMEOUT_MS = 10 * 60_000;

async function streamCompactionCall(
  input: Omit<ModelRequest, "providerOptions"> &
    Pick<
      Parameters<typeof streamText>[0],
      | "abortSignal"
      | "headers"
      | "model"
      | "onLanguageModelCallEnd"
      | "providerOptions"
      | "telemetry"
    > & { readonly maxOutputTokens?: number },
): Promise<{
  readonly finishReason: string;
  readonly messages: ModelMessage[];
  readonly text: string;
  readonly usage: TokenUsageDelta | undefined;
}> {
  const { maxOutputTokens, ...rest } = input;
  const result = streamText({
    ...rest,
    ...(maxOutputTokens !== undefined && { maxOutputTokens }),
    onError: () => {},
    timeout: {
      chunkMs: COMPACTION_SUMMARY_TIMEOUT_MS,
      firstChunkMs: COMPACTION_SUMMARY_TIMEOUT_MS,
    },
  });
  for await (const part of result.fullStream) {
    if (part.type === "error") throw normalizeModelStreamError(part.error);
  }
  const [text, finishReason, usage, providerMetadata, response] = await Promise.all([
    result.text,
    result.finishReason,
    result.usage,
    result.providerMetadata,
    result.response,
  ]);
  return {
    finishReason,
    messages: response.messages,
    text,
    usage: extractTokenUsageDelta({ costUsd: extractGatewayCostUsd(providerMetadata), usage }),
  };
}
