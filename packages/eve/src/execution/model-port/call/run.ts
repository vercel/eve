import {
  type LanguageModel,
  type LanguageModelCallEndEvent,
  type LanguageModelCallStartEvent,
  type ModelMessage,
  streamText,
  type ToolSet,
  type TypedToolCall,
} from "ai";

import { hasNativeAsyncContext } from "#context/container.js";
import type { ContextAccessor } from "#context/key.js";
import { AgentSessionRuntimeOverridesKey, AuthKey, HistoryStateKey } from "#context/keys.js";
import { harnessContext, partsOf, toPublicTools } from "#definitions/harness/context.js";
import {
  DefinitionFailedError,
  evaluateStepValues,
  hasStage,
  mergeProviderOptionsShallow,
  modelSnapshotOf,
  rebaseCallRequest,
  runCallStage,
  runRequestStage,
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
import { announce } from "#definitions/messages.js";
import type { StepCatalog } from "#shared/step-catalog.js";
import { getInputTokenCount } from "#execution/compaction/engine.js";
import { compactedTurnInput, historyBeforeCall } from "#execution/compaction/step.js";
import type { AttachmentStager, CredentialedModel } from "#context/core-host.js";
import { agentSettings } from "#execution/core/effective-agent-config.js";
import type { NextStageSnapshot } from "#execution/core/harness-next.js";
import { enforceBudget, humanInputContext } from "#execution/hitl/intake.js";
import {
  fromAiSdkMessages,
  toAiSdkMessage,
  toAiSdkMessages,
} from "#execution/model-port/message-codec.js";
import {
  applyLastToolCacheBreakpoint,
  effectiveStepProviderOptions,
  modelIdentity,
  type ModelProfile,
  resolveBaseModelProfile,
} from "#execution/model-port/prompt-cache.js";
import { estimateRequestEnvelope } from "#execution/model-port/request-envelope.js";
import { summarizeKnownError } from "#execution/model-port/semantic-errors/index.js";
import type { HarnessStepResult } from "#execution/model-port/step-hooks.js";
import { emitStreamContent } from "#execution/model-port/stream/emission.js";
import { interruptStreamOnFailure } from "#execution/model-port/stream/interruptible-stream.js";
import { estimateTokens } from "#execution/model-port/token-estimate.js";
import {
  failBoundaryEvent,
  failTurn,
  prepareModelCall,
  stepSourceOf,
  type SessionStore,
  type StepRuntime,
} from "#execution/core/step-session.js";
import type { TurnInput } from "#execution/step/intake.js";
import {
  commitTurnInput,
  compactPrompt,
  previewPrompt,
  projectPrompt,
  type Prompt,
  withClientContext,
} from "#execution/step/prompt.js";
import {
  executeInlineCalls,
  type InlineCallResults,
  NO_INLINE_CALLS,
} from "#execution/tool-port/call-executor.js";
import {
  createEagerInlineCalls,
  settledEagerCallsToInterrupted,
} from "#execution/tool-port/eager-inline-calls.js";
import type { Announcement } from "#harness/announcements.js";
import { historyCallNames, toEntryStep, toEntryStream } from "#harness/execute-call.js";
import type { GenerationSteering } from "#harness/generation-steering.js";
import { interruptedAttemptNote } from "#harness/interrupted-attempt.js";
import {
  isUserModelMessage,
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
import {
  findSessionStreamWriteError,
  throwIfSessionStreamDead,
} from "#harness/session-stream-write-error.js";
import { isTurnCancellation, throwIfTurnAborted } from "#harness/turn-cancellation.js";
import type { StepResult } from "#harness/types.js";
import { createLogger, logError } from "#context/logging.js";
import type { Usage } from "#protocol/session-events/envelope.js";
import { nextRunId } from "#protocol/session-projection.js";

import type { RuntimeModelReference } from "#shared/agent-definition.js";
import { CompactionOverLimitError } from "#shared/compaction-over-limit-error.js";
import { CompactionOverflowError } from "#shared/compaction-strategy.js";
import type { EveModelMessage } from "#shared/eve-message.js";
import type {
  HarnessAnnouncementInput,
  HarnessRequest,
  HarnessTool,
  InstructionBlock,
} from "#shared/harness-definition.js";
import type { JsonObject } from "#shared/json.js";
import { readEnv } from "#shared/node-runtime.js";
import { toModelSchema } from "#tools/schema.js";
import { cancelPromotedTasks } from "#harness/execute-tool.js";
import {
  assertUsableResponse,
  createToolPrewarmer,
  emitStepActions,
  keepValidSkillReloadNotice,
  narrowRequestTools,
} from "./call.js";
import {
  credentialedModelOf,
  handleModelCredentialError,
  resolveModel,
} from "./credentialed-model.js";
import {
  credentialErrorIn,
  EmptyModelResponseError,
  isNoOutputGeneratedError,
  ModelStreamStalledError,
  rejectsCredential,
  toModelCallError,
} from "./errors.js";
import { isModelCallError } from "#shared/model-error.js";
import { modelCallErrorInfo, reportCompactionFailure, reportModelCallFailure } from "./failure.js";
import {
  buildGatewayAttributionHeaders,
  gatewayAgentTag,
  withGatewayTraceContext,
} from "./model.js";
import {
  modelInstructions,
  prepareStepRequest,
  stripDisabledProviderToolOptions,
  type RequestMessages,
  withTrailingUserNote,
} from "./request.js";
import { answerSkippedToolCalls, extractToolResultCallIds, withCallResults } from "./response.js";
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
const MODEL_OUTPUT_TIMEOUT_MS = 10 * 60_000;

export function streamModelAttempt(
  override: Pick<CallAttemptRequest, "reasoning">,
  options: Parameters<typeof streamText<ToolSet>>[0],
): ReturnType<typeof streamText<ToolSet>> {
  return streamText({
    ...options,
    maxRetries: 0,
    reasoning: override.reasoning ?? options.reasoning,
    timeout: { chunkMs: MODEL_OUTPUT_TIMEOUT_MS, firstChunkMs: MODEL_OUTPUT_TIMEOUT_MS },
  });
}

function classifyAttemptError(error: unknown, abortSignal?: AbortSignal): unknown {
  if (
    abortSignal?.aborted === true ||
    isModelCallError(error) ||
    error instanceof CompactionStageError ||
    error instanceof DefinitionFailedError ||
    isTurnCancellation(error) ||
    credentialErrorIn(error) !== undefined ||
    (error instanceof Error && error.name === "AbortError")
  ) {
    return error;
  }
  return toModelCallError(error);
}

const EMPTY_META: CallAttemptMeta = { explicit: new Set() };

export function modelAttempts<TResult, TTarget = unknown>(
  execute: (override: CallAttemptRequest, meta: CallAttemptMeta<TTarget>) => Promise<TResult>,
  options: {
    readonly abortSignal?: AbortSignal;
    readonly beforeAttempt?: () => void;
    readonly renew: () => CredentialedModel["renew"];
    readonly checkFailure?: (error: unknown) => void;
    readonly beforeRetry?: (error: unknown) => Promise<void>;
  },
): {
  readonly flushRetry: () => Promise<void>;
  readonly run: (override: CallAttemptRequest, meta?: CallAttemptMeta<TTarget>) => Promise<TResult>;
} {
  let failure: { readonly error: unknown } | undefined;
  const flushRetry = async () => {
    if (failure === undefined) return;
    const error = failure.error;
    failure = undefined;
    await options.beforeRetry?.(error);
  };
  return {
    flushRetry,
    run: async (override, meta = EMPTY_META as CallAttemptMeta<TTarget>) => {
      options.beforeAttempt?.();
      await flushRetry();
      for (;;) {
        try {
          return await execute(override, meta);
        } catch (error) {
          throwIfSessionStreamDead(error);
          options.checkFailure?.(error);
          const renew = options.renew();
          if (renew === undefined || !rejectsCredential(error)) {
            const classified = classifyAttemptError(error, options.abortSignal);
            failure = { error: classified };
            throw classified;
          }
          await renew(error);
          await options.beforeRetry?.(error);
        }
      }
    },
  };
}

function messageTextOf(content: ModelMessage["content"]): string | undefined {
  return typeof content === "string"
    ? content
    : Array.isArray(content) && content.length === 1 && content[0]?.type === "text"
      ? content[0].text
      : undefined;
}

export async function materializeAttempt(
  messages: readonly ModelMessage[],
  profile: ModelProfile,
  ctx: ContextAccessor,
  attachments: AttachmentStager,
): Promise<ModelMessage[]> {
  const hydrated = await attachments.hydrateSandboxAttachments(messages, ctx);
  return withTrailingUserNote(hydrated, undefined, profile);
}

export interface AttemptModelTarget {
  readonly model: LanguageModel;
  readonly profile: ModelProfile;
  readonly reference: RuntimeModelReference;
  readonly renew?: CredentialedModel["renew"];
  readonly scoped?: CredentialedModel["scoped"];
}

export function resolveAttemptAttribution(
  active: AttemptModelTarget,
  base: AttemptModelTarget,
  baseHeaders: Record<string, string> | undefined,
  baseTag: string | undefined,
  runtimeIdentity: StepRuntime["config"]["runtimeIdentity"],
  fallbackTag: boolean | undefined,
): { readonly agentTag: string | undefined; readonly headers: Record<string, string> | undefined } {
  if (active.model === base.model) return { agentTag: baseTag, headers: baseHeaders };
  const headers = buildGatewayAttributionHeaders(active.profile, runtimeIdentity);
  return {
    agentTag: gatewayAgentTag(active.reference.gatewayAgentTag ?? fallbackTag, headers),
    headers,
  };
}

export async function prepareAndMaterializeShapedAttempt(
  runtime: StepRuntime,
  active: AttemptModelTarget,
  input: {
    readonly instructions: readonly InstructionBlock[];
    readonly messages: readonly ModelMessage[];
    readonly providerOptions: Record<string, JsonObject> | undefined;
  },
): Promise<{
  readonly instructions: ReturnType<typeof modelInstructions>;
  readonly messages: ModelMessage[];
  readonly providerOptions: Record<string, JsonObject> | undefined;
}> {
  const native = prepareNativeRequest(runtime.hostPorts.nativeCompaction, active.profile, {
    messages: input.messages,
    providerOptions: input.providerOptions,
  });
  return {
    instructions: modelInstructions({ instructions: input.instructions, profile: active.profile }),
    messages: await materializeAttempt(
      native.messages,
      active.profile,
      runtime.ctx,
      runtime.hostPorts.attachments,
    ),
    providerOptions: native.providerOptions,
  };
}

export function refreshSwitchedRequest(input: {
  readonly current: HarnessRequest;
  readonly explicit: ReadonlySet<string>;
  readonly explicitProviderOptions?: Readonly<Record<string, JsonObject>>;
  readonly baseProviderOptions?: Readonly<Record<string, JsonObject>>;
  readonly defaultInstructions?: HarnessRequest["instructions"];
  readonly defaultMaxOutputTokens?: HarnessRequest["maxOutputTokens"];
  readonly defaultReasoning?: HarnessRequest["reasoning"];
  readonly defaultTools?: HarnessRequest["tools"];
}): HarnessRequest {
  const { current, explicit } = input;
  const providerOptions = mergeProviderOptionsShallow(
    input.baseProviderOptions,
    input.explicitProviderOptions,
  );
  const reasoning = explicit.has("reasoning") ? current.reasoning : input.defaultReasoning;
  const maxOutputTokens = explicit.has("maxOutputTokens")
    ? current.maxOutputTokens
    : input.defaultMaxOutputTokens;
  return {
    instructions: explicit.has("instructions")
      ? current.instructions
      : (input.defaultInstructions ?? current.instructions),
    messages: current.messages,
    tools: explicit.has("tools") ? current.tools : (input.defaultTools ?? current.tools),
    ...(reasoning !== undefined && { reasoning }),
    ...(maxOutputTokens !== undefined && { maxOutputTokens }),
    ...(providerOptions !== undefined && { providerOptions }),
  };
}

export function prepareNativeRequest(
  nativeCompaction: StepRuntime["hostPorts"]["nativeCompaction"],
  profile: ModelProfile,
  request: {
    readonly messages: readonly ModelMessage[];
    readonly providerOptions: Record<string, JsonObject> | undefined;
  },
): {
  readonly messages: ModelMessage[];
  readonly providerOptions: Record<string, JsonObject> | undefined;
} {
  if (nativeCompaction !== undefined) return nativeCompaction.prepareNative(profile, request);
  return { messages: [...request.messages], providerOptions: request.providerOptions };
}

export async function resolveAttemptModel(
  override: CallAttemptRequest["model"],
  base: AttemptModelTarget,
  resolveRuntimeModel: StepRuntime["config"]["resolveModel"],
  modelCredentials: StepRuntime["hostPorts"]["modelCredentials"],
  nativeCompaction?: StepRuntime["hostPorts"]["nativeCompaction"],
): Promise<AttemptModelTarget> {
  if (override === undefined || override === base.reference.id || override === base.model)
    return base;
  const loaded = await credentialedModelOf(
    typeof override === "string" ? await resolveRuntimeModel({ id: override }) : override,
    modelCredentials,
  );
  return {
    model: loaded.model,
    profile: resolveBaseModelProfile(
      loaded.model,
      undefined,
      nativeCompaction?.nativeFor(modelIdentity(loaded.model)),
    ),
    reference: {
      id: typeof override === "string" ? override : modelIdentity(loaded.model).modelId,
    },
    ...(loaded.renew !== undefined && { renew: loaded.renew }),
    ...(loaded.scoped !== undefined && { scoped: loaded.scoped }),
  };
}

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

class CompactionStageError {
  readonly error: unknown;
  constructor(error: unknown) {
    this.error = error;
  }
}

class EagerRetryBlockedError {
  readonly error: unknown;
  constructor(error: unknown) {
    this.error = error;
  }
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
  const unreadable = nativeCompaction?.warnUnreadable(
    profile,
    prompt.messages,
    modelIdentity(model),
  );
  if (unreadable !== undefined) log.warn(unreadable, { sessionId: store.session().sessionId });
  const attributionHeaders = buildGatewayAttributionHeaders(
    profile,
    runtime.config.runtimeIdentity,
  );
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

  const compact = async (
    override: CallAttemptRequest,
    active: AttemptModelTarget,
    attempt: Awaited<ReturnType<typeof prepare>>,
    activeCatalog: StepCatalog,
    activeDraftTools: Readonly<Record<string, HarnessTool>>,
    activeToolTable: ToolTable | undefined,
  ) => {
    const transition = await runCompaction(active, attempt);
    if (transition === undefined) {
      return {
        ...attempt,
        catalog: activeCatalog,
        draftTools: activeDraftTools,
        override,
        toolTable: activeToolTable,
      };
    }
    const rebased = rebaseCallRequest(override, transition.prev, transition.next);
    const nextCatalog = active.model === baseTarget.model ? catalog : activeCatalog;
    const nextDraftTools = active.model === baseTarget.model ? draftTools : activeDraftTools;
    const nextToolTable = active.model === baseTarget.model ? draftTable : activeToolTable;
    return {
      ...(await prepare(rebased, active, nextCatalog, nextDraftTools)),
      catalog: nextCatalog,
      draftTools: nextDraftTools,
      override: rebased,
      toolTable: nextToolTable,
    };
  };

  interface ResolvedTurnTarget {
    readonly active: AttemptModelTarget;
    readonly activeCatalog: StepCatalog;
    readonly activeDraftTools: Readonly<Record<string, HarnessTool>>;
    readonly activeInitialInstructions: readonly InstructionBlock[];
    readonly activeSnapshot: NonNullable<ReturnType<typeof modelSnapshotOf>>;
    readonly activeTable: ToolTable | undefined;
  }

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
    result = await runCallStage(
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
          const previousEve = fromAiSdkMessages(previous);
          const byEve = new Map(previousEve.map((message, index) => [message, previous[index]!]));
          const rewrittenEve = transform([...previousEve]);
          const rewritten = validateHarnessModelMessages(
            rewrittenEve.map((message) => byEve.get(message) ?? toAiSdkMessage(message)),
          );
          const originalIndices = new Map(previous.map((message, index) => [message, index]));
          if (
            rewritten.length !== previous.length ||
            rewritten.some((message, index) => {
              const original = previous[index];
              const originalIndex = originalIndices.get(message);
              return (
                original === undefined ||
                message.role !== original.role ||
                (originalIndex !== undefined && originalIndex !== index && message !== original) ||
                turnAnchorOf(message) !== turnAnchorOf(original) ||
                messageOriginOf(message) !== messageOriginOf(original) ||
                (isUserModelMessage(message) &&
                  isUserModelMessage(original) &&
                  message.kind !== original.kind)
              );
            })
          ) {
            throw new Error(
              'Harness "call" history rewrites must preserve message order and identity.',
            );
          }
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
          return async (options) => {
            if (prompt.messages.length === 0 || acceptedOutput || retryBlocked !== undefined)
              return false;
            await attempts.flushRetry();
            if (draft === undefined) await prepareMessages();
            const currentBase: CallAttemptRequest = {
              instructions: initialInstructions,
              messages: initialMessages ?? [],
              tools: draftTools,
            };
            return (
              (await runCompaction(
                baseTarget,
                await prepare(currentBase, baseTarget, catalog, draftTools),
                options?.overflow === true ? true : undefined,
              )) !== undefined
            );
          };
        },
        resolveModelSwitch: async ({
          current,
          explicit,
          explicitProviderOptions,
          model: nextModel,
        }) => {
          const active = await resolveAttemptModel(
            nextModel,
            baseTarget,
            runtime.config.resolveModel,
            runtime.hostPorts.modelCredentials,
            nativeCompaction,
          );
          const activeSnapshot = modelSnapshotOf(
            active.reference,
            modelIdentity(active.model),
            active.profile,
          )!;
          let activeDraftTools = draftTools;
          let activeCatalog = catalog;
          let activeTable = draftTable;
          let activeInitialInstructions = initialInstructions;
          if (active.model !== baseTarget.model) {
            const destStep = stepSourceOf(runtime, store);
            const destDraft = await stepDraft(destStep, undefined, activeSnapshot);
            const destTable = await destDraft.tools();
            activeTable = destTable;
            activeDraftTools = toPublicTools(destTable);
            activeCatalog = stepCatalogFromTable(
              destTable,
              destStep.session.rootSessionId !== undefined,
            );
            activeInitialInstructions = partsOf(await destDraft.system());
          }
          const destReasoning =
            runtime.ctx.get(AgentSessionRuntimeOverridesKey)?.reasoning ??
            active.reference.reasoning ??
            agentSettings(runtime).reasoning;
          if (explicit.has("tools")) {
            for (const [name, tool] of Object.entries(current.tools)) {
              if (!Object.hasOwn(activeDraftTools, name) || tool.name !== name) {
                throw new Error(
                  `Harness "call" offered tool "${tool.name}" which is not available for fallback model "${active.reference.id}".`,
                );
              }
            }
          }
          const refreshed = refreshSwitchedRequest({
            baseProviderOptions: active.reference.providerOptions as
              | Readonly<Record<string, JsonObject>>
              | undefined,
            current,
            defaultInstructions: activeInitialInstructions,
            defaultReasoning: destReasoning,
            defaultTools: activeDraftTools,
            explicit,
            explicitProviderOptions,
          });
          return {
            model: activeSnapshot,
            request: refreshed,
            target: {
              active,
              activeCatalog,
              activeDraftTools,
              activeInitialInstructions,
              activeSnapshot,
              activeTable,
            },
          };
        },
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
      await recordUsage({ ifChanged: true, tools: catalog.advertised.size }).catch((usageError) => {
        logError(log, "failed to record usage after interrupted or failed model call", usageError, {
          sessionId: store.session().sessionId,
        });
      });
    }
  }

  let stepResult: StepResult;
  try {
    await recordUsage({ tools: catalog.advertised.size });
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
    const initialDraftTools = resolvedTarget?.activeDraftTools ?? draftTools;
    const initialToolTable = resolvedTarget?.activeTable ?? draftTable;
    const activeInitialInstructions =
      resolvedTarget?.activeInitialInstructions ?? initialInstructions;
    const activeSnapshot =
      resolvedTarget?.activeSnapshot ??
      modelSnapshotOf(active.reference, modelIdentity(active.model), active.profile)!;

    const {
      catalog: compactedCatalog,
      draftTools: compactedDraftTools,
      envelopeTokens: preparedTokens,
      instructions: preparedInstructions,
      messages: preparedMessages,
      override: effectiveOverride,
      providerOptions: preparedProviderOptions,
      toolTable: activeToolTable,
      tools: preparedTools,
    } = await compact(
      override,
      active,
      await prepare(override, active, initialCatalog, initialDraftTools),
      initialCatalog,
      initialDraftTools,
      initialToolTable,
    );
    let attemptCatalog = compactedCatalog;
    const activeDraftTools = compactedDraftTools;
    const attempt = attemptIndex++;
    const runId = store.position().runId;
    if (runId !== undefined)
      await store.apply(startRunFact({ attempt, modelId: active.reference.id, runId }));
    started = attempt;
    requestEnvelopeTokens = envelopeOf(preparedTokens);
    generation.begin();
    let instructions = preparedInstructions;
    let callMessages: ModelMessage[];
    let effectiveTools = preparedTools;
    let excludedTools: ReadonlySet<string> | undefined;
    let effectiveProviderOptions = preparedProviderOptions as
      | Record<string, JsonObject>
      | undefined;
    let effectiveReasoning = effectiveOverride.reasoning;
    let effectiveMaxOutputTokens = effectiveOverride.maxOutputTokens;
    let pendingRequest: RequestMessages | undefined;
    let requestShaped = false;
    let shapedRequest: HarnessRequest | undefined;
    const pendingAnnouncements: HarnessAnnouncementInput[] = [];

    if (shapeRequest) {
      const bottomTools: Record<string, HarnessTool> = {};
      for (const [name, tool] of Object.entries(effectiveOverride.tools)) {
        const preparedTool = preparedTools[name];
        if (preparedTool !== undefined) {
          bottomTools[name] =
            typeof preparedTool.description === "string" &&
            preparedTool.description !== tool.description
              ? { ...tool, description: preparedTool.description }
              : tool;
        }
      }
      const baseProviderOptions = effectiveStepProviderOptions(
        active.profile,
        effectiveProviderOptions,
      );
      const baseRequest: HarnessRequest = {
        instructions: effectiveOverride.instructions,
        messages: effectiveOverride.messages,
        tools: bottomTools,
        ...(effectiveOverride.reasoning !== undefined && {
          reasoning: effectiveOverride.reasoning,
        }),
        ...(effectiveOverride.maxOutputTokens !== undefined && {
          maxOutputTokens: effectiveOverride.maxOutputTokens,
        }),
        ...(baseProviderOptions !== undefined && {
          providerOptions: baseProviderOptions,
        }),
      };
      const shaped = await runRequestStage(
        stack,
        () => ({
          ...harnessContext(runtime.ctx, {
            history: request.history,
            instructions: activeInitialInstructions,
            model: activeSnapshot,
            tools: activeDraftTools,
            view: store.view().projection.view,
          }),
          announce: (announcement) => {
            pendingAnnouncements.push(announcement);
          },
          attempt: attempt + 1,
          model: activeSnapshot,
          purpose: "turn",
          step: store.position().stepIndex,
        }),
        async () => baseRequest,
        { ...(activeToolTable !== undefined && { toolTable: activeToolTable }) },
      );
      shapedRequest = shaped;
      if (shaped === baseRequest) {
        callMessages = await materializeAttempt(
          preparedMessages,
          active.profile,
          runtime.ctx,
          runtime.hostPorts.attachments,
        );
      } else {
        requestShaped = true;
        const preparedShaped = await prepareAndMaterializeShapedAttempt(runtime, active, {
          instructions: shaped.instructions,
          messages: toAiSdkMessages(shaped.messages),
          providerOptions: shaped.providerOptions,
        });
        instructions = preparedShaped.instructions;
        callMessages = preparedShaped.messages;
        effectiveTools = narrowRequestTools(preparedTools, shaped.tools);
        effectiveProviderOptions = preparedShaped.providerOptions;
        effectiveReasoning = shaped.reasoning;
        effectiveMaxOutputTokens = shaped.maxOutputTokens;
      }
    } else {
      callMessages = await materializeAttempt(
        preparedMessages,
        active.profile,
        runtime.ctx,
        runtime.hostPorts.attachments,
      );
    }

    const removed = new Set(
      [...attemptCatalog.advertised.keys()].filter((name) => !Object.hasOwn(effectiveTools, name)),
    );
    if (removed.size > 0) {
      excludedTools = removed;
      const previousCatalog = attemptCatalog;
      attemptCatalog = attemptCatalog.narrow(removed);
      let updatedTools: ToolSet | undefined;
      for (const [name, entry] of attemptCatalog.advertised) {
        const existing = effectiveTools[name];
        if (existing === undefined) continue;
        if (entry.inputSchema === previousCatalog.advertised.get(name)?.inputSchema) continue;
        updatedTools ??= { ...effectiveTools };
        updatedTools[name] = {
          ...existing,
          inputSchema: toModelSchema(entry.inputSchema, "input"),
        };
      }
      if (updatedTools !== undefined) effectiveTools = updatedTools;
      effectiveProviderOptions = stripDisabledProviderToolOptions(
        effectiveProviderOptions,
        removed,
      );
    }
    if (pendingAnnouncements.length > 0 && shapedRequest !== undefined) {
      const resolvedProviderOptions = effectiveStepProviderOptions(
        active.profile,
        effectiveProviderOptions,
      );
      let finalRequest: HarnessRequest;
      if (resolvedProviderOptions === shapedRequest.providerOptions) {
        finalRequest = shapedRequest;
      } else if (resolvedProviderOptions === undefined) {
        const rest = { ...shapedRequest };
        delete (rest as { providerOptions?: unknown }).providerOptions;
        finalRequest = rest;
      } else {
        finalRequest = { ...shapedRequest, providerOptions: resolvedProviderOptions };
      }
      const attemptAnnouncements: Record<string, Announcement> = {};
      for (const entry of pendingAnnouncements) {
        const resolvedAnnouncement = typeof entry === "function" ? entry(finalRequest) : entry;
        if (resolvedAnnouncement === undefined) continue;
        const { key, metadata, ...rest } = resolvedAnnouncement;
        attemptAnnouncements[key] = {
          ...rest,
          ...(metadata !== undefined && { metadata: { ...metadata } }),
        };
      }
      if (Object.keys(attemptAnnouncements).length > 0) {
        const next = announce(
          { historyState: request.historyState, record: request.history },
          new Set(turnMessages),
          attemptAnnouncements,
        );
        if (next.record !== request.history || next.historyState !== request.historyState) {
          const existing = new Set(request.history);
          const added = next.record.filter((m) => !existing.has(m));
          if (added.length > 0) {
            const out = [...callMessages];
            const first = turnMessages[0];
            const firstText = first === undefined ? undefined : messageTextOf(first.content);
            const index =
              first === undefined
                ? out.length
                : out.findLastIndex(
                    (m) =>
                      m.role === first.role &&
                      (m.content === first.content ||
                        (firstText !== undefined && messageTextOf(m.content) === firstText)),
                  );
            const fallbackIndex = Math.max(0, out.length - turnMessages.length);
            out.splice(index === -1 ? fallbackIndex : index, 0, ...added);
            callMessages = out;
          }
          pendingRequest = { ...request, history: next.record, historyState: next.historyState };
        }
      }
    }
    if (shapeRequest) {
      if (active.profile.anthropicCache) {
        effectiveTools = applyLastToolCacheBreakpoint(
          effectiveTools,
          active.profile.anthropicCache,
        );
      }
      if (requestShaped || pendingRequest !== undefined) {
        requestEnvelopeTokens = envelopeOf(
          await estimateRequestEnvelope({
            history: prepareNativeRequest(nativeCompaction, active.profile, {
              messages: projectedMessages,
              providerOptions: undefined,
            }).messages,
            instructions,
            messages: callMessages,
            tools: effectiveTools,
          }),
        );
      }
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
      baseTarget,
      attributionHeaders,
      gatewayAgentTag(reference.gatewayAgentTag, attributionHeaders),
      runtime.config.runtimeIdentity,
      undefined,
    );
    const auth = runtime.ctx.get(AuthKey) ?? null;
    const session = store.session();
    let modelCallId: string | undefined;
    try {
      const streamResult = streamModelAttempt(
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
      );

      let attemptAbandoned = false;
      const publish: typeof store.publish = async (publication, published) => {
        if (attemptAbandoned) return;
        acceptedOutput = true;
        await store.publish(publication, published);
      };
      const eager =
        runtime.config.eagerToolExecution === true && hasNativeAsyncContext
          ? createEagerInlineCalls({
              abortSignal: generation.signal,
              approvalMemory,
              beforeExecute: () => generation.protectToolExecution(),
              beforeToolStart: async () => {
                await runtime.config.checkpoint?.(store.session());
              },
              ctx: runtime.ctx,
              messages: callMessages,
              modelCallId: () => modelCallId,
              telemetry: attemptInstrumentation?.telemetry,
              tools: attemptCatalog,
            })
          : undefined;
      try {
        const { invalidInputToolCallIds, trailingInlineToolResultParts } = await emitStreamContent(
          publish,
          store.position(),
          toEntryStream(
            interruptStreamOnFailure(streamResult.fullStream, generation.signal),
            attemptCatalog.resolve,
            createToolPrewarmer(attemptCatalog, runtime, generation.signal),
          ),
          {
            excludedActionToolNames: new Set(),
            finalReplyOnly: runtime.finalReplyOnly,
            held:
              runtime.finalReplyOnly &&
              (runtime.config.backgroundTasks?.workingTaskIds(store.session()).length ?? 0) > 0,
            interruptSignal: generation.signal,
            ...(eager !== undefined && {
              onToolCall: (toolCall, streamPublish) => eager.observe(toolCall, streamPublish),
            }),
            sessionCall: (callId) => store.view().projection.view.calls[callId],
            tools: attemptCatalog,
          },
        );
        throwIfTurnAborted(runtime.config.abortSignal);
        generation.check();
        const [stepResult, responseMessages] = toEntryStep(
          ...(await Promise.all([streamResult.finalStep, streamResult.responseMessages])),
          attemptCatalog.resolve,
        );
        assertUsableResponse(stepResult, responseMessages, {
          allowEmptyStop: !runtime.hasDelegatedCaller,
          hasInlineResults: trailingInlineToolResultParts.length > 0,
        });
        let notifiedInlineUsage = false;
        const notifyInlineUsage = () => {
          if (notifiedInlineUsage) return;
          notifiedInlineUsage = true;
          earlyUsageRecord = recordUsage({
            pendingUsage: runUsageOf({
              costUsd: extractGatewayCostUsd(stepResult.providerMetadata),
              usage: stepResult.usage,
            }),
            tools: catalog.advertised.size,
          }).then(
            () => true,
            () => false,
          );
        };
        const { sequence, stepIndex, turnId } = store.position();
        let calls: InlineCallResults;
        if (stepResult.finishReason !== "stop" && stepResult.finishReason !== "tool-calls") {
          if (eager === undefined) {
            calls = NO_INLINE_CALLS;
          } else {
            if (eager.hasStarted()) notifyInlineUsage();
            const settled = await eager.settleStarted(store.publish);
            throwIfTurnAborted(runtime.config.abortSignal);
            if (settled.calls.length === 0) {
              calls = NO_INLINE_CALLS;
            } else {
              const parts = [];
              const signIns = [];
              const toolResults = [];
              for (const { outcome } of settled.calls) {
                parts.push(...outcome.settled.map((r) => r.part));
                if (outcome.signIn !== undefined) signIns.push(outcome.signIn);
                toolResults.push(...outcome.toolResults);
              }
              calls = {
                approvals: [],
                continuations: [],
                parts,
                promotedTasks: [],
                signIns,
                toolResults,
                workflow: [],
              };
            }
          }
        } else {
          if (eager?.hasStarted()) notifyInlineUsage();
          calls = await executeInlineCalls({
            abortSignal: generation.signal,
            approvalMemory,
            beforeExecute: () => {
              generation.protectToolExecution();
              notifyInlineUsage();
            },
            beforeToolStart: async () => {
              await runtime.config.checkpoint?.(store.session());
            },
            continuations: runtime.config.continuations,
            ctx: runtime.ctx,
            ...(eager !== undefined && { eager }),
            event: { sequence, stepIndex, turnId },
            excludedCallIds: new Set([
              ...invalidInputToolCallIds,
              ...extractToolResultCallIds(responseMessages),
            ]),
            ...(excludedTools !== undefined && { excludedTools: [...excludedTools] }),
            messages: callMessages,
            modelCallId: stepResult.callId,
            publish: store.publish,
            telemetry: attemptInstrumentation?.telemetry,
            toolCalls: (stepResult.toolCalls ?? []) as TypedToolCall<ToolSet>[],
            tools: attemptCatalog,
          });
          if (eager !== undefined) {
            const strayStreamError = await eager.abort(
              new Error("Eager call omitted from step result."),
            );
            throwIfSessionStreamDead(strayStreamError);
          }
        }
        throwIfTurnAborted(runtime.config.abortSignal);
        const handledCallIds = new Set([
          ...invalidInputToolCallIds,
          ...calls.parts.map((part) => part.toolCallId),
          ...calls.signIns.map((signIn) => signIn.callId),
        ]);
        const notRun = answerSkippedToolCalls(stepResult, attemptCatalog, handledCallIds);
        unkeptUsage = undefined;
        await emitStepActions(store.publish, store.position(), stepResult, notRun);
        const step = withCallResults({
          answers: [...trailingInlineToolResultParts, ...notRun],
          calls,
          responseMessages,
          stepResult,
        });
        succeededModel = active;
        if (pendingRequest !== undefined) request = pendingRequest;
        succeededCatalog = attemptCatalog;
        succeededSnapshot = {
          instructions: activeInitialInstructions,
          model: activeSnapshot,
          tools: activeDraftTools,
        };
        return excludedTools === undefined ? step : { ...step, excludedTools: [...excludedTools] };
      } catch (error) {
        if (eager === undefined) throw error;
        const abandonEager = async (reason: unknown): Promise<void> => {
          attemptAbandoned = true;
          const eagerStreamError = await eager.abort(reason);
          throwIfSessionStreamDead(reason);
          throwIfSessionStreamDead(eagerStreamError);
        };
        if (
          findSessionStreamWriteError(error) !== undefined ||
          runtime.config.abortSignal?.aborted === true ||
          !eager.hasStarted()
        ) {
          await abandonEager(error);
          throw error;
        }
        let settled: Awaited<ReturnType<typeof eager.settleStarted>>;
        try {
          settled = await eager.settleStarted(store.publish);
          attemptAbandoned = true;
        } catch (settleError) {
          retryBlocked = { error };
          log.warn("suppressing model retry after eager settlement failure", {
            sessionId: store.session().sessionId,
            turnId: store.position().turnId,
          });
          await abandonEager(settleError);
          throwIfTurnAborted(runtime.config.abortSignal);
          throw error;
        }
        if (settled.hasSignIn) {
          retryBlocked = { error };
          log.warn("suppressing model retry after eager authorization signal", {
            sessionId: store.session().sessionId,
            turnId: store.position().turnId,
          });
        }
        const note = interruptedAttemptNote(settledEagerCallsToInterrupted(settled.calls));
        if (note !== undefined) {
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
        }
        throw error;
      }
    } catch (error) {
      throwIfSessionStreamDead(error);
      generation.check();
      if (
        error instanceof Error &&
        (error.name === "AbortError" || error.name === "TimeoutError") &&
        !generation.signal.aborted
      ) {
        throw new ModelStreamStalledError({ cause: error });
      }
      if (isNoOutputGeneratedError(error)) throw new EmptyModelResponseError({ cause: error });
      throw error;
    }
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
