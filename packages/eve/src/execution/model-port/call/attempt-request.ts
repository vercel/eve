import type { ModelMessage, ToolSet } from "ai";

import { harnessContext } from "#definitions/harness/context.js";
import {
  runRequestStage,
  type CallAttemptRequest,
  type HarnessStack,
  type ToolTable,
} from "#definitions/harness/stack.js";
import { announce } from "#definitions/messages.js";
import type { SessionStore, StepRuntime } from "#execution/core/step-session.js";
import { toAiSdkMessages } from "#execution/model-port/message-codec.js";
import { applyLastToolCacheBreakpoint } from "#execution/model-port/prompt-cache.js";
import { estimateRequestEnvelope } from "#execution/model-port/request-envelope.js";
import type { Announcement } from "#harness/announcements.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import type { EveModelMessage } from "#shared/eve-message.js";
import type {
  HarnessAnnouncementInput,
  HarnessModelSnapshot,
  HarnessRequest,
  HarnessTool,
  InstructionBlock,
} from "#shared/harness-definition.js";
import type { JsonObject } from "#shared/json.js";
import type { StepCatalog } from "#shared/step-catalog.js";
import { toModelSchema } from "#tools/schema.js";

import {
  materializeAttempt,
  prepareAndMaterializeShapedAttempt,
  prepareNativeRequest,
  type AttemptModelTarget,
} from "./attempt-helpers.js";
import { narrowRequestTools } from "./call.js";
import type { modelInstructions, RequestMessages } from "./request.js";

function messageTextOf(content: ModelMessage["content"]): string | undefined {
  return typeof content === "string"
    ? content
    : Array.isArray(content) && content.length === 1 && content[0]?.type === "text"
      ? content[0].text
      : undefined;
}

export function stripWebSearchInclude(
  providerOptions: Record<string, JsonObject> | undefined,
  strip: boolean,
): Record<string, JsonObject> | undefined {
  const openai = strip ? providerOptions?.openai : undefined;
  if (openai === undefined || !Array.isArray(openai.include)) return providerOptions;
  const include = openai.include.filter((item) => item !== "web_search_call.action.sources");
  if (include.length === openai.include.length) return providerOptions;
  const nextOpenai: Record<string, JsonObject[string]> = { ...openai };
  if (include.length === 0) delete nextOpenai.include;
  else nextOpenai.include = include;
  return { ...providerOptions, openai: nextOpenai };
}

export interface PreparedAttemptInputs {
  readonly envelopeTokens: number;
  readonly instructions: ReturnType<typeof modelInstructions>;
  readonly messages: ModelMessage[];
  readonly providerOptions: Record<string, JsonObject> | undefined;
  readonly tools: ToolSet;
}

export async function shapeAttemptRequest(
  runtime: StepRuntime,
  store: SessionStore,
  stack: HarnessStack,
  shapeRequest: boolean,
  attempt: number,
  active: AttemptModelTarget,
  initialCatalog: StepCatalog,
  activeDraftTools: Readonly<Record<string, HarnessTool>>,
  activeToolTable: ToolTable | undefined,
  activeInitialInstructions: readonly InstructionBlock[],
  activeSnapshot: HarnessModelSnapshot,
  override: CallAttemptRequest,
  prepared: PreparedAttemptInputs,
  request: RequestMessages,
  initialMessages: readonly EveModelMessage[] | undefined,
  projectedMessages: readonly ModelMessage[],
  turnMessages: readonly HarnessModelMessage[],
) {
  const nativeCompaction = runtime.hostPorts.nativeCompaction;
  let attemptCatalog = initialCatalog;
  let instructions = prepared.instructions;
  let callMessages: ModelMessage[] | undefined;
  let effectiveTools = prepared.tools;
  let excludedTools: ReadonlySet<string> | undefined;
  let effectiveProviderOptions = prepared.providerOptions;
  let effectiveReasoning = override.reasoning;
  let effectiveMaxOutputTokens = override.maxOutputTokens;
  let pendingRequest: RequestMessages | undefined;
  let requestShaped = false;
  let shapedRequest: HarnessRequest | undefined;
  const pendingAnnouncements: HarnessAnnouncementInput[] = [];

  if (shapeRequest) {
    const bottomTools: Record<string, HarnessTool> = {};
    for (const [name, tool] of Object.entries(override.tools)) {
      const preparedTool = prepared.tools[name];
      if (preparedTool !== undefined) {
        bottomTools[name] =
          typeof preparedTool.description === "string" &&
          preparedTool.description !== tool.description
            ? { ...tool, description: preparedTool.description }
            : tool;
      }
    }
    const baseRequest: HarnessRequest = {
      instructions: override.instructions,
      messages: override.messages,
      tools: bottomTools,
      ...(override.reasoning !== undefined && { reasoning: override.reasoning }),
      ...(override.maxOutputTokens !== undefined && {
        maxOutputTokens: override.maxOutputTokens,
      }),
      ...(effectiveProviderOptions !== undefined && {
        providerOptions: effectiveProviderOptions,
      }),
    };
    const shaped = await runRequestStage(
      stack,
      () => ({
        ...harnessContext(runtime.ctx, {
          history: request.history,
          instructions: activeInitialInstructions,
          model: activeSnapshot,
          tools: activeDraftTools,
          view: store.view().projection.view,
        }),
        announce: (announcement) => {
          pendingAnnouncements.push(announcement);
        },
        attempt: attempt + 1,
        model: activeSnapshot,
        purpose: "turn",
        step: store.position().stepIndex,
      }),
      async () => baseRequest,
      { ...(activeToolTable !== undefined && { toolTable: activeToolTable }) },
    );
    shapedRequest = shaped;
    if (shaped !== baseRequest) {
      requestShaped = true;
      const preparedShaped = await prepareAndMaterializeShapedAttempt(runtime, active, {
        instructions: shaped.instructions,
        messages:
          shaped.messages === initialMessages
            ? request.nonSystemMessages
            : toAiSdkMessages(shaped.messages),
        providerOptions: shaped.providerOptions,
      });
      instructions = preparedShaped.instructions;
      callMessages = preparedShaped.messages;
      effectiveTools = narrowRequestTools(prepared.tools, shaped.tools);
      effectiveProviderOptions = preparedShaped.providerOptions;
      effectiveReasoning = shaped.reasoning;
      effectiveMaxOutputTokens = shaped.maxOutputTokens;
    }
  }
  callMessages ??= await materializeAttempt(
    prepared.messages,
    active.profile,
    runtime.ctx,
    runtime.hostPorts.attachments,
  );

  const removed = new Set(
    [...attemptCatalog.advertised.keys()].filter((name) => !Object.hasOwn(effectiveTools, name)),
  );
  if (removed.size > 0) {
    excludedTools = removed;
    effectiveProviderOptions = stripWebSearchInclude(
      effectiveProviderOptions,
      removed.has("web_search"),
    );
    const previousCatalog = attemptCatalog;
    attemptCatalog = attemptCatalog.narrow(removed);
    let updatedTools: ToolSet | undefined;
    for (const [name, entry] of attemptCatalog.advertised) {
      const existing = effectiveTools[name];
      if (existing === undefined) continue;
      if (entry.inputSchema === previousCatalog.advertised.get(name)?.inputSchema) continue;
      updatedTools ??= { ...effectiveTools };
      updatedTools[name] = {
        ...existing,
        inputSchema: toModelSchema(entry.inputSchema, "input"),
      };
    }
    if (updatedTools !== undefined) effectiveTools = updatedTools;
  }

  if (pendingAnnouncements.length > 0 && shapedRequest !== undefined) {
    const finalRequest: HarnessRequest =
      effectiveProviderOptions === shapedRequest.providerOptions
        ? shapedRequest
        : effectiveProviderOptions === undefined
          ? (({ providerOptions: _dropped, ...rest }) => rest)(shapedRequest)
          : { ...shapedRequest, providerOptions: effectiveProviderOptions };
    const attemptAnnouncements: Record<string, Announcement> = {};
    for (const entry of pendingAnnouncements) {
      const resolvedAnnouncement = typeof entry === "function" ? entry(finalRequest) : entry;
      if (resolvedAnnouncement === undefined) continue;
      const { key, metadata, ...rest } = resolvedAnnouncement;
      attemptAnnouncements[key] = {
        ...rest,
        ...(metadata !== undefined && { metadata: { ...metadata } }),
      };
    }
    if (Object.keys(attemptAnnouncements).length > 0) {
      const next = announce(
        { historyState: request.historyState, record: request.history },
        new Set(turnMessages),
        attemptAnnouncements,
      );
      if (next.record !== request.history || next.historyState !== request.historyState) {
        const existing = new Set(request.history);
        const added = next.record.filter((m) => !existing.has(m));
        if (added.length > 0) {
          const out = [...callMessages];
          const first = turnMessages[0];
          const firstText = first ? messageTextOf(first.content) : undefined;
          const index = first
            ? out.findLastIndex(
                (m) =>
                  m.role === first.role &&
                  (m.content === first.content ||
                    (firstText !== undefined && messageTextOf(m.content) === firstText)),
              )
            : out.length;
          out.splice(
            index === -1 ? Math.max(0, out.length - turnMessages.length) : index,
            0,
            ...added,
          );
          callMessages = out;
        }
        pendingRequest = { ...request, history: next.record, historyState: next.historyState };
      }
    }
  }

  let envelopeTokens: number | undefined;
  if (shapeRequest) {
    if (active.profile.anthropicCache) {
      effectiveTools = applyLastToolCacheBreakpoint(effectiveTools, active.profile.anthropicCache);
    }
    if (requestShaped || pendingRequest !== undefined) {
      envelopeTokens = await estimateRequestEnvelope({
        history: prepareNativeRequest(nativeCompaction, active.profile, {
          messages: projectedMessages,
          providerOptions: undefined,
        }).messages,
        instructions,
        messages: callMessages,
        tools: effectiveTools,
      });
    }
  }

  return [
    attemptCatalog,
    callMessages,
    effectiveTools,
    effectiveProviderOptions,
    effectiveReasoning,
    effectiveMaxOutputTokens,
    instructions,
    excludedTools,
    pendingRequest,
    envelopeTokens,
  ] as const;
}
