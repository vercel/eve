import { extractMaxOutputTokensRejection } from "#execution/model-port/call/errors.js";
import { isModelCallError } from "#shared/model-error.js";

export const DEFAULT_MAX_OUTPUT_TOKENS = 32_768;
export const DEFAULT_COMPACTION_MAX_OUTPUT_TOKENS = 8_192;
const MIN_MAX_OUTPUT_TOKENS = 4_096;
const OUTPUT_WINDOW_HEADROOM_TOKENS = 4_096;

export function resolveMaxOutputTokens(
  contextWindowTokens: number | undefined,
  estimatedInputTokens: number,
  override: number | null | undefined,
  defaultTarget = DEFAULT_MAX_OUTPUT_TOKENS,
): number | undefined {
  if (override === null) return undefined;
  const requested = override === undefined || Number.isNaN(override) ? defaultTarget : override;
  const target = Math.max(1, Math.min(requested, defaultTarget));
  if (contextWindowTokens === undefined || !(contextWindowTokens > 0)) return target;
  const windowCap = Math.max(MIN_MAX_OUTPUT_TOKENS, Math.floor(contextWindowTokens / 4));
  const available = contextWindowTokens - estimatedInputTokens;
  if (!(available > 0)) {
    return Math.max(1, Math.min(target, MIN_MAX_OUTPUT_TOKENS, contextWindowTokens));
  }
  const preferred = available - OUTPUT_WINDOW_HEADROOM_TOKENS;
  const headroomCap =
    preferred >= MIN_MAX_OUTPUT_TOKENS ? preferred : Math.min(MIN_MAX_OUTPUT_TOKENS, available);
  return Math.max(1, Math.min(target, windowCap, headroomCap, contextWindowTokens));
}

export function nextMaxOutputTokensOverride(
  error: unknown,
  currentOverride: number | null | undefined,
  attemptedMaxOutputTokens: number | undefined,
  semanticLimit?: number,
): { readonly next: number | null; readonly maxAllowed?: number } | undefined {
  if (currentOverride === null) return undefined;
  const limit =
    semanticLimit ??
    (isModelCallError(error) && error.reason.kind === "request_rejected"
      ? error.reason.maxOutputTokensLimit
      : undefined);
  const rejection = limit === undefined ? extractMaxOutputTokensRejection(error) : undefined;
  if (limit === undefined && rejection === undefined) return undefined;
  const maxAllowed = limit ?? rejection?.maxAllowed;
  const next =
    maxAllowed !== undefined &&
    (attemptedMaxOutputTokens === undefined || maxAllowed < attemptedMaxOutputTokens) &&
    maxAllowed !== currentOverride
      ? maxAllowed
      : null;
  return { next, ...(maxAllowed !== undefined && { maxAllowed }) };
}
