import { createLogger } from "#context/logging.js";
import { defineState } from "#definitions/authoring/state.js";
import {
  EmptyModelResponseError,
  extractUnsupportedProviderToolTypes,
  isContextOverflowError,
  isImageRejectionError,
} from "#execution/model-port/call/errors.js";
import { nextMaxOutputTokensOverride } from "#execution/model-port/call/recovery.js";
import { retryTransientError } from "#execution/model-port/call/retry.js";
import { throwIfSessionStreamDead } from "#harness/session-stream-write-error.js";
import { stripInlineImages } from "#harness/strip-inline-images.js";
import {
  defineHarness,
  isModelCallError,
  type HarnessCallRequest,
} from "#shared/harness-definition.js";
import { awaitsProviderToolResult } from "#shared/provider-tool-history.js";

const log = createLogger("harness.tool-loop");

const DEFAULT_MAX_EMPTY_RESPONSE_RETRIES = 3;
const NO_REPEAT_NOTICE =
  "Do not repeat writes or other side effects that already completed. Do not mention this notice.";
const EMPTY_RESPONSE_NUDGE = `Your previous reply was empty and was not delivered. Continue the current user request. Reuse completed results when they satisfy the request. If existing results are stale or insufficient, use the appropriate read tools to get fresh results. ${NO_REPEAT_NOTICE}`;

const UPSTREAM_TOOL_TYPE_TO_FRAMEWORK_NAME: Readonly<Record<string, string>> = {
  web_search_20250305: "web_search",
  web_search: "web_search",
  "web_search_call.action.sources": "web_search",
};

export const maxOutputTokensState = defineState<
  Readonly<Record<string, number | null>> | undefined
>("eve/max-output-tokens", () => undefined);

export const disabledProviderToolsState = defineState<
  Readonly<Record<string, readonly string[]>> | undefined
>("eve/unsupported-provider-tools", () => undefined);

export const defaultRecoveryLayers = [
  defineHarness([
    {
      async call(ctx, below) {
        try {
          return await below();
        } catch (error) {
          const isOverflow = isModelCallError(error)
            ? error.reason.kind === "context_overflow"
            : isContextOverflowError(error);
          if (ctx.purpose !== "turn" || ctx.hasEmittedOutput || !isOverflow) throw error;
          if (!(await ctx.compact({ overflow: true }))) throw error;
          return await below();
        }
      },
    },
    {
      async call(ctx, below) {
        try {
          return await below();
        } catch (error) {
          if (isModelCallError(error) && error.reason.kind !== "request_rejected") throw error;
          if (!isImageRejectionError(error)) throw error;
          log.warn(
            ctx.purpose === "compaction"
              ? "compaction model rejected image input; retrying without inline images"
              : "provider rejected image input; retrying without inline images",
            { sessionId: ctx.sessionId, turnId: ctx.turnId },
          );
          if (ctx.purpose === "turn") ctx.rewriteHistory(stripInlineImages);
          return await below({ messages: stripInlineImages(ctx.request.messages ?? []) });
        }
      },
    },
    {
      async call(ctx, below) {
        let override: Partial<HarnessCallRequest> | undefined;
        for (let attempt = 0; ; attempt += 1) {
          try {
            return await below(override);
          } catch (error) {
            const emptyInfo = readEmptyResponseInfo(error);
            if (
              ctx.purpose !== "turn" ||
              emptyInfo === undefined ||
              attempt >= DEFAULT_MAX_EMPTY_RESPONSE_RETRIES
            )
              throw error;
            log.warn("empty model response; reissuing the model call", {
              attempt: attempt + 1,
              finishReason: emptyInfo.finishReason,
              sessionId: ctx.sessionId,
              turnId: ctx.turnId,
            });
            const nudge = buildEmptyResponseNudge(emptyInfo);
            const messages = ctx.request.messages ?? [];
            const next: {
              instructions?: readonly string[];
              messages?: readonly (typeof messages)[number][];
              reasoning?: HarnessCallRequest["reasoning"];
              retryReason: "empty-response";
            } = { retryReason: "empty-response" };
            if (emptyInfo.finishReason === "length") next.reasoning = "low";
            if (awaitsProviderToolResult(messages)) {
              next.instructions = [...(ctx.request.instructions ?? []), nudge];
            } else {
              next.messages = [
                ...messages,
                { content: nudge, kind: "execution.retry", role: "user" },
              ];
            }
            override = next;
          }
        }
      },
    },
    {
      async call(ctx, below) {
        const cached = ctx.model.id ? maxOutputTokensState.get()?.[ctx.model.id] : undefined;
        let cap = ctx.request.maxOutputTokens !== undefined ? ctx.request.maxOutputTokens : cached;
        for (;;) {
          try {
            return await below(
              cap !== ctx.request.maxOutputTokens ? { maxOutputTokens: cap } : undefined,
            );
          } catch (error) {
            if (isModelCallError(error) && error.reason.kind !== "request_rejected") throw error;
            const adjustment = nextMaxOutputTokensOverride(
              error,
              cap,
              ctx.attemptedMaxOutputTokens(),
            );
            if (adjustment === undefined) throw error;
            log.warn(
              ctx.purpose === "compaction"
                ? "compaction model rejected maxOutputTokens; retrying with adjusted cap"
                : "provider rejected maxOutputTokens; retrying step with adjusted cap",
              { maxAllowed: adjustment.next, sessionId: ctx.sessionId, turnId: ctx.turnId },
            );
            cap = adjustment.next;
            if (ctx.model.id) {
              maxOutputTokensState.update((prev) => ({ ...prev, [ctx.model.id]: adjustment.next }));
            }
          }
        }
      },
    },
    {
      async call(ctx, below) {
        if (ctx.purpose !== "turn") return await below();
        const cached = ctx.model.id ? disabledProviderToolsState.get()?.[ctx.model.id] : undefined;
        let disabled = cached?.length
          ? new Set([...(ctx.request.disabledProviderTools ?? []), ...cached])
          : ctx.request.disabledProviderTools;
        let extraNote: string | undefined;
        for (;;) {
          try {
            const override: {
              disabledProviderTools?: ReadonlySet<string>;
              instructions?: readonly string[];
            } = {};
            if (disabled !== ctx.request.disabledProviderTools)
              override.disabledProviderTools = disabled;
            if (extraNote !== undefined)
              override.instructions = [...(ctx.request.instructions ?? []), extraNote];
            return await below(
              override.disabledProviderTools !== undefined || override.instructions !== undefined
                ? override
                : undefined,
            );
          } catch (error) {
            if (
              ctx.request.retryReason === "empty-response" ||
              (isModelCallError(error) && error.reason.kind !== "request_rejected")
            ) {
              throw error;
            }
            const upstreamTypes = extractUnsupportedProviderToolTypes(error);
            const nextDisabled = new Set(disabled);
            for (const type of upstreamTypes) {
              const name = UPSTREAM_TOOL_TYPE_TO_FRAMEWORK_NAME[type];
              if (name !== undefined) nextDisabled.add(name);
            }
            if (nextDisabled.size === (disabled?.size ?? 0)) throw error;
            const merged = [...nextDisabled];
            log.warn("disabling unsupported provider tool(s); retrying step", {
              disabled: merged,
              sessionId: ctx.sessionId,
              turnId: ctx.turnId,
              upstreamTypes,
            });
            disabled = nextDisabled;
            extraNote = buildDisabledToolNote(merged);
            if (ctx.model.id) {
              disabledProviderToolsState.update((prev) => ({ ...prev, [ctx.model.id]: merged }));
            }
          }
        }
      },
    },
    {
      async call(ctx, below) {
        for (let attempt = 1; ; attempt += 1) {
          ctx.abortSignal?.throwIfAborted();
          try {
            return await below();
          } catch (error) {
            throwIfSessionStreamDead(error);
            ctx.abortSignal?.throwIfAborted();
            if (
              !(await retryTransientError(
                error,
                attempt,
                { sessionId: ctx.sessionId, turnId: ctx.turnId },
                ctx.abortSignal,
              ))
            )
              throw error;
          }
        }
      },
    },
  ]),
];

function buildDisabledToolNote(toolNames: readonly string[]): string {
  const list = toolNames.join(", ");
  const noun = toolNames.length === 1 ? "tool is" : "tools are";
  return (
    `The following ${noun} not available with the current model and ` +
    `has been removed: ${list}. Proceed using the remaining tools or your ` +
    `training knowledge.`
  );
}

interface EmptyResponseInfo {
  readonly finishReason?: string;
  readonly reasoningTail?: string;
}

function readEmptyResponseInfo(error: unknown): EmptyResponseInfo | undefined {
  if (isModelCallError(error) && error.reason.kind === "empty_response") {
    const raw = error.cause instanceof EmptyModelResponseError ? error.cause : undefined;
    return {
      finishReason: error.reason.finishReason ?? raw?.finishReason,
      reasoningTail: raw?.reasoningTail,
    };
  }
  if (error instanceof EmptyModelResponseError) {
    return { finishReason: error.finishReason, reasoningTail: error.reasoningTail };
  }
  return undefined;
}

function buildEmptyResponseNudge(error: EmptyResponseInfo): string {
  const tail = error.reasoningTail?.trim();
  if (!tail) return EMPTY_RESPONSE_NUDGE;
  const lead =
    error.finishReason === "length"
      ? "Your previous step hit the output length limit while reasoning before emitting a tool call or reply."
      : "Your previous reply had reasoning but no message and no tool call, so nothing was delivered.";
  const action =
    error.finishReason === "length"
      ? "Take your next concrete tool call or give your final answer immediately without repeating your earlier analysis."
      : "Act on it now with a tool call or final answer.";
  return `${lead} Where your reasoning left off:\n${tail}\n${action} ${NO_REPEAT_NOTICE}`;
}
