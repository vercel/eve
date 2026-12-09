import { DisabledProviderToolsKey, ModelMaxOutputTokensKey } from "#context/keys.js";
import {
  EmptyModelResponseError,
  extractUnsupportedProviderToolTypes,
  isContextOverflowError,
  isImageRejectionError,
} from "#execution/model-port/call/errors.js";
import { nextMaxOutputTokensOverride, recoveryLayer } from "#execution/model-port/call/recovery.js";
import { retryTransientError } from "#execution/model-port/call/retry.js";
import { stripInlineImages } from "#harness/strip-inline-images.js";
import { createLogger } from "#internal/logging.js";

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

export const defaultRecoveryLayers = [
  recoveryLayer({
    name: "eve/compact-on-overflow",
    recover(ctx, error, { counts }) {
      if (
        ctx.purpose !== "turn" ||
        counts.has("eve/compact-on-overflow") ||
        !ctx.canCompactOverflow() ||
        !isContextOverflowError(error)
      )
        return;
      ctx.requestOverflowCompaction();
      return {};
    },
  }),
  recoveryLayer({
    name: "eve/degrade-images",
    recover(ctx, error) {
      if (ctx.request.strippedImages === true || !isImageRejectionError(error)) return;
      log.warn(
        ctx.purpose === "compaction"
          ? "compaction model rejected image input; retrying without inline images"
          : "provider rejected image input; retrying without inline images",
        { sessionId: ctx.sessionId, turnId: ctx.turnId },
      );
      if (ctx.purpose === "turn") ctx.rewriteHistory(stripInlineImages);
      return { strippedImages: true };
    },
  }),
  recoveryLayer({
    name: "eve/max-output-tokens",
    initial(ctx) {
      const maxOutputTokens = ctx.store?.get(ModelMaxOutputTokensKey)?.[ctx.modelId];
      if (ctx.request.maxOutputTokens === undefined && maxOutputTokens !== undefined) {
        return { maxOutputTokens };
      }
    },
    recover(ctx, error) {
      const adjustment = nextMaxOutputTokensOverride(
        error,
        ctx.request.maxOutputTokens,
        ctx.attemptedMaxOutputTokens(),
      );
      if (adjustment === undefined) return;
      log.warn(
        ctx.purpose === "compaction"
          ? "compaction model rejected maxOutputTokens; retrying with adjusted cap"
          : "provider rejected maxOutputTokens; retrying step with adjusted cap",
        { maxAllowed: adjustment.next, sessionId: ctx.sessionId, turnId: ctx.turnId },
      );
      if (ctx.store !== undefined && ctx.modelId.length > 0) {
        ctx.store.set(ModelMaxOutputTokensKey, {
          ...ctx.store.get(ModelMaxOutputTokensKey),
          [ctx.modelId]: adjustment.next,
        });
      }
      return { maxOutputTokens: adjustment.next };
    },
  }),
  recoveryLayer({
    name: "eve/unsupported-provider-tools",
    initial(ctx) {
      if (ctx.purpose !== "turn") return;
      const cached = ctx.store?.get(DisabledProviderToolsKey)?.[ctx.modelId];
      if (cached !== undefined && cached.length > 0) {
        return {
          disabledProviderTools: new Set([...(ctx.request.disabledProviderTools ?? []), ...cached]),
        };
      }
    },
    recover(ctx, error, { lastRule }) {
      if (ctx.purpose !== "turn" || lastRule === "eve/empty-response") return;
      const unsupportedTypes = extractUnsupportedProviderToolTypes(error);
      const disabled = new Set(ctx.request.disabledProviderTools);
      const previousSize = disabled.size;
      for (const type of unsupportedTypes) {
        const name = UPSTREAM_TOOL_TYPE_TO_FRAMEWORK_NAME[type];
        if (name !== undefined) disabled.add(name);
      }
      if (disabled.size === previousSize) return;
      const merged = [...disabled];
      log.warn("disabling unsupported provider tool(s); retrying step", {
        disabled: merged,
        sessionId: ctx.sessionId,
        turnId: ctx.turnId,
        upstreamTypes: unsupportedTypes,
      });
      if (ctx.store !== undefined && ctx.modelId.length > 0) {
        ctx.store.set(DisabledProviderToolsKey, {
          ...ctx.store.get(DisabledProviderToolsKey),
          [ctx.modelId]: merged,
        });
      }
      return { disabledProviderTools: disabled, extraSystemNote: buildDisabledToolNote(merged) };
    },
  }),
  recoveryLayer({
    name: "eve/empty-response",
    once: true,
    recover(ctx, error, { counts }) {
      const count = counts.get("eve/empty-response") ?? 0;
      if (
        ctx.purpose !== "turn" ||
        !(error instanceof EmptyModelResponseError) ||
        count >= DEFAULT_MAX_EMPTY_RESPONSE_RETRIES
      )
        return;
      log.warn("empty model response; reissuing the model call", {
        attempt: count + 1,
        finishReason: error.finishReason,
        sessionId: ctx.sessionId,
        turnId: ctx.turnId,
      });
      return {
        ...(error.finishReason === "length" && { reasoning: "low" }),
        retryReason: "empty-response",
        trailingUserNote: buildEmptyResponseNudge(error),
      };
    },
  }),
  recoveryLayer({
    name: "eve/retry",
    transport: true,
    async recover(ctx, error, { counts }) {
      if (
        await retryTransientError(
          error,
          (counts.get("eve/retry") ?? 0) + 1,
          {
            ...ctx,
            policies: ctx.retryPolicies,
          },
          ctx.abortSignal,
        )
      )
        return {};
    },
  }),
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

function buildEmptyResponseNudge(error: EmptyModelResponseError): string {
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
