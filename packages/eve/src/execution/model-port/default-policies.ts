import { createLogger } from "#context/logging.js";
import { defineState } from "#definitions/authoring/state.js";
import {
  EmptyModelResponseError,
  extractUnsupportedProviderToolTypes,
  isContextOverflowError,
  isImageRejectionError,
} from "#execution/model-port/call/errors.js";
import {
  DEFAULT_COMPACTION_MAX_OUTPUT_TOKENS,
  DEFAULT_MAX_OUTPUT_TOKENS,
  nextMaxOutputTokensOverride,
  resolveMaxOutputTokens,
} from "#execution/model-port/call/recovery.js";
import { retryTransientError } from "#execution/model-port/call/retry.js";
import { fromAiSdkMessages, toAiSdkMessages } from "#execution/model-port/message-codec.js";
import { estimateTokens } from "#execution/model-port/token-estimate.js";
import { throwIfSessionStreamDead } from "#harness/session-stream-write-error.js";
import { stripInlineImages } from "#harness/strip-inline-images.js";
import type { EveModelMessage } from "#shared/eve-message.js";
import {
  defineHarness,
  isModelCallError,
  type Harness,
  type HarnessCallContext,
  type HarnessCallOverrides,
  type HarnessRequest,
} from "#shared/harness-definition.js";
import {
  awaitsProviderToolResult,
  flattenProviderToolHistory,
} from "#shared/provider-tool-history.js";
import { resolveFrameworkToolFromUpstreamType } from "#shared/web-search.js";

const log = /*#__PURE__*/ createLogger("harness.tool-loop");

const DEFAULT_MAX_EMPTY_RESPONSE_RETRIES = 3;
const NO_REPEAT_NOTICE =
  "Do not repeat writes or other side effects that already completed. Do not mention this notice.";
const EMPTY_RESPONSE_NUDGE = `Your previous reply was empty and was not delivered. Continue the current user request. Reuse completed results when they satisfy the request. If existing results are stale or insufficient, use the appropriate read tools to get fresh results. ${NO_REPEAT_NOTICE}`;

const maxOutputTokensState = defineState<Readonly<Record<string, number | null>> | undefined>(
  "eve/max-output-tokens",
  () => undefined,
);

const disabledProviderToolsState = defineState<
  Readonly<Record<string, readonly string[]>> | undefined
>("eve/unsupported-provider-tools", () => undefined);

interface EmptyResponseNudge {
  readonly instruction?: string;
  readonly messages?: readonly EveModelMessage[];
  readonly reasoning?: HarnessCallOverrides["reasoning"];
}

export const defaultRecoveryHarness: Harness = /*#__PURE__*/ defineHarness([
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
        if (
          (isModelCallError(error) && error.reason.kind !== "request_rejected") ||
          !isImageRejectionError(error)
        ) {
          throw error;
        }
        log.warn(
          `${ctx.purpose === "compaction" ? "compaction model" : "provider"} rejected image input; retrying without inline images`,
          { sessionId: ctx.sessionId, turnId: ctx.turnId },
        );
        if (ctx.purpose === "turn") ctx.rewriteHistory(stripInlineImages);
        return await below({ messages: stripInlineImages(ctx.request.messages) });
      }
    },
  },
  {
    async call(ctx, below) {
      if (ctx.purpose !== "turn") return await below();
      let disabled = new Set<string>(
        ctx.model.id ? (disabledProviderToolsState.get()?.[ctx.model.id] ?? []) : [],
      );
      let disabledNote: string | undefined;
      let nudgeAttempt = 0;
      let nudge: EmptyResponseNudge | undefined;

      for (;;) {
        try {
          return await below(buildTurnRecoveryOverride(ctx.request, disabled, disabledNote, nudge));
        } catch (error) {
          const emptyInfo = readEmptyResponseInfo(error);
          if (emptyInfo !== undefined) {
            if (nudgeAttempt >= DEFAULT_MAX_EMPTY_RESPONSE_RETRIES) throw error;
            nudgeAttempt += 1;
            log.warn("empty model response; reissuing the model call", {
              attempt: nudgeAttempt,
              finishReason: emptyInfo.finishReason,
              sessionId: ctx.sessionId,
              turnId: ctx.turnId,
            });
            nudge = createEmptyResponseNudge(emptyInfo, ctx.request.messages);
            continue;
          }
          if (
            nudge !== undefined ||
            (isModelCallError(error) && error.reason.kind !== "request_rejected")
          ) {
            throw error;
          }
          const upstreamTypes = extractUnsupportedProviderToolTypes(error);
          const added = collectUnsupportedTools(upstreamTypes, disabled);
          if (added.length === 0) throw error;
          disabled = new Set([...disabled, ...added]);
          const merged = [...disabled];
          log.warn("disabling unsupported provider tool(s); retrying step", {
            disabled: merged,
            sessionId: ctx.sessionId,
            turnId: ctx.turnId,
            upstreamTypes,
          });
          disabledNote = `The following ${merged.length === 1 ? "tool is" : "tools are"} not available with the current model and has been removed: ${merged.join(", ")}. Proceed using the remaining tools or your training knowledge.`;
          if (ctx.model.id) {
            disabledProviderToolsState.update((prev) => ({ ...prev, [ctx.model.id]: merged }));
          }
        }
      }
    },
  },
  {
    async call(ctx, below) {
      const explicit = ctx.request.maxOutputTokens;
      if (explicit === null) return await below();
      let cap = initialMaxOutputTokens(ctx, explicit);
      for (;;) {
        try {
          return await below(cap !== explicit ? { maxOutputTokens: cap } : undefined);
        } catch (error) {
          if (isModelCallError(error) && error.reason.kind !== "request_rejected") throw error;
          const adjustment = nextMaxOutputTokensOverride(
            error,
            cap,
            typeof cap === "number" ? cap : undefined,
          );
          if (adjustment === undefined) throw error;
          log.warn(
            `${ctx.purpose === "compaction" ? "compaction model" : "provider"} rejected maxOutputTokens; retrying ${ctx.purpose === "compaction" ? "" : "step "}with adjusted cap`,
            { maxAllowed: adjustment.next, sessionId: ctx.sessionId, turnId: ctx.turnId },
          );
          cap = adjustment.next;
          if (ctx.model.id) {
            maxOutputTokensState.update((prev) => ({
              ...prev,
              [ctx.model.id]: adjustment.next,
            }));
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
          ) {
            throw error;
          }
        }
      }
    },
  },
]);

export const defaultRecoveryLayers: readonly Harness[] = [defaultRecoveryHarness];

function initialMaxOutputTokens(
  ctx: HarnessCallContext,
  explicit: number | undefined,
): number | null | undefined {
  if (explicit !== undefined) return explicit;
  const cached = ctx.model.id ? maxOutputTokensState.get()?.[ctx.model.id] : undefined;
  if (cached === null) return null;
  const purposeDefault =
    ctx.purpose === "compaction" ? DEFAULT_COMPACTION_MAX_OUTPUT_TOKENS : DEFAULT_MAX_OUTPUT_TOKENS;
  const target =
    ctx.model.maxOutputTokens !== undefined && ctx.model.maxOutputTokens > 0
      ? Math.min(purposeDefault, ctx.model.maxOutputTokens)
      : purposeDefault;
  const inputTokens =
    ctx.estimatedInputTokens ??
    estimateTokens(ctx.request.instructions) +
      estimateTokens(toAiSdkMessages(ctx.request.messages)) +
      estimateTokens(ctx.request.tools);
  return resolveMaxOutputTokens(ctx.model.contextWindowTokens, inputTokens, cached, target);
}

function collectUnsupportedTools(
  upstreamTypes: readonly string[],
  disabled: ReadonlySet<string>,
): readonly string[] {
  const added: string[] = [];
  for (const type of upstreamTypes) {
    const name = resolveFrameworkToolFromUpstreamType(type);
    if (name !== null && !disabled.has(name) && !added.includes(name)) added.push(name);
  }
  return added;
}

function buildTurnRecoveryOverride(
  request: HarnessRequest,
  disabled: ReadonlySet<string>,
  disabledNote: string | undefined,
  nudge: EmptyResponseNudge | undefined,
): HarnessCallOverrides | undefined {
  const entries = Object.entries(request.tools);
  const kept = disabled.size > 0 ? entries.filter(([name]) => !disabled.has(name)) : entries;
  const tools = kept.length < entries.length ? Object.fromEntries(kept) : undefined;
  const messages =
    disabled.size > 0
      ? fromAiSdkMessages(
          flattenProviderToolHistory(
            toAiSdkMessages(nudge?.messages ?? request.messages),
            disabled,
          ),
        )
      : nudge?.messages;
  const notes = [disabledNote, nudge?.instruction]
    .filter((text): text is string => text !== undefined)
    .map((text) => ({ text }));
  const instructions = notes.length > 0 ? [...request.instructions, ...notes] : undefined;
  if (
    tools === undefined &&
    instructions === undefined &&
    messages === undefined &&
    nudge?.reasoning === undefined
  ) {
    return undefined;
  }
  return {
    ...(instructions !== undefined && { instructions }),
    ...(messages !== undefined && { messages }),
    ...(nudge?.reasoning !== undefined && { reasoning: nudge.reasoning }),
    ...(tools !== undefined && { tools }),
  };
}

function createEmptyResponseNudge(
  info: { readonly finishReason?: string; readonly reasoningTail?: string },
  messages: readonly EveModelMessage[],
): EmptyResponseNudge {
  const tail = info.reasoningTail?.trim();
  const isLength = info.finishReason === "length";
  const text = !tail
    ? EMPTY_RESPONSE_NUDGE
    : `${
        isLength
          ? "Your previous step hit the output length limit while reasoning before emitting a tool call or reply."
          : "Your previous reply had reasoning but no message and no tool call, so nothing was delivered."
      } Where your reasoning left off:\n${tail}\n${
        isLength
          ? "Take your next concrete tool call or give your final answer immediately without repeating your earlier analysis."
          : "Act on it now with a tool call or final answer."
      } ${NO_REPEAT_NOTICE}`;
  const reasoning = isLength ? ("low" as const) : undefined;
  return awaitsProviderToolResult(messages)
    ? { instruction: text, ...(reasoning !== undefined && { reasoning }) }
    : {
        messages: [...messages, { content: text, kind: "execution.retry", role: "user" }],
        ...(reasoning !== undefined && { reasoning }),
      };
}

function readEmptyResponseInfo(
  error: unknown,
): { readonly finishReason?: string; readonly reasoningTail?: string } | undefined {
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
