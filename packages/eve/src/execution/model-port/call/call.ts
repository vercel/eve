import { changeHistory } from "#harness/session-machine/history.js";
import type { ApprovalMemory } from "#approval/evaluation.js";
import {
  isStepCount,
  type LanguageModel,
  type LanguageModelCallEndEvent,
  type ModelMessage,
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
  SandboxKey,
} from "#context/keys.js";
import type { StepCatalog } from "#execution/catalog/step-catalog.js";
import { visibleSkillNotice } from "#execution/skills/instructions.js";
import { workingTaskIds } from "#execution/tasks/model-step.js";
import {
  hydrateSandboxAttachments,
  moveToolResultFilesToUserMessages,
} from "#execution/attachments/staging.js";
import { emitStreamContent } from "#execution/model-port/stream/emission.js";
import { historyCallNames, toEntryStep, toEntryStream } from "#harness/execute-call.js";
import { REPLY_TOOL_NAME } from "#protocol/reply-tool.js";
import { SKILL_TOOL_NAME } from "#protocol/catalog-tools.js";
import type { GenerationSteering } from "#harness/generation-steering.js";
import { interruptStreamOnFailure } from "#execution/model-port/stream/interruptible-stream.js";
import { type HarnessModelMessage, validateHarnessModelMessages } from "#harness/messages.js";
import {
  ContentFilteredModelResponseError,
  EmptyModelResponseError,
  ModelStreamStalledError,
  rejectsCredential,
  isContextOverflowError,
  isImageRejectionError,
} from "#execution/model-port/call/errors.js";
import {
  modelIdentity,
  type ModelProfile,
  prepareNativeCompactionRequest,
  resolveModelProfile,
  unreadableCompactionWarning,
} from "#execution/model-port/model-profile.js";
import { awaitsProviderToolResult } from "#shared/provider-tool-history.js";
import { estimateRequestEnvelope } from "#execution/model-port/request-envelope.js";
import { summarizeKnownError } from "#execution/model-port/semantic-errors/index.js";
import { retryRun } from "#harness/session-machine/runs.js";
import { discardAttempt } from "#harness/session-machine/transitions.js";
import { activeTurnId } from "#harness/session-machine/view.js";
import { stepSourceOf, type SessionStore, type StepRuntime } from "#execution/step-session.js";
import {
  compactPrompt,
  projectPrompt,
  type Prompt,
  withClientContext,
} from "#execution/step/prompt.js";
import {
  buildStepHooks,
  emitStepActions,
  type HarnessStepResult,
  readGatewayGenerationId,
  runUsageOf,
} from "#execution/model-port/step-hooks.js";
import { stripInlineImages } from "#harness/strip-inline-images.js";
import { estimateTokens } from "#execution/model-port/token-estimate.js";
import { throwIfTurnAborted } from "#harness/turn-cancellation.js";
import { throwIfSessionStreamDead } from "#harness/session-stream-write-error.js";
import type { StepResult } from "#harness/types.js";
import type { RuntimeModelReference } from "#runtime/agent/bootstrap.js";
import { agentSettings } from "#execution/effective-agent-config.js";
import { createLogger, logError } from "#internal/logging.js";
import { getInputTokenCount } from "#execution/compaction/engine.js";
import { CompactionOverLimitError } from "#shared/compaction-over-limit-error.js";
import { CompactionOverflowError } from "#shared/compaction-strategy.js";
import { compactedTurnInput, historyBeforeCall } from "#execution/compaction/step.js";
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
  executeInlineCalls,
  type InlineCallResults,
  NO_INLINE_CALLS,
} from "#execution/tool-port/call-executor.js";
import { extractGatewayCostUsd } from "./usage.js";
import { RunBoundaryError } from "./errors.js";
import type { Usage } from "#protocol/session-events/envelope.js";
import type { AgentReasoningDefinition } from "#shared/agent-definition.js";

const environment = process.env.NODE_ENV ?? "unknown";

const log = createLogger("harness.tool-loop");

const MODEL_OUTPUT_TIMEOUT_MS = 10 * 60_000;
const REASONING_TAIL_CHARS = 1_500;
const SANDBOX_FRAMEWORK_TOOLS = new Set([
  "bash",
  "edit_file",
  "glob",
  "grep",
  "read_file",
  "write_file",
]);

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
  readonly ensureRunRequested: () => Promise<void>;
  readonly model: LanguageModel;
  readonly reference: RuntimeModelReference;
  readonly generation: GenerationSteering;
  readonly turnMessages: readonly HarnessModelMessage[];
  readonly approvalMemory: ApprovalMemory;
  readonly projectedMessages: HarnessModelMessage[];
  readonly onBeforeInlineCalls?: (usage: Usage | undefined) => void;
  readonly renewCredential?: (rejection: unknown) => Promise<void>;
  readonly separateModelRequested?: boolean;
  readonly startRun: (attempt: number) => Promise<void>;
}

export class ModelCaller {
  readonly profile: ModelProfile;
  private readonly attributionHeaders: Record<string, string> | undefined;
  private projectedMessages: HarnessModelMessage[];
  private turnMessages: readonly HarnessModelMessage[];
  catalog: StepCatalog;
  request: RequestMessages;
  private providerOptions: RuntimeModelReference["providerOptions"];
  modelMessages: ModelMessage[] = [];
  requestEnvelopeTokens = 0;
  private system: string | readonly string[] = "";
  private unkeptUsage: Usage | undefined;
  private compactionFailure: { readonly error: unknown } | undefined;
  private overflowPending = false;
  private attemptIndex = 0;
  private started: number | undefined;
  private acceptedOutput = false;
  private lastMaxOutputTokens: number | undefined;

  private readonly runtime: StepRuntime;
  private readonly store: SessionStore;
  private readonly prompt: Prompt;
  private readonly input: ModelCallerInput;

  constructor(runtime: StepRuntime, store: SessionStore, prompt: Prompt, input: ModelCallerInput) {
    this.runtime = runtime;
    this.store = store;
    this.prompt = prompt;
    this.input = input;

    this.profile = resolveModelProfile(input.model, input.reference.promptCache);
    const unreadable = unreadableCompactionWarning(
      this.profile,
      prompt.messages,
      modelIdentity(input.model),
    );
    if (unreadable !== undefined) log.warn(unreadable, { sessionId: store.session().sessionId });
    this.attributionHeaders = buildGatewayAttributionHeaders(
      this.profile,
      runtime.config.runtimeIdentity,
    );
    this.catalog = input.catalog;
    this.projectedMessages = input.projectedMessages;
    this.turnMessages = input.turnMessages;
    this.request = {
      history: prompt.messages,
      historyState: runtime.ctx.get(HistoryStateKey) ?? {},
      nonSystemMessages: input.projectedMessages,
    };
  }

  async call(): Promise<HarnessStepResult> {
    const modelId = this.input.reference.id;
    const cachedDisabled = this.runtime.ctx.get(DisabledProviderToolsKey)?.[modelId];
    const cachedMaxOutput = this.runtime.ctx.get(ModelMaxOutputTokensKey)?.[modelId];
    let options: ModelCallOptions = {
      ...(cachedDisabled !== undefined &&
        cachedDisabled.length > 0 && { disabledProviderTools: new Set(cachedDisabled) }),
      ...(cachedMaxOutput !== undefined && { maxOutputTokensOverride: cachedMaxOutput }),
    };
    const diagnostics = {
      policies: [
        ({ error }: { readonly error: unknown }) =>
          error instanceof RunBoundaryError ? STOP_RETRY : ALLOW_RETRY,
        () => (this.compactionFailure === undefined ? ALLOW_RETRY : STOP_RETRY),
      ],
      onRetry: (error: unknown) => this.prepareRetry(error),
      sessionId: this.store.session().sessionId,
      turnId: this.store.position().turnId,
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
        if (error instanceof RunBoundaryError) throw error;
        if (this.compactionFailure !== undefined) throw this.compactionFailure.error;
        throwIfTurnAborted(this.runtime.config.abortSignal);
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
          const previous = this.runtime.ctx.get(DisabledProviderToolsKey) ?? {};
          const merged = [
            ...new Set([...(previous[modelId] ?? []), ...recovery.disabledProviderTools]),
          ];
          this.runtime.ctx.set(DisabledProviderToolsKey, { ...previous, [modelId]: merged });
        }
        if (
          recovery.maxOutputTokensOverride !== undefined &&
          recovery.maxOutputTokensOverride !== options.maxOutputTokensOverride
        ) {
          const previous = this.runtime.ctx.get(ModelMaxOutputTokensKey) ?? {};
          this.runtime.ctx.set(ModelMaxOutputTokensKey, {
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
    const { prompt, store } = this;
    const stripped = stripInlineImages(prompt.messages);
    const replaced = new Map(prompt.messages.map((message, index) => [message, stripped[index]!]));
    this.turnMessages = this.turnMessages.map((message) => replaced.get(message) ?? message);
    store.setSession(
      compactPrompt(changeHistory(store.session(), { rewrite: stripped }), prompt, stripped),
    );
    this.projectedMessages = projectPrompt(prompt);
  }

  private async prepareRetry(error: unknown): Promise<void> {
    const { store } = this;
    const runId = store.position().runId;
    const attempt = this.started;
    this.started = undefined;
    const usage = this.takeUnkeptUsage();
    if (runId === undefined) return;
    if (this.acceptedOutput) {
      await store.apply(discardAttempt(store.view(), { ending: "retried", runId, usage }));
      this.acceptedOutput = false;
      this.input.generation.discardAttempt();
      if (this.input.separateModelRequested) await this.input.ensureRunRequested();
      return;
    }
    if (attempt === undefined) return;
    await store.apply(retryRun({ attempt, error: modelCallErrorInfo(error), runId, usage }));
  }

  async failIfCompactionFailed(perUserTurnModel: boolean): Promise<StepResult | undefined> {
    if (this.compactionFailure === undefined) return undefined;
    const { error } = this.compactionFailure;
    if (error instanceof CompactionOverLimitError || error instanceof CompactionOverflowError) {
      return reportCompactionFailure(this.store, error);
    }
    return reportModelCallFailure(this.runtime, this.store, error, {
      perUserModel: perUserTurnModel && agentSettings(this.runtime).compactionModel === undefined,
    });
  }

  async abandon(): Promise<readonly ModelMessage[]> {
    this.input.generation.end();
    return await this.discard("retried");
  }

  async steered(): Promise<StepResult> {
    throwIfTurnAborted(this.runtime.config.abortSignal);
    this.input.generation.end();
    return {
      next: this.runtime.runStep,
      session: changeHistory(this.store.session(), { extend: await this.discard("steered") }),
      steered: true,
    };
  }

  private async discard(ending: "retried" | "steered"): Promise<readonly ModelMessage[]> {
    const { runtime, store } = this;
    runtime.ctx.set(HistoryStateKey, this.request.historyState);
    const runId = store.position().runId;
    if (runId !== undefined) {
      await store.apply(
        discardAttempt(store.view(), { ending, runId, usage: this.takeUnkeptUsage() }),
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
    const { catalog, prompt, runtime, store } = this;
    const call = {
      skillCatalog: catalog.advertised.has(SKILL_TOOL_NAME) ? catalog.skills : undefined,
      currentInput: new Set(this.turnMessages),
      historyState: runtime.ctx.get(HistoryStateKey) ?? {},
      record: prompt.messages,
    };
    const draft = await stepDraft(stepSourceOf(runtime, store), call);
    this.system = await stepSystem(stepSourceOf(runtime, store), draft);
    const messages = await stepMessages(draft, {
      call,
      project: (record) =>
        projectPrompt({ ...prompt, messages: [...record] }).filter((message) =>
          visibleSkillNotice(message, catalog.skills),
        ),
    });
    const prepared = prepareNativeCompactionRequest(this.profile, {
      messages: messages.view,
      providerOptions: this.input.reference.providerOptions,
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
    this.runtime.setFrameworkTools(frameworkToolNames(this.catalog));
    const tools = await prepareModelTools({
      catalog: this.catalog,
      disabledProviderTools: options.disabledProviderTools,
      outputSchema: this.store.session().outputSchema,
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
    const { prompt, runtime, store } = this;
    let compacted: HarnessModelMessage[] | undefined;
    try {
      compacted = await historyBeforeCall(runtime, store, {
        beforeCompact: this.input.ensureRunRequested,
        messages: prompt.messages,
        model: this.input.model,
        reference: this.input.reference,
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
      if (error instanceof RunBoundaryError) throw error;
      this.compactionFailure = { error };
      throw error;
    }
    this.overflowPending = false;
    if (compacted === undefined) return tools;
    store.setSession(compactPrompt(store.session(), prompt, compacted));
    const turnInput = compactedTurnInput(prompt.messages);
    this.turnMessages =
      turnInput === undefined ? this.input.turnMessages : [...this.input.turnMessages, turnInput];
    this.projectedMessages = projectPrompt(prompt);
    throwIfTurnAborted(runtime.config.abortSignal);
    const conversation = validateHarnessModelMessages(withClientContext(prompt));
    try {
      await evaluateStepValues(
        stepSourceOf(runtime, store),
        { abortSignal: runtime.config.abortSignal, conversation },
        { keepModel: true },
      );
      this.catalog = await stepCatalog(stepSourceOf(runtime, store));
    } catch (error) {
      this.compactionFailure = { error };
      throw error;
    }
    return await this.prepare(options);
  }

  private async attempt(options: ModelCallOptions): Promise<HarnessStepResult> {
    const { runtime, store } = this;
    const { generation, model } = this.input;
    const tools = await this.compact(options, await this.prepare(options));
    const reference = this.input.reference;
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
      runtime.instrumentation?.resolveRuntimeContext({
        attempt: attemptIndex,
        emissionState: store.position(),
        environment,
        modelInput: { instructions, messages: this.modelMessages },
        session: store.session(),
      }) ?? {};
    if (options.retryReason) runtimeContext["eve.retry.reason"] = options.retryReason;

    const position = store.position();
    const attempt = runtime.instrumentation?.prepareAttempt({
      isFrameworkTool: runtime.isFrameworkTool,
      runId: position.runId!,
      attempt: attemptIndex,
      runtimeContext,
      stepIndex: position.stepIndex,
      turnId: activeTurnId(position),
    });

    const hooks = buildStepHooks({
      auth: runtime.ctx.get(AuthKey) ?? null,
      model: requestReference,
      profile: this.profile,
      session: store.session(),
    });
    const compaction = store.session().compaction;
    const estimatedInputTokens = getInputTokenCount(
      this.request.history,
      compaction,
      this.requestEnvelopeTokens,
      compaction.requestEnvelopeTokens,
    );
    const maxOutputTokens = resolveMaxOutputTokens(
      reference.contextWindowTokens,
      estimatedInputTokens,
      options.maxOutputTokensOverride,
    );
    this.lastMaxOutputTokens = maxOutputTokens;
    const settings = {
      headers: this.attributionHeaders,
      instructions,
      ...(maxOutputTokens !== undefined && { maxOutputTokens }),
      model: withUniqueCallIds(
        withGatewayTraceContext(
          model,
          this.profile,
          this.runtime.instrumentation?.gatewayTraceContextHeaders,
        ),
        [
          ...Object.keys(store.view().projection.view.calls),
          ...historyCallNames(callMessages).keys(),
        ],
      ),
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
        options.reasoningOverride ?? reference.reasoning ?? agentSettings(runtime).reasoning,
      runtimeContext,
      stopWhen: isStepCount(1),
      telemetry: attempt?.telemetry,
      timeout: { chunkMs: MODEL_OUTPUT_TIMEOUT_MS, firstChunkMs: MODEL_OUTPUT_TIMEOUT_MS },
      tools,
    };
    const agent = new ToolLoopAgent(settings);

    try {
      return await this.stream(agent, callMessages, hooks.stepResult, attempt?.telemetry);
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
  ): Promise<HarnessStepResult> {
    const { catalog, runtime, store } = this;
    const { generation } = this.input;
    const excludedActionToolNames = new Set([REPLY_TOOL_NAME]);
    const streamResult = await agent.stream({ abortSignal: generation.signal, messages });
    const prewarmed = new Set<string>();
    const prewarmTool = (toolName: string): void => {
      if (generation.signal.aborted) return;
      let definition: ReturnType<typeof catalog.get>;
      try {
        definition = catalog.get(toolName);
      } catch (error) {
        log.debug("tool prewarm lookup failed", { error, toolName });
        return;
      }
      if (definition === undefined) return;
      const run =
        definition.prewarm ??
        (definition.frameworkTool === true && SANDBOX_FRAMEWORK_TOOLS.has(definition.name)
          ? async ({ abortSignal }: { readonly abortSignal: AbortSignal }) => {
              if (!abortSignal.aborted) await runtime.ctx.get(SandboxKey)?.open();
            }
          : undefined);
      if (run === undefined) return;
      const key =
        definition.prewarm !== undefined ? (definition.prewarmKey ?? definition.name) : "sandbox";
      if (prewarmed.has(key)) return;
      prewarmed.add(key);
      void Promise.resolve()
        .then(() => run({ abortSignal: generation.signal }))
        .catch((error: unknown) => {
          log.debug("tool prewarm failed", { error, toolName });
        });
    };
    const publish: typeof store.publish = async (publication, published) => {
      this.acceptedOutput = true;
      await store.publish(publication, published);
    };
    const { invalidInputToolCallIds, trailingInlineToolResultParts } = await emitStreamContent(
      publish,
      store.position(),
      toEntryStream(
        interruptStreamOnFailure(streamResult.fullStream, generation.signal),
        catalog.resolve,
        prewarmTool,
      ),
      {
        excludedActionToolNames,
        held: runtime.finalReplyOnly && workingTaskIds(store.session()).length > 0,
        finalReplyOnly: runtime.finalReplyOnly,
        sessionCall: (callId) => store.view().projection.view.calls[callId],
        tools: catalog,
        interruptSignal: generation.signal,
      },
    );
    throwIfTurnAborted(runtime.config.abortSignal);
    generation.check();
    const [stepResult, responseMessages] = toEntryStep(
      ...(await Promise.all([stepResultPromise, streamResult.responseMessages])),
      catalog.resolve,
    );
    assertUsableResponse(stepResult, responseMessages, {
      allowEmptyStop: !runtime.hasDelegatedCaller,
      hasInlineResults: trailingInlineToolResultParts.length > 0,
    });
    const calls = await this.runInlineCalls(stepResult, messages, {
      excludedCallIds: invalidInputToolCallIds,
      telemetry,
    });
    const notRun = answerSkippedToolCalls(stepResult, catalog, invalidInputToolCallIds);
    this.unkeptUsage = undefined;
    await emitStepActions(store.publish, store.position(), stepResult, notRun);
    return withCallResults({
      answers: [...trailingInlineToolResultParts, ...notRun],
      calls,
      invalidInputToolCallIds,
      responseMessages,
      stepResult,
    });
  }

  private async runInlineCalls(
    stepResult: HarnessStepResult,
    messages: readonly ModelMessage[],
    options: {
      readonly excludedCallIds?: ReadonlySet<string>;
      readonly telemetry: TelemetryOptions | undefined;
    },
  ): Promise<InlineCallResults> {
    const { finishReason } = stepResult;
    if (finishReason !== "stop" && finishReason !== "tool-calls") return NO_INLINE_CALLS;
    const { runtime, store } = this;
    let notifiedInlineUsage = false;
    const results = await executeInlineCalls({
      abortSignal: this.input.generation.signal,
      approvalMemory: this.input.approvalMemory,
      beforeExecute: () => {
        this.input.generation.protectToolExecution();
        if (!notifiedInlineUsage) {
          notifiedInlineUsage = true;
          this.input.onBeforeInlineCalls?.(
            runUsageOf({
              costUsd: extractGatewayCostUsd(stepResult.providerMetadata),
              usage: stepResult.usage,
            }),
          );
        }
      },
      excludedCallIds: options.excludedCallIds ?? new Set(),
      messages,
      modelCallId: stepResult.callId,
      publish: store.publish,
      telemetry: options.telemetry,
      toolCalls: (stepResult.toolCalls ?? []) as TypedToolCall<ToolSet>[],
      tools: this.catalog,
    });
    throwIfTurnAborted(runtime.config.abortSignal);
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
