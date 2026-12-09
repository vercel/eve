import {
  type LanguageModel,
  type LanguageModelCallEndEvent,
  type ModelMessage,
  streamText,
  type ToolSet,
  type TypedToolCall,
} from "ai";

import { type ContextReader, resolveKey } from "#context/key.js";
import { CHANNEL_CONTEXT_KEY_NAME } from "#context/key-names.js";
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
import { coreAttachments, coreHost, type ModelCredentialsPort } from "#execution/core-host.js";
import { agentSettings } from "#execution/effective-agent-config.js";
import { enforceBudget, humanInputContext, stopForSignIn } from "#execution/hitl/intake.js";
import {
  modelIdentity,
  type ModelProfile,
  prepareNativeCompactionRequest,
  resolveModelProfile,
  unreadableCompactionWarning,
} from "#execution/model-port/model-profile.js";
import { resolveCallProviderOptions } from "#execution/model-port/provider-safety.js";
import { applyLastToolCacheBreakpoint } from "#execution/model-port/prompt-cache.js";
import { estimateRequestEnvelope } from "#execution/model-port/request-envelope.js";
import { summarizeKnownError } from "#execution/model-port/semantic-errors/index.js";
import type { HarnessStepResult } from "#execution/model-port/step-hooks.js";
import { emitStreamContent } from "#execution/model-port/stream/emission.js";
import { interruptStreamOnFailure } from "#execution/model-port/stream/interruptible-stream.js";
import { estimateTokens } from "#execution/model-port/token-estimate.js";
import {
  failBoundaryEvent,
  failModelSelection,
  failTurn,
  prepareModelCall,
  stepSourceOf,
  type SessionStore,
  type StepRuntime,
} from "#execution/step-session.js";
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
  requestAndStartRun as requestAndStartRunFact,
  requestRun as requestRunFact,
  retryRun,
  startRun as startRunFact,
} from "#harness/session-machine/runs.js";
import { discardAttempt } from "#harness/session-machine/transitions.js";
import { activeTurnId, suspendedSteps } from "#harness/session-machine/view.js";
import { throwIfSessionStreamDead } from "#harness/session-stream-write-error.js";
import { stripInlineImages } from "#harness/strip-inline-images.js";
import { throwIfTurnAborted } from "#harness/turn-cancellation.js";
import type { StepResult } from "#harness/types.js";
import { createLogger, logError } from "#internal/logging.js";
import { CALL_TOOL_NAME, SKILL_TOOL_NAME } from "#protocol/catalog-tools.js";
import { REPLY_TOOL_NAME } from "#protocol/reply-tool.js";
import type { Usage } from "#protocol/session-events/envelope.js";
import { nextRunId } from "#protocol/session-projection.js";
import type { RuntimeModelReference } from "#runtime/agent/bootstrap.js";
import { compiledBundleOf } from "#runtime/sessions/session-agent-key.js";
import type { PublicAgentStaticModelDefinition } from "#shared/agent-definition.js";
import type { ScopedAuthorizationRequiredError } from "#shared/authorization-errors.js";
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
import {
  credentialErrorIn,
  EmptyModelResponseError,
  isNoOutputGeneratedError,
  ModelCredentialFailure,
  ModelStreamStalledError,
  normalizeModelStreamError,
  rejectsCredential,
  RunBoundaryError,
} from "./errors.js";
import { modelCallErrorInfo, reportCompactionFailure, reportModelCallFailure } from "./failure.js";
import {
  buildGatewayAttributionHeaders,
  resolveEffectiveRuntimeModel,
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
import { ALLOW_RETRY, STOP_RETRY } from "./retry.js";
import {
  type EndsTurnTools,
  endsTurnTools,
  frameworkToolNames,
  prepareModelTools,
} from "./tools.js";
import { withUniqueCallIds } from "./unique-call-ids.js";
import {
  extractGatewayCostUsd,
  extractTokenUsageDelta,
  gatewayModelId,
  modelUsageRecorder,
  runUsageOf,
  type TokenUsageDelta,
} from "./usage.js";

const environment = readEnv("NODE_ENV") ?? "unknown";
const log = createLogger("harness.tool-loop");
const MODEL_OUTPUT_TIMEOUT_MS = 10 * 60_000;
const COMPACTION_SUMMARY_MAX_OUTPUT_TOKENS = 8_192;

function streamModelAttempt(
  override: HarnessCallRequest,
  options: Parameters<typeof streamText<ToolSet>>[0],
) {
  return streamText({
    ...options,
    maxRetries: 0,
    reasoning: override.reasoning ?? options.reasoning,
    timeout: { chunkMs: MODEL_OUTPUT_TIMEOUT_MS, firstChunkMs: MODEL_OUTPUT_TIMEOUT_MS },
  });
}

function modelAttempts<TResult>(
  execute: (override: HarnessCallRequest) => Promise<TResult>,
  options: {
    readonly renew: CredentialedModel["renew"];
    readonly checkFailure?: () => void;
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
        if (error instanceof RunBoundaryError) throw error;
        options.checkFailure?.();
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

async function materializeAttempt(
  override: HarnessCallRequest,
  messages: readonly ModelMessage[],
  profile: ModelProfile,
) {
  let hydrated = await coreAttachments().hydrateSandboxAttachments(messages);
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

function observesModelRequested(ctx: ContextReader): boolean {
  const bundle = compiledBundleOf(ctx);
  if (bundle !== undefined) {
    for (const definition of bundle.resolvedAgent.definitions) {
      if (
        definition.kind === "hook" &&
        (definition.events["model.requested"] !== undefined || definition.events["*"] !== undefined)
      ) {
        return true;
      }
    }
  }
  const channelKey = resolveKey(CHANNEL_CONTEXT_KEY_NAME);
  const adapter =
    channelKey === undefined
      ? undefined
      : (ctx.get(channelKey) as { readonly "model.requested"?: unknown } | undefined);
  return adapter?.["model.requested"] !== undefined;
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
  const separateModelRequested = observesModelRequested(runtime.ctx);
  if (separateModelRequested) {
    const requested = await requestRun(runtime, store, prompt);
    if (requested !== undefined) return requested;
  }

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
      if (separateModelRequested) await ensureRunRequested(store, prompt);
      return;
    }
    if (attempt !== undefined) {
      await store.apply(retryRun({ attempt, error: modelCallErrorInfo(error), runId, usage }));
    }
  };
  const turnInstructions = (extraSystemNote: string | undefined, instructions = system) =>
    modelInstructions({ extraSystemNote, instructions, profile });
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
    const instructions = turnInstructions(framed.extraSystemNote);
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
        beforeCompact: () => ensureRunRequested(store, prompt),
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
      if (error instanceof RunBoundaryError) throw error;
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
        canCompactOverflow: () => prompt.messages.length > 1 && !acceptedOutput,
        modelId: reference.id,
        purpose: "turn" as const,
        request: { messages: initialMessages },
        requestOverflowCompaction: () => void (overflow = "requested"),
        retryPolicies: [
          ({ error }: { readonly error: unknown }) =>
            error instanceof RunBoundaryError ? STOP_RETRY : ALLOW_RETRY,
          () => (compactionFailure === undefined ? ALLOW_RETRY : STOP_RETRY),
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
        checkFailure: () => {
          if (compactionFailure !== undefined)
            throw new CompactionStageError(compactionFailure.error);
          throwIfTurnAborted(runtime.config.abortSignal);
          generation.check();
        },
        renew: renewCredential,
      }),
    );
  } catch (rawError) {
    const error = rawError instanceof CompactionStageError ? rawError.error : rawError;
    throwIfSessionStreamDead(error);
    throwIfTurnAborted(runtime.config.abortSignal);
    if (error instanceof RunBoundaryError)
      return await failBoundaryEvent(runtime, store, error.cause);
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
    const requestReference = { ...reference, providerOptions };
    const attempt = attemptIndex++;
    await startRun(store, prompt, attempt, reference.id);
    started = attempt;
    requestEnvelopeTokens = Math.max(
      0,
      preparedTokens - (estimateTokens(request.history) - estimateTokens(prompt.messages)),
    );
    generation.begin();
    const framed = await materializeAttempt(override, messages, profile);
    let instructions = turnInstructions(framed.extraSystemNote);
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
          ...(requestReference.providerOptions !== undefined && {
            providerOptions: requestReference.providerOptions,
          }),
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
      instructions = turnInstructions(
        framed.extraSystemNote,
        renderSystem(sectionsOf(draftSections, shaped.instructions, "harness:request")),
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
            auth,
            messages,
            model: requestReference,
            profile,
            ...(requestProviderOptions !== undefined && { requestProviderOptions }),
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

export async function credentialedModelOf(resolved: unknown): Promise<CredentialedModel> {
  const creds = coreHost().modelCredentials;
  return creds !== undefined
    ? await creds.credentialedModel(resolved)
    : { model: resolved as CredentialedModel["model"] };
}

export interface DirectModelRequest {
  readonly messages: readonly ModelMessage[];
  readonly tools?: ToolSet;
  readonly system: Parameters<typeof streamText>[0]["system"];
  readonly providerOptions?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly promptCache?: "turn" | "none";
}

function compactionInstructions(system: DirectModelRequest["system"], note?: string) {
  if (!note) return system;
  if (typeof system === "string") return `${system}\n\n${note}`;
  return [
    ...(system === undefined ? [] : Array.isArray(system) ? system : [system]),
    { content: note, role: "system" as const },
  ];
}

export interface DirectModelResult {
  readonly finishReason: string;
  readonly messages: ModelMessage[];
  readonly text: string;
  readonly usage: TokenUsageDelta | undefined;
}

export async function createDirectModelCaller(
  runtime: StepRuntime,
  store: SessionStore,
  input: {
    readonly runId: string;
    readonly turnModel: () => Promise<CredentialedModel>;
    readonly turnReference: RuntimeModelReference;
    readonly telemetryTurnId?: string;
    readonly model?: PublicAgentStaticModelDefinition;
    readonly defaultReference?: RuntimeModelReference;
  },
): Promise<{
  readonly modelId: string;
  run(prompt: DirectModelRequest): Promise<DirectModelResult>;
}> {
  const { config } = runtime;
  const session = store.session();
  const { defaultReference, model: which, turnReference } = input;
  const reference =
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
        : await credentialedModelOf(await config.resolveModel(reference!));
  const profile = resolveModelProfile(model);
  const stack = await sessionHarness(runtime.ctx);
  const headers = buildGatewayAttributionHeaders(profile, config.runtimeIdentity);
  const tracedModel = withGatewayTraceContext(
    model,
    profile,
    runtime.instrumentation?.gatewayTraceContextHeaders,
  );
  const run = async (prompt: DirectModelRequest): Promise<DirectModelResult> => {
    const { promptCache, providerOptions, tools, ...rest } = prompt;
    const isNative = profile.nativeCompaction?.isTrigger(providerOptions) === true;
    let attemptIndex = 0;
    const baseOpts = resolveCallProviderOptions({
      auth: runtime.ctx.get(AuthKey) ?? null,
      profile,
      ...(promptCache !== "turn" && { promptCache: "none" as const }),
      providerOptions: reference?.providerOptions,
      session,
    }) as Parameters<typeof streamText>[0]["providerOptions"];
    const mergedOpts =
      providerOptions === undefined
        ? baseOpts
        : Object.entries(providerOptions).reduce<Record<string, Record<string, unknown>>>(
            (acc, [k, v]) => ({ ...acc, [k]: { ...acc[k], ...v } }),
            { ...baseOpts },
          );
    const strippedTools =
      tools === undefined
        ? undefined
        : (Object.fromEntries(
            Object.entries(tools).map(([k, t]) => [k, { ...t, execute: undefined }]),
          ) as ToolSet);
    let lastMaxOutputTokens: number | undefined;
    return runCallStage(
      stack,
      {
        abortSignal: config.abortSignal,
        attemptedMaxOutputTokens: () => lastMaxOutputTokens,
        canCompactOverflow: () => false,
        modelId: reference?.id ?? "",
        purpose: "compaction",
        request: { messages: rest.messages },
        requestOverflowCompaction: () => {},
        rewriteHistory: () => {},
        sessionId: session.sessionId,
        store: runtime.ctx,
        turnId: store.position().turnId,
      },
      modelAttempts(
        async (override) => {
          const { extraSystemNote, messages } = await materializeAttempt(
            override,
            override.messages ?? rest.messages,
            profile,
          );
          const system = compactionInstructions(rest.system, extraSystemNote);
          const maxOutputTokens = (lastMaxOutputTokens = resolveMaxOutputTokens(
            reference?.contextWindowTokens,
            estimateTokens(system ?? "") + estimateTokens(messages),
            override.maxOutputTokens,
            COMPACTION_SUMMARY_MAX_OUTPUT_TOKENS,
          ));
          const runtimeContext = {
            "eve.compaction.request": isNative ? "native" : "summary",
            ...(override.retryReason !== undefined && { "eve.retry.reason": override.retryReason }),
          };
          const attempt = runtime.instrumentation?.prepareAttempt({
            attempt: attemptIndex++,
            runId: input.runId,
            runtimeContext,
            turnId: input.telemetryTurnId,
          });
          const stream = streamModelAttempt(override, {
            abortSignal: config.abortSignal,
            headers,
            system,
            maxOutputTokens,
            model: tracedModel,
            onError: () => {},
            onLanguageModelCallEnd: attempt?.onLanguageModelCallEnd,
            ...prepareNativeCompactionRequest(profile, {
              messages,
              providerOptions: mergedOpts as Record<string, JsonObject> | undefined,
            }),
            reasoning: isNative ? undefined : "none",
            runtimeContext,
            telemetry: attempt?.telemetry,
            tools:
              strippedTools === undefined || override.disabledProviderTools === undefined
                ? strippedTools
                : Object.fromEntries(
                    Object.entries(strippedTools).filter(
                      ([name]) => !override.disabledProviderTools?.has(name),
                    ),
                  ),
          });
          for await (const part of stream.fullStream) {
            if (part.type === "error") throw normalizeModelStreamError(part.error);
          }
          const [text, finishReason, usage, providerMetadata, response] = await Promise.all([
            stream.text,
            stream.finishReason,
            stream.usage,
            stream.providerMetadata,
            stream.response,
          ]);
          return {
            finishReason,
            messages: response.messages,
            text,
            usage: extractTokenUsageDelta({
              costUsd: extractGatewayCostUsd(providerMetadata),
              usage,
            }),
          };
        },
        { renew },
      ),
    );
  };
  return { modelId: gatewayModelId(model) ?? "unknown", run };
}

async function resolveModel(
  runtime: StepRuntime,
  store: SessionStore,
): Promise<
  | (CredentialedModel & { readonly reference: RuntimeModelReference })
  | { readonly failed: StepResult }
> {
  let resolved: Awaited<ReturnType<typeof resolveEffectiveRuntimeModel>>;
  try {
    resolved = await resolveEffectiveRuntimeModel(stepSourceOf(runtime, store));
  } catch (error) {
    return { failed: await failModelSelection(runtime, store, error) };
  }
  try {
    const loaded = await credentialedModelOf(resolved.model);
    return { ...loaded, reference: resolved.choice.reference };
  } catch (error) {
    const credentialError = credentialErrorIn(error);
    if (credentialError === undefined) throw error;
    const creds = coreHost().modelCredentials;
    if (creds === undefined) throw credentialError;
    return { failed: await handleModelCredentialError(runtime, store, creds, credentialError) };
  }
}

async function handleModelCredentialError(
  runtime: StepRuntime,
  store: SessionStore,
  credentials: ModelCredentialsPort,
  error: ModelCredentialFailure | ScopedAuthorizationRequiredError,
  beforePark?: () => Promise<void>,
): Promise<StepResult> {
  const fail = (failure: ModelCredentialFailure) =>
    failTurn(
      runtime,
      store,
      failure.cause,
      failure.code,
      credentials.credentialFailureMessage(failure, store.view().projection.view),
    );
  if (error instanceof ModelCredentialFailure) return await fail(error);

  let signIn: Awaited<ReturnType<ModelCredentialsPort["prepareModelSignIn"]>>;
  try {
    signIn = await credentials.prepareModelSignIn(error);
  } catch (cause) {
    if (!(cause instanceof ModelCredentialFailure)) throw cause;
    return await fail(cause);
  }
  await beforePark?.();
  return await stopForSignIn(runtime, store, signIn);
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
async function ensureRunRequested(store: SessionStore, prompt: Prompt): Promise<void> {
  if (store.position().runId !== undefined) return;
  try {
    await store.apply(
      requestRunFact(
        { turnId: activeTurnId(store.position()) },
        nextRunId(store.view().projection),
      ),
      validateHarnessModelMessages(withClientContext(prompt)),
    );
  } catch (error) {
    throwIfSessionStreamDead(error);
    throw new RunBoundaryError(error);
  }
}

async function startRun(
  store: SessionStore,
  prompt: Prompt,
  attempt: number,
  modelId: string,
): Promise<void> {
  const existingRunId = store.position().runId;
  try {
    if (existingRunId === undefined) {
      const runId = nextRunId(store.view().projection);
      await store.apply(
        requestAndStartRunFact(
          { turnId: activeTurnId(store.position()) },
          { attempt, modelId, runId },
        ),
        validateHarnessModelMessages(withClientContext(prompt)),
      );
      return;
    }
    await store.apply(startRunFact({ attempt, modelId, runId: existingRunId }));
  } catch (error) {
    throwIfSessionStreamDead(error);
    throw new RunBoundaryError(error);
  }
}
