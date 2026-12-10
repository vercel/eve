import {
  type LanguageModel,
  type LanguageModelCallEndEvent,
  type ModelMessage,
  streamText,
  type ToolSet,
  type TypedToolCall,
} from "ai";

import { AgentSessionRuntimeOverridesKey, AuthKey, HistoryStateKey } from "#context/keys.js";
import {
  harnessContext,
  partsOf,
  sectionsOf,
  toPublicTools,
} from "#definitions/harness/context.js";
import {
  DefinitionFailedError,
  evaluateStepValues,
  hasStage,
  modelSnapshotOf,
  rebaseCallRequest,
  renderSystem,
  runCallStage,
  runStage,
  sessionHarness,
  stepCatalog,
  stepDraft,
  stepMessages,
  type CallRequestTransition,
  type HarnessStepDraft,
  type Section,
} from "#definitions/harness/stack.js";
import type { StepCatalog } from "#shared/step-catalog.js";
import { getInputTokenCount } from "#execution/compaction/engine.js";
import { compactedTurnInput, historyBeforeCall } from "#execution/compaction/step.js";
import { coreAttachments, coreHost } from "#context/core-host.js";
import { agentSettings } from "#execution/core/effective-agent-config.js";
import type { NextStageSnapshot } from "#execution/core/harness-next.js";
import { enforceBudget, humanInputContext } from "#execution/hitl/intake.js";
import {
  fromAiSdkMessages,
  toAiSdkMessage,
  toAiSdkMessages,
} from "#execution/model-port/message-codec.js";
import {
  modelIdentity,
  type ModelProfile,
  prepareNativeCompactionRequest,
  resolveModelProfile,
  unreadableCompactionWarning,
} from "#execution/model-port/model-profile.js";

import { applyLastToolCacheBreakpoint } from "#execution/model-port/prompt-cache.js";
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
import { executeInlineCalls, NO_INLINE_CALLS } from "#execution/tool-port/call-executor.js";
import { historyCallNames, toEntryStep, toEntryStream } from "#harness/execute-call.js";
import type { GenerationSteering } from "#harness/generation-steering.js";
import {
  isUserModelMessage,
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
import { isTurnCancellation, throwIfTurnAborted } from "#harness/turn-cancellation.js";
import type { StepResult } from "#harness/types.js";
import { createLogger, logError } from "#context/logging.js";
import { CALL_TOOL_NAME, SKILL_TOOL_NAME } from "#protocol/catalog-tools.js";
import { REPLY_TOOL_NAME } from "#protocol/reply-tool.js";
import type { Usage } from "#protocol/session-events/envelope.js";
import { nextRunId } from "#protocol/session-projection.js";

import type { RuntimeModelReference } from "#runtime/agent/bootstrap.js";
import { CompactionOverLimitError } from "#shared/compaction-over-limit-error.js";
import { CompactionOverflowError } from "#shared/compaction-strategy.js";
import type { EveMessage } from "#shared/eve-message.js";
import type {
  HarnessCallRequest,
  HarnessRequest,
  HarnessTool,
} from "#shared/harness-definition.js";
import type { JsonObject } from "#shared/json.js";
import { readEnv } from "#shared/node-runtime.js";
import { toModelSchema } from "#tools/schema.js";
import { cancelPromotedTasks } from "#tools/task-handoff.js";
import {
  assertUsableResponse,
  createToolPrewarmer,
  emitStepActions,
  keepValidSkillReloadNotice,
  narrowRequestTools,
} from "./call.js";
import type { CredentialedModel } from "./credential.js";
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
import { resolveMaxOutputTokens } from "./recovery.js";
import {
  modelInstructions,
  prepareStepRequest,
  type RequestMessages,
  withTrailingUserNote,
} from "./request.js";
import { answerSkippedToolCalls, extractToolResultCallIds, withCallResults } from "./response.js";
import {
  type EndsTurnTools,
  endsTurnTools,
  frameworkToolNames,
  prepareModelTools,
} from "./tools.js";
import { withUniqueCallIds } from "./unique-call-ids.js";
import { extractGatewayCostUsd, modelUsageRecorder, runUsageOf } from "./usage.js";

const environment = readEnv("NODE_ENV") ?? "unknown";
const log = createLogger("harness.tool-loop");
const MODEL_OUTPUT_TIMEOUT_MS = 10 * 60_000;
export const COMPACTION_SUMMARY_MAX_OUTPUT_TOKENS = 8_192;

export function streamModelAttempt(
  override: HarnessCallRequest,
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

export function modelAttempts<TResult>(
  execute: (override: HarnessCallRequest) => Promise<TResult>,
  options: {
    readonly abortSignal?: AbortSignal;
    readonly renew: CredentialedModel["renew"];
    readonly checkFailure?: () => void;
    readonly beforeRetry?: (error: unknown) => Promise<void>;
  },
): {
  readonly flushRetry: () => Promise<void>;
  readonly run: (override: HarnessCallRequest) => Promise<TResult>;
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
    run: async (override) => {
      await flushRetry();
      for (;;) {
        try {
          return await execute(override);
        } catch (error) {
          throwIfSessionStreamDead(error);
          options.checkFailure?.();
          if (options.renew === undefined || !rejectsCredential(error)) {
            const classified = classifyAttemptError(error, options.abortSignal);
            failure = { error: classified };
            throw classified;
          }
          await options.renew(error);
          await options.beforeRetry?.(error);
        }
      }
    },
  };
}

export async function materializeAttempt(
  messages: readonly ModelMessage[],
  profile: ModelProfile,
): Promise<ModelMessage[]> {
  let hydrated = await coreAttachments().hydrateSandboxAttachments(messages);
  if (profile.filesOutsideToolResults) {
    hydrated = coreAttachments().moveToolResultFilesToUserMessages(hydrated);
  }
  return withTrailingUserNote(hydrated, undefined, profile);
}

export function extraInstructionSuffix(
  override: readonly string[] | undefined,
  initial: readonly string[],
): string | null | undefined {
  if (override === undefined || override === initial) return undefined;
  return override.length >= initial.length &&
    initial.every((part, index) => override[index] === part)
    ? override.slice(initial.length).join("\n\n")
    : null;
}

function resolveCallInstructions(
  override: readonly string[] | undefined,
  initial: readonly string[],
  baseSystem: string | readonly string[],
  baseSections: readonly Section[],
  profile: ModelProfile,
) {
  const suffix = extraInstructionSuffix(override, initial);
  if (suffix === undefined) return modelInstructions({ instructions: baseSystem, profile });
  if (suffix !== null) {
    return modelInstructions({
      ...(suffix.length > 0 && { extraSystemNote: suffix }),
      instructions: baseSystem,
      profile,
    });
  }
  return modelInstructions({
    instructions: renderSystem(sectionsOf(baseSections, override!, "harness:call")),
    profile,
  });
}

export async function resolveAttemptModel(
  override: HarnessCallRequest["model"],
  base: {
    readonly model: LanguageModel;
    readonly profile: ModelProfile;
    readonly reference: RuntimeModelReference;
  },
  resolveRuntimeModel: StepRuntime["config"]["resolveModel"],
) {
  if (override === undefined || override === base.reference.id) return base;
  const loaded = await credentialedModelOf(
    typeof override === "string" ? await resolveRuntimeModel({ id: override }) : override,
  );
  return {
    model: loaded.model,
    profile: resolveModelProfile(loaded.model),
    reference: {
      id: typeof override === "string" ? override : modelIdentity(loaded.model).modelId,
    },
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
  const failed = await prepareModelCall(runtime, store, prepared);
  if (failed !== undefined) return failed;
  const committed = commitTurnInput(prepared);
  store.setSession(committed.session);
  const { prompt } = committed;
  const overBudget = await enforceBudget(runtime, store, prompt.messages);
  if (overBudget !== undefined) return overBudget;

  const resolved = await resolveModel(runtime, store);
  if ("failed" in resolved) return resolved.failed;
  const { model, reference, renew: renewCredential } = resolved;
  const requested = await requestRun(runtime, store, prompt);
  if (requested !== undefined) return requested;

  const profile = resolveModelProfile(model, reference.promptCache);
  const unreadable = unreadableCompactionWarning(profile, prompt.messages, modelIdentity(model));
  if (unreadable !== undefined) log.warn(unreadable, { sessionId: store.session().sessionId });
  const attributionHeaders = buildGatewayAttributionHeaders(
    profile,
    runtime.config.runtimeIdentity,
  );
  const stack = await sessionHarness(runtime.ctx);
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
  let baseSections: readonly Section[] = [];
  let initialInstructions: readonly string[] = [];
  let draftTools: Readonly<Record<string, HarnessTool>> = {};
  let initialMessages: readonly EveMessage[] | undefined;
  let system: string | readonly string[] = "";
  let unkeptUsage: Usage | undefined;
  let compactionFailure: { readonly error: unknown } | undefined;
  let attemptIndex = 0;
  let started: number | undefined;
  let acceptedOutput = false;
  let lastMaxOutputTokens: number | undefined;
  let earlyUsageRecord: Promise<boolean> | undefined;
  let activeModel = { model, profile, reference };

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
      skillCatalog: catalog.advertised.has(SKILL_TOOL_NAME) ? catalog.skills : undefined,
    };
    draft = await stepDraft(stepSourceOf(runtime, store), call);
    draftTools = toPublicTools(await draft.tools());
    baseSections = await draft.system();
    initialInstructions = partsOf(baseSections);
    system = renderSystem(baseSections);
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
    override: HarnessCallRequest,
    active: {
      readonly model: LanguageModel;
      readonly profile: ModelProfile;
      readonly reference: RuntimeModelReference;
    },
  ) => {
    runtime.setFrameworkTools(frameworkToolNames(catalog));
    const tools = await prepareModelTools({
      applyCacheBreakpoint: !shapeRequest,
      catalog,
      disabledProviderTools: override.disabledProviderTools,
      outputSchema: store.session().outputSchema,
      profile: active.profile,
    });
    const native = prepareNativeCompactionRequest(active.profile, {
      messages:
        override.messages === undefined || override.messages === initialMessages
          ? request.nonSystemMessages
          : toAiSdkMessages(override.messages),
      providerOptions: active.reference.providerOptions,
    });
    const instructions = resolveCallInstructions(
      override.instructions,
      initialInstructions,
      system,
      baseSections,
      active.profile,
    );
    const envelopeTokens = await estimateRequestEnvelope({
      history: prepareNativeCompactionRequest(active.profile, {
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
    active: typeof activeModel,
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
        renew: renewCredential,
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
    const prevMessages = initialMessages;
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
        { keepModel: true },
      );
      catalog = await stepCatalog(stepSourceOf(runtime, store));
    } catch (error) {
      compactionFailure = { error };
      throw new CompactionStageError(error);
    }
    await prepareMessages();
    initialMessages = fromAiSdkMessages(request.nonSystemMessages);
    const transition: CallRequestTransition = {
      next: { instructions: initialInstructions, messages: initialMessages },
      prev: { instructions: prevInstructions, messages: prevMessages },
    };
    refreshCallStage?.(transition);
    return transition;
  };

  const compact = async (
    override: HarnessCallRequest,
    active: typeof activeModel,
    attempt: Awaited<ReturnType<typeof prepare>>,
  ) => {
    const transition = await runCompaction(active, attempt);
    if (transition === undefined) return { ...attempt, override };
    const rebased = rebaseCallRequest(override, transition.prev, transition.next);
    return { ...(await prepare(rebased, active)), override: rebased };
  };

  let result: HarnessStepResult | undefined;
  try {
    await prepareMessages();
    initialMessages = fromAiSdkMessages(request.nonSystemMessages);
    const attempts = modelAttempts(runAttempt, {
      abortSignal: runtime.config.abortSignal,
      beforeRetry: prepareRetry,
      checkFailure: () => {
        if (compactionFailure !== undefined)
          throw new CompactionStageError(compactionFailure.error);
        throwIfTurnAborted(runtime.config.abortSignal);
        generation.check();
      },
      renew: renewCredential,
    });
    result = await runCallStage(
      stack,
      {
        abortSignal: generation.signal,
        attemptedMaxOutputTokens: () => lastMaxOutputTokens,
        compact: async () => false,
        get hasEmittedOutput() {
          return acceptedOutput;
        },
        model: modelSnapshotOf(reference, modelIdentity(model))!,
        purpose: "turn" as const,
        request: { instructions: initialInstructions, messages: initialMessages },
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
          draft = undefined;
        },
        sessionId: store.session().sessionId,
        turnId: store.position().turnId,
      },
      attempts.run,
      {
        bindCompact: (refresh) => {
          refreshCallStage = refresh;
          return async (options) => {
            if (prompt.messages.length <= 1 || acceptedOutput) return false;
            await attempts.flushRetry();
            if (draft === undefined) await prepareMessages();
            return (
              (await runCompaction(
                activeModel,
                await prepare({}, activeModel),
                options?.overflow === true ? true : undefined,
              )) !== undefined
            );
          };
        },
      },
    );
  } catch (rawError) {
    const error = rawError instanceof CompactionStageError ? rawError.error : rawError;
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
      const creds = coreHost().modelCredentials;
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
      catalog,
      durableModelPromptMessageCount:
        prompt.clientContext === undefined || prompt.clientContext.messages.length === 0
          ? request.history.length
          : undefined,
      endsTurnTools: endsTurnTools(catalog, runtime.endsTurn),
      modelId: activeModel.reference.id,
      profile: activeModel.profile,
      promptMessages: request.history,
      requestEnvelopeTokens,
      result,
      snapshot: {
        instructions: initialInstructions,
        model: modelSnapshotOf(activeModel.reference, modelIdentity(activeModel.model)),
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

  async function runAttempt(override: HarnessCallRequest): Promise<HarnessStepResult> {
    if (draft === undefined) await prepareMessages();
    const active = await resolveAttemptModel(
      override.model,
      { model, profile, reference },
      runtime.config.resolveModel,
    );
    activeModel = active;
    const {
      envelopeTokens: preparedTokens,
      instructions: preparedInstructions,
      messages,
      override: effectiveOverride,
      providerOptions,
      tools,
    } = await compact(override, active, await prepare(override, active));
    const attempt = attemptIndex++;
    const runId = store.position().runId;
    if (runId !== undefined)
      await store.apply(startRunFact({ attempt, modelId: active.reference.id, runId }));
    started = attempt;
    requestEnvelopeTokens = Math.max(
      0,
      preparedTokens - (estimateTokens(request.history) - estimateTokens(prompt.messages)),
    );
    generation.begin();
    let instructions = preparedInstructions;
    let callMessages = await materializeAttempt(messages, active.profile);
    let effectiveTools = tools;
    let attemptCatalog = catalog;
    let excludedTools: ReadonlySet<string> | undefined;
    let requestProviderOptions: Record<string, JsonObject> | undefined;
    let envelopeTokens = requestEnvelopeTokens;
    if (shapeRequest) {
      const draftSections = baseSections;
      const callInstructions = effectiveOverride.instructions ?? initialInstructions;
      const shaped = await runStage<ReturnType<typeof harnessContext>, HarnessRequest>(
        stack,
        "request",
        () =>
          harnessContext(runtime.ctx, {
            history: request.history,
            instructions: initialInstructions,
            model: modelSnapshotOf(active.reference, modelIdentity(active.model)),
            tools: draftTools,
            view: store.view().projection.view,
          }),
        async () => ({
          instructions: callInstructions,
          messages: fromAiSdkMessages(callMessages),
          ...(providerOptions !== undefined && { providerOptions }),
          tools: Object.fromEntries(
            Object.entries(tools)
              .filter(([name]) => name !== REPLY_TOOL_NAME)
              .map(([name, tool]) => [
                name,
                {
                  deferred: false,
                  description: typeof tool.description === "string" ? tool.description : "",
                  name,
                },
              ]),
          ),
        }),
      );
      instructions = modelInstructions({
        instructions: renderSystem(
          sectionsOf(draftSections, shaped.instructions, "harness:request"),
        ),
        profile: active.profile,
      });
      callMessages = toAiSdkMessages(shaped.messages);
      effectiveTools = narrowRequestTools(tools, shaped.tools);
      const removed = new Set(
        Object.keys(tools).filter((name) => !Object.hasOwn(effectiveTools, name)),
      );
      if (removed.size > 0) {
        excludedTools = removed;
        attemptCatalog = catalog.narrow(removed);
        const narrowedCall = attemptCatalog.advertised.get(CALL_TOOL_NAME);
        if (narrowedCall !== undefined && effectiveTools[CALL_TOOL_NAME] !== undefined) {
          effectiveTools = {
            ...effectiveTools,
            [CALL_TOOL_NAME]: {
              ...effectiveTools[CALL_TOOL_NAME],
              inputSchema: toModelSchema(narrowedCall.inputSchema, "input"),
            },
          };
        }
      }
      if (active.profile.anthropicCache) {
        effectiveTools = applyLastToolCacheBreakpoint(
          effectiveTools,
          active.profile.anthropicCache,
        );
      }
      requestProviderOptions = shaped.providerOptions;
      envelopeTokens = await estimateRequestEnvelope({
        history: projectedMessages,
        instructions,
        messages: callMessages,
        tools: effectiveTools,
      });
    }

    const runtimeContext =
      runtime.instrumentation?.resolveRuntimeContext({
        attempt,
        emissionState: store.position(),
        environment,
        modelInput: { instructions, messages: callMessages },
        session: store.session(),
      }) ?? {};
    if (override.retryReason) runtimeContext["eve.retry.reason"] = override.retryReason;

    const position = store.position();
    const attemptInstrumentation = runtime.instrumentation?.prepareAttempt({
      attempt,
      isFrameworkTool: runtime.isFrameworkTool,
      runId: position.runId!,
      runtimeContext,
      stepIndex: position.stepIndex,
      turnId: activeTurnId(position),
    });
    const compaction = store.session().compaction;
    const maxOutputTokens = resolveMaxOutputTokens(
      active.reference.contextWindowTokens,
      getInputTokenCount(
        request.history,
        compaction,
        envelopeTokens,
        compaction.requestEnvelopeTokens,
      ),
      override.maxOutputTokens,
    );
    lastMaxOutputTokens = maxOutputTokens;

    const activeHeaders =
      active.profile === profile
        ? attributionHeaders
        : buildGatewayAttributionHeaders(active.profile, runtime.config.runtimeIdentity);
    const auth = runtime.ctx.get(AuthKey) ?? null;
    const session = store.session();
    try {
      const streamResult = streamModelAttempt(override, {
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
            agentTag: gatewayAgentTag(active.reference.gatewayAgentTag, activeHeaders),
            auth,
            messages,
            profile: active.profile,
            providerOptions: requestProviderOptions ?? providerOptions,
            session,
          }),
        reasoning:
          runtime.ctx.get(AgentSessionRuntimeOverridesKey)?.reasoning ??
          active.reference.reasoning ??
          agentSettings(runtime).reasoning,
        runtimeContext,
        telemetry: attemptInstrumentation?.telemetry,
        tools: effectiveTools,
      });

      const publish: typeof store.publish = async (publication, published) => {
        acceptedOutput = true;
        await store.publish(publication, published);
      };
      const { invalidInputToolCallIds, trailingInlineToolResultParts } = await emitStreamContent(
        publish,
        store.position(),
        toEntryStream(
          interruptStreamOnFailure(streamResult.fullStream, generation.signal),
          attemptCatalog.resolve,
          createToolPrewarmer(attemptCatalog, runtime, generation.signal),
        ),
        {
          excludedActionToolNames: new Set([REPLY_TOOL_NAME]),
          finalReplyOnly: runtime.finalReplyOnly,
          held:
            runtime.finalReplyOnly &&
            (coreHost().backgroundTasks?.workingTaskIds(store.session()).length ?? 0) > 0,
          interruptSignal: generation.signal,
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
      const { sequence, stepIndex, turnId } = store.position();
      const calls =
        stepResult.finishReason === "stop" || stepResult.finishReason === "tool-calls"
          ? await executeInlineCalls({
              abortSignal: generation.signal,
              approvalMemory,
              beforeExecute: () => {
                generation.protectToolExecution();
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
              },
              continuations: runtime.config.continuations,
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
            })
          : NO_INLINE_CALLS;
      throwIfTurnAborted(runtime.config.abortSignal);
      const notRun = answerSkippedToolCalls(stepResult, attemptCatalog, invalidInputToolCallIds);
      unkeptUsage = undefined;
      await emitStepActions(store.publish, store.position(), stepResult, notRun);
      const step = withCallResults({
        answers: [...trailingInlineToolResultParts, ...notRun],
        calls,
        responseMessages,
        stepResult,
      });
      return excludedTools === undefined ? step : { ...step, excludedTools: [...excludedTools] };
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
