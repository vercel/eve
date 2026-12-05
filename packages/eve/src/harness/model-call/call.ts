import { changeHistory } from "#harness/session-machine/history.js";
import type { ApprovalMemory } from "#approval/evaluation.js";
import {
  isStepCount,
  type LanguageModel,
  type LanguageModelCallEndEvent,
  type LanguageModelCallStartEvent,
  type ModelMessage,
  type ProviderMetadata,
  type TelemetryOptions,
  ToolLoopAgent,
  type ToolSet,
  type TypedToolCall,
} from "ai";

import {
  AuthKey,
  DisabledProviderToolsKey,
  HistoryStateKey,
  ModelMaxOutputTokensKey,
} from "#context/keys.js";
import type { StepCatalog } from "#execution/catalog/step-catalog.js";
import { visibleSkillNotice } from "#execution/skills/instructions.js";
import { workingTaskIds } from "#execution/tasks/model-step.js";
import {
  hydrateSandboxAttachments,
  moveToolResultFilesToUserMessages,
  stageToolResultMedia,
} from "#harness/attachment-staging.js";
import { emitStreamContent } from "#harness/emission.js";
import {
  createRawAssistantStreamRecorder,
  historyCallNames,
  type RecordedAssistantStreamPart,
  toEntryStep,
  toEntryStream,
} from "#harness/execute-call.js";
import { REPLY_TOOL_NAME } from "#protocol/reply-tool.js";
import { SKILL_TOOL_NAME } from "#protocol/catalog-tools.js";
import type { GenerationSteering } from "#harness/generation-steering.js";
import { interruptStreamOnFailure } from "#harness/interruptible-stream.js";
import { type HarnessModelMessage, validateHarnessModelMessages } from "#harness/messages.js";
import {
  ContentFilteredModelResponseError,
  EmptyModelResponseError,
  ModelStreamStalledError,
  rejectsCredential,
  isContextOverflowError,
  isImageRejectionError,
} from "#harness/model-call/errors.js";
import {
  modelIdentity,
  type ModelProfile,
  prepareNativeCompactionRequest,
  resolveModelProfile,
  unreadableCompactionWarning,
} from "#harness/model-profile.js";
import { awaitsProviderToolResult } from "#shared/provider-tool-history.js";
import { estimateRequestEnvelope } from "#harness/request-envelope.js";
import { summarizeKnownError } from "#harness/semantic-errors/index.js";
import { retryRun } from "#harness/session-machine/runs.js";
import { discardAttempt } from "#harness/session-machine/transitions.js";
import { activeTurnId } from "#harness/session-machine/view.js";
import type { Step } from "#harness/step/context.js";
import {
  compactPrompt,
  projectPrompt,
  type Prompt,
  withClientContext,
} from "#harness/step/prompt.js";
import {
  buildStepHooks,
  emitStepActions,
  type HarnessStepResult,
  readGatewayGenerationId,
  runUsageOf,
} from "#harness/step-hooks.js";
import { stripInlineImages } from "#harness/strip-inline-images.js";
import { estimateTokens } from "#harness/token-estimate.js";
import { throwIfTurnAborted } from "#harness/turn-cancellation.js";
import {
  findSessionStreamWriteError,
  throwIfSessionStreamDead,
} from "#harness/session-stream-write-error.js";
import type { StepResult } from "#harness/types.js";
import { stepReference } from "#harness/step/context.js";
import { agentSettings } from "#execution/effective-agent-config.js";
import { createLogger, logError } from "#internal/logging.js";
import { getInputTokenCount } from "#harness/compaction/engine.js";
import { CompactionOverLimitError } from "#shared/compaction-over-limit-error.js";
import { CompactionOverflowError } from "#shared/compaction-strategy.js";
import { compactedTurnInput, historyBeforeCall } from "#harness/compaction/step.js";
import { reportCompactionFailure, reportModelCallFailure } from "./failure.js";
import { buildGatewayAttributionHeaders, withGatewayTraceContext } from "./model.js";
import {
  isEmptyModelResponse,
  recoverModelCall,
  resolveMaxOutputTokens,
  rethrowNoOutputAsEmptyResponse,
} from "./recovery.js";
import {
  evaluateStepValues,
  stepCatalog,
  stepDraft,
  stepMessages,
  stepSystem,
} from "#definitions/step.js";
import { modelInstructions, type RequestMessages, withTrailingUserNote } from "./request.js";
import { answerSkippedToolCalls, extractToolResultCallIds, withCallResults } from "./response.js";
import { ALLOW_RETRY, runModelCallWithRetries, STOP_RETRY } from "./retry.js";
import { withUniqueCallIds } from "./unique-call-ids.js";
import { modelCallErrorInfo } from "./failure.js";
import { frameworkToolNames, prepareModelTools } from "./tools.js";
import {
  createEagerInlineCalls,
  type EagerInlineCalls,
  executeInlineCalls,
  type InlineCallResults,
  NO_INLINE_CALLS,
  settleFailedCall,
  type SettledEagerCall,
} from "#harness/call-executor.js";
import { extractGatewayCostUsd } from "./usage.js";
import type { Usage } from "#protocol/session-events/envelope.js";
import type { AgentReasoningDefinition } from "#shared/agent-definition.js";

const environment = process.env.NODE_ENV ?? "unknown";

const log = createLogger("harness.tool-loop");

const MODEL_OUTPUT_TIMEOUT_MS = 10 * 60_000;
const REASONING_TAIL_CHARS = 1_500;

export interface ModelCallOptions {
  readonly compactedAfterOverflow?: boolean;
  readonly disabledProviderTools?: ReadonlySet<string>;
  readonly emptyResponseAttempts?: number;
  readonly extraSystemNote?: string;
  readonly maxOutputTokensOverride?: number | null;
  readonly reasoningOverride?: AgentReasoningDefinition;
  readonly retryReason?: "empty-response";
  readonly strippedImages?: boolean;
  readonly trailingUserNote?: string;
}

interface ModelCallerInput {
  readonly catalog: StepCatalog;
  readonly model: LanguageModel;
  readonly generation: GenerationSteering;
  readonly turnMessages: readonly HarnessModelMessage[];
  readonly approvalMemory: ApprovalMemory;
  readonly projectedMessages: HarnessModelMessage[];
  readonly newRun: () => Promise<void>;
  readonly onBeforeInlineCalls?: (usage: Usage | undefined) => void;
  readonly renewCredential?: (rejection: unknown) => Promise<void>;
  readonly startRun: (attempt: number) => Promise<void>;
}

export class ModelCaller {
  readonly profile: ModelProfile;
  private readonly attributionHeaders: Record<string, string> | undefined;
  private projectedMessages: HarnessModelMessage[];
  private turnMessages: readonly HarnessModelMessage[];
  catalog: StepCatalog;
  request: RequestMessages;
  private providerOptions: ReturnType<typeof stepReference>["providerOptions"];
  modelMessages: ModelMessage[] = [];
  requestEnvelopeTokens = 0;
  private system: string | readonly string[] = "";
  private unkeptUsage: Usage | undefined;
  private compactionFailure: { readonly error: unknown } | undefined;
  private overflowPending = false;
  private retryBlocked = false;
  private attemptIndex = 0;
  private started: number | undefined;
  private acceptedOutput = false;
  private carriedAttemptWork = false;
  private lastMaxOutputTokens: number | undefined;

  private readonly step: Step;
  private readonly prompt: Prompt;
  private readonly input: ModelCallerInput;

  constructor(step: Step, prompt: Prompt, input: ModelCallerInput) {
    this.step = step;
    this.prompt = prompt;
    this.input = input;

    this.profile = resolveModelProfile(input.model, stepReference(step).promptCache);
    const unreadable = unreadableCompactionWarning(
      this.profile,
      prompt.messages,
      modelIdentity(input.model),
    );
    if (unreadable !== undefined) log.warn(unreadable, { sessionId: step.session.sessionId });
    this.attributionHeaders = buildGatewayAttributionHeaders(
      this.profile,
      step.config.runtimeIdentity,
    );
    this.catalog = input.catalog;
    this.projectedMessages = input.projectedMessages;
    this.turnMessages = input.turnMessages;
    this.request = {
      history: prompt.messages,
      historyState: step.ctx.get(HistoryStateKey) ?? {},
      nonSystemMessages: input.projectedMessages,
    };
  }

  async call(): Promise<HarnessStepResult> {
    const modelId = stepReference(this.step).id;
    const cachedDisabled = this.step.ctx.get(DisabledProviderToolsKey)?.[modelId];
    const cachedMaxOutput = this.step.ctx.get(ModelMaxOutputTokensKey)?.[modelId];
    let options: ModelCallOptions = {
      ...(cachedDisabled !== undefined &&
        cachedDisabled.length > 0 && { disabledProviderTools: new Set(cachedDisabled) }),
      ...(cachedMaxOutput !== undefined && { maxOutputTokensOverride: cachedMaxOutput }),
    };
    const diagnostics = {
      policies: [
        () =>
          this.compactionFailure === undefined && !this.retryBlocked ? ALLOW_RETRY : STOP_RETRY,
      ],
      onRetry: (error: unknown) => this.prepareRetry(error),
      sessionId: this.step.session.sessionId,
      turnId: this.step.position().turnId,
    };
    for (;;) {
      try {
        return await runModelCallWithRetries(
          () => this.attempt(options),
          diagnostics,
          this.input.generation.signal,
        );
      } catch (error) {
        throwIfSessionStreamDead(error);
        if (this.compactionFailure !== undefined) throw this.compactionFailure.error;
        if (this.retryBlocked) throw error;
        throwIfTurnAborted(this.step.config.abortSignal);
        this.input.generation.check();
        const { renewCredential } = this.input;
        if (renewCredential !== undefined && rejectsCredential(error)) {
          await renewCredential(error);
          await this.prepareRetry(error);
          continue;
        }
        if (
          !options.compactedAfterOverflow &&
          this.prompt.messages.length > 1 &&
          !this.acceptedOutput &&
          isContextOverflowError(error)
        ) {
          await this.prepareRetry(error);
          options = { ...options, compactedAfterOverflow: true };
          this.overflowPending = true;
          continue;
        }
        if (!options.strippedImages && isImageRejectionError(error)) {
          log.warn("provider rejected image input; retrying without inline images", {
            sessionId: diagnostics.sessionId,
            turnId: diagnostics.turnId,
          });
          this.stripHistoryImages();
          await this.prepareRetry(error);
          options = { ...options, strippedImages: true };
          continue;
        }
        const recovery = recoverModelCall(error, options, {
          ...diagnostics,
          attemptedMaxOutputTokens: this.lastMaxOutputTokens,
        });
        if (recovery === undefined) throw error;
        if (
          recovery.disabledProviderTools !== undefined &&
          recovery.disabledProviderTools.size > 0 &&
          recovery.disabledProviderTools !== options.disabledProviderTools
        ) {
          const previous = this.step.ctx.get(DisabledProviderToolsKey) ?? {};
          const merged = [
            ...new Set([...(previous[modelId] ?? []), ...recovery.disabledProviderTools]),
          ];
          this.step.ctx.set(DisabledProviderToolsKey, { ...previous, [modelId]: merged });
        }
        if (
          recovery.maxOutputTokensOverride !== undefined &&
          recovery.maxOutputTokensOverride !== options.maxOutputTokensOverride
        ) {
          const previous = this.step.ctx.get(ModelMaxOutputTokensKey) ?? {};
          this.step.ctx.set(ModelMaxOutputTokensKey, {
            ...previous,
            [modelId]: recovery.maxOutputTokensOverride,
          });
        }
        await this.prepareRetry(error);
        options = recovery;
      }
    }
  }

  private stripHistoryImages(): void {
    const { prompt, step } = this;
    const stripped = stripInlineImages(prompt.messages);
    const replaced = new Map(prompt.messages.map((message, index) => [message, stripped[index]!]));
    this.turnMessages = this.turnMessages.map((message) => replaced.get(message) ?? message);
    step.session = changeHistory(step.session, { rewrite: stripped });
    compactPrompt(step, prompt, stripped);
    this.projectedMessages = projectPrompt(prompt);
  }

  private async prepareRetry(error: unknown): Promise<void> {
    const { step } = this;
    const runId = step.position().runId;
    const attempt = this.started;
    this.started = undefined;
    const usage = this.takeUnkeptUsage();
    if (runId === undefined) return;
    if (this.acceptedOutput) {
      const ending = this.carriedAttemptWork ? "carried" : "retried";
      this.carriedAttemptWork = false;
      await step.apply(
        discardAttempt(step.view(), {
          ending,
          ...(ending === "carried" && { error: modelCallErrorInfo(error) }),
          runId,
          usage,
        }),
      );
      this.acceptedOutput = false;
      this.input.generation.discardAttempt();
      await this.input.newRun();
      return;
    }
    if (attempt === undefined) return;
    await step.apply(retryRun({ attempt, error: modelCallErrorInfo(error), runId, usage }));
  }

  async failIfCompactionFailed(perUserTurnModel: boolean): Promise<StepResult | undefined> {
    if (this.compactionFailure === undefined) return undefined;
    const { error } = this.compactionFailure;
    if (error instanceof CompactionOverLimitError || error instanceof CompactionOverflowError) {
      return reportCompactionFailure(this.step, error);
    }
    return reportModelCallFailure(this.step, error, {
      perUserModel: perUserTurnModel && agentSettings(this.step).compactionModel === undefined,
    });
  }

  async abandon(): Promise<readonly ModelMessage[]> {
    this.input.generation.end();
    return await this.discard("retried");
  }

  async steered(): Promise<StepResult> {
    throwIfTurnAborted(this.step.config.abortSignal);
    this.input.generation.end();
    return {
      next: this.step.runStep,
      session: changeHistory(this.step.session, { extend: await this.discard("steered") }),
      steered: true,
    };
  }

  private async discard(ending: "retried" | "steered"): Promise<readonly ModelMessage[]> {
    const { step } = this;
    step.ctx.set(HistoryStateKey, this.request.historyState);
    const resolvedEnding = ending === "retried" && this.carriedAttemptWork ? "carried" : ending;
    this.carriedAttemptWork = false;
    const runId = step.position().runId;
    if (runId !== undefined) {
      await step.apply(
        discardAttempt(step.view(), {
          ending: resolvedEnding,
          runId,
          usage: this.takeUnkeptUsage(),
        }),
      );
    }
    return this.request.history;
  }

  takeUnkeptUsage(): Usage | undefined {
    const usage = this.unkeptUsage;
    this.unkeptUsage = undefined;
    return usage;
  }

  private async buildRequest(): Promise<void> {
    const { catalog, prompt, step } = this;
    const call = {
      skillCatalog: catalog.advertised.has(SKILL_TOOL_NAME) ? catalog.skills : undefined,
      currentInput: new Set(this.turnMessages),
      historyState: step.ctx.get(HistoryStateKey) ?? {},
      record: prompt.messages,
    };
    const draft = await stepDraft(step, call);
    this.system = await stepSystem(step, draft);
    const messages = await stepMessages(draft, {
      call,
      project: (record) =>
        projectPrompt({ ...prompt, messages: [...record] }).filter((message) =>
          visibleSkillNotice(message, catalog.skills),
        ),
    });
    const prepared = prepareNativeCompactionRequest(this.profile, {
      messages: messages.view,
      providerOptions: stepReference(step).providerOptions,
    });
    this.request = {
      history: messages.record,
      historyState: messages.historyState,
      nonSystemMessages: prepared.messages,
    };
    this.providerOptions = prepared.providerOptions;
  }

  private framing(options: ModelCallOptions, messages: readonly ModelMessage[]) {
    const note = options.trailingUserNote;
    const asSystem = note !== undefined && awaitsProviderToolResult(messages);
    const extraSystemNote = asSystem
      ? [options.extraSystemNote, note].filter((part) => part !== undefined).join("\n\n")
      : options.extraSystemNote;
    return {
      instructions: modelInstructions({
        extraSystemNote,
        instructions: this.system,
        profile: this.profile,
      }),
      messages: asSystem ? [...messages] : withTrailingUserNote(messages, note, this.profile),
    };
  }

  private async prepare(options: ModelCallOptions): Promise<ToolSet> {
    this.step.frameworkToolNames = frameworkToolNames(this.catalog);
    const tools = await prepareModelTools(this.step, {
      catalog: this.catalog,
      disabledProviderTools: options.disabledProviderTools,
      profile: this.profile,
    });
    await this.buildRequest();
    this.requestEnvelopeTokens = await estimateRequestEnvelope({
      history: prepareNativeCompactionRequest(this.profile, {
        messages: this.projectedMessages,
        providerOptions: undefined,
      }).messages,
      ...this.framing(options, this.request.nonSystemMessages),
      tools,
    });
    return tools;
  }

  private async compact(options: ModelCallOptions, tools: ToolSet): Promise<ToolSet> {
    const { step, prompt } = this;
    let compacted: HarnessModelMessage[] | undefined;
    try {
      compacted = await historyBeforeCall(step, {
        messages: prompt.messages,
        model: this.input.model,
        renew: this.input.renewCredential,
        promptMessages: withClientContext(prompt),
        request: {
          instructions: this.framing(options, this.request.nonSystemMessages).instructions,
          tools,
        },
        requestEnvelopeTokens: this.requestEnvelopeTokens,
        ...(this.overflowPending && { overflow: true as const }),
      });
    } catch (error) {
      this.compactionFailure = { error };
      throw error;
    }
    this.overflowPending = false;
    if (compacted === undefined) return tools;
    compactPrompt(step, prompt, compacted);
    const turnInput = compactedTurnInput(prompt.messages);
    this.turnMessages =
      turnInput === undefined ? this.input.turnMessages : [...this.input.turnMessages, turnInput];
    this.projectedMessages = projectPrompt(prompt);
    throwIfTurnAborted(step.config.abortSignal);
    const conversation = validateHarnessModelMessages(withClientContext(prompt));
    try {
      await evaluateStepValues(
        step,
        { abortSignal: step.config.abortSignal, conversation },
        { keepModel: true },
      );
      this.catalog = await stepCatalog(step);
    } catch (error) {
      this.compactionFailure = { error };
      throw error;
    }
    return await this.prepare(options);
  }

  private async attempt(options: ModelCallOptions): Promise<HarnessStepResult> {
    const { step } = this;
    const { generation, model } = this.input;
    const tools = await this.compact(options, await this.prepare(options));
    const reference = stepReference(step);
    const requestReference = { ...reference, providerOptions: this.providerOptions };
    const attemptIndex = this.attemptIndex++;
    await this.input.startRun(attemptIndex);
    this.started = attemptIndex;
    this.requestEnvelopeTokens = Math.max(
      0,
      this.requestEnvelopeTokens -
        (estimateTokens(this.request.history) - estimateTokens(this.prompt.messages)),
    );
    generation.begin();
    this.modelMessages = await hydrateSandboxAttachments(this.request.nonSystemMessages);
    if (options.strippedImages) this.modelMessages = stripInlineImages(this.modelMessages);
    if (this.profile.filesOutsideToolResults) {
      this.modelMessages = moveToolResultFilesToUserMessages(this.modelMessages);
    }
    const { instructions, messages: callMessages } = this.framing(options, this.modelMessages);
    const runtimeContext =
      step.instrumentation?.resolveRuntimeContext({
        attempt: attemptIndex,
        emissionState: step.position(),
        environment,
        modelInput: { instructions, messages: this.modelMessages },
        session: step.session,
      }) ?? {};
    if (options.retryReason) runtimeContext["eve.retry.reason"] = options.retryReason;

    const position = step.position();
    const attempt = step.instrumentation?.prepareAttempt({
      isFrameworkTool: (name) => step.frameworkToolNames.has(name),
      runId: position.runId!,
      attempt: attemptIndex,
      runtimeContext,
      stepIndex: position.stepIndex,
      turnId: activeTurnId(position),
    });

    const hooks = buildStepHooks({
      auth: step.ctx.get(AuthKey) ?? null,
      model: requestReference,
      profile: this.profile,
      session: step.session,
    });
    const compaction = step.session.compaction;
    const estimatedInputTokens = getInputTokenCount(
      this.request.history,
      compaction,
      this.requestEnvelopeTokens,
      compaction.requestEnvelopeTokens,
    );
    const maxOutputTokens = resolveMaxOutputTokens(
      stepReference(step).contextWindowTokens,
      estimatedInputTokens,
      options.maxOutputTokensOverride,
    );
    this.lastMaxOutputTokens = maxOutputTokens;
    let modelCallId: string | undefined;
    const settings = {
      headers: this.attributionHeaders,
      instructions,
      ...(maxOutputTokens !== undefined && { maxOutputTokens }),
      model: withUniqueCallIds(
        withGatewayTraceContext(
          model,
          this.profile,
          this.step.instrumentation?.gatewayTraceContextHeaders,
        ),
        [
          ...Object.keys(step.view().projection.view.calls),
          ...historyCallNames(callMessages).keys(),
        ],
      ),
      onLanguageModelCallStart: (event: LanguageModelCallStartEvent) => {
        modelCallId = event.callId;
      },
      onLanguageModelCallEnd: (event: LanguageModelCallEndEvent) => {
        attempt?.onLanguageModelCallEnd(event);
        if (generation.interrupted) return;
        this.unkeptUsage = runUsageOf({
          costUsd: extractGatewayCostUsd(event.providerMetadata),
          usage: event.usage,
        });
      },
      onError(event: { error: unknown }) {
        if (generation.interrupted) return;
        if (summarizeKnownError(event.error)?.tags.includes("config") === true) return;
        logError(log, "tool-loop stream error", event.error);
      },
      onStepEnd: hooks.onStepEnd,
      onStepStart: hooks.onStepStart,
      prepareStep: hooks.prepareStep,
      reasoning:
        options.reasoningOverride ?? stepReference(step).reasoning ?? agentSettings(step).reasoning,
      runtimeContext,
      stopWhen: isStepCount(1),
      telemetry: attempt?.telemetry,
      timeout: { chunkMs: MODEL_OUTPUT_TIMEOUT_MS, firstChunkMs: MODEL_OUTPUT_TIMEOUT_MS },
      tools,
    };
    const agent = new ToolLoopAgent(settings);

    try {
      return await this.stream(
        agent,
        callMessages,
        hooks.stepResult,
        attempt?.telemetry,
        () => modelCallId,
      );
    } catch (error) {
      throwIfSessionStreamDead(error);
      generation.check();
      if (isAbortError(error) && !generation.signal.aborted) {
        throw new ModelStreamStalledError({ cause: error });
      }
      return rethrowNoOutputAsEmptyResponse(error);
    }
  }

  private async stream(
    agent: ToolLoopAgent,
    messages: ModelMessage[],
    stepResultPromise: Promise<HarnessStepResult>,
    telemetry: TelemetryOptions | undefined,
    getModelCallId: () => string | undefined,
  ): Promise<HarnessStepResult> {
    const { catalog, step } = this;
    const { generation } = this.input;
    const excludedActionToolNames = new Set([REPLY_TOOL_NAME]);
    const streamResult = await agent.stream({ abortSignal: generation.signal, messages });
    let attemptAbandoned = false;
    const publish: typeof step.publish = async (publication, published) => {
      if (attemptAbandoned) return;
      this.acceptedOutput = true;
      await step.publish(publication, published);
    };
    const eager =
      step.config.eagerToolExecution === true
        ? createEagerInlineCalls({
            abortSignal: generation.signal,
            approvalMemory: this.input.approvalMemory,
            beforeExecute: () => generation.protectToolExecution(),
            messages,
            modelCallId: getModelCallId,
            telemetry,
            tools: catalog,
          })
        : undefined;
    const rawAssistant = eager === undefined ? undefined : createRawAssistantStreamRecorder();
    try {
      const { invalidInputToolCallIds, trailingInlineToolResultParts } = await emitStreamContent(
        publish,
        step.position(),
        toEntryStream(
          interruptStreamOnFailure(streamResult.fullStream, generation.signal),
          catalog.resolve,
          rawAssistant === undefined ? undefined : (part) => rawAssistant.observe(part),
        ),
        {
          excludedActionToolNames,
          held: step.finalReplyOnly && workingTaskIds(step.session).length > 0,
          finalReplyOnly: step.finalReplyOnly,
          ...(eager !== undefined && {
            onToolCall: (toolCall, streamPublish) => eager.observe(toolCall, streamPublish),
          }),
          sessionCall: (callId) => step.view().projection.view.calls[callId],
          tools: catalog,
          interruptSignal: generation.signal,
        },
      );
      throwIfTurnAborted(step.config.abortSignal);
      generation.check();
      const [stepResult, responseMessages] = toEntryStep(
        ...(await Promise.all([stepResultPromise, streamResult.responseMessages])),
        catalog.resolve,
      );
      assertUsableResponse(stepResult, responseMessages, {
        allowEmptyStop: !step.hasDelegatedCaller,
        hasInlineResults: trailingInlineToolResultParts.length > 0,
      });
      const calls = await this.runInlineCalls(stepResult, messages, {
        eager,
        excludedCallIds: invalidInputToolCallIds,
        telemetry,
      });
      const handledCallIds = new Set([
        ...invalidInputToolCallIds,
        ...calls.parts.map((part) => part.toolCallId),
        ...calls.signIns.map((signIn) => signIn.callId),
      ]);
      const notRun = answerSkippedToolCalls(stepResult, catalog, handledCallIds);
      this.unkeptUsage = undefined;
      await emitStepActions(step.publish, step.position(), stepResult, notRun);
      return withCallResults({
        answers: [...trailingInlineToolResultParts, ...notRun],
        calls,
        invalidInputToolCallIds,
        responseMessages,
        stepResult,
      });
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
        step.config.abortSignal?.aborted === true
      ) {
        await abandonEager(error);
        throw error;
      }
      const hadStarted = eager.hasStarted();
      try {
        const settled = await eager.settleStarted(step.publish);
        attemptAbandoned = true;
        if (settled.hasSignIn || settled.hasPromoted) {
          this.retryBlocked = true;
          log.warn("suppressing model retry after eager tool side effect", {
            hasPromoted: settled.hasPromoted,
            hasSignIn: settled.hasSignIn,
            sessionId: step.session.sessionId,
            turnId: step.position().turnId,
          });
        }
        await this.commitCarriedEagerWork(settled.calls, rawAssistant?.parts ?? []);
      } catch (settleError) {
        if (hadStarted) {
          this.retryBlocked = true;
          log.warn("suppressing model retry after eager settlement failure", {
            sessionId: step.session.sessionId,
            turnId: step.position().turnId,
          });
        }
        await abandonEager(settleError);
        throwIfTurnAborted(step.config.abortSignal);
      }
      throw error;
    }
  }

  private async commitCarriedEagerWork(
    calls: readonly SettledEagerCall[],
    rawParts: readonly RecordedAssistantStreamPart[],
  ): Promise<void> {
    const carried = calls.filter((entry) => entry.outcome.settled.length > 0);
    if (carried.length === 0) return;
    const carriedIds = new Set(carried.map(({ call }) => call.toolCallId));
    const rawToolNames = new Map<string, string>();
    let lastCarriedIndex = -1;
    for (let i = 0; i < rawParts.length; i++) {
      const part = rawParts[i]!;
      if (part.type === "tool-call" && carriedIds.has(part.toolCallId)) {
        rawToolNames.set(part.toolCallId, part.toolName);
        lastCarriedIndex = i;
      }
    }
    type AssistantPart = Exclude<
      Extract<ModelMessage, { role: "assistant" }>["content"],
      string
    >[number];
    const assistantContent: AssistantPart[] = [];
    const emittedIds = new Set<string>();
    let pendingReasoningCount = 0;
    let droppedToolAfterPendingReasoning = false;
    let droppedThoughtSignatures: Record<string, { thoughtSignature: string }> | undefined;
    for (let i = 0; i <= lastCarriedIndex; i++) {
      const part = rawParts[i]!;
      if (part.type === "reasoning") {
        if (!part.ended) continue;
        if (droppedToolAfterPendingReasoning && pendingReasoningCount > 0) {
          assistantContent.splice(assistantContent.length - pendingReasoningCount);
          pendingReasoningCount = 0;
          droppedToolAfterPendingReasoning = false;
        }
        assistantContent.push({
          ...(part.providerMetadata !== undefined && { providerOptions: part.providerMetadata }),
          text: part.text,
          type: "reasoning",
        });
        pendingReasoningCount += 1;
      } else if (part.type === "text") {
        if (!part.ended || (part.text.length === 0 && part.providerMetadata === undefined))
          continue;
        pendingReasoningCount = 0;
        droppedToolAfterPendingReasoning = false;
        assistantContent.push({
          ...(part.providerMetadata !== undefined && { providerOptions: part.providerMetadata }),
          text: part.text,
          type: "text",
        });
      } else if (
        part.type === "tool-call" &&
        carriedIds.has(part.toolCallId) &&
        !emittedIds.has(part.toolCallId)
      ) {
        emittedIds.add(part.toolCallId);
        pendingReasoningCount = 0;
        droppedToolAfterPendingReasoning = false;
        const providerOptions =
          emittedIds.size === 1
            ? inheritThoughtSignatures(part.providerMetadata, droppedThoughtSignatures)
            : part.providerMetadata;
        droppedThoughtSignatures = undefined;
        assistantContent.push({
          input: part.input,
          ...(providerOptions !== undefined && { providerOptions }),
          toolCallId: part.toolCallId,
          toolName: part.toolName,
          type: "tool-call",
        });
      } else if (part.type === "tool-call") {
        if (pendingReasoningCount > 0) droppedToolAfterPendingReasoning = true;
        if (emittedIds.size === 0 && part.providerMetadata !== undefined) {
          droppedThoughtSignatures = collectThoughtSignatures(
            droppedThoughtSignatures,
            part.providerMetadata,
          );
        }
      }
    }
    for (const { call } of carried) {
      if (emittedIds.has(call.toolCallId)) continue;
      assistantContent.push({
        input: call.input,
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        type: "tool-call",
      });
    }
    const toolContent = carried.flatMap(({ call, outcome }) => {
      const toolName = rawToolNames.get(call.toolCallId) ?? call.toolName;
      return outcome.settled.map(({ part }) => ({ ...part, toolName }));
    });
    const staged = await stageToolResultMedia([
      { content: assistantContent, role: "assistant" },
      { content: toolContent, role: "tool" },
    ]);
    const nextHistory = [...this.request.history, ...staged];
    this.carriedAttemptWork = true;
    this.prompt.messages = nextHistory;
    this.projectedMessages = projectPrompt(this.prompt);
    this.request = { ...this.request, history: nextHistory };
    this.step.ctx.set(HistoryStateKey, this.request.historyState);
    this.step.session = changeHistory(this.step.session, { extend: nextHistory });
  }

  private async runInlineCalls(
    stepResult: HarnessStepResult,
    messages: readonly ModelMessage[],
    options: {
      readonly eager: EagerInlineCalls | undefined;
      readonly excludedCallIds?: ReadonlySet<string>;
      readonly telemetry: TelemetryOptions | undefined;
    },
  ): Promise<InlineCallResults> {
    const { finishReason } = stepResult;
    const { step } = this;
    let notifiedInlineUsage = false;
    const notifyInlineUsage = () => {
      if (notifiedInlineUsage) return;
      notifiedInlineUsage = true;
      this.input.onBeforeInlineCalls?.(
        runUsageOf({
          costUsd: extractGatewayCostUsd(stepResult.providerMetadata),
          usage: stepResult.usage,
        }),
      );
    };
    if (finishReason !== "stop" && finishReason !== "tool-calls") {
      if (options.eager === undefined) return NO_INLINE_CALLS;
      if (options.eager.hasStarted()) notifyInlineUsage();
      const settled = await options.eager.settleStarted(step.publish);
      throwIfTurnAborted(step.config.abortSignal);
      if (settled.calls.length === 0) return NO_INLINE_CALLS;
      const parts = [];
      const signIns = [];
      const toolResults = [];
      for (const { call, outcome } of settled.calls) {
        if (outcome.promoted !== undefined) {
          const cancelled = await settleFailedCall(
            { callId: call.toolCallId, toolName: call.toolName },
            "The background task was cancelled because the model response ended early.",
            step.publish,
          );
          parts.push(...cancelled.settled.map((result) => result.part));
          continue;
        }
        parts.push(...outcome.settled.map((result) => result.part));
        if (outcome.signIn !== undefined) signIns.push(outcome.signIn);
        toolResults.push(...outcome.toolResults);
      }
      return {
        approvals: [],
        parts,
        promotedTasks: [],
        signIns,
        toolResults,
      };
    }
    if (options.eager?.hasStarted()) notifyInlineUsage();
    const results = await executeInlineCalls({
      abortSignal: this.input.generation.signal,
      approvalMemory: this.input.approvalMemory,
      beforeExecute: () => {
        this.input.generation.protectToolExecution();
        notifyInlineUsage();
      },
      ...(options.eager !== undefined && { eager: options.eager }),
      excludedCallIds: options.excludedCallIds ?? new Set(),
      messages,
      modelCallId: stepResult.callId,
      publish: step.publish,
      telemetry: options.telemetry,
      toolCalls: (stepResult.toolCalls ?? []) as TypedToolCall<ToolSet>[],
      tools: this.catalog,
    });
    if (options.eager !== undefined) {
      const strayStreamError = await options.eager.abort(
        new Error("Eager call omitted from step result."),
      );
      throwIfSessionStreamDead(strayStreamError);
    }
    throwIfTurnAborted(step.config.abortSignal);
    return results;
  }
}

function assertUsableResponse(
  stepResult: HarnessStepResult,
  responseMessages: Parameters<typeof extractToolResultCallIds>[0],
  options: { readonly allowEmptyStop: boolean; readonly hasInlineResults: boolean },
): void {
  if (stepResult.finishReason === "content-filter") {
    throw new ContentFilteredModelResponseError(
      readGatewayGenerationId(stepResult.providerMetadata),
    );
  }
  if (options.allowEmptyStop && stepResult.finishReason === "stop") return;
  if (
    isEmptyModelResponse(stepResult) &&
    extractToolResultCallIds(responseMessages).size === 0 &&
    !options.hasInlineResults
  ) {
    throw new EmptyModelResponseError({
      finishReason: stepResult.finishReason,
      reasoningTail: extractReasoningTail(stepResult, responseMessages),
    });
  }
}

function extractReasoningTail(
  stepResult: HarnessStepResult,
  responseMessages: Parameters<typeof extractToolResultCallIds>[0],
): string | undefined {
  const chunks: string[] = [];
  for (const part of stepResult.content ?? []) {
    if (part.type === "reasoning" && typeof part.text === "string" && part.text.length > 0) {
      chunks.push(part.text);
    }
  }
  if (chunks.length === 0) {
    for (const message of responseMessages) {
      if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
      for (const part of message.content) {
        if (part.type === "reasoning" && typeof part.text === "string" && part.text.length > 0) {
          chunks.push(part.text);
        }
      }
    }
  }
  const combined = chunks.join("\n").trim();
  if (combined.length === 0) return undefined;
  return combined.length <= REASONING_TAIL_CHARS ? combined : combined.slice(-REASONING_TAIL_CHARS);
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
}

function collectThoughtSignatures(
  existing: Record<string, { thoughtSignature: string }> | undefined,
  metadata: ProviderMetadata,
): Record<string, { thoughtSignature: string }> | undefined {
  let result = existing;
  for (const [provider, value] of Object.entries(metadata)) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) continue;
    const signature = Reflect.get(value, "thoughtSignature");
    if (typeof signature !== "string" || signature.length === 0) continue;
    result ??= {};
    result[provider] ??= { thoughtSignature: signature };
  }
  return result;
}

function inheritThoughtSignatures(
  metadata: ProviderMetadata | undefined,
  inherited: Record<string, { thoughtSignature: string }> | undefined,
): ProviderMetadata | undefined {
  if (inherited === undefined) return metadata;
  const merged: Record<string, ProviderMetadata[string]> =
    metadata === undefined ? {} : { ...metadata };
  for (const [provider, entry] of Object.entries(inherited)) {
    const existing = merged[provider];
    if (
      existing !== undefined &&
      existing !== null &&
      typeof existing === "object" &&
      !Array.isArray(existing)
    ) {
      if (Reflect.get(existing, "thoughtSignature") === undefined) {
        merged[provider] = { ...existing, thoughtSignature: entry.thoughtSignature };
      }
    } else if (existing === undefined) {
      merged[provider] = { thoughtSignature: entry.thoughtSignature };
    }
  }
  return merged;
}
