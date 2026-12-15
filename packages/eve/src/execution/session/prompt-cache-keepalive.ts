import type { ModelMessage, ToolSet } from "ai";

import { AgentSessionRuntimeOverridesKey, AuthKey, HistoryStateKey } from "#context/keys.js";
import { createLogger } from "#context/logging.js";
import { harnessContext, partsOf, toPublicTools } from "#definitions/harness/context.js";
import {
  hasStage,
  modelSnapshotOf,
  runRequestStage,
  sessionHarness,
  stepCatalog,
  stepDraft,
  stepMessages,
} from "#definitions/harness/stack.js";
import { agentSettings } from "#execution/core/effective-agent-config.js";
import { stepSourceOf, type SessionStore, type StepRuntime } from "#execution/core/step-session.js";
import { effectiveSessionUsage } from "#execution/hitl/intake.js";
import { keepValidSkillReloadNotice, narrowRequestTools } from "#execution/model-port/call/call.js";
import { credentialedModelOf } from "#execution/model-port/call/credentialed-model.js";
import {
  isNoOutputGeneratedError,
  normalizeModelStreamError,
} from "#execution/model-port/call/errors.js";
import {
  buildGatewayAttributionHeaders,
  gatewayAgentTag,
  resolveEffectiveRuntimeModel,
  withGatewayTraceContext,
} from "#execution/model-port/call/model.js";
import {
  cacheAwareWaitTtl,
  modelInstructions,
  prepareStepRequest,
  stepProviderOptions,
  stripDisabledProviderToolOptions,
} from "#execution/model-port/call/request.js";
import { materializeAttempt, streamModelAttempt } from "#execution/model-port/call/run.js";
import { prepareModelTools } from "#execution/model-port/call/tools.js";
import { extractGatewayCostUsd, runUsageOf } from "#execution/model-port/call/usage.js";
import { fromAiSdkMessages, toAiSdkMessages } from "#execution/model-port/message-codec.js";
import {
  modelIdentity,
  prepareNativeCompactionRequest,
  resolveModelProfile,
} from "#execution/model-port/model-profile.js";
import { applyLastToolCacheBreakpoint } from "#execution/model-port/prompt-cache.js";
import { projectPrompt } from "#execution/step/prompt.js";
import { checkSessionUsageLimit, DEFAULT_SESSION_USAGE_LIMIT } from "#harness/hitl/index.js";
import { validateHarnessModelMessages } from "#harness/messages.js";
import { recordUsage as recordUsageFact } from "#harness/session-machine/runs.js";
import { getTurnClientContextState } from "#harness/turn-client-context.js";
import type { StepResult } from "#harness/types.js";
import { MAX_PROMPT_CACHE_KEEPALIVE_REFRESHES, promptCacheState } from "#kernel/session-state.js";
import { CALL_TOOL_NAME, SKILL_TOOL_NAME } from "#protocol/catalog-tools.js";
import type { HarnessTool } from "#shared/harness-definition.js";
import type { JsonObject } from "#shared/json.js";
import { toModelSchema } from "#tools/schema.js";

const log = createLogger("harness.prompt-cache");

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function clearPromptCache(store: SessionStore): StepResult {
  const session = store.session();
  const next = { ...session, state: promptCacheState.write(session.state, undefined) };
  store.setSession(next);
  return { outcome: { kind: "idle" }, session: next };
}

export async function refreshPromptCache(
  runtime: StepRuntime,
  store: SessionStore,
): Promise<StepResult> {
  const session = store.session();
  const cached = promptCacheState.read(session.state);
  if (cached === undefined) return { outcome: { kind: "idle" }, session };
  if (
    cached.refreshes >= MAX_PROMPT_CACHE_KEEPALIVE_REFRESHES ||
    cached.prefixMessageCount <= 0 ||
    session.history.length < cached.prefixMessageCount
  ) {
    return clearPromptCache(store);
  }
  const signals = [runtime.config.abortSignal, runtime.config.steeringSignal].filter(
    (s): s is AbortSignal => s !== undefined,
  );
  const abortSignal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
  if (isAborted(abortSignal)) return { outcome: { kind: "idle" }, session };

  try {
    const budget = checkSessionUsageLimit({
      canAsk: false,
      limit: runtime.config.sessionUsageLimit ?? DEFAULT_SESSION_USAGE_LIMIT,
      session,
      turnSequence: store.position().sequence,
      usage: await effectiveSessionUsage(runtime, store),
      window: store.view().projection.usageWindow,
    });
    if (budget.kind !== "within") return clearPromptCache(store);

    const prefixHistory = session.history.slice(0, cached.prefixMessageCount);
    const step = stepSourceOf(runtime, store);
    const resolved = await resolveEffectiveRuntimeModel(step, {
      abortSignal,
      conversation: validateHarnessModelMessages(prefixHistory),
    });
    const loaded = await credentialedModelOf(resolved.model, runtime.hostPorts.modelCredentials);
    const { reference } = resolved.choice;
    const profile = resolveModelProfile(loaded.model, reference.promptCache);
    if (
      reference.id !== cached.modelId ||
      profile.provider !== cached.provider ||
      reference.promptCache?.experimentalCacheAwareWaits !== true
    ) {
      return clearPromptCache(store);
    }

    const turnId = store.position().turnId;
    const clientContext =
      turnId === undefined ? undefined : getTurnClientContextState(session.state, turnId);
    const stack = await sessionHarness(runtime.ctx);
    const shapeRequest = hasStage(stack, "request");
    const modelSnapshot = modelSnapshotOf(reference, modelIdentity(loaded.model))!;
    const catalog = await stepCatalog(step);
    const call = {
      currentInput: new Set<never>(),
      historyState: runtime.ctx.get(HistoryStateKey) ?? {},
      record: prefixHistory,
      skillCatalog: catalog.advertised.has(SKILL_TOOL_NAME) ? catalog.skills : undefined,
    };
    const draft = await stepDraft(step, call, modelSnapshot);
    const draftTools = toPublicTools(await draft.tools());
    const initialInstructions = partsOf(await draft.system());
    const messages = await stepMessages(draft, {
      call,
      project: (record) =>
        projectPrompt({ clientContext, messages: [...record] }).filter((m) =>
          keepValidSkillReloadNotice(catalog, m),
        ),
    });
    const preparedTools = await prepareModelTools({
      applyCacheBreakpoint: !shapeRequest,
      catalog,
      outputSchema: session.outputSchema,
      profile,
    });
    const native = prepareNativeCompactionRequest(profile, {
      messages: messages.view,
      providerOptions: reference.providerOptions,
    });
    const baseReasoning =
      runtime.ctx.get(AgentSessionRuntimeOverridesKey)?.reasoning ??
      reference.reasoning ??
      agentSettings(runtime).reasoning;
    let instructions = modelInstructions({ instructions: initialInstructions, profile });
    let effectiveTools = preparedTools;
    let effectiveProviderOptions = native.providerOptions as Record<string, JsonObject> | undefined;
    let effectiveReasoning = baseReasoning;
    let callMessages: ModelMessage[];

    if (shapeRequest) {
      const bottomTools: Record<string, HarnessTool> = {};
      for (const [name, tool] of Object.entries(draftTools)) {
        const preparedTool = preparedTools[name];
        if (preparedTool !== undefined) {
          bottomTools[name] =
            typeof preparedTool.description === "string" &&
            preparedTool.description !== tool.description
              ? { ...tool, description: preparedTool.description }
              : tool;
        }
      }
      const shaped = await runRequestStage(
        stack,
        () => ({
          ...harnessContext(runtime.ctx, {
            history: prefixHistory,
            instructions: initialInstructions,
            model: modelSnapshot,
            tools: draftTools,
            view: store.view().projection.view,
          }),
          attempt: 1,
          model: modelSnapshot,
          purpose: "turn",
          step: store.position().stepIndex,
        }),
        async () => ({
          instructions: initialInstructions,
          messages: fromAiSdkMessages(messages.view),
          tools: bottomTools,
          ...(baseReasoning !== undefined && { reasoning: baseReasoning }),
          ...(effectiveProviderOptions !== undefined && {
            providerOptions: effectiveProviderOptions,
          }),
        }),
      );
      instructions = modelInstructions({ instructions: shaped.instructions, profile });
      const nativeShaped = prepareNativeCompactionRequest(profile, {
        messages: toAiSdkMessages(shaped.messages),
        providerOptions: shaped.providerOptions,
      });
      callMessages = await materializeAttempt(
        nativeShaped.messages,
        profile,
        runtime.ctx,
        runtime.hostPorts.attachments,
      );
      effectiveTools = narrowRequestTools(preparedTools, shaped.tools);
      effectiveProviderOptions = nativeShaped.providerOptions as
        | Record<string, JsonObject>
        | undefined;
      effectiveReasoning = shaped.reasoning ?? baseReasoning;
    } else {
      callMessages = await materializeAttempt(
        native.messages,
        profile,
        runtime.ctx,
        runtime.hostPorts.attachments,
      );
    }

    const removed = new Set(
      [...catalog.advertised.keys()].filter((name) => !Object.hasOwn(effectiveTools, name)),
    );
    if (removed.size > 0) {
      const narrowedCatalog = catalog.narrow(removed);
      const narrowedCall = narrowedCatalog.advertised.get(CALL_TOOL_NAME);
      if (narrowedCall !== undefined && effectiveTools[CALL_TOOL_NAME] !== undefined) {
        effectiveTools = {
          ...effectiveTools,
          [CALL_TOOL_NAME]: {
            ...effectiveTools[CALL_TOOL_NAME],
            inputSchema: toModelSchema(narrowedCall.inputSchema, "input"),
          },
        };
      }
      effectiveProviderOptions = stripDisabledProviderToolOptions(
        effectiveProviderOptions,
        removed,
      );
    }
    if (shapeRequest && profile.anthropicCache) {
      effectiveTools = applyLastToolCacheBreakpoint(effectiveTools, profile.anthropicCache);
    }

    const effectiveTtl = cacheAwareWaitTtl(
      { profile, reference },
      stepProviderOptions(profile, effectiveProviderOptions),
    );
    if (
      effectiveTtl === undefined ||
      effectiveTtl !== cached.ttl ||
      effectiveReasoning !== cached.reasoning
    ) {
      return clearPromptCache(store);
    }

    const headers = buildGatewayAttributionHeaders(profile, runtime.config.runtimeIdentity);
    const auth = runtime.ctx.get(AuthKey) ?? null;
    const startedAtMs = runtime.config.now?.() ?? Date.now();
    const tools = Object.fromEntries(
      Object.entries(effectiveTools).map(([k, t]) => [k, { ...t, execute: undefined }]),
    ) as ToolSet;
    const stream = streamModelAttempt(
      { reasoning: effectiveReasoning },
      {
        abortSignal,
        headers,
        instructions,
        maxOutputTokens: 1,
        messages: callMessages,
        model: withGatewayTraceContext(
          loaded.model,
          profile,
          runtime.instrumentation?.gatewayTraceContextHeaders,
        ),
        onError: () => {},
        prepareStep: async ({ messages: stepMsgs }) =>
          prepareStepRequest({
            agentTag: gatewayAgentTag(reference.gatewayAgentTag, headers),
            auth,
            ctx: runtime.ctx,
            messages: stepMsgs,
            profile,
            providerOptions: effectiveProviderOptions,
            session,
          }),
        reasoning: effectiveReasoning,
        runtimeContext: { "eve.prompt_cache.keepalive": true },
        tools,
      },
    );

    for await (const part of stream.fullStream) {
      if (part.type === "error") throw normalizeModelStreamError(part.error);
    }
    const safe = <T>(p: PromiseLike<T>) =>
      Promise.resolve(p).catch((error: unknown) => {
        if (isNoOutputGeneratedError(error)) return undefined;
        throw error;
      });
    const [rawUsage, providerMetadata] = await Promise.all([
      safe(stream.usage),
      safe(stream.providerMetadata),
    ]);
    const usage = runUsageOf({
      costUsd: extractGatewayCostUsd(providerMetadata),
      usage: rawUsage,
    });
    if (usage !== undefined && store.position().turnId !== undefined) {
      await store.apply(recordUsageFact({ kind: "auxiliary", usage }));
    }

    const updated = {
      ...store.session(),
      state: promptCacheState.write(store.session().state, {
        ...cached,
        cachedAtMs: startedAtMs,
        refreshes: cached.refreshes + 1,
      }),
    };
    store.setSession(updated);
    return { outcome: { kind: "idle" }, session: updated };
  } catch (error) {
    if (isAborted(abortSignal)) return { outcome: { kind: "idle" }, session: store.session() };
    log.warn("prompt cache keepalive failed", { error, sessionId: session.sessionId });
    return clearPromptCache(store);
  }
}
