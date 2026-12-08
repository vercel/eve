import { type LanguageModel, type ModelMessage, streamText, type ToolSet } from "ai";

import { estimateTokens } from "#execution/model-port/token-estimate.js";
import { stripInlineImages } from "#harness/strip-inline-images.js";
import { createLogger, logError } from "#internal/logging.js";
import { AuthKey, ModelMaxOutputTokensKey } from "#context/keys.js";
import { changeHistory } from "#harness/session-machine/history.js";
import {
  type RequestInstructions,
  type RequestPrefix,
  type StrategyRun,
  compactionContext,
} from "#execution/compaction/strategy.js";
import { checkHistory } from "#execution/compaction/check.js";
import { requestPrefix } from "#execution/compaction/request-prefix.js";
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
import { hydrateSandboxAttachments } from "#execution/attachments/staging.js";
import { type CompactionConfig, type StepResult } from "#harness/types.js";
import {
  type HarnessModelMessage,
  isUserModelMessage,
  validateHarnessModelMessages,
} from "#harness/messages.js";
import { stepSourceOf, type SessionStore, type StepRuntime } from "#execution/step-session.js";
import { agentSettings } from "#execution/effective-agent-config.js";
import { compactionConfig } from "#execution/compaction/config.js";
import { activeTurnId } from "#harness/session-machine/view.js";
import {
  buildGatewayAttributionHeaders,
  resolveEffectiveRuntimeModel,
  withGatewayTraceContext,
} from "#execution/model-port/call/model.js";
import {
  type CredentialedModel,
  credentialedModel,
} from "#execution/model-port/call/credential.js";
import type { RuntimeModelReference } from "#runtime/agent/bootstrap.js";
import { estimateRatio, estimateScale, getInputTokenCount } from "#execution/compaction/engine.js";
import { takeBlockingFailure } from "#definitions/kernel.js";
import { isDeepStrictEqual } from "node:util";
import type { Usage } from "#protocol/session-events/envelope.js";
import { nextChangeId, nextRunId } from "#protocol/session-projection.js";
import {
  isContextOverflowError,
  isImageRejectionError,
  normalizeModelStreamError,
  rejectsCredential,
} from "#execution/model-port/call/errors.js";
import {
  nextMaxOutputTokensOverride,
  resolveMaxOutputTokens,
} from "#execution/model-port/call/recovery.js";
import { runModelCallWithRetries } from "#execution/model-port/call/retry.js";
import {
  extractGatewayCostUsd,
  extractTokenUsageDelta,
  gatewayModelId,
  type TokenUsageDelta,
} from "#execution/model-port/call/usage.js";
import {
  modelIdentity,
  resolveModelProfile,
  prepareNativeCompactionRequest,
} from "#execution/model-port/model-profile.js";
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
import { resolveCallProviderOptions } from "#execution/model-port/provider-safety.js";
import { throwIfSessionStreamDead } from "#harness/session-stream-write-error.js";

const log = createLogger("harness.tool-loop");
export async function compactHistory(
  runtime: StepRuntime,
  store: SessionStore,
): Promise<StepResult> {
  const { config } = runtime;
  const delivery = controlDeliveryFor(store.view(), config.controlDelivery);
  const { deliveryId } = delivery;
  if (store.session().history.length === 0) {
    await store.apply(admitControl(delivery, "compact", { applied: true }));
    return { next: null, session: store.session() };
  }
  const messages = validateHarnessModelMessages(store.session().history);
  await store.apply(admitControl(delivery, "compact"), messages);
  const { projection } = store.view();
  const change = lazyChange(runtime, store, {
    changeId: nextChangeId(projection),
    prompt: messages,
    runId: nextRunId(projection),
    started: { cause: { deliveryId }, kind: "compaction" },
  });
  let outcome: "applied" | "failed" = "applied";
  try {
    const resolvedModel = await resolveEffectiveRuntimeModel(stepSourceOf(runtime, store), {
      abortSignal: config.abortSignal,
      conversation: messages,
    });
    const turnReference = resolvedModel.choice.reference;
    const compaction = compactionConfig(store.session().compaction, turnReference);
    await decideHistory(runtime, store, {
      compaction,
      betweenTurns: true,
      change,
      messages,
      turnModel: () => credentialedModel(resolvedModel.model),
      turnReference,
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
      sessionId: store.session().sessionId,
    });
  }
  const reason = outcome === "failed" ? "compaction-failed" : undefined;
  await store.apply(settleDelivery(deliveryId, outcome, reason));
  return { next: null, session: store.session() };
}

interface HistoryBeforeCallInput {
  readonly messages: readonly HarnessModelMessage[];
  readonly promptMessages: readonly HarnessModelMessage[];
  readonly model: LanguageModel;
  readonly reference: RuntimeModelReference;
  readonly renew?: (rejection: unknown) => Promise<void>;
  readonly requestEnvelopeTokens: number;
  readonly request: RequestPrefix;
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
    turnModel: async () => ({ model: input.model, renew: input.renew }),
    turnReference: input.reference,
    promptMessages: prompt,
    request: input.request,
    requestEnvelopeTokens: input.requestEnvelopeTokens,
    size: tokens,
    telemetryTurnId: activeTurnId(store.position()),
  });
}

interface LazyChange {
  readonly changeId: string;
  readonly runId: string;
  readonly opened: boolean;
  open(): Promise<void>;
}

function lazyChange(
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

async function decideHistory(
  runtime: StepRuntime,
  store: SessionStore,
  input: {
    readonly betweenTurns?: true;
    readonly change: LazyChange;
    readonly compaction: CompactionConfig;
    readonly messages: readonly HarnessModelMessage[];
    readonly overflow?: boolean;
    readonly turnModel: () => Promise<CredentialedModel>;
    readonly turnReference: RuntimeModelReference;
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
      input.request ??
      (await requestPrefix(stepSourceOf(runtime, store), (await turnModel()).model)),
  );
  const callFailures: unknown[] = [];
  const settings = agentSettings(runtime);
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
        runtime,
        store,
        { ...input, turnModel },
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
        maxTextTokens: request.maxTextTokens,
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
      finishReason: called.finishReason,
      messages: validateHarnessModelMessages(called.messages) as StoredHistoryMessage[],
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
  const strategy = settings.compactionStrategy;
  const builtIn = defaultCompaction({
    ...(settings.compactionModel !== undefined && { model: settings.compactionModel.id }),
    threshold: settings.thresholdPercent,
  });
  const fixedTokens = fixedPartTokens(input);
  const turnIdentity = async () => modelIdentity((await turnModel()).model);
  const builtInIdentity = async () =>
    settings.compactionModel === undefined
      ? turnIdentity()
      : { modelId: settings.compactionModel.id, provider: "compaction.model" };
  const runAt = (run: DecideRun, identity: StrategyRun["identity"]): StrategyRun => ({
    abortSignal: runtime.config.abortSignal ?? new AbortController().signal,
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
      ...(input.turnReference.maxOutputTokens !== undefined && {
        maxOutputTokens: input.turnReference.maxOutputTokens,
      }),
    },
    recompacting: compaction.recentRewrite === true,
    sessionId: store.session().sessionId,
  });
  const decide = async (
    run: DecideRun,
    history: readonly HarnessModelMessage[],
    tokens: number,
  ): Promise<readonly StoredHistoryMessage[] | undefined> => {
    const below = once(async () =>
      builtIn(await compactionContext(runAt(run, builtInIdentity), { history, tokens })),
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
      if (change.opened) await settleChange(store, { ...input, runOpen, summaryUsage }, before);
      return undefined;
    }
    messages = kept;
  } catch (error) {
    callFailures.forEach(throwIfSessionStreamDead);
    throwIfSessionStreamDead(error);
    await failOpenChange(error);
    throw error;
  }
  await settleChange(store, { ...input, runOpen, summaryUsage }, messages);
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
  store: SessionStore,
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
  countSummaryUsage(store, input.betweenTurns, usage);
  await store.publish(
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
  runtime: StepRuntime,
  reference: RuntimeModelReference,
): Promise<CredentialedModel> {
  const resolved = await runtime.config.resolveModel(reference);
  return await credentialedModel(resolved);
}

interface ModelRequest {
  readonly maxTextTokens?: number | undefined;
  readonly messages: ModelMessage[];
  readonly tools?: ToolSet;
  readonly system: RequestInstructions;
  readonly providerOptions?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly promptCache?: "turn" | "none";
}

async function modelExecutor(
  runtime: StepRuntime,
  store: SessionStore,
  input: {
    readonly change: { readonly runId: string };
    readonly turnModel: () => Promise<CredentialedModel>;
    readonly turnReference: RuntimeModelReference;
    readonly telemetryTurnId?: string;
  },
  which: PublicAgentStaticModelDefinition | undefined,
  defaultReference: RuntimeModelReference | undefined,
): Promise<{
  readonly modelId: string;
  run(prompt: ModelRequest): ReturnType<typeof streamCompactionCall>;
}> {
  const { config } = runtime;
  const session = store.session();
  const { turnReference } = input;
  const reference: RuntimeModelReference | undefined =
    typeof which === "string"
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
        : await compactionModel(runtime, reference!);
  const profile = resolveModelProfile(model);
  const callFor = (providerOptions: ModelRequest["providerOptions"]) => {
    const attempt = runtime.instrumentation?.prepareAttempt({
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
        runtime.instrumentation?.gatewayTraceContextHeaders,
      ),
      onLanguageModelCallEnd: attempt?.onLanguageModelCallEnd,
      telemetry: attempt?.telemetry,
    };
  };
  const retryScope = { sessionId: session.sessionId, turnId: store.position().turnId };
  let maxOutputTokensOverride =
    reference === undefined ? undefined : runtime.ctx.get(ModelMaxOutputTokensKey)?.[reference.id];
  const run = async (prompt: ModelRequest) => {
    const { promptCache, providerOptions, tools, ...rest } = prompt;
    const call = callFor(providerOptions);
    const callProviderOptions = resolveCallProviderOptions({
      auth: runtime.ctx.get(AuthKey) ?? null,
      profile,
      ...(promptCache !== "turn" && { promptCache: "none" as const }),
      providerOptions: reference?.providerOptions,
      session,
    }) as Parameters<typeof streamText>[0]["providerOptions"];
    let strippedImages = false;
    const estimatedInputTokens =
      estimateTokens(prompt.system ?? "") + estimateTokens(prompt.messages);
    for (;;) {
      const maxOutputTokens = resolveMaxOutputTokens(
        reference?.contextWindowTokens,
        estimatedInputTokens,
        maxOutputTokensOverride,
        prompt.maxTextTokens === undefined
          ? undefined
          : prompt.maxTextTokens + SUMMARY_REASONING_ALLOWANCE_TOKENS,
      );
      try {
        return await runModelCallWithRetries(
          () =>
            streamCompactionCall({
              ...call,
              ...rest,
              estimatedInputTokens,
              ...(maxOutputTokens !== undefined && { maxOutputTokens }),
              ...prepareNativeCompactionRequest(profile, {
                messages: strippedImages ? stripInlineImages(rest.messages) : rest.messages,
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
        if (!strippedImages && isImageRejectionError(error)) {
          log.warn(
            "compaction model rejected image input; retrying without inline images",
            retryScope,
          );
          strippedImages = true;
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
          const previous = runtime.ctx.get(ModelMaxOutputTokensKey) ?? {};
          runtime.ctx.set(ModelMaxOutputTokensKey, {
            ...previous,
            [reference.id]: adjustment.next,
          });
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

const COMPACTION_SUMMARY_TIMEOUT_MS = 10 * 60_000;
const SUMMARY_REASONING_ALLOWANCE_TOKENS = 32_768;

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
    > & { readonly estimatedInputTokens: number; readonly maxOutputTokens?: number },
): Promise<{
  readonly finishReason: string;
  readonly messages: ModelMessage[];
  readonly text: string;
  readonly usage: TokenUsageDelta | undefined;
}> {
  const { abortSignal, estimatedInputTokens, maxOutputTokens, maxTextTokens, ...rest } = input;
  const overBudget = new AbortController();
  const result = streamText({
    ...rest,
    abortSignal:
      abortSignal === undefined
        ? overBudget.signal
        : AbortSignal.any([abortSignal, overBudget.signal]),
    ...(maxOutputTokens !== undefined && { maxOutputTokens }),
    onError: () => {},
    timeout: {
      chunkMs: COMPACTION_SUMMARY_TIMEOUT_MS,
      firstChunkMs: COMPACTION_SUMMARY_TIMEOUT_MS,
    },
  });
  let streamed = "";
  let textBytes = 0;
  for await (const part of result.fullStream) {
    if (part.type === "error") throw normalizeModelStreamError(part.error);
    if (part.type !== "text-delta" || maxTextTokens === undefined) continue;
    streamed += part.text;
    textBytes += Buffer.byteLength(part.text);
    const textTokens = Math.ceil(textBytes / 4);
    if (textTokens > maxTextTokens) {
      overBudget.abort();
      return {
        finishReason: "text-limit",
        messages: [{ content: [{ text: streamed, type: "text" }], role: "assistant" }],
        text: streamed,
        usage: { inputTokens: estimatedInputTokens, outputTokens: textTokens },
      };
    }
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
