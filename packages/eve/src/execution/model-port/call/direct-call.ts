import type { LanguageModel, ModelMessage, ToolSet } from "ai";

import type { CredentialedModel } from "#context/core-host.js";
import { AuthKey } from "#context/keys.js";
import { harnessContext } from "#definitions/harness/context.js";
import {
  type ModelChoice,
  modelSnapshotOf,
  runCallStage,
  runRequestStage,
} from "#definitions/harness/stack.js";
import type { SessionStore, StepRuntime } from "#execution/core/step-session.js";
import { fromAiSdkMessages, toAiSdkMessages } from "#execution/model-port/message-codec.js";
import {
  applyLastToolCacheBreakpoint,
  modelIdentity,
  resolveBaseModelProfile,
  stripToolCacheBreakpoints,
} from "#execution/model-port/prompt-cache.js";
import { resolveCallProviderOptions } from "#execution/model-port/provider-safety.js";
import { estimateTokens } from "#execution/model-port/token-estimate.js";
import type {
  AgentReasoningDefinition,
  PublicAgentStaticModelDefinition,
  RuntimeModelReference,
} from "#shared/agent-definition.js";
import {
  EMPTY_TOOL_DIRECTORY,
  type HarnessRequest,
  type HarnessTool,
  type InstructionBlock,
} from "#shared/harness-definition.js";
import type { JsonObject } from "#shared/json.js";
import { definedFields } from "#shared/objects.js";

import { stripWebSearchInclude } from "./attempt-request.js";
import { credentialedModelOf } from "./credentialed-model.js";
import { normalizeModelStreamError } from "./errors.js";
import { withGatewayTraceContext } from "./model.js";
import { modelInstructions, publicToolsFromToolSet } from "./request.js";
import {
  type AttemptModelTarget,
  captureAttachmentRenderer,
  modelAttempts,
  prepareAndMaterializeShapedAttempt,
  refreshSwitchedRequest,
  resolveAttemptAttribution,
  resolveAttemptModel,
  streamModelAttempt,
} from "./attempt-helpers.js";
import {
  extractGatewayCostUsd,
  extractTokenUsageDelta,
  gatewayModelId,
  readResponseModelId,
  type TokenUsageDelta,
} from "./usage.js";

export interface DirectModelRequest {
  readonly messages: readonly ModelMessage[];
  readonly instructions?: readonly InstructionBlock[];
  readonly tools?: ToolSet;
  readonly publicTools?: Readonly<Record<string, HarnessTool>>;
  readonly reasoning?: AgentReasoningDefinition;
  readonly maxOutputTokens?: number | null;
  readonly providerOptions?: Readonly<Record<string, JsonObject>>;
  readonly promptCache?: "turn" | "none";
}

export interface DirectModelResult {
  readonly finishReason: string;
  readonly messages: ModelMessage[];
  readonly text: string;
  readonly usage: TokenUsageDelta | undefined;
  readonly responseModelId?: string;
}

export async function createDirectModelCaller(
  runtime: StepRuntime,
  store: SessionStore,
  input: {
    readonly runId: string;
    readonly turnLiveModel?: LanguageModel;
    readonly turnModel: () => Promise<CredentialedModel>;
    readonly turnReference: RuntimeModelReference;
    readonly telemetryTurnId?: string;
    readonly model?: PublicAgentStaticModelDefinition;
    readonly defaultChoice?: ModelChoice;
  },
): Promise<{
  readonly model: LanguageModel;
  readonly modelId: string;
  run(prompt: DirectModelRequest): Promise<DirectModelResult>;
}> {
  const { config } = runtime;
  const session = store.session();
  const { defaultChoice, model: which, turnLiveModel, turnReference } = input;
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
        (defaultChoice?.model === undefined || defaultChoice.model === turnLiveModel)));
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
  const baseTarget: AttemptModelTarget = definedFields({
    model,
    profile,
    reference: reference ?? { id: modelIdentity(model).modelId },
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
    const estimatedInputTokens =
      estimateTokens(modelInstructions({ instructions: initialInstructions, profile }) ?? "") +
      estimateTokens(initialAiMessages) +
      (strippedTools !== undefined ? estimateTokens(strippedTools) : 0);

    const directAttempts = modelAttempts<DirectModelResult, AttemptModelTarget>(
      async (override, meta) => {
        const active = meta.resolvedTarget ?? baseTarget;
        activeRenew = active.renew;
        const { agentTag: activeAgentTag, headers: activeHeaders } = resolveAttemptAttribution(
          active,
          config.runtimeIdentity,
          turnReference.gatewayAgentTag,
          runtime.hostPorts.provider.gateway,
        );
        const attemptNumber = attemptIndex++;
        const activeSnapshot = modelSnapshotOf(
          active.reference,
          modelIdentity(active.model),
          active.profile,
        )!;
        const { model: _overrideModel, ...baseOverride } = override;
        const renderer = captureAttachmentRenderer();
        const shaped = await runRequestStage(
          config.harness,
          () => ({
            ...harnessContext(runtime.ctx, {
              finalReplyOnly: runtime.finalReplyOnly,
              history: initialAiMessages,
              instructions: initialInstructions,
              model: activeSnapshot,
              outputSchema: session.outputSchema,
              session,
              sessionId: session.sessionId,
              tools: initialTools,
              view: store.view().projection.view,
            }),
            announce: () => {},
            attachments: renderer.attachments,
            attempt: attemptNumber + 1,
            model: activeSnapshot,
            purpose: "compaction",
            step: store.position().stepIndex,
            toolDirectory: EMPTY_TOOL_DIRECTORY,
          }),
          async () => baseOverride,
        );
        let effectiveTools: ToolSet | undefined;
        let droppedWebSearch = false;
        if (strippedTools) {
          const kept: ToolSet = {};
          for (const [name, tool] of Object.entries(strippedTools)) {
            if (Object.hasOwn(shaped.tools, name)) kept[name] = tool;
            else if (name === "web_search") droppedWebSearch = true;
          }
          if (Object.keys(kept).length) effectiveTools = kept;
        }
        const disableCache = promptCache !== "turn" || shaped.promptCache?.mode === "off";
        const resolvedOpts = stripWebSearchInclude(
          resolveCallProviderOptions({
            agentTag: activeAgentTag,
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
        const prepared = await prepareAndMaterializeShapedAttempt(
          runtime,
          active,
          {
            instructions: shaped.instructions,
            messages:
              shaped.messages === initialMessages
                ? initialAiMessages
                : toAiSdkMessages(shaped.messages),
            promptCache: disableCache ? { mode: "off" } : shaped.promptCache,
            providerOptions: resolvedOpts,
          },
          renderer.get(),
        );
        if (effectiveTools !== undefined) {
          const uncached = stripToolCacheBreakpoints(effectiveTools);
          effectiveTools =
            !prepared.disablePromptCaching && prepared.profile.anthropicCache !== undefined
              ? applyLastToolCacheBreakpoint(uncached, prepared.profile.anthropicCache)
              : uncached;
        }
        const activeIsNative =
          active.profile.nativeCompaction?.isTrigger(prepared.providerOptions) === true;
        const maxOutputTokens =
          !activeIsNative && typeof shaped.maxOutputTokens === "number"
            ? shaped.maxOutputTokens
            : undefined;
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
        const stream = streamModelAttempt(
          definedFields({ reasoning }),
          definedFields({
            abortSignal: config.abortSignal,
            headers: activeHeaders,
            maxOutputTokens,
            messages: prepared.messages,
            model: withGatewayTraceContext(
              active.model,
              active.profile,
              runtime.instrumentation?.gatewayTraceContextHeaders,
              runtime.hostPorts.provider.gateway,
            ),
            onError: () => {},
            onLanguageModelCallEnd: attempt?.onLanguageModelCallEnd,
            onLanguageModelCallStart: attempt?.onLanguageModelCallStart,
            providerOptions: prepared.providerOptions,
            runtimeContext,
            system: prepared.instructions,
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
            costUsd: extractGatewayCostUsd(providerMetadata),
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
        estimatedInputTokens,
        hasEmittedOutput: false,
        model: modelSnapshotOf(baseTarget.reference, modelIdentity(model), profile)!,
        purpose: "compaction",
        request: definedFields<HarnessRequest>({
          instructions: initialInstructions,
          maxOutputTokens: initialMaxOutputTokens,
          messages: initialMessages,
          providerOptions,
          reasoning: initialReasoning,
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
          );
          return {
            model: modelSnapshotOf(active.reference, modelIdentity(active.model), active.profile)!,
            request: refreshSwitchedRequest({
              baseProviderOptions: providerOptions,
              current,
              defaultMaxOutputTokens: initialMaxOutputTokens,
              defaultReasoning:
                (active.reference !== turnReference ? active.reference.reasoning : undefined) ??
                initialReasoning,
              explicit,
              explicitProviderOptions,
            }),
            target: active,
          };
        },
      },
    );
  };

  return { model, modelId: gatewayModelId(model) ?? "unknown", run };
}
