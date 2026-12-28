import type { ModelMessage, ToolSet } from "ai";

import type { CallAttemptRequest, HarnessStack } from "#definitions/harness/stack.js";
import { announce } from "#definitions/messages.js";
import type { SessionStore, StepRuntime } from "#execution/core/step-session.js";
import {
  foldCompactionSummaryMessages,
  toAiSdkMessages,
} from "#execution/model-port/message-codec.js";
import {
  applyLastToolCacheBreakpoint,
  type ModelProfile,
} from "#execution/model-port/prompt-cache.js";
import { estimateRequestEnvelope } from "#execution/model-port/request-envelope.js";
import type { Announcement } from "#harness/announcements.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import type { EveModelMessage } from "#shared/eve-message.js";
import { deepEqual } from "#shared/deep-equal.js";
import type {
  HarnessAnnouncementInput,
  HarnessRequest,
  HarnessTool,
} from "#shared/harness-definition.js";
import type { JsonObject } from "#shared/json.js";
import { definedFields } from "#shared/objects.js";
import { toModelSchema } from "#tools/schema.js";

import {
  materializeAttempt,
  prepareAndMaterializeShapedAttempt,
  prepareNativeRequest,
  runShapedRequest,
  stripWebSearchInclude,
  type ResolvedTurnTarget,
} from "./attempt-helpers.js";
import { narrowRequestTools } from "./call.js";
import type { modelInstructions, RequestMessages } from "./request.js";

const messageTextOf = (c: ModelMessage["content"]): string | undefined =>
  typeof c === "string"
    ? c
    : Array.isArray(c) && c.length === 1 && c[0]?.type === "text"
      ? c[0].text
      : undefined;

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
  target: ResolvedTurnTarget,
  override: CallAttemptRequest,
  prepared: PreparedAttemptInputs,
  request: RequestMessages,
  initialMessages: readonly EveModelMessage[] | undefined,
  projectedMessages: readonly ModelMessage[],
  turnMessages: readonly HarnessModelMessage[],
) {
  const { active, catalog: activeCatalog, snapshot: activeSnapshot } = target;
  const nativeCompaction = runtime.hostPorts.provider.nativeCompaction;
  let catalog = activeCatalog;
  let instructions = prepared.instructions;
  let messages: ModelMessage[] | undefined;
  let preHydrationMessages: readonly ModelMessage[] | undefined;
  let tools = prepared.tools;
  let excludedTools: ReadonlySet<string> | undefined;
  let requestHeaders: Readonly<Record<string, string>> | undefined;
  let profile: ModelProfile = active.profile;
  let disablePromptCaching = false;
  let providerOptions = prepared.providerOptions;
  let reasoning = override.reasoning;
  let maxOutputTokens = override.maxOutputTokens;
  let toolChoice = override.toolChoice;
  let timeout = override.timeout;
  let allowEmptyStop = override.allowEmptyStop;
  let pendingRequest: RequestMessages | undefined;
  let requestShaped = false;
  let shapedRequest: HarnessRequest | undefined;
  let renderAttachment: Parameters<typeof materializeAttempt>[4];
  const pendingAnnouncements: HarnessAnnouncementInput[] = [];

  if (shapeRequest) {
    const bottomTools: Record<string, HarnessTool> = {};
    for (const [name, tool] of Object.entries(override.tools)) {
      const p = prepared.tools[name];
      if (p) {
        bottomTools[name] =
          typeof p.description === "string" && p.description !== tool.description
            ? { ...tool, description: p.description }
            : tool;
      }
    }
    const baseRequest = definedFields<HarnessRequest>({
      allowEmptyStop: override.allowEmptyStop,
      instructions: override.instructions,
      maxOutputTokens: override.maxOutputTokens,
      messages: override.messages,
      promptCache: override.promptCache,
      providerOptions,
      reasoning: override.reasoning,
      timeout: override.timeout,
      toolChoice: override.toolChoice,
      tools: bottomTools,
    });
    const [shaped, renderer] = await runShapedRequest(
      runtime,
      store,
      stack,
      "turn",
      attempt + 1,
      activeSnapshot,
      request.history,
      activeCatalog.directory,
      baseRequest,
      (a) => pendingAnnouncements.push(a),
    );
    shapedRequest = shaped;
    renderAttachment = renderer;
    if (shaped !== baseRequest || shaped.promptCache !== undefined) {
      requestShaped = true;
      const shapedMessages =
        shaped.messages === initialMessages
          ? request.nonSystemMessages
          : toAiSdkMessages(shaped.messages);
      preHydrationMessages = shapedMessages;
      [profile, disablePromptCaching, instructions, messages, providerOptions] =
        await prepareAndMaterializeShapedAttempt(
          runtime,
          active,
          shaped.instructions,
          shapedMessages,
          shaped.promptCache,
          shaped.providerOptions,
          renderAttachment,
        );
      tools = narrowRequestTools(prepared.tools, shaped.tools);
      reasoning = shaped.reasoning;
      maxOutputTokens = shaped.maxOutputTokens;
      requestHeaders = shaped.headers;
      toolChoice = shaped.toolChoice;
      timeout = shaped.timeout;
      allowEmptyStop = shaped.allowEmptyStop;
    }
  }
  if (!messages) {
    preHydrationMessages = prepared.messages;
    messages = await materializeAttempt(
      prepared.messages,
      profile,
      runtime.ctx,
      runtime.hostPorts.host.attachments,
      renderAttachment,
    );
  }

  const removed = new Set(
    [...catalog.advertised.keys()].filter((name) => !Object.hasOwn(tools, name)),
  );
  if (removed.size > 0) {
    excludedTools = removed;
    providerOptions = stripWebSearchInclude(providerOptions, removed.has("web_search"));
    const prev = catalog;
    catalog = catalog.narrow(removed);
    let updated: ToolSet | undefined;
    for (const [name, entry] of catalog.advertised) {
      const existing = tools[name];
      if (!existing || entry.inputSchema === prev.advertised.get(name)?.inputSchema) continue;
      updated ??= { ...tools };
      updated[name] = { ...existing, inputSchema: toModelSchema(entry.inputSchema, "input") };
    }
    if (updated) tools = updated;
  }

  if (pendingAnnouncements.length && shapedRequest) {
    const finalRequest =
      providerOptions === shapedRequest.providerOptions
        ? shapedRequest
        : definedFields({ ...shapedRequest, providerOptions });
    const announcements: Record<string, Announcement> = {};
    for (const entry of pendingAnnouncements) {
      const resolved = typeof entry === "function" ? entry(finalRequest) : entry;
      if (!resolved) continue;
      const { key, metadata, ...rest } = resolved;
      announcements[key] = metadata ? { ...rest, metadata: { ...metadata } } : rest;
    }
    if (Object.keys(announcements).length) {
      const turnSet = new Set(turnMessages);
      const next = announce(
        { historyState: request.historyState, record: request.history },
        turnSet,
        announcements,
      );
      if (next.record !== request.history || next.historyState !== request.historyState) {
        const existing = new Set(request.history);
        const firstTurnIdx = next.record.findIndex((m) => turnSet.has(m));
        const before: HarnessModelMessage[] = [];
        const after: HarnessModelMessage[] = [];
        next.record.forEach((m, i) => {
          if (!existing.has(m)) (firstTurnIdx !== -1 && i > firstTurnIdx ? after : before).push(m);
        });
        if (before.length || after.length) {
          const out = [...messages];
          const preHydration =
            preHydrationMessages !== undefined &&
            (preHydrationMessages.length === out.length ||
              (preHydrationMessages.length + 1 === out.length &&
                (out.at(-1) as { readonly kind?: string } | undefined)?.kind ===
                  "execution.continuation")) &&
            preHydrationMessages.every((m, i) => out[i]!.role === m.role)
              ? preHydrationMessages
              : undefined;
          const findIn = (source: readonly ModelMessage[], t: HarnessModelMessage) => {
            const text = messageTextOf(t.content);
            return source.findLastIndex(
              (m) =>
                m.role === t.role &&
                (m.content === t.content ||
                  (text !== undefined
                    ? messageTextOf(m.content) === text
                    : deepEqual(m.content, t.content))),
            );
          };
          const findTurn = (t: HarnessModelMessage) => {
            if (preHydration !== undefined) {
              const idx = findIn(preHydration, t);
              if (idx !== -1) return idx;
            }
            return findIn(out, t);
          };
          let firstIdx = -1;
          let lastIdx = -1;
          for (const t of turnMessages) {
            const idx = findTurn(t);
            if (idx === -1) continue;
            if (firstIdx === -1 || idx < firstIdx) firstIdx = idx;
            if (idx > lastIdx) lastIdx = idx;
          }
          let minAt = 0;
          while (minAt < out.length && out[minAt]!.role === "system") minAt += 1;
          if (after.length) {
            let afterAt = lastIdx === -1 ? out.length : lastIdx + 1;
            while (afterAt < out.length && out[afterAt]!.role === "tool") afterAt += 1;
            out.splice(afterAt, 0, ...after);
          }
          if (before.length) {
            let at = out.length - after.length;
            if (turnMessages.length) {
              if (firstIdx !== -1) {
                at = Math.max(minAt, firstIdx);
              } else {
                let stepped = 0;
                while (
                  at > minAt &&
                  stepped < turnMessages.length &&
                  out[at - 1]!.role === "user"
                ) {
                  at -= 1;
                  stepped += 1;
                }
              }
            }
            const persistedInstructions = new Set<string>();
            for (const h of request.history) {
              if (
                h.role === "user" &&
                "kind" in h &&
                (h as { readonly kind?: string }).kind === "context.instruction"
              ) {
                const t = messageTextOf(h.content);
                if (t !== undefined) persistedInstructions.add(t);
              }
            }
            while (at > minAt && out[at - 1]!.role === "user" && "kind" in out[at - 1]!) {
              const kind = (out[at - 1] as { readonly kind?: string }).kind;
              if (kind === "memory.load") {
                at -= 1;
                continue;
              }
              if (kind !== "context.instruction") break;
              const t = messageTextOf(out[at - 1]!.content);
              if (
                t === undefined ||
                !t.startsWith("Client context:\n") ||
                persistedInstructions.has(t)
              ) {
                break;
              }
              at -= 1;
            }
            while (at < out.length && out[at]!.role === "tool") at += 1;
            out.splice(at, 0, ...before);
          }
          messages = prepareNativeRequest(nativeCompaction, profile, out, providerOptions).messages;
        }
        pendingRequest = { ...request, history: next.record, historyState: next.historyState };
      }
    }
  }

  const toolMessages = messages;
  messages = foldCompactionSummaryMessages(messages);

  let envelopeTokens: number | undefined;
  if (shapeRequest) {
    if (profile.anthropicCache) {
      tools = applyLastToolCacheBreakpoint(tools, profile.anthropicCache);
    }
    if (requestShaped || pendingRequest !== undefined) {
      envelopeTokens = await estimateRequestEnvelope({
        history: prepareNativeRequest(nativeCompaction, profile, projectedMessages, undefined)
          .messages,
        instructions,
        messages,
        tools,
      });
    }
  }

  return [
    catalog,
    messages,
    tools,
    providerOptions,
    reasoning,
    maxOutputTokens,
    instructions,
    excludedTools,
    pendingRequest,
    envelopeTokens,
    profile,
    disablePromptCaching,
    requestHeaders,
    toolMessages,
    toolChoice,
    timeout,
    allowEmptyStop,
  ] as const;
}
