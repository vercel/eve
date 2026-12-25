import { createLogger } from "#context/logging.js";
import { defineState } from "#definitions/authoring/state.js";
import {
  EmptyModelResponseError,
  isContextOverflowError,
  toModelCallError,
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
import { definedFields } from "#shared/objects.js";
import {
  awaitsProviderToolResult,
  flattenProviderToolHistory,
} from "#shared/provider-tool-history.js";

const log = /*#__PURE__*/ createLogger("harness.tool-loop");

const DEFAULT_MAX_EMPTY_RESPONSE_RETRIES = 3;
const DEFAULT_MAX_LENGTH_EMPTY_RESPONSE_RETRIES = 1;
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

const reasonOf = (e: unknown) => (isModelCallError(e) ? e.reason : toModelCallError(e).reason);
const logIds = (ctx: HarnessCallContext) => ({ sessionId: ctx.sessionId, turnId: ctx.turnId });
const actorLabel = (ctx: HarnessCallContext) =>
  ctx.purpose === "compaction" ? "compaction model" : "provider";

/** Default recovery harness included in {@link defaultCoreHarness}. */
export const defaultRecoveryHarness: Harness = /*#__PURE__*/ defineHarness([
  {
    async call(ctx, below) {
      try {
        return await below();
      } catch (error) {
        if (ctx.purpose !== "turn" || ctx.hasEmittedOutput || !isContextOverflowError(error)) {
          throw error;
        }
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
        const reason = reasonOf(error);
        if (reason.kind !== "request_rejected" || reason.imageRejected !== true) throw error;
        log.warn(
          `${actorLabel(ctx)} rejected image input; retrying without inline images`,
          logIds(ctx),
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
      let consecutiveLengthRetries = 0;
      let nudge: EmptyResponseNudge | undefined;

      for (;;) {
        try {
          return await below(buildTurnRecoveryOverride(ctx.request, disabled, disabledNote, nudge));
        } catch (error) {
          const emptyInfo = readEmptyResponseInfo(error);
          if (emptyInfo !== undefined) {
            if (emptyInfo.finishReason === "length") {
              if (consecutiveLengthRetries >= DEFAULT_MAX_LENGTH_EMPTY_RESPONSE_RETRIES) {
                throw error;
              }
              consecutiveLengthRetries += 1;
            } else {
              consecutiveLengthRetries = 0;
            }
            if (nudgeAttempt >= DEFAULT_MAX_EMPTY_RESPONSE_RETRIES) throw error;
            nudgeAttempt += 1;
            log.warn("empty model response; reissuing the model call", {
              attempt: nudgeAttempt,
              finishReason: emptyInfo.finishReason,
              ...(emptyInfo.truncatedToolNames?.length && {
                truncatedToolNames: emptyInfo.truncatedToolNames,
              }),
              ...logIds(ctx),
            });
            nudge = createEmptyResponseNudge(emptyInfo, ctx.request.messages);
            continue;
          }
          if (nudge !== undefined) throw error;
          const reason = reasonOf(error);
          if (reason.kind !== "request_rejected" || !reason.unsupportedTools?.length) throw error;
          const added = [...new Set(reason.unsupportedTools.filter((name) => !disabled.has(name)))];
          if (added.length === 0) throw error;
          disabled = new Set([...disabled, ...added]);
          const merged = [...disabled];
          log.warn("disabling unsupported provider tool(s); retrying step", {
            disabled: merged,
            ...logIds(ctx),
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
      let cap = await initialMaxOutputTokens(ctx, explicit);
      for (;;) {
        try {
          return await below(cap !== explicit ? { maxOutputTokens: cap } : undefined);
        } catch (error) {
          const reason = reasonOf(error);
          if (reason.kind !== "request_rejected") throw error;
          const adjustment = nextMaxOutputTokensOverride(
            error,
            cap,
            typeof cap === "number" ? cap : undefined,
            reason.maxOutputTokensLimit,
          );
          if (adjustment === undefined) throw error;
          log.warn(
            `${actorLabel(ctx)} rejected maxOutputTokens; retrying ${ctx.purpose === "compaction" ? "" : "step "}with adjusted cap`,
            { maxAllowed: adjustment.next, ...logIds(ctx) },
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
          if (!(await retryTransientError(error, attempt, logIds(ctx), ctx.abortSignal))) {
            throw error;
          }
        }
      }
    },
  },
]);

async function initialMaxOutputTokens(
  ctx: HarnessCallContext,
  explicit: number | undefined,
): Promise<number | null | undefined> {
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
    ctx.model.contextWindowTokens === undefined || !(ctx.model.contextWindowTokens > 0)
      ? 0
      : ((await ctx.getEstimatedInputTokens()) ??
        estimateTokens(ctx.request.instructions) +
          estimateTokens(toAiSdkMessages(ctx.request.messages)) +
          estimateTokens(ctx.request.tools));
  return resolveMaxOutputTokens(ctx.model.contextWindowTokens, inputTokens, cached, target);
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
  const out = definedFields<HarnessCallOverrides>({
    instructions,
    messages,
    reasoning: nudge?.reasoning,
    tools,
  });
  return Object.keys(out).length ? out : undefined;
}

function createEmptyResponseNudge(
  info: {
    readonly finishReason?: string;
    readonly reasoningTail?: string;
    readonly truncatedToolNames?: readonly string[];
  },
  messages: readonly EveModelMessage[],
): EmptyResponseNudge {
  const tail = info.reasoningTail?.trim();
  const truncatedTools = (info.truncatedToolNames ?? []).filter((name) => name.trim().length > 0);
  const isLength = info.finishReason === "length";
  let text: string;
  if (isLength && truncatedTools.length > 0) {
    const toolList = truncatedTools.join(", ");
    text = `Your previous step hit the single-step output length limit while generating a tool call (${toolList}), so that call was truncated and not executed. Split the work into smaller modular files or write a compact skeleton first and append incrementally in smaller tool calls. ${NO_REPEAT_NOTICE}`;
  } else if (isLength && tail) {
    text = `Your previous step hit the single-step output length limit while reasoning before emitting a tool call or reply. Where your reasoning left off:\n${tail}\nTake your next concrete tool call or give your final answer immediately without repeating your earlier analysis, and split large writes into smaller steps. ${NO_REPEAT_NOTICE}`;
  } else if (isLength) {
    text = `Your previous step hit the single-step output length limit before emitting a tool call or reply. Keep your reasoning concise and split any large writes or outputs into smaller incremental steps. ${NO_REPEAT_NOTICE}`;
  } else if (tail) {
    text = `Your previous reply had reasoning but no message and no tool call, so nothing was delivered. Where your reasoning left off:\n${tail}\nAct on it now with a tool call or final answer. ${NO_REPEAT_NOTICE}`;
  } else {
    text = EMPTY_RESPONSE_NUDGE;
  }
  const reasoning = isLength ? ("low" as const) : undefined;
  return awaitsProviderToolResult(messages)
    ? { instruction: text, ...(reasoning !== undefined && { reasoning }) }
    : {
        messages: [...messages, { content: text, kind: "execution.retry", role: "user" }],
        ...(reasoning !== undefined && { reasoning }),
      };
}

function readEmptyResponseInfo(error: unknown):
  | {
      readonly finishReason?: string;
      readonly reasoningTail?: string;
      readonly truncatedToolNames?: readonly string[];
    }
  | undefined {
  if (isModelCallError(error) && error.reason.kind === "empty_response") {
    const raw = error.cause instanceof EmptyModelResponseError ? error.cause : undefined;
    return {
      finishReason: error.reason.finishReason ?? raw?.finishReason,
      reasoningTail: raw?.reasoningTail,
      truncatedToolNames: raw?.truncatedToolNames,
    };
  }
  if (error instanceof EmptyModelResponseError) {
    return {
      finishReason: error.finishReason,
      reasoningTail: error.reasoningTail,
      truncatedToolNames: error.truncatedToolNames,
    };
  }
  return undefined;
}
