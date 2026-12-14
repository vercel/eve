import {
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
import { harnessContext, partsOf, sectionsOf } from "#definitions/harness/context.js";
import {
  DefinitionFailedError,
  evaluateStepValues,
  hasStage,
  renderSystem,
  runCallStage,
  runStage,
  sessionHarness,
  stepCatalog,
  stepDraft,
  stepMessages,
  stepSystem,
  type HarnessStepDraft,
} from "#definitions/harness/stack.js";
import type { StepCatalog } from "#shared/step-catalog.js";
import { getInputTokenCount } from "#execution/compaction/engine.js";
import { compactedTurnInput, historyBeforeCall } from "#execution/compaction/step.js";
import { coreAttachments, coreHost } from "#context/core-host.js";
import { agentSettings } from "#execution/core/effective-agent-config.js";
import { enforceBudget, humanInputContext } from "#execution/hitl/intake.js";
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
import {
  executeInlineCalls,
  type InlineCallResults,
  NO_INLINE_CALLS,
} from "#execution/tool-port/call-executor.js";
import {
  createEagerInlineCalls,
  settledEagerCallsToInterrupted,
} from "#execution/tool-port/eager-inline-calls.js";
import { historyCallNames, toEntryStep, toEntryStream } from "#harness/execute-call.js";
import type { GenerationSteering } from "#harness/generation-steering.js";
import { interruptedAttemptNote } from "#harness/interrupted-attempt.js";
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
import {
  findSessionStreamWriteError,
  throwIfSessionStreamDead,
} from "#harness/session-stream-write-error.js";
import { stripInlineImages } from "#harness/strip-inline-images.js";
import { throwIfTurnAborted } from "#harness/turn-cancellation.js";
import type { StepResult } from "#harness/types.js";
import { createLogger, logError } from "#context/logging.js";
import { CALL_TOOL_NAME, SKILL_TOOL_NAME } from "#protocol/catalog-tools.js";
import { REPLY_TOOL_NAME } from "#protocol/reply-tool.js";
import type { Usage } from "#protocol/session-events/envelope.js";
import { nextRunId } from "#protocol/session-projection.js";

import { CompactionOverLimitError } from "#shared/compaction-over-limit-error.js";
import { CompactionOverflowError } from "#shared/compaction-strategy.js";
import type { HarnessCallRequest, HarnessRequest } from "#shared/harness-definition.js";
import type { JsonObject } from "#shared/json.js";
import { readEnv } from "#shared/node-runtime.js";
import { awaitsProviderToolResult } from "#shared/provider-tool-history.js";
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
import { handleModelCredentialError, resolveModel } from "./credentialed-model.js";
import {
  credentialErrorIn,
  EmptyModelResponseError,
  isNoOutputGeneratedError,
  ModelStreamStalledError,
  rejectsCredential,
} from "./errors.js";
import { modelCallErrorInfo, reportCompactionFailure, reportModelCallFailure } from "./failure.js";
import {
  buildGatewayAttributionHeaders,
  gatewayAgentTag,
  withGatewayTraceContext,
} from "./model.js";
import { resolveMaxOutputTokens } from "./recovery.js";
import {
  cacheWaitGuidance,
  modelInstructions,
  prepareStepRequest,
  type RequestMessages,
  withTrailingUserNote,
} from "./request.js";
import { answerSkippedToolCalls, extractToolResultCallIds, withCallResults } from "./response.js";
import { ALLOW_RETRY, STOP_RETRY } from "./retry.js";
import {
  type EndsTurnTools,
  endsTurnTools,
  frameworkToolNames,
  offersTaskWait,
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

export function modelAttempts<TResult>(
  execute: (override: HarnessCallRequest) => Promise<TResult>,
  options: {
    readonly renew: CredentialedModel["renew"];
    readonly checkFailure?: (error: unknown) => void;
    readonly beforeRetry?: (error: unknown) => Promise<void>;
  },
): (override: HarnessCallRequest) => Promise<TResult> {
  let failure: { readonly error: unknown } | undefined;
  return async (override) => {
    if (failure !== undefined) {
      await options.beforeRetry?.(failure.error);
      failure = undefined;
    }
    for (;;) {
      try {
        return await execute(override);
      } catch (error) {
        throwIfSessionStreamDead(error);
        options.checkFailure?.(error);
        if (options.renew === undefined || !rejectsCredential(error)) {
          failure = { error };
          throw error;
        }
        await options.renew(error);
        await options.beforeRetry?.(error);
      }
    }
  };
}

function callFraming(
  override: HarnessCallRequest,
  messages: readonly ModelMessage[],
  profile: ModelProfile,
) {
  const note = override.trailingUserNote;
  const asSystem = note !== undefined && awaitsProviderToolResult(messages);
  return {
    extraSystemNote: asSystem
      ? [override.extraSystemNote, note].filter((part) => part !== undefined).join("\n\n")
      : override.extraSystemNote,
    messages: asSystem ? [...messages] : withTrailingUserNote(messages, note, profile),
  };
}

export async function materializeAttempt(
  override: HarnessCallRequest,
  messages: readonly ModelMessage[],
  profile: ModelProfile,
  ctx: ContextAccessor,
) {
  let hydrated = await coreAttachments().hydrateSandboxAttachments(messages, ctx);
  if (override.strippedImages) hydrated = stripInlineImages(hydrated);
  if (profile.filesOutsideToolResults) {
    hydrated = coreAttachments().moveToolResultFilesToUserMessages(hydrated);
  }
  return callFraming(override, hydrated, profile);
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
  let initialMessages: readonly ModelMessage[] | undefined;
  let system: string | readonly string[] = "";
  let unkeptUsage: Usage | undefined;
  let compactionFailure: { readonly error: unknown } | undefined;
  let overflow: "requested" | "compacted" | undefined;
  let retryBlocked = false;
  let attemptIndex = 0;
  let started: number | undefined;
  let acceptedOutput = false;
  let lastMaxOutputTokens: number | undefined;
  let earlyUsageRecord: Promise<boolean> | undefined;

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
  const waitGuidanceFor = (offered: Pick<StepCatalog, "advertised">) =>
    cacheWaitGuidance(
      profile,
      reference.promptCache?.experimentalCacheAwareWaits,
      reference.providerOptions,
      offersTaskWait(offered),
    );
  const turnInstructions = (
    extraSystemNote: string | undefined,
    offered: Pick<StepCatalog, "advertised">,
    instructions = system,
  ) =>
    modelInstructions({
      extraSystemNote,
      instructions,
      profile,
      waitGuidance: waitGuidanceFor(offered),
    });
  const shapeRequest = hasStage(stack, "request");

  const prepareMessages = async () => {
    const call = {
      currentInput: new Set(turnMessages),
      historyState: runtime.ctx.get(HistoryStateKey) ?? {},
      record: prompt.messages,
      skillCatalog: catalog.advertised.has(SKILL_TOOL_NAME) ? catalog.skills : undefined,
    };
    draft = await stepDraft(stepSourceOf(runtime, store), call);
    system = await stepSystem(stepSourceOf(runtime, store), draft);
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
  const prepare = async (override: HarnessCallRequest) => {
    runtime.setFrameworkTools(frameworkToolNames(catalog));
    const tools = await prepareModelTools({
      applyCacheBreakpoint: !shapeRequest,
      cacheAwareWaits: waitGuidanceFor(catalog) !== undefined,
      catalog,
      disabledProviderTools: override.disabledProviderTools,
      outputSchema: store.session().outputSchema,
      profile,
    });
    const native = prepareNativeCompactionRequest(profile, {
      messages:
        overflow !== undefined || override.messages === initialMessages
          ? request.nonSystemMessages
          : (override.messages ?? request.nonSystemMessages),
      providerOptions: reference.providerOptions,
    });
    const framed = callFraming(override, native.messages, profile);
    const instructions = turnInstructions(framed.extraSystemNote, catalog);
    const envelopeTokens = await estimateRequestEnvelope({
      history: prepareNativeCompactionRequest(profile, {
        messages: projectedMessages,
        providerOptions: undefined,
      }).messages,
      instructions,
      messages: framed.messages,
      tools,
    });
    return { ...native, envelopeTokens, instructions, tools };
  };

  const compact = async (
    override: HarnessCallRequest,
    attempt: Awaited<ReturnType<typeof prepare>>,
  ) => {
    let compacted: HarnessModelMessage[] | undefined;
    try {
      compacted = await historyBeforeCall(runtime, store, {
        messages: prompt.messages,
        model,
        promptMessages: withClientContext(prompt),
        reference,
        renew: renewCredential,
        request: attempt,
        requestEnvelopeTokens: attempt.envelopeTokens,
        ...(overflow === "requested" && { overflow: true as const }),
      });
    } catch (error) {
      compactionFailure = { error };
      throw error;
    }
    if (compacted === undefined) return attempt;
    if (overflow === "requested") overflow = "compacted";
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
      throw error;
    }
    await prepareMessages();
    return await prepare(override);
  };

  let result: HarnessStepResult | undefined;
  try {
    await prepareMessages();
    initialMessages = request.nonSystemMessages;
    result = await runCallStage(
      stack,
      {
        abortSignal: generation.signal,
        attemptedMaxOutputTokens: () => lastMaxOutputTokens,
        canCompactOverflow: () => prompt.messages.length > 1 && !acceptedOutput && !retryBlocked,
        modelId: reference.id,
        purpose: "turn" as const,
        request: { messages: initialMessages },
        requestOverflowCompaction: () => void (overflow = "requested"),
        retryPolicies: [
          () => (compactionFailure === undefined && !retryBlocked ? ALLOW_RETRY : STOP_RETRY),
        ],
        rewriteHistory: (transform) => {
          const previous = prompt.messages;
          const rewritten = validateHarnessModelMessages(transform([...previous]));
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
        store: runtime.ctx,
        turnId: store.position().turnId,
      },
      modelAttempts(runAttempt, {
        beforeRetry: prepareRetry,
        checkFailure: (error) => {
          if (compactionFailure !== undefined)
            throw new CompactionStageError(compactionFailure.error);
          if (retryBlocked) throw new EagerRetryBlockedError(error);
          throwIfTurnAborted(runtime.config.abortSignal);
          generation.check();
        },
        renew: renewCredential,
      }),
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
      modelId: reference.id,
      profile,
      promptMessages: request.history,
      requestEnvelopeTokens,
      result,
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
    const {
      envelopeTokens: preparedTokens,
      messages,
      providerOptions,
      tools,
    } = await compact(override, await prepare(override));
    const attempt = attemptIndex++;
    const runId = store.position().runId;
    if (runId !== undefined)
      await store.apply(startRunFact({ attempt, modelId: reference.id, runId }));
    started = attempt;
    requestEnvelopeTokens = Math.max(
      0,
      preparedTokens - (estimateTokens(request.history) - estimateTokens(prompt.messages)),
    );
    generation.begin();
    const framed = await materializeAttempt(override, messages, profile, runtime.ctx);
    let instructions = turnInstructions(framed.extraSystemNote, catalog);
    let callMessages = framed.messages;
    let effectiveTools = tools;
    let attemptCatalog = catalog;
    let excludedTools: ReadonlySet<string> | undefined;
    let requestProviderOptions: Record<string, JsonObject> | undefined;
    let envelopeTokens = requestEnvelopeTokens;
    if (shapeRequest) {
      const activeDraft = draft ?? (await stepDraft(stepSourceOf(runtime, store)));
      const draftSections = await activeDraft.system();
      const shaped = await runStage<ReturnType<typeof harnessContext>, HarnessRequest>(
        stack,
        "request",
        () =>
          harnessContext(runtime.ctx, {
            history: request.history,
            system: async () => draftSections,
            tools: activeDraft.tools,
            view: store.view().projection.view,
          }),
        async () => ({
          instructions: partsOf(draftSections),
          messages: framed.messages,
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
      const shapedSystem = renderSystem(
        sectionsOf(draftSections, shaped.instructions, "harness:request"),
      );
      callMessages = [...shaped.messages];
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
      instructions = turnInstructions(framed.extraSystemNote, attemptCatalog, shapedSystem);
      if (profile.anthropicCache) {
        effectiveTools = applyLastToolCacheBreakpoint(effectiveTools, profile.anthropicCache);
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
      reference.contextWindowTokens,
      getInputTokenCount(
        request.history,
        compaction,
        envelopeTokens,
        compaction.requestEnvelopeTokens,
      ),
      override.maxOutputTokens,
    );
    lastMaxOutputTokens = maxOutputTokens;

    const auth = runtime.ctx.get(AuthKey) ?? null;
    const session = store.session();
    let modelCallId: string | undefined;
    try {
      const streamResult = streamModelAttempt(override, {
        abortSignal: generation.signal,
        messages: callMessages,
        headers: attributionHeaders,
        instructions,
        ...(maxOutputTokens !== undefined && { maxOutputTokens }),
        model: withUniqueCallIds(
          withGatewayTraceContext(
            model,
            profile,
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
            agentTag: gatewayAgentTag(reference.gatewayAgentTag, attributionHeaders),
            auth,
            messages,
            profile,
            providerOptions: requestProviderOptions ?? providerOptions,
            session,
          }),
        reasoning:
          runtime.ctx.get(AgentSessionRuntimeOverridesKey)?.reasoning ??
          reference.reasoning ??
          agentSettings(runtime).reasoning,
        runtimeContext,
        telemetry: attemptInstrumentation?.telemetry,
        tools: effectiveTools,
      });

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
            excludedActionToolNames: new Set([REPLY_TOOL_NAME]),
            finalReplyOnly: runtime.finalReplyOnly,
            held:
              runtime.finalReplyOnly &&
              (coreHost().backgroundTasks?.workingTaskIds(store.session()).length ?? 0) > 0,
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
        try {
          const settled = await eager.settleStarted(store.publish);
          attemptAbandoned = true;
          if (settled.hasSignIn) {
            retryBlocked = true;
            log.warn("suppressing model retry after eager authorization signal", {
              sessionId: store.session().sessionId,
              turnId: store.position().turnId,
            });
          }
          const note = interruptedAttemptNote(settledEagerCallsToInterrupted(settled.calls));
          if (note !== undefined) {
            const nextHistory = [...request.history, note];
            prompt.messages = nextHistory;
            projectedMessages = projectPrompt(prompt);
            request = { ...request, history: nextHistory };
            draft = undefined;
            store.setSession(changeHistory(store.session(), { extend: nextHistory }));
          }
        } catch (settleError) {
          retryBlocked = true;
          log.warn("suppressing model retry after eager settlement failure", {
            sessionId: store.session().sessionId,
            turnId: store.position().turnId,
          });
          await abandonEager(settleError);
          throwIfTurnAborted(runtime.config.abortSignal);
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
