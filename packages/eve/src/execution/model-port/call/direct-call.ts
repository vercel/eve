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
import { modelIdentity, resolveBaseModelProfile } from "#execution/model-port/prompt-cache.js";
import { resolveCallProviderOptions } from "#execution/model-port/provider-safety.js";
import { estimateTokens } from "#execution/model-port/token-estimate.js";
import { REPLY_TOOL_NAME } from "#protocol/reply-tool.js";
import type {
  AgentReasoningDefinition,
  PublicAgentStaticModelDefinition,
  RuntimeModelReference,
} from "#shared/agent-definition.js";
import type { HarnessTool, InstructionBlock } from "#shared/harness-definition.js";
import type { JsonObject } from "#shared/json.js";

import { credentialedModelOf } from "./credentialed-model.js";
import { normalizeModelStreamError } from "./errors.js";
import {
  buildGatewayAttributionHeaders,
  gatewayAgentTag,
  withGatewayTraceContext,
} from "./model.js";
import {
  modelInstructions,
  publicToolsFromToolSet,
  stripDisabledProviderToolOptions,
} from "./request.js";
import {
  type AttemptModelTarget,
  modelAttempts,
  prepareAndMaterializeShapedAttempt,
  refreshSwitchedRequest,
  resolveAttemptAttribution,
  resolveAttemptModel,
  streamModelAttempt,
} from "./run.js";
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
            runtime.hostPorts.modelCredentials,
          );
  const nativeCompaction = runtime.hostPorts.nativeCompaction;
  const profile = resolveBaseModelProfile(
    model,
    undefined,
    nativeCompaction?.nativeFor(modelIdentity(model)),
  );
  const headers = buildGatewayAttributionHeaders(profile, config.runtimeIdentity);
  const agentTag = gatewayAgentTag(
    reference?.gatewayAgentTag ?? turnReference.gatewayAgentTag,
    headers,
  );
  const baseTarget: AttemptModelTarget = {
    model,
    profile,
    reference: reference ?? { id: modelIdentity(model).modelId },
    ...(renew !== undefined && { renew }),
    ...(scoped !== undefined && { scoped }),
  };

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
          baseTarget,
          headers,
          agentTag,
          config.runtimeIdentity,
          turnReference.gatewayAgentTag,
        );
        const attemptNumber = attemptIndex++;
        const activeSnapshot = modelSnapshotOf(
          active.reference,
          modelIdentity(active.model),
          active.profile,
        )!;
        const { model: _overrideModel, ...baseOverride } = override;
        const shaped = await runRequestStage(
          config.harness,
          () => ({
            ...harnessContext(runtime.ctx, {
              history: initialAiMessages,
              instructions: initialInstructions,
              model: activeSnapshot,
              sessionId: session.sessionId,
              tools: initialTools,
              view: store.view().projection.view,
            }),
            announce: () => {},
            attempt: attemptNumber + 1,
            model: activeSnapshot,
            purpose: "compaction",
            step: store.position().stepIndex,
          }),
          async () => baseOverride,
        );
        let effectiveTools: ToolSet | undefined;
        let removedTools: Set<string> | undefined;
        if (strippedTools !== undefined) {
          const kept: ToolSet = {};
          const removed = new Set<string>();
          for (const [name, tool] of Object.entries(strippedTools)) {
            if (name === REPLY_TOOL_NAME || Object.hasOwn(shaped.tools, name)) kept[name] = tool;
            else removed.add(name);
          }
          if (Object.keys(kept).length > 0) effectiveTools = kept;
          if (removed.size > 0) removedTools = removed;
        }
        const resolvedOpts = resolveCallProviderOptions({
          agentTag: activeAgentTag,
          auth: runtime.ctx.get(AuthKey) ?? null,
          ctx: runtime.ctx,
          overrides: shaped.providerOptions,
          profile: active.profile,
          promptCache: promptCache === "turn" ? undefined : "none",
          providerOptions: active.reference.providerOptions,
          session,
          suppressGatewayTranscripts: runtime.instrumentation?.suppressGatewayTranscripts,
        }) as Record<string, JsonObject> | undefined;
        const prepared = await prepareAndMaterializeShapedAttempt(runtime, active, {
          instructions: shaped.instructions,
          messages:
            shaped.messages === initialMessages
              ? initialAiMessages
              : toAiSdkMessages(shaped.messages),
          providerOptions:
            removedTools !== undefined
              ? stripDisabledProviderToolOptions(resolvedOpts, removedTools)
              : resolvedOpts,
        });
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
          { ...(reasoning !== undefined && { reasoning }) },
          {
            abortSignal: config.abortSignal,
            headers: activeHeaders,
            ...(maxOutputTokens !== undefined && { maxOutputTokens }),
            messages: prepared.messages,
            model: withGatewayTraceContext(
              active.model,
              active.profile,
              runtime.instrumentation?.gatewayTraceContextHeaders,
            ),
            onError: () => {},
            onLanguageModelCallStart: attempt?.onLanguageModelCallStart,
            onLanguageModelCallEnd: attempt?.onLanguageModelCallEnd,
            ...(prepared.providerOptions !== undefined && {
              providerOptions: prepared.providerOptions,
            }),
            runtimeContext,
            ...(prepared.instructions !== undefined && { system: prepared.instructions }),
            telemetry: attempt?.telemetry,
            ...(effectiveTools !== undefined && { tools: effectiveTools }),
          },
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
      { abortSignal: config.abortSignal, renew: () => activeRenew },
    );

    return runCallStage<DirectModelResult, AttemptModelTarget>(
      config.harness,
      {
        abortSignal: config.abortSignal,
        estimatedInputTokens,
        hasEmittedOutput: false,
        model: modelSnapshotOf(baseTarget.reference, modelIdentity(model), profile)!,
        purpose: "compaction",
        request: {
          instructions: initialInstructions,
          ...(initialMaxOutputTokens !== undefined && { maxOutputTokens: initialMaxOutputTokens }),
          messages: initialMessages,
          ...(providerOptions !== undefined && { providerOptions }),
          ...(initialReasoning !== undefined && { reasoning: initialReasoning }),
          tools: initialTools,
        },
        sessionId: session.sessionId,
        turnId: store.position().turnId,
      },
      directAttempts.run,
      {
        resolveModelSwitch: async ({ current, explicit, explicitProviderOptions, model: next }) => {
          const active = await resolveAttemptModel(
            next,
            baseTarget,
            config.resolveModel,
            runtime.hostPorts.modelCredentials,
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
