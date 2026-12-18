import { errorInfoOf } from "#harness/facts.js";
import { publishTerminalSessionEvent } from "#execution/publish-session-events.js";
import { withConfirmedFailureWrites } from "#hosts/workflow/runtime/session-stream.js";
import type { TokenUsage } from "#shared/token-usage.js";
import { summarizeFailure } from "#execution/failure-summary.js";
import { createLogger } from "#context/logging.js";
import type { SessionProjection } from "#protocol/session-projection.js";
import type { DurableSessionState } from "#execution/durable-session-store.js";

const log = createLogger("execution.workflow-entry");

export async function emitTerminalSessionFailureStep(input: {
  readonly error: unknown;
  readonly sessionWritable: WritableStream<Uint8Array>;
  readonly serializedContext: Record<string, unknown>;
  readonly turnId?: string;
  readonly usage: TokenUsage | undefined;
  readonly projection?: SessionProjection;
  readonly sessionState?: DurableSessionState;
}): Promise<void> {
  "use step";

  const { code, details, message } = summarizeFailure(input.error, "WORKFLOW_EXECUTION_FAILED");
  const sessionId =
    (input.serializedContext["eve.sessionId"] as string | undefined) ??
    input.sessionState?.sessionId ??
    "";
  log.error("workflow loop threw — ending the session failed", {
    sessionId,
    errorId: typeof details.errorId === "string" ? details.errorId : undefined,
    code,
  });

  await withConfirmedFailureWrites(sessionId, input.sessionWritable, (sessionWritable) =>
    publishTerminalSessionEvent({
      ending: {
        cause: input.turnId === undefined ? undefined : { turnId: input.turnId },
        error: errorInfoOf({ code, details, message }),
        outcome: "failed",
      },
      errorId: typeof details.errorId === "string" ? details.errorId : undefined,
      projection: input.projection,
      sessionState: input.sessionState,
      serializedContext: input.serializedContext,
      sessionWritable,
      turnId: input.turnId,
    }),
  );
}
