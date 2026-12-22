import { SandboxTerminalCleanupKey } from "#context/keys.js";
import { withContextScope } from "#execution/session/step-scope/run-step.js";
import { deserializeContext } from "#runtime/sessions/serialize-context.js";
import {
  readDurableSession,
  replaceDurableSessionSnapshot,
  type DurableSessionState,
} from "#execution/durable-session-store.js";
import { enterSessionStep, publishSessionEvents } from "#execution/publish-session-events.js";
import { hydrateDurableSession } from "#execution/session.js";
import { createLogger, logError } from "#context/logging.js";
import { commitSandboxStoppedFact } from "#harness/session-machine/sandbox.js";
import { storedProjection } from "#harness/session-machine/view.js";
import type { SandboxStoppedData } from "#protocol/session-events/families/sandbox.js";
import type { SandboxSessionEndReason } from "#sandbox/state.js";

const log = createLogger("execution.session.finalization");

export async function reportSessionSandboxCleanupFailureStep(input: {
  readonly error: unknown;
  readonly outcome: string;
  readonly sessionId: string;
}): Promise<void> {
  "use step";

  logError(log, "failed to clean up terminal session sandbox", input.error, {
    outcome: input.outcome,
    sessionId: input.sessionId,
  });
}

export async function endSessionSandboxStep(input: {
  readonly reason: SandboxSessionEndReason;
  readonly serializedContext: Record<string, unknown>;
  readonly sessionState: DurableSessionState;
  readonly sessionWritable?: WritableStream<Uint8Array>;
}): Promise<
  | {
      readonly serializedContext: Record<string, unknown>;
      readonly sessionState: DurableSessionState;
    }
  | undefined
> {
  "use step";

  const ctx = await deserializeContext(input.serializedContext);
  const durable = readDurableSession(input.sessionState);
  const session = hydrateDurableSession(durable);
  let stopped: readonly SandboxStoppedData[] = [];
  const cleaned = await withContextScope(ctx, session, async (enrichedSession) => {
    stopped = (await ctx.get(SandboxTerminalCleanupKey)?.(input.reason)) ?? [];
    return { result: undefined, session: enrichedSession };
  });
  if (
    stopped.length > 0 &&
    input.sessionWritable !== undefined &&
    storedProjection(durable.state).view.session.status === "open"
  ) {
    const cleanedState = replaceDurableSessionSnapshot({
      session: { ...durable, sandboxState: cleaned.session.sandboxState },
      state: input.sessionState,
    });
    try {
      const published = await publishSessionEvents(
        enterSessionStep({
          serializedContext: input.serializedContext,
          sessionState: cleanedState,
          sessionWritable: input.sessionWritable,
        }),
        stopped.map((data) => commitSandboxStoppedFact(data)),
        { sandbox: false },
      );
      return {
        serializedContext: published.serializedContext,
        sessionState: published.sessionState,
      };
    } catch (error) {
      logError(log, "failed to record sandbox usage at session end", error, {
        sessionId: input.sessionState.sessionId,
      });
    }
  }
  return undefined;
}
