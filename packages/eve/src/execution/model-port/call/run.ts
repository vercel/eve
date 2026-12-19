import type { LanguageModel, LanguageModelCallEndEvent, LanguageModelCallStartEvent } from "ai";

import type { CredentialedModel } from "#context/core-host.js";
import { AgentSessionRuntimeOverridesKey, AuthKey, HistoryStateKey } from "#context/keys.js";
import { createLogger, logError } from "#context/logging.js";
import { partsOf, toPublicTools } from "#definitions/harness/context.js";
import {
  DefinitionFailedError,
  evaluateStepValues,
  hasStage,
  modelSnapshotOf,
  runCallStage,
  stepCatalog,
  stepCatalogFromTable,
  stepDraft,
  stepMessages,
  type CallAttemptMeta,
  type CallAttemptRequest,
  type CallRequestTransition,
  type HarnessStepDraft,
  type ToolTable,
} from "#definitions/harness/stack.js";
import { getInputTokenCount } from "#execution/compaction/engine.js";
import { compactedTurnInput, historyBeforeCall } from "#execution/compaction/step.js";
import { agentSettings } from "#execution/core/effective-agent-config.js";
import type { NextStageSnapshot } from "#execution/core/harness-next.js";
import {
  failBoundaryEvent,
  failTurn,
  prepareModelCall,
  stepSourceOf,
  type SessionStore,
  type StepRuntime,
} from "#execution/core/step-session.js";
import { enforceBudget, humanInputContext } from "#execution/hitl/intake.js";
import { fromAiSdkMessages, toAiSdkMessages } from "#execution/model-port/message-codec.js";
import {
  modelIdentity,
  type ModelProfile,
  resolveBaseModelProfile,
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
  type Prompt,
  withClientContext,
} from "#execution/step/prompt.js";
import { historyCallNames } from "#harness/execute-call.js";
import { cancelPromotedTasks } from "#harness/execute-tool.js";
import type { GenerationSteering } from "#harness/generation-steering.js";
import {
  messageOriginOf,
  type HarnessModelMessage,
  turnAnchorOf,
  validateHarnessModelMessages,
} from "#harness/messages.js";
import { changeHistory } from "#harness/session-machine/history.js";
import {
  recordRunUsage,
  requestRun as requestRunFact,
  retryRun,
  startRun as startRunFact,
} from "#harness/session-machine/runs.js";
import { discardAttempt } from "#harness/session-machine/transitions.js";
import { activeTurnId, suspendedSteps } from "#harness/session-machine/view.js";
import { throwIfSessionStreamDead } from "#harness/session-stream-write-error.js";
import { throwIfTurnAborted } from "#harness/turn-cancellation.js";
import type { StepResult } from "#harness/types.js";
import type { Usage } from "#protocol/session-events/envelope.js";
import { nextRunId } from "#protocol/session-projection.js";
import { CompactionOverLimitError } from "#shared/compaction-over-limit-error.js";
import { CompactionOverflowError } from "#shared/compaction-strategy.js";
import type { EveModelMessage } from "#shared/eve-message.js";
import type { HarnessRequest, HarnessTool, InstructionBlock } from "#shared/harness-definition.js";
import type { JsonObject } from "#shared/json.js";
import { readEnv } from "#shared/node-runtime.js";
import type { StepCatalog } from "#shared/step-catalog.js";

import {
  CompactionStageError,
  EagerRetryBlockedError,
  modelAttempts,
  prepareNativeRequest,
  resolveAttemptAttribution,
  resolveModelSwitchTarget,
  rewriteTurnHistory,
  streamModelAttempt,
  type AttemptModelTarget,
  type ResolvedTurnTarget,
} from "./attempt-helpers.js";
import { shapeAttemptRequest } from "./attempt-request.js";
import { executeAttemptStream } from "./attempt-stream.js";
import { keepValidSkillReloadNotice } from "./call.js";
import { handleModelCredentialError, resolveModel } from "./credentialed-model.js";
import { credentialErrorIn } from "./errors.js";
import { modelCallErrorInfo, reportCompactionFailure, reportModelCallFailure } from "./failure.js";
import { withGatewayTraceContext } from "./model.js";
import { modelInstructions, prepareStepRequest, type RequestMessages } from "./request.js";
import {
  type EndsTurnTools,
  endsTurnTools,
  frameworkToolNames,
  prepareModelTools,
  repairDeferredToolCall,
} from "./tools.js";
import { withUniqueCallIds } from "./unique-call-ids.js";
import { extractGatewayCostUsd, modelUsageRecorder, runUsageOf } from "./usage.js";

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
  readonly snapshot?: NextStageSnapshot;
}

export async function runModelStep(
  runtime: StepRuntime,
  store: SessionStore,
  input: {
    readonly turn: TurnInput;
    readonly generation: GenerationSteering;
    readonly onResponse: (response: ModelResponse) => Promise<StepResult>;
  },
): Promise<StepResult> {
  const { generation } = input;
  const prepared = await previewPrompt(stepSourceOf(runtime, store), input.turn);
  const history = store.session().history;
  const hasTurnAnchor = history.some((message) => turnAnchorOf(message) === input.turn.turnId);
  const hasInjectedTurnContext = history.some(
    (message) =>
      turnAnchorOf(message) === input.turn.turnId && messageOriginOf(message) === "injected",
  );
  const needsTurnContext =
    store.position().stepIndex === 0 &&
    !hasInjectedTurnContext &&
    (input.turn.messages.length > 0 || (hasTurnAnchor && (store.view().turn.next?.steps ?? 0) > 0));
  let turnContext: readonly EveModelMessage[] = [];
  const failed = await prepareModelCall(
    runtime,
    store,
    prepared,
    needsTurnContext
      ? (messages) => {
          turnContext = messages;
        }
      : undefined,
  );
  if (failed !== undefined) return failed;
  const committed = commitTurnInput(prepared, turnContext);
  store.setSession(committed.session);
  const { prompt } = committed;
  const overBudget = await enforceBudget(runtime, store, prompt.messages);
  if (overBudget !== undefined) return overBudget;

  const resolved = await resolveModel(runtime, store);
  if ("failed" in resolved) return resolved.failed;
  const { model, reference, renew: renewCredential } = resolved;
  const requested = await requestRun(runtime, store, prompt);
  if (requested !== undefined) return requested;

  const nativeCompaction = runtime.hostPorts.nativeCompaction;
  const profile = resolveBaseModelProfile(
    model,
    reference.promptCache,
    nativeCompaction?.nativeFor(modelIdentity(model)),
  );
  const warnedUnreadable = new Set<string>();
  const warnUnreadableFor = (target: AttemptModelTarget) => {
    if (nativeCompaction === undefined) return;
    const identity = modelIdentity(target.model);
    const key = `${identity.provider}:${identity.modelId}`;
    if (warnedUnreadable.has(key)) return;
    warnedUnreadable.add(key);
    const unreadable = nativeCompaction.warnUnreadable(target.profile, request.history, identity);
    if (unreadable !== undefined) log.warn(unreadable, { sessionId: store.session().sessionId });
  };
  const stack = runtime.config.harness;
  const { approvalMemory } = humanInputContext(store);
  const recordUsage = modelUsageRecorder(
    {
      position: () => store.position(),
      setAttributes: runtime.config.setAttributes,
      view: () => store.view(),
    },
    model,
  );

  let catalog = await stepCatalog(stepSourceOf(runtime, store));
  let projectedMessages = projectPrompt(prompt);
  let turnMessages = input.turn.messages;
  let request: RequestMessages = {
    history: prompt.messages,
    historyState: runtime.ctx.get(HistoryStateKey) ?? {},
    nonSystemMessages: projectedMessages,
  };
  let requestEnvelopeTokens = 0;
  let draft: HarnessStepDraft | undefined;
  let draftTable: ToolTable | undefined;
  let initialInstructions: readonly InstructionBlock[] = [];
  let draftTools: Readonly<Record<string, HarnessTool>> = {};
  let initialMessages: readonly EveModelMessage[] | undefined;
  let entryEstimatedInputTokens: number | undefined;
  let unkeptUsage: Usage | undefined;
  let compactionFailure: { readonly error: unknown } | undefined;
  let retryBlocked: { readonly error: unknown } | undefined;
  let attemptIndex = 0;
  let started: number | undefined;
  let acceptedOutput = false;
  let earlyUsageRecord: Promise<boolean> | undefined;
  const baseTarget: AttemptModelTarget = {
    model,
    profile,
    reference,
    ...(renewCredential !== undefined && { renew: renewCredential }),
    ...(resolved.scoped !== undefined && { scoped: resolved.scoped }),
  };
  let activeRenew: CredentialedModel["renew"] = renewCredential;
  let lastAttemptModel: LanguageModel = model;
  let lastAttemptTools = catalog.advertised.size;
  let succeededModel: AttemptModelTarget = baseTarget;
  let succeededSnapshot: NextStageSnapshot | undefined;
  let succeededCatalog: StepCatalog = catalog;

  const takeUnkeptUsage = () => {
    const usage = unkeptUsage;
    unkeptUsage = undefined;
    return usage;
  };
  const discard = async (ending: "retried" | "steered") => {
    runtime.ctx.set(HistoryStateKey, request.historyState);
    const runId = store.position().runId;
    if (runId !== undefined) {
      await store.apply(discardAttempt(store.view(), { ending, runId, usage: takeUnkeptUsage() }));
    }
    return request.history;
  };
  const steered = async (): Promise<StepResult> => {
    throwIfTurnAborted(runtime.config.abortSignal);
    generation.end();
    return {
      outcome: { kind: "continue", checkpoint: true },
      session: changeHistory(store.session(), { extend: await discard("steered") }),
    };
  };
  const prepareRetry = async (error: unknown) => {
    const runId = store.position().runId;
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
      await store.apply(retryRun({ attempt, error: modelCallErrorInfo(error), runId, usage }));
    }
  };
  const shapeRequest = hasStage(stack, "request");

  const prepareMessages = async () => {
    const call = {
      currentInput: new Set(turnMessages),
      historyState: runtime.ctx.get(HistoryStateKey) ?? {},
      record: prompt.messages,
    };
    draft = await stepDraft(stepSourceOf(runtime, store), call);
    draftTable = await draft.tools();
    draftTools = toPublicTools(draftTable);
    catalog = stepCatalogFromTable(draftTable, store.session().rootSessionId !== undefined);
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
  const prepare = async (
    override: CallAttemptRequest,
    active: AttemptModelTarget,
    activeCatalog: StepCatalog,
    activeDraftTools: Readonly<Record<string, HarnessTool>>,
  ) => {
    runtime.setFrameworkTools(frameworkToolNames(activeCatalog));
    const selectedTools = override.tools === activeDraftTools ? undefined : override.tools;
    const tools = await prepareModelTools({
      applyCacheBreakpoint: !shapeRequest,
      catalog: activeCatalog,
      profile: active.profile,
      selectedTools,
    });
    const native = prepareNativeRequest(nativeCompaction, active.profile, {
      messages:
        override.messages === initialMessages
          ? request.nonSystemMessages
          : toAiSdkMessages(override.messages),
      providerOptions: override.providerOptions ?? active.reference.providerOptions,
    });
    const instructions = modelInstructions({
      instructions: override.instructions,
      profile: active.profile,
    });
    const envelopeTokens = await estimateRequestEnvelope({
      history: prepareNativeRequest(nativeCompaction, active.profile, {
        messages: projectedMessages,
        providerOptions: undefined,
      }).messages,
      instructions,
      messages: native.messages,
      tools,
    });
    return { ...native, envelopeTokens, instructions, tools };
  };

  let refreshCallStage: ((transition: CallRequestTransition) => void) | undefined;
  const runCompaction = async (
    active: AttemptModelTarget,
    attempt: Awaited<ReturnType<typeof prepare>>,
    overflow?: true,
  ): Promise<CallRequestTransition | undefined> => {
    let compacted: HarnessModelMessage[] | undefined;
    try {
      compacted = await historyBeforeCall(runtime, store, {
        messages: prompt.messages,
        model: active.model,
        ...(overflow && { overflow }),
        promptMessages: withClientContext(prompt),
        reference: active.reference,
        renew: active.renew,
        request: attempt,
        requestEnvelopeTokens: attempt.envelopeTokens,
        snapshot: { instructions: initialInstructions, tools: draftTools },
      });
    } catch (error) {
      compactionFailure = { error };
      throw new CompactionStageError(error);
    }
    if (compacted === undefined) return undefined;
    const prevInstructions = initialInstructions;
    const prevMessages = initialMessages ?? [];
    const prevTools = draftTools;
    store.setSession(compactPrompt(store.session(), prompt, compacted));
    const turnInput = compactedTurnInput(prompt.messages);
    turnMessages =
      turnInput === undefined ? input.turn.messages : [...input.turn.messages, turnInput];
    projectedMessages = projectPrompt(prompt);
    throwIfTurnAborted(runtime.config.abortSignal);
    const conversation = validateHarnessModelMessages(withClientContext(prompt));
    try {
      await evaluateStepValues(
        stepSourceOf(runtime, store),
        { abortSignal: runtime.config.abortSignal, conversation },
        { evaluateTurnContext: false, keepModel: true },
      );
      catalog = await stepCatalog(stepSourceOf(runtime, store));
    } catch (error) {
      compactionFailure = { error };
      throw new CompactionStageError(error);
    }
    await prepareMessages();
    initialMessages = fromAiSdkMessages(request.nonSystemMessages);
    const refreshedCompaction = store.session().compaction;
    entryEstimatedInputTokens = getInputTokenCount(
      request.history,
      refreshedCompaction,
      requestEnvelopeTokens,
      refreshedCompaction.requestEnvelopeTokens,
    );
    const transition: CallRequestTransition = {
      next: { instructions: initialInstructions, messages: initialMessages, tools: draftTools },
      prev: { instructions: prevInstructions, messages: prevMessages, tools: prevTools },
    };
    refreshCallStage?.(transition);
    return transition;
  };

  const envelopeOf = (tokens: number) =>
    Math.max(0, tokens - (estimateTokens(request.history) - estimateTokens(prompt.messages)));

  let result: HarnessStepResult | undefined;
  try {
    await prepareMessages();
    initialMessages = fromAiSdkMessages(request.nonSystemMessages);
    const baseReasoning =
      runtime.ctx.get(AgentSessionRuntimeOverridesKey)?.reasoning ??
      reference.reasoning ??
      agentSettings(runtime).reasoning;
    const attempts = modelAttempts<HarnessStepResult, ResolvedTurnTarget>(runAttempt, {
      abortSignal: runtime.config.abortSignal,
      beforeAttempt: () => {
        if (compactionFailure !== undefined)
          throw new CompactionStageError(compactionFailure.error);
        if (retryBlocked !== undefined) throw new EagerRetryBlockedError(retryBlocked.error);
      },
      beforeRetry: prepareRetry,
      checkFailure: (error) => {
        if (compactionFailure !== undefined)
          throw new CompactionStageError(compactionFailure.error);
        if (retryBlocked !== undefined) {
          throw error instanceof EagerRetryBlockedError
            ? error
            : new EagerRetryBlockedError(retryBlocked.error);
        }
        throwIfTurnAborted(runtime.config.abortSignal);
        generation.check();
      },
      renew: () => activeRenew,
    });
    const baseRequest: HarnessRequest = {
      instructions: initialInstructions,
      messages: initialMessages,
      tools: draftTools,
      ...(baseReasoning !== undefined && { reasoning: baseReasoning }),
      ...(reference.providerOptions !== undefined && {
        providerOptions: reference.providerOptions as Readonly<Record<string, JsonObject>>,
      }),
    };
    const initialPrepared = await prepare(baseRequest, baseTarget, catalog, draftTools);
    requestEnvelopeTokens = envelopeOf(initialPrepared.envelopeTokens);
    const initialCompaction = store.session().compaction;
    entryEstimatedInputTokens = getInputTokenCount(
      request.history,
      initialCompaction,
      requestEnvelopeTokens,
      initialCompaction.requestEnvelopeTokens,
    );
    result = await runCallStage<HarnessStepResult, ResolvedTurnTarget>(
      stack,
      {
        abortSignal: generation.signal,
        compact: async () => false,
        get estimatedInputTokens() {
          return entryEstimatedInputTokens;
        },
        get hasEmittedOutput() {
          return acceptedOutput || retryBlocked !== undefined;
        },
        model: modelSnapshotOf(reference, modelIdentity(model), profile)!,
        purpose: "turn" as const,
        request: baseRequest,
        rewriteHistory: (transform) => {
          const previous = prompt.messages;
          const rewritten = rewriteTurnHistory(previous, transform);
          const prevMessages = initialMessages ?? [];
          const replaced = new Map(rewritten.map((message, index) => [previous[index], message]));
          turnMessages = turnMessages.map((msg) => replaced.get(msg) ?? msg);
          store.setSession(
            compactPrompt(
              changeHistory(store.session(), { rewrite: rewritten }),
              prompt,
              rewritten,
            ),
          );
          projectedMessages = projectPrompt(prompt);
          request = {
            ...request,
            history: prompt.messages,
            nonSystemMessages: projectedMessages,
          };
          initialMessages = fromAiSdkMessages(request.nonSystemMessages);
          draft = undefined;
          refreshCallStage?.({
            next: { instructions: initialInstructions, messages: initialMessages },
            prev: { instructions: initialInstructions, messages: prevMessages },
          });
        },
        sessionId: store.session().sessionId,
        turnId: store.position().turnId,
      },
      attempts.run,
      {
        bindCompact: (refresh) => {
          refreshCallStage = refresh;
          return async (options, currentRequest, resolvedTarget) => {
            if (prompt.messages.length === 0 || acceptedOutput || retryBlocked !== undefined)
              return false;
            await attempts.flushRetry();
            if (draft === undefined) await prepareMessages();
            const active = resolvedTarget?.active ?? baseTarget;
            const activeCatalog = resolvedTarget?.activeCatalog ?? catalog;
            const activeDraftTools = resolvedTarget?.activeDraftTools ?? draftTools;
            const activeRequest: CallAttemptRequest = currentRequest ?? {
              instructions: initialInstructions,
              messages: initialMessages ?? [],
              tools: draftTools,
            };
            const preparedAttempt = await prepare(
              activeRequest,
              active,
              activeCatalog,
              activeDraftTools,
            );
            requestEnvelopeTokens = envelopeOf(preparedAttempt.envelopeTokens);
            return (
              (await runCompaction(
                active,
                preparedAttempt,
                options?.overflow === true ? true : undefined,
              )) !== undefined
            );
          };
        },
        resolveModelSwitch: ({ current, explicit, explicitProviderOptions, model: nextModel }) =>
          resolveModelSwitchTarget(
            runtime,
            store,
            baseTarget,
            catalog,
            draftTools,
            draftTable,
            initialInstructions,
            nextModel,
            current,
            explicit,
            explicitProviderOptions,
          ),
      },
    );
  } catch (rawError) {
    const error =
      rawError instanceof CompactionStageError || rawError instanceof EagerRetryBlockedError
        ? rawError.error
        : rawError;
    throwIfSessionStreamDead(error);
    if (compactionFailure === undefined && runtime.config.abortSignal?.aborted === true) {
      const usage = takeUnkeptUsage();
      const { runId } = store.position();
      if (usage !== undefined && runId !== undefined) {
        await store.apply(recordRunUsage(runId, usage));
      }
    }
    throwIfTurnAborted(runtime.config.abortSignal);
    if (error instanceof DefinitionFailedError) {
      return await failTurn(runtime, store, error, "REACTION_FAILED");
    }
    const credentialError = credentialErrorIn(error);
    if (credentialError !== undefined) {
      if (generation.interrupted) return await steered();
      const creds = runtime.hostPorts.modelCredentials;
      if (creds === undefined) throw error;
      return await handleModelCredentialError(runtime, store, creds, credentialError, async () => {
        generation.end();
        store.setSession(changeHistory(store.session(), { extend: await discard("retried") }));
      });
    }
    const perUserModel = resolved.scoped !== undefined;
    if (compactionFailure !== undefined) {
      const { error: compErr } = compactionFailure;
      return compErr instanceof CompactionOverLimitError ||
        compErr instanceof CompactionOverflowError
        ? reportCompactionFailure(store, compErr)
        : await reportModelCallFailure(runtime, store, compErr, {
            perUserModel: perUserModel && agentSettings(runtime).compactionModel === undefined,
          });
    }
    if (generation.interrupted) return await steered();
    return await reportModelCallFailure(runtime, store, error, {
      perUserModel,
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
      durableModelPromptMessageCount:
        prompt.clientContext === undefined || prompt.clientContext.messages.length === 0
          ? request.history.length
          : undefined,
      endsTurnTools: endsTurnTools(succeededCatalog, runtime.endsTurn),
      modelId: succeededModel.reference.id,
      profile: succeededModel.profile,
      promptMessages: request.history,
      requestEnvelopeTokens,
      result,
      snapshot: succeededSnapshot ?? {
        instructions: initialInstructions,
        model: modelSnapshotOf(
          succeededModel.reference,
          modelIdentity(succeededModel.model),
          succeededModel.profile,
        ),
        tools: draftTools,
      },
    });
  } catch (error) {
    const promoted = result.promotedTasks ?? [];
    if (promoted.length > 0) {
      const persisted = new Set(
        suspendedSteps(store.session().state).flatMap((entry) =>
          entry.tasks.map((task) => task.callId),
        ),
      );
      await cancelPromotedTasks(promoted.filter((task) => !persisted.has(task.callId)));
    }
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
    if (draft === undefined) await prepareMessages();
    const resolvedTarget = meta.resolvedTarget;
    const active = resolvedTarget?.active ?? baseTarget;
    activeRenew = active.renew;

    const initialCatalog = resolvedTarget?.activeCatalog ?? catalog;
    const activeDraftTools = resolvedTarget?.activeDraftTools ?? draftTools;
    const activeToolTable = resolvedTarget?.activeTable ?? draftTable;
    const activeInitialInstructions =
      resolvedTarget?.activeInitialInstructions ?? initialInstructions;
    const activeSnapshot =
      resolvedTarget?.activeSnapshot ??
      modelSnapshotOf(active.reference, modelIdentity(active.model), active.profile)!;

    warnUnreadableFor(active);
    const preparedAttempt = await prepare(override, active, initialCatalog, activeDraftTools);

    const attempt = attemptIndex++;
    const runId = store.position().runId;
    if (runId !== undefined)
      await store.apply(startRunFact({ attempt, modelId: active.reference.id, runId }));
    started = attempt;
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
    ] = await shapeAttemptRequest(
      runtime,
      store,
      stack,
      shapeRequest,
      attempt,
      active,
      initialCatalog,
      activeDraftTools,
      activeToolTable,
      activeInitialInstructions,
      activeSnapshot,
      override,
      preparedAttempt,
      request,
      initialMessages,
      projectedMessages,
      turnMessages,
    );
    lastAttemptModel = active.model;
    lastAttemptTools = attemptCatalog.advertised.size;
    if (shapedEnvelopeTokens !== undefined) {
      requestEnvelopeTokens = envelopeOf(shapedEnvelopeTokens);
    }

    const runtimeContext =
      runtime.instrumentation?.resolveRuntimeContext({
        attempt,
        emissionState: store.position(),
        environment,
        modelInput: { instructions, messages: callMessages },
        session: store.session(),
      }) ?? {};
    const position = store.position();
    const attemptInstrumentation = runtime.instrumentation?.prepareAttempt({
      attempt,
      isFrameworkTool: runtime.isFrameworkTool,
      runId: position.runId!,
      runtimeContext,
      stepIndex: position.stepIndex,
      turnId: activeTurnId(position),
    });
    const maxOutputTokens =
      typeof effectiveMaxOutputTokens === "number" ? effectiveMaxOutputTokens : undefined;
    const { agentTag: activeAgentTag, headers: activeHeaders } = resolveAttemptAttribution(
      active,
      runtime.config.runtimeIdentity,
    );
    const auth = runtime.ctx.get(AuthKey) ?? null;
    const session = store.session();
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
          { reasoning: effectiveReasoning },
          {
            abortSignal: generation.signal,
            messages: callMessages,
            headers: activeHeaders,
            instructions,
            ...(maxOutputTokens !== undefined && { maxOutputTokens }),
            model: withUniqueCallIds(
              withGatewayTraceContext(
                active.model,
                active.profile,
                runtime.instrumentation?.gatewayTraceContextHeaders,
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
            onLanguageModelCallStart: (event: LanguageModelCallStartEvent) => {
              modelCallId = event.callId;
              attemptInstrumentation?.onLanguageModelCallStart(event);
            },
            onLanguageModelCallEnd: (event: LanguageModelCallEndEvent) => {
              attemptInstrumentation?.onLanguageModelCallEnd(event);
              if (generation.interrupted) return;
              unkeptUsage = runUsageOf({
                costUsd: extractGatewayCostUsd(event.providerMetadata),
                usage: event.usage,
              });
            },
            prepareStep: async ({ messages }) =>
              prepareStepRequest({
                agentTag: activeAgentTag,
                auth,
                ctx: runtime.ctx,
                messages,
                profile: active.profile,
                providerOptions: effectiveProviderOptions,
                session,
                suppressGatewayTranscripts: runtime.instrumentation?.suppressGatewayTranscripts,
              }),
            reasoning:
              runtime.ctx.get(AgentSessionRuntimeOverridesKey)?.reasoning ??
              active.reference.reasoning ??
              agentSettings(runtime).reasoning,
            ...(attemptCatalog.deferred.size > 0 && {
              repairToolCall: repairDeferredToolCall(attemptCatalog),
            }),
            runtimeContext,
            telemetry: attemptInstrumentation?.telemetry,
            tools: effectiveTools,
          },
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
        const prevMessages = initialMessages ?? [];
        const nextHistory = [...request.history, note];
        prompt.messages = nextHistory;
        projectedMessages = projectPrompt(prompt);
        request = {
          ...request,
          history: nextHistory,
          nonSystemMessages: [...request.nonSystemMessages, note],
        };
        draft = undefined;
        store.setSession(changeHistory(store.session(), { extend: nextHistory }));
        initialMessages = fromAiSdkMessages(request.nonSystemMessages);
        refreshCallStage?.({
          next: { instructions: initialInstructions, messages: initialMessages },
          prev: { instructions: initialInstructions, messages: prevMessages },
        });
      },
    );
    succeededModel = active;
    if (pendingRequest !== undefined) request = pendingRequest;
    succeededCatalog = attemptCatalog;
    succeededSnapshot = {
      instructions: activeInitialInstructions,
      model: activeSnapshot,
      tools: activeDraftTools,
    };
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
