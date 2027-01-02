import type { LanguageModel, LanguageModelCallEndEvent, LanguageModelCallStartEvent } from "ai";

import { hasNativeAsyncContext } from "#context/container.js";
import type { CredentialedModel } from "#context/core-host.js";
import { AgentSessionRuntimeOverridesKey, AuthKey, HistoryStateKey } from "#context/keys.js";
import { createLogger, logError } from "#context/logging.js";
import { partsOf, tasksSnapshotOf, toPublicTools } from "#definitions/harness/context.js";
import {
  DefinitionFailedError,
  hasStage,
  once,
  resolveStep,
  runCallStage,
  stepCatalogFromTable,
  stepMessages,
  type CallAttemptMeta,
  type CallAttemptRequest,
  type CallRequestTransition,
  type HarnessStepDraft,
} from "#definitions/harness/stack.js";
import { getInputTokenCount } from "#execution/compaction/engine.js";
import {
  compactedTurnInput,
  historyBeforeCall,
  OVERFLOW_UNCOMPACTED_MESSAGE,
} from "#execution/compaction/step.js";
import {
  endOnSessionUsageLimit,
  enforceBudget,
  sessionUsageLimitFailure,
} from "#execution/core/budget.js";
import { agentSettings } from "#execution/core/effective-agent-config.js";
import { resolveHitlHandlers } from "#execution/core/hitl-handlers.js";
import {
  failBoundaryEvent,
  failTurn,
  prepareModelCall,
  stepSourceOf,
  type SessionStore,
  type StepRuntime,
} from "#execution/core/step-session.js";
import { fromAiSdkMessages, toAiSdkMessages } from "#execution/model-port/message-codec.js";
import {
  modelIdentity,
  resolveBaseModelProfile,
  type ModelProfile,
} from "#execution/model-port/prompt-cache.js";
import { estimateRequestEnvelope } from "#execution/model-port/request-envelope.js";
import { summarizeKnownError } from "#execution/model-port/semantic-errors/index.js";
import type { HarnessStepResult } from "#execution/model-port/step-hooks.js";
import { estimateTokens } from "#execution/model-port/token-estimate.js";
import type { TurnInput } from "#execution/step/intake.js";
import {
  commitTurnInput,
  compactPrompt,
  previewPrompt,
  projectPrompt,
  withClientContext,
  type Prompt,
} from "#execution/step/prompt.js";
import { historyCallNames } from "#harness/execute-call.js";
import type { GenerationSteering } from "#harness/generation-steering.js";
import {
  messageOriginOf,
  turnAnchorOf,
  validateHarnessModelMessages,
  type HarnessModelMessage,
} from "#harness/messages.js";
import { changeHistory } from "#harness/session-machine/history.js";
import {
  recordRunUsage,
  requestRun as requestRunFact,
  retryRun,
  startRun as startRunFact,
} from "#harness/session-machine/runs.js";
import { discardAttempt } from "#harness/session-machine/transitions.js";
import { activeTurnId } from "#harness/session-machine/view.js";
import { throwIfSessionStreamDead } from "#harness/session-stream-write-error.js";
import { throwIfTurnAborted } from "#harness/turn-cancellation.js";
import type { StepResult } from "#harness/types.js";
import type { Usage } from "#protocol/session-events/envelope.js";
import { nextRunId } from "#protocol/session-projection.js";
import { CompactionOverLimitError } from "#shared/compaction-over-limit-error.js";
import { CompactionOverflowError } from "#shared/compaction.js";
import type { EveModelMessage } from "#shared/eve-message.js";
import type { HarnessRequest, HarnessTool, InstructionBlock } from "#shared/harness-definition.js";
import type { JsonObject } from "#shared/json.js";
import { readEnv } from "#shared/node-runtime.js";
import { definedFields } from "#shared/objects.js";
import type { StepCatalog } from "#shared/step-catalog.js";

import {
  mergeRequestHeaders,
  CompactionStageError,
  EagerRetryBlockedError,
  UsageLimitStageError,
  modelAttempts,
  prepareNativeRequest,
  resolveAttemptAttribution,
  resolveModelSwitchTarget,
  rewriteTurnHistory,
  snapshotOf,
  streamModelAttempt,
  type AttemptModelTarget,
  type ResolvedTurnTarget,
} from "./attempt-helpers.js";
import { shapeAttemptRequest } from "./attempt-request.js";
import { executeAttemptStream } from "./attempt-stream.js";
import { keepValidSkillReloadNotice } from "./call.js";
import {
  handleModelCredentialError,
  prefetchModel,
  resolveModel,
  settlePrefetchedModel,
  type PendingResolvedModel,
} from "./credentialed-model.js";
import { credentialErrorIn } from "./errors.js";
import { modelCallErrorInfo, reportCompactionFailure, reportModelCallFailure } from "./failure.js";
import { withGatewayTraceContext } from "./model.js";
import { modelInstructions, prepareStepRequest, type RequestMessages } from "./request.js";
import {
  endsTurnTools,
  frameworkToolNames,
  prepareModelTools,
  repairDeferredToolCall,
  type EndsTurnTools,
} from "./tools.js";
import { withUniqueCallIds } from "./unique-call-ids.js";
import { extractProviderCosts } from "#shared/provider-cost.js";
import { modelUsageRecorder, runUsageOf } from "./usage.js";

const environment = readEnv("NODE_ENV") ?? "unknown";
const log = /*#__PURE__*/ createLogger("harness.tool-loop");

export interface ModelResponse {
  readonly catalog: StepCatalog;
  readonly durableModelPromptMessageCount?: number;
  readonly endsTurnTools: EndsTurnTools;
  readonly modelId: string;
  readonly profile: ModelProfile;
  readonly promptMessages: readonly HarnessModelMessage[];
  readonly requestEnvelopeTokens?: number;
  readonly result: HarnessStepResult;
}

export async function runModelStep(
  runtime: StepRuntime,
  store: SessionStore,
  input: {
    readonly generation: GenerationSteering;
    readonly onResponse: (response: ModelResponse) => Promise<StepResult>;
    readonly turn: TurnInput;
  },
): Promise<StepResult> {
  const { generation } = input;
  const prepared = await previewPrompt(stepSourceOf(runtime, store), input.turn);
  const history = store.session().history;
  const needsTurnContext =
    store.position().stepIndex === 0 &&
    !history.some(
      (m) => turnAnchorOf(m) === input.turn.turnId && messageOriginOf(m) === "injected",
    ) &&
    (input.turn.messages.length > 0 ||
      (history.some((m) => turnAnchorOf(m) === input.turn.turnId) &&
        (store.view().turn.next?.steps ?? 0) > 0));
  const prefetchController = new AbortController();
  const outerAbortSignal = runtime.config.abortSignal;
  const prefetchSignal =
    outerAbortSignal !== undefined
      ? AbortSignal.any([outerAbortSignal, prefetchController.signal])
      : prefetchController.signal;
  let prefetchedModel: Promise<PendingResolvedModel> | undefined;
  let prefetchConsumed = false;
  let turnContext: readonly EveModelMessage[] = [];
  let initialDraft: HarnessStepDraft;
  let prompt: Prompt;
  try {
    const preparedCall = await prepareModelCall(
      runtime,
      store,
      prepared,
      needsTurnContext ? (messages) => void (turnContext = messages) : undefined,
      {
        call: {
          currentInput: new Set(input.turn.messages),
          historyState: runtime.ctx.get(HistoryStateKey) ?? {},
          record: prepared.messages,
        },
        ...(hasNativeAsyncContext && {
          onModelChosen: (choice) => {
            prefetchedModel = prefetchModel(runtime, choice, prefetchSignal);
          },
        }),
      },
    );
    if ("failed" in preparedCall) return preparedCall.failed;
    initialDraft = preparedCall.draft;
    const committed = commitTurnInput(prepared, turnContext);
    store.setSession(committed.session);
    prompt = committed.prompt;
    const overBudget = await enforceBudget(runtime, store, prompt.messages);
    if (overBudget !== undefined) return overBudget;
    prefetchConsumed = true;
  } finally {
    if (!prefetchConsumed) prefetchController.abort();
  }

  const resolved =
    prefetchedModel !== undefined
      ? await settlePrefetchedModel(runtime, store, prefetchedModel)
      : await resolveModel(runtime, store);
  if ("failed" in resolved) return resolved.failed;
  const { model, reference, renew: renewCredential } = resolved;
  const requested = await requestRun(runtime, store, prompt);
  if (requested !== undefined) return requested;

  const nativeCompaction = runtime.hostPorts.provider.nativeCompaction;
  const profile = resolveBaseModelProfile(
    model,
    reference.promptCache,
    nativeCompaction?.nativeFor(modelIdentity(model)),
  );
  const warnedUnreadable = new Set<string>();
  const warnUnreadableFor = (target: AttemptModelTarget) => {
    if (!nativeCompaction) return;
    const id = modelIdentity(target.model);
    const key = `${id.provider}:${id.modelId}`;
    if (warnedUnreadable.has(key)) return;
    warnedUnreadable.add(key);
    const unreadable = nativeCompaction.warnUnreadable(target.profile, request.history, id);
    if (unreadable) log.warn(unreadable, { sessionId: store.session().sessionId });
  };
  const stack = runtime.config.harness;
  const approvalMemory = resolveHitlHandlers(runtime.config)?.humanInputContext(
    store,
  ).approvalMemory;
  const recordUsage = modelUsageRecorder(
    {
      position: () => store.position(),
      setAttributes: runtime.config.setAttributes,
      view: () => store.view(),
    },
    model,
  );

  let catalog!: StepCatalog;
  let projectedMessages = projectPrompt(prompt);
  let turnMessages = input.turn.messages;
  let request: RequestMessages = {
    history: prompt.messages,
    historyState: runtime.ctx.get(HistoryStateKey) ?? {},
    nonSystemMessages: projectedMessages,
  };
  let requestEnvelopeTokens = 0;
  let draft: HarnessStepDraft | undefined;
  let initialInstructions: readonly InstructionBlock[] = [];
  let draftTools: Readonly<Record<string, HarnessTool>> = {};
  let initialMessages: readonly EveModelMessage[] | undefined;
  let entryEstimatedInputTokens: number | undefined;
  let unkeptUsage: Usage | undefined;
  let compactionFailure: { readonly error: unknown } | undefined;
  let retryBlocked: { readonly error: unknown } | undefined;
  let usageLimit: Awaited<ReturnType<typeof sessionUsageLimitFailure>>;
  let spentSinceBudgetCheck = false;
  let attemptIndex = 0;
  let started: number | undefined;
  let acceptedOutput = false;
  let earlyUsageRecord: Promise<boolean> | undefined;
  const baseTarget = definedFields<AttemptModelTarget>({
    model,
    profile,
    reference,
    renew: renewCredential,
    scoped: resolved.scoped,
  });
  const baseSnapshot = snapshotOf(baseTarget);
  let activeRenew: CredentialedModel["renew"] = renewCredential;
  let lastAttemptModel: LanguageModel = model;
  let lastAttemptTools = 0;
  let succeededModel: AttemptModelTarget = baseTarget;
  let succeededCatalog!: StepCatalog;
  const baseTurnTarget = (): ResolvedTurnTarget => ({
    active: baseTarget,
    catalog,
    instructions: initialInstructions,
    snapshot: baseSnapshot,
    tools: draftTools,
  });

  const takeUnkeptUsage = () => {
    const u = unkeptUsage;
    unkeptUsage = undefined;
    return u;
  };
  const discard = async (ending: "retried" | "steered") => {
    runtime.ctx.set(HistoryStateKey, request.historyState);
    const { runId } = store.position();
    if (runId !== undefined) {
      await store.apply(discardAttempt(store.view(), { ending, runId, usage: takeUnkeptUsage() }));
    }
    return request.history;
  };
  const steered = async (): Promise<StepResult> => {
    throwIfTurnAborted(runtime.config.abortSignal);
    generation.end();
    return {
      outcome: { checkpoint: true, kind: "continue" },
      session: changeHistory(store.session(), { extend: await discard("steered") }),
    };
  };
  const prepareRetry = async (error: unknown) => {
    const { runId } = store.position();
    const attempt = started;
    started = undefined;
    const usage = takeUnkeptUsage();
    if (runId === undefined) return;
    if (acceptedOutput) {
      await store.apply(discardAttempt(store.view(), { ending: "retried", runId, usage }));
      acceptedOutput = false;
      generation.discardAttempt();
      if ((await requestRun(runtime, store, prompt)) !== undefined) {
        throw new Error("eve couldn't request the replacement model run.");
      }
      return;
    }
    if (attempt !== undefined) {
      await store.apply(
        retryRun({
          attempt,
          error: modelCallErrorInfo(error, runtime.hostPorts.provider.modelErrors),
          runId,
          usage,
        }),
      );
    }
  };
  const shapeRequest = hasStage(stack, "request");

  const prepareMessages = async (reusedDraft?: HarnessStepDraft) => {
    cachedPrepare = undefined;
    entryEstimatedInputTokens = undefined;
    const call = {
      currentInput: new Set(turnMessages),
      historyState: runtime.ctx.get(HistoryStateKey) ?? {},
      record: prompt.messages,
    };
    draft = reusedDraft ?? (await resolveStep(stepSourceOf(runtime, store), { call })).draft;
    const table = await draft.tools();
    const subagent = store.session().rootSessionId !== undefined;
    draftTools = toPublicTools(table, subagent);
    catalog = stepCatalogFromTable(table, subagent);
    lastAttemptTools = catalog.advertised.size;
    succeededCatalog = catalog;
    initialInstructions = partsOf(await draft.system());
    const messages = await stepMessages(draft, {
      call,
      project: (record) =>
        projectPrompt({ ...prompt, messages: [...record] }).filter((m) =>
          keepValidSkillReloadNotice(catalog, m),
        ),
    });
    request = {
      history: messages.record,
      historyState: messages.historyState,
      nonSystemMessages: messages.view,
    };
  };
  const prepareUncached = async (override: CallAttemptRequest, target: ResolvedTurnTarget) => {
    const { active, catalog: activeCatalog, tools: activeDraftTools } = target;
    runtime.setFrameworkTools(frameworkToolNames(activeCatalog));
    const tools = await prepareModelTools({
      applyCacheBreakpoint: !shapeRequest,
      catalog: activeCatalog,
      profile: active.profile,
      selectedTools: override.tools === activeDraftTools ? undefined : override.tools,
      webSearchProvider: runtime.hostPorts.provider.webSearchProvider,
    });
    const native = prepareNativeRequest(
      nativeCompaction,
      active.profile,
      override.messages === initialMessages
        ? request.nonSystemMessages
        : toAiSdkMessages(override.messages),
      override.providerOptions ?? active.reference.providerOptions,
    );
    const instructions = modelInstructions({
      ...(override.promptCache?.mode === "off" && { disableCache: true }),
      instructions: override.instructions,
      profile: active.profile,
    });
    const envelopeTokens = await estimateRequestEnvelope({
      history: prepareNativeRequest(nativeCompaction, active.profile, projectedMessages, undefined)
        .messages,
      instructions,
      messages: native.messages,
      tools,
    });
    return { ...native, envelopeTokens, instructions, tools };
  };
  let cachedPrepare:
    | {
        readonly key: readonly unknown[];
        readonly result: Awaited<ReturnType<typeof prepareUncached>>;
      }
    | undefined;
  const prepare = async (override: CallAttemptRequest, target: ResolvedTurnTarget) => {
    const key = [
      target.active,
      target.catalog,
      target.tools,
      override.tools,
      override.messages,
      override.providerOptions,
      override.instructions,
      override.promptCache?.mode,
      request.nonSystemMessages,
      initialMessages,
      projectedMessages,
    ];
    if (cachedPrepare !== undefined && key.every((value, i) => value === cachedPrepare!.key[i])) {
      runtime.setFrameworkTools(frameworkToolNames(target.catalog));
      return cachedPrepare.result;
    }
    const preparedResult = await prepareUncached(override, target);
    cachedPrepare = { key, result: preparedResult };
    return preparedResult;
  };

  let refreshCallStage: ((transition: CallRequestTransition) => void) | undefined;
  const envelopeOf = (tokens: number) =>
    Math.max(0, tokens - (estimateTokens(request.history) - estimateTokens(prompt.messages)));
  const reasoningFor = (ref: typeof reference) =>
    runtime.ctx.get(AgentSessionRuntimeOverridesKey)?.reasoning ??
    ref.reasoning ??
    agentSettings(runtime).reasoning;
  const throwStoredFailure = (error?: unknown) => {
    if (usageLimit) throw new UsageLimitStageError(usageLimit);
    if (compactionFailure) throw new CompactionStageError(compactionFailure.error);
    if (retryBlocked) {
      throw error instanceof EagerRetryBlockedError
        ? error
        : new EagerRetryBlockedError(retryBlocked.error);
    }
  };
  const checkUsageLimitMidStep = async () => {
    if (!spentSinceBudgetCheck) return;
    usageLimit = await sessionUsageLimitFailure(runtime, store);
    if (usageLimit) throw new UsageLimitStageError(usageLimit);
    spentSinceBudgetCheck = false;
  };
  const syncRewrittenMessages = (
    nextHistory: readonly HarnessModelMessage[],
    nonSystemMessages: typeof request.nonSystemMessages,
  ) => {
    const prevMessages = initialMessages ?? [];
    request = { ...request, history: nextHistory, nonSystemMessages };
    initialMessages = fromAiSdkMessages(nonSystemMessages);
    draft = undefined;
    cachedPrepare = undefined;
    entryEstimatedInputTokens = undefined;
    refreshCallStage?.({
      next: { instructions: initialInstructions, messages: initialMessages },
      prev: { instructions: initialInstructions, messages: prevMessages },
    });
  };
  const estimateEntryTokens = (envelope = requestEnvelopeTokens) => {
    const comp = store.session().compaction;
    return getInputTokenCount(request.history, comp, envelope, comp.requestEnvelopeTokens);
  };

  let result: HarnessStepResult | undefined;
  try {
    await prepareMessages(initialDraft);
    initialMessages = fromAiSdkMessages(request.nonSystemMessages);
    const attempts = modelAttempts<HarnessStepResult, ResolvedTurnTarget>(runAttempt, {
      abortSignal: runtime.config.abortSignal,
      beforeAttempt: () => throwStoredFailure(),
      beforeRetry: prepareRetry,
      checkFailure: (error) => {
        throwStoredFailure(error);
        throwIfTurnAborted(runtime.config.abortSignal);
        generation.check();
      },
      modelErrors: runtime.hostPorts.provider.modelErrors,
      renew: () => activeRenew,
    });
    const currentBaseRequest = (): HarnessRequest =>
      definedFields<HarnessRequest>({
        instructions: initialInstructions,
        messages: initialMessages ?? [],
        providerOptions: reference.providerOptions as
          | Readonly<Record<string, JsonObject>>
          | undefined,
        reasoning: reasoningFor(reference),
        tools: draftTools,
      });
    const hasCompactStage = hasStage(stack, "compact");
    const getEstimatedInputTokens = async (): Promise<number | undefined> => {
      if (entryEstimatedInputTokens === undefined) {
        entryEstimatedInputTokens = estimateEntryTokens(
          envelopeOf((await prepare(currentBaseRequest(), baseTurnTarget())).envelopeTokens),
        );
      }
      return entryEstimatedInputTokens;
    };
    const callPosition = store.position();
    result = await runCallStage<HarnessStepResult, ResolvedTurnTarget>(
      stack,
      {
        abortSignal: generation.signal,
        compact: async () => false,
        getEstimatedInputTokens,
        getTasks: once(() =>
          tasksSnapshotOf(runtime.ctx, {
            finalReplyOnly: runtime.finalReplyOnly,
            session: store.session(),
            view: store.view().projection.view,
          }),
        ),
        get hasEmittedOutput() {
          return acceptedOutput || retryBlocked !== undefined;
        },
        model: baseSnapshot,
        purpose: "turn" as const,
        request: currentBaseRequest(),
        rewriteHistory: (transform) => {
          const previous = prompt.messages;
          const rewritten = rewriteTurnHistory(previous, transform);
          const replaced = new Map(rewritten.map((m, i) => [previous[i], m]));
          turnMessages = turnMessages.map((m) => replaced.get(m) ?? m);
          store.setSession(
            compactPrompt(
              changeHistory(store.session(), { rewrite: rewritten }),
              prompt,
              rewritten,
            ),
          );
          projectedMessages = projectPrompt(prompt);
          syncRewrittenMessages(prompt.messages, projectedMessages);
        },
        sessionId: store.session().sessionId,
        step: callPosition.stepIndex,
        turnId: callPosition.turnId,
      },
      attempts.run,
      {
        bindCompact: (refresh) => {
          refreshCallStage = refresh;
          const failCompaction = (error: unknown): never => {
            compactionFailure = { error };
            throw new CompactionStageError(error);
          };
          return async (options, currentRequest, resolvedTarget) => {
            if (!prompt.messages.length || acceptedOutput || retryBlocked) return false;
            if (!hasCompactStage) {
              if (options?.overflow === true) {
                failCompaction(new CompactionOverLimitError(OVERFLOW_UNCOMPACTED_MESSAGE));
              }
              return false;
            }
            await attempts.flushRetry();
            await checkUsageLimitMidStep();
            if (!draft) await prepareMessages();
            const target = resolvedTarget ?? baseTurnTarget();
            const preparedAttempt = await prepare(
              currentRequest ?? {
                instructions: initialInstructions,
                messages: initialMessages ?? [],
                tools: draftTools,
              },
              target,
            );
            requestEnvelopeTokens = envelopeOf(preparedAttempt.envelopeTokens);
            let compacted: HarnessModelMessage[] | undefined;
            const projectedStepMessages =
              currentRequest !== undefined && currentRequest.messages !== initialMessages
                ? toAiSdkMessages(currentRequest.messages)
                : request.nonSystemMessages;
            try {
              compacted = await historyBeforeCall(runtime, store, {
                messages: prompt.messages,
                model: target.active.model,
                ...(options?.overflow === true && { overflow: true as const }),
                projectedPromptMessages: projectedStepMessages,
                promptMessages: withClientContext(prompt),
                reference: target.active.reference,
                renew: target.active.renew,
                request: preparedAttempt,
                requestEnvelopeTokens: preparedAttempt.envelopeTokens,
                snapshot: { instructions: initialInstructions, tools: draftTools },
                ...(target.active === baseTarget &&
                  resolved.sourceModel !== undefined && {
                    turnSourceModel: resolved.sourceModel,
                  }),
              });
            } catch (error) {
              failCompaction(error);
            } finally {
              spentSinceBudgetCheck = true;
            }
            if (!compacted) return false;
            const prev = {
              instructions: initialInstructions,
              messages: initialMessages ?? [],
              tools: draftTools,
            };
            store.setSession(compactPrompt(store.session(), prompt, compacted));
            const turnInput = compactedTurnInput(prompt.messages);
            turnMessages = turnInput ? [...input.turn.messages, turnInput] : input.turn.messages;
            projectedMessages = projectPrompt(prompt);
            throwIfTurnAborted(runtime.config.abortSignal);
            let compactedDraft: HarnessStepDraft | undefined;
            try {
              ({ draft: compactedDraft } = await resolveStep(stepSourceOf(runtime, store), {
                call: {
                  currentInput: new Set(turnMessages),
                  historyState: runtime.ctx.get(HistoryStateKey) ?? {},
                  record: prompt.messages,
                },
                evaluate: {
                  abortSignal: runtime.config.abortSignal,
                  conversation: validateHarnessModelMessages(withClientContext(prompt)),
                },
                evaluateTurnContext: false,
                keepModel: true,
              }));
            } catch (error) {
              failCompaction(error);
            }
            await prepareMessages(compactedDraft);
            initialMessages = fromAiSdkMessages(request.nonSystemMessages);
            entryEstimatedInputTokens = estimateEntryTokens();
            refresh({
              next: {
                instructions: initialInstructions,
                messages: initialMessages,
                tools: draftTools,
              },
              prev,
            });
            return true;
          };
        },
        resolveModelSwitch: ({ current, explicit, explicitProviderOptions, model: nextModel }) =>
          resolveModelSwitchTarget(
            runtime,
            store,
            baseTurnTarget(),
            nextModel,
            current,
            explicit,
            explicitProviderOptions,
          ),
      },
    );
  } catch (rawError) {
    const error =
      rawError instanceof CompactionStageError ||
      rawError instanceof EagerRetryBlockedError ||
      rawError instanceof UsageLimitStageError
        ? rawError.error
        : rawError;
    throwIfSessionStreamDead(error);
    if (!compactionFailure && runtime.config.abortSignal?.aborted === true) {
      const usage = takeUnkeptUsage();
      const { runId } = store.position();
      if (usage && runId !== undefined) await store.apply(recordRunUsage(runId, usage));
    }
    throwIfTurnAborted(runtime.config.abortSignal);
    if (usageLimit) return await endOnSessionUsageLimit(store, usageLimit, takeUnkeptUsage());
    if (error instanceof DefinitionFailedError) {
      return await failTurn(runtime, store, error, "REACTION_FAILED");
    }
    const credentialError = credentialErrorIn(error);
    if (credentialError !== undefined) {
      if (generation.interrupted) return await steered();
      const creds = runtime.hostPorts.auth?.modelCredentials;
      if (!creds) throw error;
      return await handleModelCredentialError(runtime, store, creds, credentialError, async () => {
        generation.end();
        store.setSession(changeHistory(store.session(), { extend: await discard("retried") }));
      });
    }
    if (compactionFailure) {
      const { error: compErr } = compactionFailure;
      return compErr instanceof CompactionOverLimitError ||
        compErr instanceof CompactionOverflowError
        ? reportCompactionFailure(store, compErr)
        : await reportModelCallFailure(runtime, store, compErr);
    }
    if (generation.interrupted) return await steered();
    return await reportModelCallFailure(runtime, store, error, {
      usage: takeUnkeptUsage(),
    });
  } finally {
    const earlyRecorded = await earlyUsageRecord;
    if (result === undefined && !earlyRecorded) {
      await recordUsage({
        ifChanged: true,
        model: lastAttemptModel,
        tools: lastAttemptTools,
      }).catch((usageError) => {
        logError(log, "failed to record usage after interrupted or failed model call", usageError, {
          sessionId: store.session().sessionId,
        });
      });
    }
  }

  let stepResult: StepResult;
  try {
    await recordUsage({ model: succeededModel.model, tools: succeededCatalog.advertised.size });
    generation.check();
    stepResult = await input.onResponse({
      catalog: succeededCatalog,
      durableModelPromptMessageCount: !prompt.clientContext?.messages.length
        ? request.history.length
        : undefined,
      endsTurnTools: endsTurnTools(succeededCatalog, runtime.endsTurn),
      modelId: succeededModel.reference.id,
      profile: succeededModel.profile,
      promptMessages: request.history,
      requestEnvelopeTokens,
      result,
    });
  } catch (error) {
    throwIfSessionStreamDead(error);
    throwIfTurnAborted(runtime.config.abortSignal);
    if (generation.interrupted) return await steered();
    throw error;
  }
  runtime.ctx.set(HistoryStateKey, request.historyState);
  return stepResult;

  async function runAttempt(
    override: CallAttemptRequest,
    meta: CallAttemptMeta<ResolvedTurnTarget>,
  ): Promise<HarnessStepResult> {
    await checkUsageLimitMidStep();
    if (!draft) await prepareMessages();
    const target = meta.resolvedTarget ?? baseTurnTarget();
    const { active } = target;
    activeRenew = active.renew;
    warnUnreadableFor(active);
    const preparedAttempt = await prepare(override, target);

    const attempt = attemptIndex++;
    const { runId } = store.position();
    if (runId !== undefined) {
      await store.apply(startRunFact({ attempt, modelId: active.reference.id, runId }));
    }
    started = attempt;
    spentSinceBudgetCheck = true;
    requestEnvelopeTokens = envelopeOf(preparedAttempt.envelopeTokens);
    generation.begin();

    const [
      attemptCatalog,
      callMessages,
      effectiveTools,
      effectiveProviderOptions,
      effectiveReasoning,
      effectiveMaxOutputTokens,
      instructions,
      excludedTools,
      pendingRequest,
      shapedEnvelopeTokens,
      effectiveProfile,
      disablePromptCaching,
      requestHeaders,
      toolMessages,
      effectiveToolChoice,
      effectiveTimeout,
      effectiveAllowEmptyStop,
    ] = await shapeAttemptRequest(
      runtime,
      store,
      stack,
      shapeRequest,
      attempt,
      target,
      override,
      preparedAttempt,
      request,
      initialMessages,
      projectedMessages,
      turnMessages,
    );
    lastAttemptModel = active.model;
    lastAttemptTools = attemptCatalog.advertised.size;
    if (shapedEnvelopeTokens !== undefined)
      requestEnvelopeTokens = envelopeOf(shapedEnvelopeTokens);

    const position = store.position();
    const session = store.session();
    const runtimeContext =
      runtime.instrumentation?.resolveRuntimeContext({
        attempt,
        emissionState: position,
        environment,
        modelInput: { instructions, messages: callMessages },
        session,
      }) ?? {};
    const attemptInstrumentation = runtime.instrumentation?.prepareAttempt({
      attempt,
      isFrameworkTool: runtime.isFrameworkTool,
      runId: position.runId!,
      runtimeContext,
      stepIndex: position.stepIndex,
      turnId: activeTurnId(position),
    });
    const [agentTag, headers] = resolveAttemptAttribution(
      active,
      runtime.config.runtimeIdentity,
      undefined,
      runtime.hostPorts.provider.gateway,
    );
    const auth = runtime.ctx.get(AuthKey) ?? null;
    let modelCallId: string | undefined;
    const step = await executeAttemptStream(
      runtime,
      store,
      generation,
      approvalMemory,
      attemptCatalog,
      callMessages,
      excludedTools,
      attemptInstrumentation?.telemetry,
      () => modelCallId,
      () =>
        streamModelAttempt(
          definedFields({
            reasoning: effectiveReasoning,
            timeout: effectiveTimeout,
            toolChoice: effectiveToolChoice,
          }),
          definedFields<Parameters<typeof streamModelAttempt>[1]>({
            abortSignal: generation.signal,
            headers: mergeRequestHeaders(headers, requestHeaders),
            instructions,
            maxOutputTokens:
              typeof effectiveMaxOutputTokens === "number" ? effectiveMaxOutputTokens : undefined,
            messages: callMessages,
            model: withUniqueCallIds(
              withGatewayTraceContext(
                active.model,
                active.profile,
                runtime.instrumentation?.gatewayTraceContextHeaders,
                runtime.hostPorts.provider.gateway,
              ),
              [
                ...Object.keys(store.view().projection.view.calls),
                ...historyCallNames(callMessages).keys(),
              ],
            ),
            onError(event: { error: unknown }) {
              if (generation.interrupted) return;
              if (summarizeKnownError(event.error)?.tags.includes("config") === true) return;
              logError(log, "tool-loop stream error", event.error);
            },
            onLanguageModelCallEnd: (event: LanguageModelCallEndEvent) => {
              attemptInstrumentation?.onLanguageModelCallEnd(event);
              if (generation.interrupted) return;
              unkeptUsage = runUsageOf({
                ...extractProviderCosts(event.providerMetadata),
                usage: event.usage,
              });
            },
            onLanguageModelCallStart: (event: LanguageModelCallStartEvent) => {
              modelCallId = event.callId;
              attemptInstrumentation?.onLanguageModelCallStart(event);
            },
            prepareStep: async ({ messages }) =>
              prepareStepRequest(
                definedFields({
                  agentTag,
                  auth,
                  ctx: runtime.ctx,
                  messages,
                  profile: effectiveProfile,
                  promptCache: disablePromptCaching ? ("none" as const) : undefined,
                  providerOptions: effectiveProviderOptions,
                  reasoning: effectiveReasoning,
                  session,
                  suppressGatewayTranscripts: runtime.instrumentation?.suppressGatewayTranscripts,
                }),
              ),
            reasoning: reasoningFor(active.reference),
            repairToolCall: attemptCatalog.deferred.size
              ? repairDeferredToolCall(attemptCatalog)
              : undefined,
            runtimeContext,
            telemetry: attemptInstrumentation?.telemetry,
            tools: effectiveTools,
          }),
        ),
      () => {
        acceptedOutput = true;
      },
      (pendingUsage) => {
        earlyUsageRecord = recordUsage({
          model: active.model,
          pendingUsage,
          tools: attemptCatalog.advertised.size,
        }).then(
          () => true,
          () => false,
        );
      },
      () => {
        unkeptUsage = undefined;
      },
      (error) => {
        retryBlocked = { error };
      },
      (note) => {
        const nextHistory = [...request.history, note];
        prompt.messages = nextHistory;
        projectedMessages = projectPrompt(prompt);
        store.setSession(changeHistory(store.session(), { extend: nextHistory }));
        syncRewrittenMessages(nextHistory, [...request.nonSystemMessages, note]);
      },
      target.snapshot,
      toolMessages,
      effectiveAllowEmptyStop,
    );
    succeededModel = active;
    if (pendingRequest !== undefined) request = pendingRequest;
    succeededCatalog = attemptCatalog;
    return step;
  }
}

async function requestRun(
  runtime: StepRuntime,
  store: SessionStore,
  prompt: Prompt,
): Promise<StepResult | undefined> {
  try {
    await store.apply(
      requestRunFact(
        { turnId: activeTurnId(store.position()) },
        nextRunId(store.view().projection),
      ),
      validateHarnessModelMessages(withClientContext(prompt)),
    );
  } catch (error) {
    return await failBoundaryEvent(runtime, store, error);
  }
  return undefined;
}
