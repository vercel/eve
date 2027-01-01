import { contentPhase } from "#protocol/session-events/catalog.js";
import type { ErrorInfo } from "#protocol/session-events/envelope.js";
import type { ContentCompletedData } from "#protocol/session-events/families/content.js";
import { formatErrorHint } from "#context/logging.js";

const sessionEndingTurnEndings = new WeakSet<object>();

export function markTurnFailureFollowedBySessionEnd(data: object): void {
  sessionEndingTurnEndings.add(data);
}

export function replyTextOf(part: ContentCompletedData): string | undefined {
  if (part.kind !== "text" || contentPhase(part.phase) !== "reply") return undefined;
  return typeof part.value === "string" && part.value.length > 0 ? part.value : undefined;
}

export function errorHintOf(error: ErrorInfo | undefined): {
  readonly message?: string;
  readonly details?: { readonly name: string };
} {
  return error === undefined ? {} : { details: { name: error.code }, message: error.message };
}

export interface FailureNoticeOptions {
  readonly formatFixable?: (input: {
    readonly error: ErrorInfo;
    readonly hint: string;
    readonly introduction: string;
    readonly followUp?: string;
  }) => string;
  readonly formatErrorId?: (errorId: string) => string;
}

export function failureNotice(
  ending: { readonly outcome: string; readonly error?: ErrorInfo },
  scope: "turn" | { readonly restart: string; readonly followUp?: string },
  options?: FailureNoticeOptions,
): string | undefined {
  if (ending.outcome !== "failed") return undefined;
  if (scope === "turn" && sessionEndingTurnEndings.has(ending)) return undefined;
  const [opening, next] =
    scope === "turn"
      ? [
          "I hit an error while handling your request",
          "Please try again, rephrase, or reach out if it keeps failing.",
        ]
      : [
          "This session could not recover from an error",
          scope.followUp ?? `Start a new ${scope.restart} to continue.`,
        ];
  const fixableHint = ending.error?.hint;
  if (
    ending.error !== undefined &&
    fixableHint !== undefined &&
    options?.formatFixable !== undefined
  ) {
    return options.formatFixable({
      error: ending.error,
      hint: fixableHint,
      introduction: opening,
      ...(scope !== "turn" && { followUp: next }),
    });
  }
  const hint = formatErrorHint(errorHintOf(ending.error));
  const errorId = ending.error?.id;
  const errorIdLine = errorId
    ? (options?.formatErrorId?.(errorId) ?? `Error id: ${errorId}`)
    : undefined;
  return [`${opening}${hint}.`, next, ...(errorIdLine ? [errorIdLine] : [])].join("\n\n");
}
