import { type LanguageModel, type ModelMessage, streamText, type ToolSet } from "ai";

import { hasNativeAsyncContext, withoutActiveContextScope } from "#context/container.js";
import { readConversationId } from "#context/conversation-identity.js";
import { AuthKey, ConversationIdKey } from "#context/keys.js";
import { runCallStage, sessionHarness } from "#definitions/harness/stack.js";
import {
  prepareNativeCompactionRequest,
  resolveModelProfile,
} from "#execution/model-port/model-profile.js";
import { resolveCallProviderOptions } from "#execution/model-port/provider-safety.js";
import { suspendAcrossStreamReads } from "#execution/model-port/stream/interruptible-stream.js";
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
  materializeAttempt,
  modelAttempts,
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
  const agentTag = gatewayAgentTag(
    reference?.gatewayAgentTag ?? turnReference.gatewayAgentTag,
    headers,
  );
  const tracedModel = withGatewayTraceContext(
    model,
    profile,
    runtime.instrumentation?.gatewayTraceContextHeaders,
  );
  const run = async (prompt: DirectModelRequest): Promise<DirectModelResult> => {
    const { promptCache, providerOptions, tools, ...rest } = prompt;
    const isNative = profile.nativeCompaction?.isTrigger(providerOptions) === true;
    let attemptIndex = 0;
    const mergedOpts = resolveCallProviderOptions({
      agentTag,
      auth: runtime.ctx.get(AuthKey) ?? null,
      conversationId:
        readConversationId(runtime.ctx.get(ConversationIdKey)) ??
        session.rootSessionId ??
        session.sessionId,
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
            runtime.ctx,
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
          for await (const part of suspendAcrossStreamReads(stream.fullStream)) {
            if (part.type === "error") throw normalizeModelStreamError(part.error);
          }
          const resolveFinal = () =>
            Promise.all([
              stream.text,
              stream.finishReason,
              stream.usage,
              stream.providerMetadata,
              stream.response,
            ]);
          const [text, finishReason, usage, providerMetadata, response] = hasNativeAsyncContext
            ? await resolveFinal()
            : await withoutActiveContextScope(resolveFinal);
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
