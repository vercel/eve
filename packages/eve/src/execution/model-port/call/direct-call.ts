import { type LanguageModel, type ModelMessage, streamText, type ToolSet } from "ai";

import { AuthKey } from "#context/keys.js";
import {
  type ModelChoice,
  modelSnapshotOf,
  runCallStage,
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
import type { RuntimeModelReference } from "#runtime/agent/bootstrap.js";
import type { PublicAgentStaticModelDefinition } from "#shared/agent-definition.js";
import type { JsonObject } from "#shared/json.js";

import type { CredentialedModel } from "./credential.js";
import { credentialedModelOf } from "./credentialed-model.js";
import { normalizeModelStreamError } from "./errors.js";
import {
  COMPACTION_SUMMARY_MAX_OUTPUT_TOKENS,
  extraInstructionSuffix,
  materializeAttempt,
  modelAttempts,
  resolveAttemptModel,
  streamModelAttempt,
} from "./run.js";
import {
  buildGatewayAttributionHeaders,
  gatewayAgentTag,
  withGatewayTraceContext,
} from "./model.js";
import { resolveMaxOutputTokens } from "./recovery.js";
import {
  extractGatewayCostUsd,
  extractTokenUsageDelta,
  gatewayModelId,
  type TokenUsageDelta,
} from "./usage.js";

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
  readonly rawFinishReason: string | undefined;
  readonly text: string;
  readonly usage: TokenUsageDelta | undefined;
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
  const { model, renew } =
    which !== undefined && typeof which !== "string"
      ? { model: which as LanguageModel, renew: undefined }
      : reusesTurnModel
        ? await input.turnModel()
        : which === undefined && defaultChoice?.model !== undefined
          ? await credentialedModelOf(defaultChoice.model)
          : await credentialedModelOf(await config.resolveModel(reference!));
  const profile = resolveModelProfile(model);
  const stack = await sessionHarness(runtime.ctx);
  const headers = buildGatewayAttributionHeaders(profile, config.runtimeIdentity);
  const agentTag = gatewayAgentTag(
    reference?.gatewayAgentTag ?? turnReference.gatewayAgentTag,
    headers,
  );
  const run = async (prompt: DirectModelRequest): Promise<DirectModelResult> => {
    const { promptCache, providerOptions, tools, ...rest } = prompt;
    const isNative = profile.nativeCompaction?.isTrigger(providerOptions) === true;
    let attemptIndex = 0;
    const mergedOpts = resolveCallProviderOptions({
      agentTag,
      auth: runtime.ctx.get(AuthKey) ?? null,
      overrides: providerOptions,
      profile,
      promptCache: promptCache === "turn" ? undefined : "none",
      providerOptions: reference?.providerOptions,
      session,
    });
    const strippedTools =
      tools === undefined
        ? undefined
        : (Object.fromEntries(
            Object.entries(tools).map(([k, t]) => [k, { ...t, execute: undefined }]),
          ) as ToolSet);
    let lastMaxOutputTokens: number | undefined;
    const initialInstructions =
      rest.system === undefined
        ? []
        : typeof rest.system === "string"
          ? [rest.system]
          : Array.isArray(rest.system)
            ? rest.system.map((entry) => entry.content)
            : [rest.system.content];
    const initialMessages = fromAiSdkMessages(rest.messages);
    const directAttempts = modelAttempts(
      async (override) => {
        const active = await resolveAttemptModel(
          override.model,
          { model, profile, reference: reference ?? { id: "" } },
          config.resolveModel,
        );
        const messages = await materializeAttempt(
          override.messages === undefined || override.messages === initialMessages
            ? rest.messages
            : toAiSdkMessages(override.messages),
          active.profile,
        );
        const suffix = extraInstructionSuffix(override.instructions, initialInstructions);
        const system =
          suffix === undefined
            ? rest.system
            : suffix !== null
              ? compactionInstructions(rest.system, suffix)
              : override.instructions!.join("\n\n") || undefined;
        const maxOutputTokens = (lastMaxOutputTokens = resolveMaxOutputTokens(
          active.reference.contextWindowTokens,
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
          model: withGatewayTraceContext(
            active.model,
            active.profile,
            runtime.instrumentation?.gatewayTraceContextHeaders,
          ),
          onError: () => {},
          onLanguageModelCallEnd: attempt?.onLanguageModelCallEnd,
          ...prepareNativeCompactionRequest(active.profile, {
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
        const [text, finishReason, usage, providerMetadata, response, rawFinishReason] =
          await Promise.all([
            stream.text,
            stream.finishReason,
            stream.usage,
            stream.providerMetadata,
            stream.response,
            stream.rawFinishReason,
          ]);
        return {
          finishReason,
          messages: response.messages,
          rawFinishReason,
          text,
          usage: extractTokenUsageDelta({
            costUsd: extractGatewayCostUsd(providerMetadata),
            usage,
          }),
        };
      },
      { abortSignal: config.abortSignal, renew },
    );
    return runCallStage(
      stack,
      {
        abortSignal: config.abortSignal,
        attemptedMaxOutputTokens: () => lastMaxOutputTokens,
        compact: async () => false,
        hasEmittedOutput: false,
        model: modelSnapshotOf(
          reference ?? { id: modelIdentity(model).modelId },
          modelIdentity(model),
        )!,
        purpose: "compaction",
        request: { instructions: initialInstructions, messages: initialMessages },
        rewriteHistory: () => {},
        sessionId: session.sessionId,
        turnId: store.position().turnId,
      },
      directAttempts.run,
    );
  };
  return { model, modelId: gatewayModelId(model) ?? "unknown", run };
}
