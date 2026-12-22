import { SandboxKey } from "#context/keys.js";
import { withContextScope } from "#execution/session/step-scope/run-step.js";
import { deserializeContext } from "#runtime/sessions/serialize-context.js";
import {
  readDurableSession,
  replaceDurableSessionSnapshot,
  type DurableSessionState,
} from "#execution/durable-session-store.js";
import { enterSessionStep, publishSessionEvents } from "#execution/publish-session-events.js";
import type { EnsuredSandboxAccess } from "#runtime/sandbox/ensure.js";
import { hydrateDurableSession } from "#execution/session.js";
import type { SessionStateTransition } from "#execution/session/state-delta.js";
import { withSessionStateDelta } from "#execution/session/step-state-delta.js";
import { createLogger } from "#context/logging.js";
import { commitSandboxStoppedFact } from "#harness/session-machine/sandbox.js";
import { storedProjection } from "#harness/session-machine/view.js";
import type { SandboxStoppedData } from "#protocol/session-events/families/sandbox.js";
import {
  clearSandboxRunning,
  recordPendingSandboxStopReason,
  recordReportedSandboxSession,
} from "#sandbox/state.js";

const log = createLogger("execution.session.idle-sandbox");

const IDLE_STOP_TIMEOUT_MS = 120_000;

async function withinIdleStopTimeout<T>(stop: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error(
        `The sandbox provider did not stop the idle sandbox within ${IDLE_STOP_TIMEOUT_MS / 1000} seconds.`,
      );
      controller.abort(error);
      reject(error);
    }, IDLE_STOP_TIMEOUT_MS);
  });
  try {
    return await Promise.race([stop(controller.signal), timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

interface IdleSandboxInput {
  readonly serializedContext: Record<string, unknown>;
  readonly sessionState: DurableSessionState;
  readonly sessionWritable?: WritableStream<Uint8Array>;
}

export async function stopIdleSessionSandboxStep(
  input: IdleSandboxInput,
): Promise<SessionStateTransition> {
  "use step";
  return await withSessionStateDelta(input, stopIdleSessionSandbox);
}
stopIdleSessionSandboxStep.maxRetries = 0;

async function stopIdleSessionSandbox(input: IdleSandboxInput): Promise<{
  readonly serializedContext?: Record<string, unknown>;
  readonly sessionState: DurableSessionState;
}> {
  const durable = readDurableSession(input.sessionState);
  let stopped: SandboxStoppedData | undefined;
  let stopCompleted = false;
  try {
    const ctx = await deserializeContext(input.serializedContext);
    await withContextScope(ctx, hydrateDurableSession(durable), async (session) => {
      const access = ctx.get(SandboxKey) as EnsuredSandboxAccess | undefined;
      if (access !== undefined) {
        stopped = await withinIdleStopTimeout((signal) => access.stopIdle({ signal }));
        stopCompleted = true;
      }
      return { result: undefined, session };
    });
  } catch (error) {
    log.warn("failed to stop an idle session sandbox; the provider's own timeout still applies", {
      error,
      sessionId: input.sessionState.sessionId,
    });
  }
  let serializedContext = input.serializedContext;
  let sessionState = input.sessionState;
  let publishedStopped = false;
  if (
    stopped !== undefined &&
    input.sessionWritable !== undefined &&
    storedProjection(durable.state).view.session.status === "open"
  ) {
    const prePublishSandboxState = recordReportedSandboxSession(
      clearSandboxRunning(durable.sandboxState),
      stopped.usage.providerSessionId,
    );
    const prePublishState = replaceDurableSessionSnapshot({
      session: { ...durable, sandboxState: prePublishSandboxState },
      state: sessionState,
    });
    try {
      const published = await publishSessionEvents(
        enterSessionStep({
          serializedContext,
          sessionState: prePublishState,
          sessionWritable: input.sessionWritable,
        }),
        [commitSandboxStoppedFact(stopped)],
      );
      serializedContext = published.serializedContext;
      sessionState = published.sessionState;
      publishedStopped = true;
    } catch (error) {
      log.warn("failed to record sandbox usage after idle stop", {
        error,
        sessionId: input.sessionState.sessionId,
      });
    }
  }
  if (publishedStopped) {
    return { serializedContext, sessionState };
  }
  const latest = readDurableSession(sessionState);
  const cleared = clearSandboxRunning(latest.sandboxState);
  const nextSandboxState = stopCompleted
    ? recordPendingSandboxStopReason(cleared, "idle")
    : cleared;
  return {
    serializedContext,
    sessionState: replaceDurableSessionSnapshot({
      session: { ...latest, sandboxState: nextSandboxState },
      state: sessionState,
    }),
  };
}
