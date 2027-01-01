import { type ControlDelivery, type Commit, type HandleEventFn } from "#harness/types.js";
import { type ContextContainer, contextStorage } from "#context/container.js";
import { forgetSessionLive } from "#definitions/cached-slot.js";
import {
  AuthKey,
  InitiatorAuthKey,
  ParentSessionKey,
  SessionKey,
  SteeredByKey,
} from "#context/keys.js";
import { deserializeContext } from "#execution/session/serialize-context.js";
import { revokeOpenSignInCallbackSecrets } from "#execution/connections/sign-in-secret.js";
import { readDurableSession, type DurableSessionState } from "#execution/durable-session-store.js";
import { readHitlState } from "#harness/hitl/index.js";
import { createLineCommitter } from "#harness/session-machine/lines.js";
import { enterSessionProjectionAt } from "#harness/session-machine/current.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { bindSessionInstrumentation } from "#instrumentation/runtime.js";
import { createLogger } from "#context/logging.js";
import { type SessionProjection } from "#protocol/session-projection.js";
import { type Cause, type ErrorInfo } from "#protocol/session-events/envelope.js";
import { type ControlSettlement } from "#harness/facts.js";
import { endSession } from "#harness/session-machine/deliveries.js";
import { sessionAgent } from "#definitions/agent.js";

import { reconcilePublishedSessionLines } from "./orphaned-lines.js";
import {
  openSessionEventPublisher,
  openSessionEventWriter,
  type SessionEventPublisher,
} from "./session-publisher.js";

const log = createLogger("execution.publish-session-events");

export interface SessionEnding {
  readonly outcome: "completed" | "failed";
  readonly settles?: readonly ControlSettlement[];
  readonly cause?: Cause;
  readonly control?: ControlDelivery;
  readonly error?: ErrorInfo;
}

export interface TerminalSessionEventHost {
  readonly assertSessionAnchorKeyAvailable: (sessionId: string) => Promise<void>;
  readonly isOwnerDeploymentDeletedError: (error: unknown) => boolean;
}

export interface TerminalSessionEventInput {
  readonly errorId?: string;
  readonly ending: SessionEnding;
  readonly serializedContext: Record<string, unknown>;
  readonly sessionState?: DurableSessionState;
  readonly sessionWritable: WritableStream<Uint8Array>;
  readonly turn?: { readonly id: string; readonly sequence: number };
  readonly turnId?: string;
  readonly projection?: SessionProjection;
}

export async function publishTerminalSessionEventWithHost(
  input: TerminalSessionEventInput,
  host: TerminalSessionEventHost,
): Promise<void> {
  const sessionId =
    (input.serializedContext["eve.sessionId"] as string | undefined) ??
    input.sessionState?.sessionId ??
    "";
  if (sessionId.length > 0) forgetSessionLive(sessionId);
  const fields = { errorId: input.errorId, sessionId };
  const type = "session.ended";
  let projection =
    input.projection ??
    (input.sessionState === undefined
      ? undefined
      : storedProjection(readDurableSession(input.sessionState).state));
  try {
    await host.assertSessionAnchorKeyAvailable(sessionId);
    projection = await reconcilePublishedSessionLines(projection, sessionId);
  } catch (error) {
    if (host.isOwnerDeploymentDeletedError(error)) {
      log.warn(`skipping terminal ${type} event: the session anchor deployment was deleted`, {
        ...fields,
        error,
      });
      return;
    }
    log.error(`failed to prepare terminal ${type} event`, {
      ...fields,
      error,
    });
    throw error;
  }
  await revokeOpenSignInCallbackSecrets(
    projection.view,
    input.sessionState === undefined
      ? undefined
      : readHitlState(readDurableSession(input.sessionState).state).signIns,
  );
  let ctx: ContextContainer;
  let publisher: SessionEventPublisher;
  try {
    ctx = await deserializeContext(input.serializedContext);
    enterSessionProjectionAt(ctx, projection);
    publisher = openSessionEventPublisher({
      ctx,
      origin: "own",
      sessionWritable: input.sessionWritable,
    });
  } catch (error) {
    log.error(`failed to restore context for terminal ${type} event`, { ...fields, error });
    if (projection.view.session.status === "ended") {
      try {
        await openSessionEventWriter(input.sessionWritable).close();
      } catch {}
      return;
    }
    const ended = endSession(projection, input.ending);
    await writeUnroutedSessionEvent(input.sessionWritable, projection, ended).catch((writeError) =>
      log.error(`failed to write terminal ${type} event`, { ...fields, error: writeError }),
    );
    return;
  }

  if (projection.view.session.status === "ended") {
    try {
      await publisher.writer.close();
    } catch {
    } finally {
      await publisher.release();
    }
    return;
  }

  const auth = ctx.get(AuthKey) ?? null;
  const steeredBy = ctx.get(SteeredByKey);
  ctx.setVirtualContext(SessionKey, {
    auth: {
      current: auth,
      initiator: ctx.get(InitiatorAuthKey) ?? auth,
      ...(steeredBy !== undefined && steeredBy.length > 0 && { steeredBy }),
    },
    parent: ctx.get(ParentSessionKey),
    sessionId,
    turn: input.turn ?? { id: "turn_0", sequence: 0 },
  });

  const publish: HandleEventFn = async (event) => {
    await publisher.emit(event, { close: true });
  };
  let instrumentation: ReturnType<typeof bindSessionInstrumentation>;
  try {
    instrumentation = bindSessionInstrumentation({
      agentName: sessionAgent(ctx).id,
      ctx,
      rootSessionId: ctx.get(ParentSessionKey)?.rootSessionId ?? sessionId,
      sessionId,
    });
  } catch (error) {
    log.error(`failed to bind instrumentation for terminal ${type} event`, { ...fields, error });
  }
  const emit = instrumentation?.createHandleEvent({ handleEvent: publish }) ?? publish;
  try {
    await contextStorage.run(ctx, () => emit(endSession(projection, input.ending)));
  } catch (error) {
    if (host.isOwnerDeploymentDeletedError(error)) {
      log.warn(`skipping terminal ${type} event: the session anchor deployment was deleted`, {
        ...fields,
        error,
      });
    } else {
      log.error(`failed to publish terminal ${type} event`, { ...fields, error });
    }
  } finally {
    await publisher.release();
    try {
      await instrumentation?.flush();
    } catch (error) {
      log.error(`failed to flush instrumentation after terminal ${type} event`, {
        ...fields,
        error,
      });
    }
  }
}

async function writeUnroutedSessionEvent(
  sessionWritable: WritableStream<Uint8Array>,
  projection: SessionProjection,
  commit: Commit,
): Promise<void> {
  const lines = (await createLineCommitter()).commit(
    projection.view,
    commit,
    projection.view.position,
  );
  const writer = openSessionEventWriter(sessionWritable);
  try {
    for (const { bytes } of lines) await writer.write(bytes);
    await writer.close();
  } finally {
    writer.release();
  }
}
