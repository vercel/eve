import { createLogger } from "#context/logging.js";
import { defineState, type StateHandle } from "#definitions/authoring/state.js";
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
import { toAiSdkMessages } from "#execution/model-port/message-codec.js";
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
  type HarnessTool,
} from "#shared/harness-definition.js";
import { awaitsProviderToolResult } from "#shared/provider-tool-history.js";

const log = /*#__PURE__*/ createLogger("harness.tool-loop");

const DEFAULT_MAX_EMPTY_RESPONSE_RETRIES = 3;
const NO_REPEAT_NOTICE =
  "Do not repeat writes or other side effects that already completed. Do not mention this notice.";
const EMPTY_RESPONSE_NUDGE = `Your previous reply was empty and was not delivered. Continue the current user request. Reuse completed results when they satisfy the request. If existing results are stale or insufficient, use the appropriate read tools to get fresh results. ${NO_REPEAT_NOTICE}`;

const UPSTREAM_TOOL_TYPE_TO_FRAMEWORK_NAME: Readonly<Record<string, string>> = {
  web_search_20250305: "web_search",
  web_search: "web_search",
  "web_search_call.action.sources": "web_search",
};

let maxOutputTokensState:
  | StateHandle<Readonly<Record<string, number | null>> | undefined>
  | undefined;
const getMaxOutputTokensState = () =>
  (maxOutputTokensState ??= defineState<Readonly<Record<string, number | null>> | undefined>(
    "eve/max-output-tokens",
    () => undefined,
  ));

let disabledProviderToolsState:
  | StateHandle<Readonly<Record<string, readonly string[]>> | undefined>
  | undefined;
const getDisabledProviderToolsState = () =>
  (disabledProviderToolsState ??= defineState<
    Readonly<Record<string, readonly string[]>> | undefined
  >("eve/unsupported-provider-tools", () => undefined));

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
        if (isModelCallError(error) && error.reason.kind !== "request_rejected") throw error;
        if (!isImageRejectionError(error)) throw error;
        log.warn(
          ctx.purpose === "compaction"
            ? "compaction model rejected image input; retrying without inline images"
            : "provider rejected image input; retrying without inline images",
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
        ctx.model.id ? (getDisabledProviderToolsState().get()?.[ctx.model.id] ?? []) : [],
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
          const nextDisabled = new Set([...disabled, ...added]);
          const merged = [...nextDisabled];
          log.warn("disabling unsupported provider tool(s); retrying step", {
            disabled: merged,
            sessionId: ctx.sessionId,
            turnId: ctx.turnId,
            upstreamTypes,
          });
          disabled = nextDisabled;
          disabledNote = buildDisabledToolNote(merged);
          if (ctx.model.id) {
            getDisabledProviderToolsState().update((prev) => ({ ...prev, [ctx.model.id]: merged }));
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
            ctx.purpose === "compaction"
              ? "compaction model rejected maxOutputTokens; retrying with adjusted cap"
              : "provider rejected maxOutputTokens; retrying step with adjusted cap",
            { maxAllowed: adjustment.next, sessionId: ctx.sessionId, turnId: ctx.turnId },
          );
          cap = adjustment.next;
          if (ctx.model.id) {
            getMaxOutputTokensState().update((prev) => ({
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
          )
            throw error;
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
  const cached = ctx.model.id ? getMaxOutputTokensState().get()?.[ctx.model.id] : undefined;
  if (cached === null) return null;
  const purposeDefault =
    ctx.purpose === "compaction" ? DEFAULT_COMPACTION_MAX_OUTPUT_TOKENS : DEFAULT_MAX_OUTPUT_TOKENS;
  const target =
    ctx.model.maxOutputTokens !== undefined && ctx.model.maxOutputTokens > 0
      ? Math.min(purposeDefault, ctx.model.maxOutputTokens)
      : purposeDefault;
  const inputTokens =
    ctx.estimatedInputTokens !== undefined
      ? ctx.estimatedInputTokens
      : estimateRequestTokens(ctx.request);
  return resolveMaxOutputTokens(ctx.model.contextWindowTokens, inputTokens, cached, target);
}

function estimateRequestTokens(request: HarnessRequest): number {
  return (
    estimateTokens(request.instructions) +
    estimateTokens(toAiSdkMessages(request.messages)) +
    estimateTokens(request.tools)
  );
}

function filterDisabledTools(
  tools: Readonly<Record<string, HarnessTool>>,
  disabled: ReadonlySet<string>,
): Readonly<Record<string, HarnessTool>> | undefined {
  if (disabled.size === 0) return undefined;
  let removed = false;
  const filtered: Record<string, HarnessTool> = {};
  for (const [name, tool] of Object.entries(tools)) {
    if (disabled.has(name)) {
      removed = true;
      continue;
    }
    filtered[name] = tool;
  }
  return removed ? filtered : undefined;
}

function collectUnsupportedTools(
  upstreamTypes: readonly string[],
  disabled: ReadonlySet<string>,
): readonly string[] {
  const added: string[] = [];
  for (const type of upstreamTypes) {
    const name = UPSTREAM_TOOL_TYPE_TO_FRAMEWORK_NAME[type];
    if (name !== undefined && !disabled.has(name) && !added.includes(name)) added.push(name);
  }
  return added;
}

function buildTurnRecoveryOverride(
  request: HarnessRequest,
  disabled: ReadonlySet<string>,
  disabledNote: string | undefined,
  nudge: EmptyResponseNudge | undefined,
): HarnessCallOverrides | undefined {
  const tools = filterDisabledTools(request.tools, disabled);
  const notes: { readonly text: string }[] = [];
  if (disabledNote !== undefined) notes.push({ text: disabledNote });
  if (nudge?.instruction !== undefined) notes.push({ text: nudge.instruction });
  const instructions = notes.length > 0 ? [...request.instructions, ...notes] : undefined;
  if (
    tools === undefined &&
    instructions === undefined &&
    nudge?.messages === undefined &&
    nudge?.reasoning === undefined
  ) {
    return undefined;
  }
  return {
    ...(instructions !== undefined && { instructions }),
    ...(nudge?.messages !== undefined && { messages: nudge.messages }),
    ...(nudge?.reasoning !== undefined && { reasoning: nudge.reasoning }),
    ...(tools !== undefined && { tools }),
  };
}

function createEmptyResponseNudge(
  info: EmptyResponseInfo,
  messages: readonly EveModelMessage[],
): EmptyResponseNudge {
  const text = buildEmptyResponseNudge(info);
  const reasoning = info.finishReason === "length" ? ("low" as const) : undefined;
  if (awaitsProviderToolResult(messages)) {
    return { instruction: text, ...(reasoning !== undefined && { reasoning }) };
  }
  return {
    messages: [...messages, { content: text, kind: "execution.retry", role: "user" }],
    ...(reasoning !== undefined && { reasoning }),
  };
}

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
