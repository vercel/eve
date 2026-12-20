import type { ModelMessage, ToolSet } from "ai";

import { harnessContext } from "#definitions/harness/context.js";
import {
  runRequestStage,
  type CallAttemptRequest,
  type HarnessStack,
} from "#definitions/harness/stack.js";
import { announce } from "#definitions/messages.js";
import type { SessionStore, StepRuntime } from "#execution/core/step-session.js";
import { toAiSdkMessages } from "#execution/model-port/message-codec.js";
import {
  applyLastToolCacheBreakpoint,
  type ModelProfile,
} from "#execution/model-port/prompt-cache.js";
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
import { definedFields } from "#shared/objects.js";
import type { StepCatalog } from "#shared/step-catalog.js";
import { toModelSchema } from "#tools/schema.js";

import {
  captureAttachmentRenderer,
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
  activeInitialInstructions: readonly InstructionBlock[],
  activeSnapshot: HarnessModelSnapshot,
  override: CallAttemptRequest,
  prepared: PreparedAttemptInputs,
  request: RequestMessages,
  initialMessages: readonly EveModelMessage[] | undefined,
  projectedMessages: readonly ModelMessage[],
  turnMessages: readonly HarnessModelMessage[],
) {
  const nativeCompaction = runtime.hostPorts.provider.nativeCompaction;
  let attemptCatalog = initialCatalog;
  let instructions = prepared.instructions;
  let callMessages: ModelMessage[] | undefined;
  let effectiveTools = prepared.tools;
  let excludedTools: ReadonlySet<string> | undefined;
  let effectiveProfile: ModelProfile = active.profile;
  let disablePromptCaching = false;
  let effectiveProviderOptions = prepared.providerOptions;
  let effectiveReasoning = override.reasoning;
  let effectiveMaxOutputTokens = override.maxOutputTokens;
  let pendingRequest: RequestMessages | undefined;
  let requestShaped = false;
  let shapedRequest: HarnessRequest | undefined;
  const renderer = captureAttachmentRenderer();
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
    const baseRequest: HarnessRequest = definedFields<HarnessRequest>({
      instructions: override.instructions,
      maxOutputTokens: override.maxOutputTokens,
      messages: override.messages,
      promptCache: override.promptCache,
      providerOptions: effectiveProviderOptions,
      reasoning: override.reasoning,
      tools: bottomTools,
    });
    const sessionOutputSchema = store.session().outputSchema;
    const shaped = await runRequestStage(
      stack,
      () => ({
        ...harnessContext(runtime.ctx, {
          history: request.history,
          instructions: activeInitialInstructions,
          model: activeSnapshot,
          ...(sessionOutputSchema !== undefined && { outputSchema: sessionOutputSchema }),
          tools: activeDraftTools,
          view: store.view().projection.view,
        }),
        announce: (announcement) => {
          pendingAnnouncements.push(announcement);
        },
        attachments: renderer.attachments,
        attempt: attempt + 1,
        model: activeSnapshot,
        purpose: "turn",
        step: store.position().stepIndex,
        toolDirectory: initialCatalog.directory,
      }),
      async () => baseRequest,
    );
    shapedRequest = shaped;
    if (shaped !== baseRequest || shaped.promptCache !== undefined) {
      requestShaped = true;
      const preparedShaped = await prepareAndMaterializeShapedAttempt(
        runtime,
        active,
        {
          instructions: shaped.instructions,
          messages:
            shaped.messages === initialMessages
              ? request.nonSystemMessages
              : toAiSdkMessages(shaped.messages),
          promptCache: shaped.promptCache,
          providerOptions: shaped.providerOptions,
        },
        renderer.get(),
      );
      effectiveProfile = preparedShaped.profile;
      disablePromptCaching = preparedShaped.disablePromptCaching;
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
    effectiveProfile,
    runtime.ctx,
    runtime.hostPorts.host.attachments,
    renderer.get(),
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
    let finalRequest = shapedRequest;
    if (effectiveProviderOptions !== shapedRequest.providerOptions) {
      const { providerOptions: _, ...rest } = shapedRequest;
      finalRequest =
        effectiveProviderOptions === undefined
          ? rest
          : { ...rest, providerOptions: effectiveProviderOptions };
    }
    const attemptAnnouncements: Record<string, Announcement> = {};
    for (const entry of pendingAnnouncements) {
      const resolved = typeof entry === "function" ? entry(finalRequest) : entry;
      if (!resolved) continue;
      const { key, metadata, ...rest } = resolved;
      attemptAnnouncements[key] = metadata ? { ...rest, metadata: { ...metadata } } : rest;
    }
    if (Object.keys(attemptAnnouncements).length > 0) {
      const turnSet = new Set(turnMessages);
      const next = announce(
        { historyState: request.historyState, record: request.history },
        turnSet,
        attemptAnnouncements,
      );
      if (next.record !== request.history || next.historyState !== request.historyState) {
        const existing = new Set(request.history);
        const firstTurnIdx = next.record.findIndex((m) => turnSet.has(m));
        const addedBefore: HarnessModelMessage[] = [];
        const addedAfter: HarnessModelMessage[] = [];
        next.record.forEach((m, i) => {
          if (existing.has(m)) return;
          if (firstTurnIdx !== -1 && i > firstTurnIdx) addedAfter.push(m);
          else addedBefore.push(m);
        });
        if (addedBefore.length || addedAfter.length) {
          const out = [...callMessages];
          const findTurn = (t?: HarnessModelMessage) => {
            if (!t) return -1;
            const text = messageTextOf(t.content);
            return out.findLastIndex(
              (m) =>
                m.role === t.role &&
                (m.content === t.content ||
                  (text !== undefined && messageTextOf(m.content) === text)),
            );
          };
          const firstIdx = findTurn(turnMessages[0]);
          if (addedAfter.length) {
            const lastIdx = findTurn(turnMessages.at(-1));
            out.splice(lastIdx === -1 ? out.length : lastIdx + 1, 0, ...addedAfter);
          }
          if (addedBefore.length) {
            const at = !turnMessages.length
              ? out.length - addedAfter.length
              : firstIdx === -1
                ? Math.max(0, out.length - turnMessages.length - addedAfter.length)
                : firstIdx;
            out.splice(at, 0, ...addedBefore);
          }
          callMessages = out;
        }
        pendingRequest = { ...request, history: next.record, historyState: next.historyState };
      }
    }
  }

  let envelopeTokens: number | undefined;
  if (shapeRequest) {
    if (effectiveProfile.anthropicCache) {
      effectiveTools = applyLastToolCacheBreakpoint(
        effectiveTools,
        effectiveProfile.anthropicCache,
      );
    }
    if (requestShaped || pendingRequest !== undefined) {
      envelopeTokens = await estimateRequestEnvelope({
        history: prepareNativeRequest(nativeCompaction, effectiveProfile, {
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
    effectiveProfile,
    disablePromptCaching,
  ] as const;
}
