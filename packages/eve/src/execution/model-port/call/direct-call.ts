import type { LanguageModel, ModelMessage, ToolSet } from "ai";

import type { CredentialedModel } from "#context/core-host.js";
import { AuthKey } from "#context/keys.js";
import { runCallStage, type ModelChoice } from "#definitions/harness/stack.js";
import type { SessionStore, StepRuntime } from "#execution/core/step-session.js";
import {
  foldCompactionSummaryMessages,
  fromAiSdkMessages,
  toAiSdkMessages,
} from "#execution/model-port/message-codec.js";
import {
  applyConversationCacheControl,
  applyLastToolCacheBreakpoint,
  modelIdentity,
  omitPromptCaching,
  resolveBaseModelProfile,
  stripToolCacheBreakpoints,
} from "#execution/model-port/prompt-cache.js";
import { resolveCallProviderOptions } from "#execution/model-port/provider-safety.js";
import { estimateTokens } from "#execution/model-port/token-estimate.js";
import type {
  AgentReasoningDefinition,
  PublicAgentStaticModelDefinition,
  RuntimeModel,
  RuntimeModelReference,
} from "#shared/agent-definition.js";
import {
  EMPTY_TOOL_DIRECTORY,
  type HarnessCallTimeout,
  type HarnessRequest,
  type HarnessTool,
  type HarnessToolChoice,
  type InstructionBlock,
} from "#shared/harness-definition.js";
import type { JsonObject } from "#shared/json.js";
import { definedFields } from "#shared/objects.js";

import {
  materializeAttempt,
  mergeRequestHeaders,
  modelAttempts,
  prepareShapedAttempt,
  refreshSwitchedRequest,
  resolveAttemptAttribution,
  resolveAttemptModel,
  runShapedRequest,
  snapshotOf,
  streamModelAttempt,
  stripWebSearchInclude,
  type AttemptModelTarget,
} from "./attempt-helpers.js";
import { credentialedModelOf } from "./credentialed-model.js";
import { normalizeModelStreamError } from "./errors.js";
import { withGatewayTraceContext } from "./model.js";
import { modelInstructions, publicToolsFromToolSet } from "./request.js";
import { extractProviderCosts } from "#shared/provider-cost.js";
import {
  extractTokenUsageDelta,
  gatewayModelId,
  readResponseModelId,
  type TokenUsageDelta,
} from "./usage.js";

export interface DirectModelRequest {
  readonly instructions?: readonly InstructionBlock[];
  readonly maxOutputTokens?: number | null;
  readonly messages: readonly ModelMessage[];
  readonly promptCache?: "turn" | "none";
  readonly providerOptions?: Readonly<Record<string, JsonObject>>;
  readonly publicTools?: Readonly<Record<string, HarnessTool>>;
  readonly reasoning?: AgentReasoningDefinition;
  readonly timeout?: HarnessCallTimeout;
  readonly toolChoice?: HarnessToolChoice;
  readonly tools?: ToolSet;
}

export interface DirectModelResult {
  readonly finishReason: string;
  readonly messages: ModelMessage[];
  readonly responseModelId?: string;
  readonly text: string;
  readonly usage: TokenUsageDelta | undefined;
}

export async function createDirectModelCaller(
  runtime: StepRuntime,
  store: SessionStore,
  input: {
    readonly defaultChoice?: ModelChoice;
    readonly model?: PublicAgentStaticModelDefinition;
    readonly runId: string;
    readonly telemetryTurnId?: string;
    readonly turnLiveModel?: RuntimeModel;
    readonly turnModel: () => Promise<CredentialedModel>;
    readonly turnReference: RuntimeModelReference;
    readonly turnSourceModel?: RuntimeModel;
  },
) {
  const { config } = runtime;
  const session = store.session();
  const { defaultChoice, model: which, turnLiveModel, turnReference, turnSourceModel } = input;
  const reference =
    typeof which === "string"
      ? defaultChoice?.reference.id === which
        ? defaultChoice.reference
        : { id: which }
      : which !== undefined
        ? undefined
        : (defaultChoice?.reference ?? turnReference);
  const reusesTurnModel =
    which === undefined &&
    (reference === turnReference ||
      (reference?.id === turnReference.id &&
        reference.sourceField !== "compaction.model" &&
        (defaultChoice?.model === undefined ||
          defaultChoice.model === turnLiveModel ||
          (turnSourceModel !== undefined && defaultChoice.model === turnSourceModel))));
  const { model, renew, scoped } =
    which !== undefined && typeof which !== "string"
      ? { model: which as LanguageModel, renew: undefined, scoped: undefined }
      : reusesTurnModel
        ? await input.turnModel()
        : await credentialedModelOf(
            which === undefined && defaultChoice?.model !== undefined
              ? defaultChoice.model
              : await config.resolveModel(reference!),
            runtime.hostPorts.auth?.modelCredentials,
          );
  const nativeCompaction = runtime.hostPorts.provider.nativeCompaction;
  const profile = resolveBaseModelProfile(
    model,
    undefined,
    nativeCompaction?.nativeFor(modelIdentity(model)),
  );
  const rawReference = reference ?? { id: modelIdentity(model).modelId };
  const hydratedReference =
    config.harness.hydrateModelReference !== undefined
      ? await config.harness.hydrateModelReference(
          rawReference,
          typeof which === "string" || which === undefined ? undefined : model,
        )
      : rawReference;
  const baseTarget = definedFields<AttemptModelTarget>({
    model,
    profile,
    reference: hydratedReference,
    renew,
    scoped,
  });

  const run = async (prompt: DirectModelRequest): Promise<DirectModelResult> => {
    const {
      instructions: initialInstructions = [],
      maxOutputTokens: initialMaxOutputTokens,
      messages: initialAiMessages,
      promptCache,
      providerOptions,
      publicTools,
      reasoning: promptReasoning,
      tools,
    } = prompt;
    const initialReasoning =
      promptReasoning ?? (reference !== turnReference ? reference?.reasoning : undefined);
    const isNative = profile.nativeCompaction?.isTrigger(providerOptions) === true;
    let attemptIndex = 0;
    let activeRenew = renew;
    const strippedTools =
      tools === undefined
        ? undefined
        : (Object.fromEntries(
            Object.entries(tools).map(([k, t]) => [k, { ...t, execute: undefined }]),
          ) as ToolSet);
    const initialTools = publicTools ?? publicToolsFromToolSet(strippedTools);
    const initialMessages = fromAiSdkMessages(initialAiMessages);
    let cachedEstimatedInputTokens: number | undefined;
    const getEstimatedInputTokens = async (): Promise<number | undefined> =>
      (cachedEstimatedInputTokens ??=
        estimateTokens(modelInstructions({ instructions: initialInstructions, profile }) ?? "") +
        estimateTokens(initialAiMessages) +
        (strippedTools ? estimateTokens(strippedTools) : 0));

    const directAttempts = modelAttempts<DirectModelResult, AttemptModelTarget>(
      async (override, meta) => {
        const active = meta.resolvedTarget ?? baseTarget;
        activeRenew = active.renew;
        const [agentTag, headers] = resolveAttemptAttribution(
          active,
          config.runtimeIdentity,
          turnReference.gatewayAgentTag,
          runtime.hostPorts.provider.gateway,
        );
        const attemptNumber = attemptIndex++;
        const { model: _, ...baseRequest } = override;
        const [shaped, renderAttachment] = await runShapedRequest(
          runtime,
          store,
          config.harness,
          "compaction",
          attemptNumber + 1,
          snapshotOf(active),
          initialAiMessages,
          EMPTY_TOOL_DIRECTORY,
          baseRequest,
          undefined,
          session.sessionId,
        );
        const disableCache = promptCache !== "turn" || shaped.promptCache?.mode === "off";
        let effectiveTools: ToolSet | undefined;
        let droppedWebSearch = false;
        if (strippedTools) {
          const kept: ToolSet = {};
          for (const [name, tool] of Object.entries(strippedTools)) {
            if (!Object.hasOwn(shaped.tools, name)) {
              if (name === "web_search") droppedWebSearch = true;
              continue;
            }
            const rawOpts = (tool as { readonly providerOptions?: Record<string, unknown> })
              .providerOptions;
            const opts = disableCache && rawOpts ? omitPromptCaching(rawOpts) : rawOpts;
            if (opts !== rawOpts) {
              const { providerOptions: _dropped, ...rest } = tool as ToolSet[string] & {
                readonly providerOptions?: unknown;
              };
              kept[name] = (opts ? { ...rest, providerOptions: opts } : rest) as ToolSet[string];
            } else {
              kept[name] = tool;
            }
          }
          if (Object.keys(kept).length) effectiveTools = kept;
        }
        const resolvedOpts = stripWebSearchInclude(
          resolveCallProviderOptions({
            agentTag,
            auth: runtime.ctx.get(AuthKey) ?? null,
            ctx: runtime.ctx,
            overrides: shaped.providerOptions,
            profile: active.profile,
            promptCache: disableCache ? "none" : undefined,
            providerOptions: active.reference.providerOptions,
            session,
            suppressGatewayTranscripts: runtime.instrumentation?.suppressGatewayTranscripts,
          }) as Record<string, JsonObject> | undefined,
          droppedWebSearch,
        );
        const [
          preparedProfile,
          disableProviderCaching,
          system,
          nativeMessages,
          nextProviderOptions,
        ] = prepareShapedAttempt(
          runtime,
          active,
          shaped.instructions,
          shaped.messages === initialMessages
            ? initialAiMessages
            : toAiSdkMessages(shaped.messages),
          disableCache ? { mode: "off" } : shaped.promptCache,
          resolvedOpts,
        );
        const messages = await materializeAttempt(
          nativeMessages,
          preparedProfile,
          runtime.ctx,
          runtime.hostPorts.host.attachments,
          renderAttachment,
        );
        if (effectiveTools !== undefined) {
          const uncached = stripToolCacheBreakpoints(effectiveTools);
          effectiveTools =
            !disableProviderCaching && preparedProfile.anthropicCache !== undefined
              ? applyLastToolCacheBreakpoint(uncached, preparedProfile.anthropicCache)
              : uncached;
        }
        const activeIsNative =
          active.profile.nativeCompaction?.isTrigger(nextProviderOptions) === true;
        const reasoning = shaped.reasoning ?? (activeIsNative ? undefined : "none");
        const runtimeContext = {
          "eve.compaction.request": isNative || activeIsNative ? "native" : "summary",
        };
        const attempt = runtime.instrumentation?.prepareAttempt({
          attempt: attemptNumber,
          runId: input.runId,
          runtimeContext,
          turnId: input.telemetryTurnId,
        });
        const foldedMessages = foldCompactionSummaryMessages(messages);
        const requestMessages =
          !disableProviderCaching && preparedProfile.anthropicCache !== undefined
            ? applyConversationCacheControl(foldedMessages, preparedProfile.anthropicCache)
            : foldedMessages;
        const stream = streamModelAttempt(
          definedFields({
            reasoning,
            timeout: shaped.timeout,
            toolChoice: shaped.toolChoice,
          }),
          definedFields({
            abortSignal: config.abortSignal,
            headers: mergeRequestHeaders(headers, shaped.headers),
            maxOutputTokens:
              !activeIsNative && typeof shaped.maxOutputTokens === "number"
                ? shaped.maxOutputTokens
                : undefined,
            messages: requestMessages,
            model: withGatewayTraceContext(
              active.model,
              active.profile,
              runtime.instrumentation?.gatewayTraceContextHeaders,
              runtime.hostPorts.provider.gateway,
            ),
            onError: () => {},
            onLanguageModelCallEnd: attempt?.onLanguageModelCallEnd,
            onLanguageModelCallStart: attempt?.onLanguageModelCallStart,
            providerOptions: nextProviderOptions,
            runtimeContext,
            system,
            telemetry: attempt?.telemetry,
            tools: effectiveTools,
          }),
        );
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
          responseModelId: readResponseModelId({ providerMetadata, response }),
          text,
          usage: extractTokenUsageDelta({
            ...extractProviderCosts(providerMetadata),
            usage,
          }),
        };
      },
      {
        abortSignal: config.abortSignal,
        modelErrors: runtime.hostPorts.provider.modelErrors,
        renew: () => activeRenew,
      },
    );

    return runCallStage<DirectModelResult, AttemptModelTarget>(
      config.harness,
      {
        abortSignal: config.abortSignal,
        getEstimatedInputTokens,
        getTasks: async () => undefined,
        hasEmittedOutput: false,
        model: snapshotOf(baseTarget),
        purpose: "compaction",
        request: definedFields<HarnessRequest>({
          instructions: initialInstructions,
          maxOutputTokens: initialMaxOutputTokens,
          messages: initialMessages,
          providerOptions,
          reasoning: initialReasoning,
          timeout: prompt.timeout,
          toolChoice: prompt.toolChoice,
          tools: initialTools,
        }),
        sessionId: session.sessionId,
        step: store.position().stepIndex,
        turnId: store.position().turnId,
      },
      directAttempts.run,
      {
        resolveModelSwitch: async ({ current, explicit, explicitProviderOptions, model: next }) => {
          const active = await resolveAttemptModel(
            next,
            baseTarget,
            config.resolveModel,
            runtime.hostPorts.auth?.modelCredentials,
            nativeCompaction,
            config.harness.hydrateModelReference,
          );
          return {
            model: snapshotOf(active),
            request: refreshSwitchedRequest(
              current,
              explicit,
              providerOptions,
              explicitProviderOptions,
              undefined,
              initialMaxOutputTokens,
              (active.reference !== turnReference ? active.reference.reasoning : undefined) ??
                initialReasoning,
            ),
            target: active,
          };
        },
      },
    );
  };

  return { model, modelId: gatewayModelId(model) ?? "unknown", run };
}
