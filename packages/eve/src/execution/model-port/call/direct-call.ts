import type { LanguageModel, ModelMessage, ToolSet } from "ai";

import { AuthKey } from "#context/keys.js";
import { harnessContext } from "#definitions/harness/context.js";
import {
  mergeProviderOptionsShallow,
  type ModelChoice,
  modelSnapshotOf,
  runCallStage,
  runRequestStage,
  sessionHarness,
} from "#definitions/harness/stack.js";
import { fromAiSdkMessages, toAiSdkMessages } from "#execution/model-port/message-codec.js";
import {
  modelIdentity,
  prepareNativeCompactionRequest,
  resolveModelProfile,
} from "#execution/model-port/model-profile.js";
import { resolveCallProviderOptions } from "#execution/model-port/provider-safety.js";
import { estimateTokens } from "#execution/model-port/token-estimate.js";
import type { SessionStore, StepRuntime } from "#execution/core/step-session.js";
import { REPLY_TOOL_NAME } from "#protocol/reply-tool.js";
import { utf8ByteLength } from "#shared/bytes.js";
import type { RuntimeModelReference } from "#shared/agent-definition.js";
import type {
  AgentReasoningDefinition,
  PublicAgentStaticModelDefinition,
} from "#shared/agent-definition.js";
import type { HarnessRequest, HarnessTool, InstructionBlock } from "#shared/harness-definition.js";
import type { JsonObject } from "#shared/json.js";

import type { CredentialedModel } from "#context/core-host.js";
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
  materializeAttempt,
  modelAttempts,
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
  readonly maxTextTokens?: number;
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
        : which === undefined && defaultChoice?.model !== undefined
          ? await credentialedModelOf(defaultChoice.model, runtime.hostPorts.modelCredentials)
          : await credentialedModelOf(
              await config.resolveModel(reference!),
              runtime.hostPorts.modelCredentials,
            );
  const profile = resolveModelProfile(model);
  const stack = await sessionHarness(runtime.ctx);
  const headers = buildGatewayAttributionHeaders(profile, config.runtimeIdentity);
  const agentTag = gatewayAgentTag(
    reference?.gatewayAgentTag ?? turnReference.gatewayAgentTag,
    headers,
  );
  const baseReference = reference ?? { id: modelIdentity(model).modelId };

  const run = async (prompt: DirectModelRequest): Promise<DirectModelResult> => {
    const {
      instructions: initialInstructions = [],
      maxOutputTokens: initialMaxOutputTokens,
      maxTextTokens,
      messages: initialAiMessages,
      promptCache,
      providerOptions,
      publicTools,
      reasoning: promptReasoning,
      tools,
    } = prompt;
    const defaultReasoning = reference?.reasoning;
    const initialReasoning = promptReasoning ?? defaultReasoning;
    const isNative = profile.nativeCompaction?.isTrigger(providerOptions) === true;
    let attemptIndex = 0;
    let activeRenew: CredentialedModel["renew"] = renew;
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

    const baseTarget: AttemptModelTarget = {
      model,
      profile,
      reference: baseReference,
      ...(renew !== undefined && { renew }),
      ...(scoped !== undefined && { scoped }),
    };

    const directAttempts = modelAttempts<DirectModelResult, AttemptModelTarget>(
      async (override, meta) => {
        const active = meta.resolvedTarget ?? baseTarget;
        activeRenew = active.renew;
        const switched = active.model !== model;
        const activeHeaders = switched
          ? buildGatewayAttributionHeaders(active.profile, config.runtimeIdentity)
          : headers;
        const activeAgentTag = switched
          ? gatewayAgentTag(
              active.reference.gatewayAgentTag ?? turnReference.gatewayAgentTag,
              activeHeaders,
            )
          : agentTag;

        const attemptNumber = attemptIndex++;
        const activeSnapshot = modelSnapshotOf(active.reference, modelIdentity(active.model))!;
        const shaped = await runRequestStage(
          stack,
          () => ({
            ...harnessContext(runtime.ctx, {
              history: initialAiMessages,
              instructions: initialInstructions,
              model: activeSnapshot,
              sessionId: session.sessionId,
              tools: initialTools,
              view: store.view().projection.view,
            }),
            attempt: attemptNumber + 1,
            model: activeSnapshot,
            purpose: "compaction",
            step: store.position().stepIndex,
          }),
          async () => ({
            instructions: override.instructions,
            messages: override.messages,
            tools: override.tools,
            ...(override.reasoning !== undefined && { reasoning: override.reasoning }),
            ...(override.maxOutputTokens !== undefined && {
              maxOutputTokens: override.maxOutputTokens,
            }),
            ...(override.providerOptions !== undefined && {
              providerOptions: override.providerOptions,
            }),
          }),
        );

        const system = modelInstructions({
          instructions: shaped.instructions,
          profile: active.profile,
        });
        const encodedMessages =
          shaped.messages === initialMessages
            ? initialAiMessages
            : toAiSdkMessages(shaped.messages);
        let effectiveTools: ToolSet | undefined;
        let removedTools: Set<string> | undefined;
        if (strippedTools !== undefined) {
          const kept: ToolSet = {};
          const removed = new Set<string>();
          for (const [name, tool] of Object.entries(strippedTools)) {
            if (name === REPLY_TOOL_NAME || Object.hasOwn(shaped.tools, name)) {
              kept[name] = tool;
            } else {
              removed.add(name);
            }
          }
          effectiveTools = Object.keys(kept).length > 0 ? kept : undefined;
          if (removed.size > 0) removedTools = removed;
        }
        const resolvedProviderOptions = resolveCallProviderOptions({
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
        const cleanedProviderOptions =
          removedTools !== undefined
            ? stripDisabledProviderToolOptions(resolvedProviderOptions, removedTools)
            : resolvedProviderOptions;
        const nativePrepared = prepareNativeCompactionRequest(active.profile, {
          messages: encodedMessages,
          providerOptions: cleanedProviderOptions as Record<string, JsonObject> | undefined,
        });
        const messages = await materializeAttempt(
          nativePrepared.messages,
          active.profile,
          runtime.ctx,
          runtime.hostPorts.attachments,
        );
        const activeIsNative =
          active.profile.nativeCompaction?.isTrigger(nativePrepared.providerOptions) === true;
        const maxOutputTokens =
          !activeIsNative && typeof shaped.maxOutputTokens === "number"
            ? shaped.maxOutputTokens
            : undefined;
        const reasoning = shaped.reasoning;
        const runtimeContext = {
          "eve.compaction.request": isNative || activeIsNative ? "native" : "summary",
        };
        const attempt = runtime.instrumentation?.prepareAttempt({
          attempt: attemptNumber,
          runId: input.runId,
          runtimeContext,
          turnId: input.telemetryTurnId,
        });
        const textLimit = activeIsNative ? undefined : maxTextTokens;
        const overBudget = new AbortController();
        const stream = streamModelAttempt(
          { ...(reasoning !== undefined && { reasoning }) },
          {
            abortSignal:
              textLimit === undefined
                ? config.abortSignal
                : config.abortSignal === undefined
                  ? overBudget.signal
                  : AbortSignal.any([config.abortSignal, overBudget.signal]),
            headers: activeHeaders,
            ...(maxOutputTokens !== undefined && { maxOutputTokens }),
            messages,
            model: withGatewayTraceContext(
              active.model,
              active.profile,
              runtime.instrumentation?.gatewayTraceContextHeaders,
            ),
            onError: () => {},
            onLanguageModelCallStart: attempt?.onLanguageModelCallStart,
            onLanguageModelCallEnd: attempt?.onLanguageModelCallEnd,
            ...(nativePrepared.providerOptions !== undefined && {
              providerOptions: nativePrepared.providerOptions,
            }),
            runtimeContext,
            ...(system !== undefined && { system }),
            telemetry: attempt?.telemetry,
            ...(effectiveTools !== undefined && { tools: effectiveTools }),
          },
        );
        let streamed = "";
        let textBytes = 0;
        for await (const part of stream.fullStream) {
          if (part.type === "error") throw normalizeModelStreamError(part.error);
          if (part.type !== "text-delta" || textLimit === undefined) continue;
          streamed += part.text;
          textBytes += utf8ByteLength(part.text);
          const textTokens = Math.ceil(textBytes / 4);
          if (textTokens > textLimit) {
            overBudget.abort();
            return {
              finishReason: "text-limit",
              messages: [{ content: [{ text: streamed, type: "text" }], role: "assistant" }],
              ...(gatewayModelId(active.model) !== undefined && {
                responseModelId: gatewayModelId(active.model),
              }),
              text: streamed,
              usage: { inputTokens: estimatedInputTokens, outputTokens: textTokens },
            };
          }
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
      stack,
      {
        abortSignal: config.abortSignal,
        estimatedInputTokens,
        hasEmittedOutput: false,
        ...(maxTextTokens !== undefined && { maxTextTokens }),
        model: modelSnapshotOf(baseReference, modelIdentity(model))!,
        purpose: "compaction",
        request: {
          instructions: initialInstructions,
          ...(initialMaxOutputTokens !== undefined && {
            maxOutputTokens: initialMaxOutputTokens,
          }),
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
        resolveModelSwitch: async ({
          current,
          explicit,
          explicitProviderOptions,
          model: nextModel,
        }) => {
          const active = await resolveAttemptModel(
            nextModel,
            baseTarget,
            config.resolveModel,
            runtime.hostPorts.modelCredentials,
          );
          const activeSnapshot = modelSnapshotOf(active.reference, modelIdentity(active.model))!;
          const destProviderOptions = mergeProviderOptionsShallow(
            providerOptions,
            explicitProviderOptions,
          );
          const destReasoning = active.reference.reasoning ?? initialReasoning;
          const refreshed: HarnessRequest = {
            instructions: current.instructions,
            messages: current.messages,
            tools: current.tools,
            ...(explicit.has("reasoning")
              ? current.reasoning !== undefined && { reasoning: current.reasoning }
              : destReasoning !== undefined && { reasoning: destReasoning }),
            ...(explicit.has("maxOutputTokens")
              ? current.maxOutputTokens !== undefined && {
                  maxOutputTokens: current.maxOutputTokens,
                }
              : initialMaxOutputTokens !== undefined && {
                  maxOutputTokens: initialMaxOutputTokens,
                }),
            ...(destProviderOptions !== undefined && { providerOptions: destProviderOptions }),
          };
          return {
            model: activeSnapshot,
            request: refreshed,
            target: active,
          };
        },
      },
    );
  };

  return { model, modelId: gatewayModelId(model) ?? "unknown", run };
}
