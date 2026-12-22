import { isRetriedStep } from "#execution/hosts.js";
import { type ContextContainer } from "#context/container.js";
import { withContextScope } from "#execution/session/step-scope/run-step.js";
import { deserializeContext, serializeContext } from "#runtime/sessions/serialize-context.js";
import {
  createDurableSessionState,
  readDurableSession,
  type DurableSession,
  type DurableSessionState,
} from "#execution/durable-session-store.js";
import { reconcileSessionContinuationToken } from "#execution/reconcile-session-continuation-token.js";
import { hydrateDurableSession } from "#execution/session.js";
import { joinCommits, dropClosedRecords } from "#harness/session-machine/commit.js";
import {
  currentProjection,
  enterSessionProjection,
  nextLinePosition,
  saveSessionProjection,
} from "#harness/session-machine/current.js";
import { validateHarnessModelMessages, type HarnessModelMessage } from "#harness/messages.js";
import {
  type HandleEventFn,
  type HarnessSession,
  type HarnessSessionBase,
  type SessionPublication,
} from "#harness/types.js";
import { bindSessionInstrumentation } from "#instrumentation/runtime.js";
import { type SessionProjection } from "#protocol/session-projection.js";
import { sessionAgent } from "#definitions/agent.js";

import { readOrphanedLines } from "./orphaned-lines.js";
import { openSessionEventPublisher, type SessionEventOrigin } from "./session-publisher.js";

export interface SessionStepInput {
  readonly serializedContext: Record<string, unknown>;
  readonly sessionState: DurableSessionState;
  readonly sessionWritable: WritableStream<Uint8Array>;
}

export interface SessionHistoryStepInput extends SessionStepInput {
  readonly history: HarnessModelMessage[];
}

export type Entered<I extends object> = Omit<I, "rerun"> & {
  readonly rerun: boolean;
};

export type SessionStepState = Entered<SessionStepInput>;

export type SessionHistoryStepState = Entered<SessionHistoryStepInput>;

export function enterSessionStep<I extends object>(input: I): Entered<I> {
  return { ...input, rerun: isRetriedStep() };
}

export interface PublishedSessionEvents {
  readonly serializedContext: Record<string, unknown>;
  readonly sessionState: DurableSessionState;
}

export async function publishSessionEvents(
  target: SessionStepState,
  publications: readonly SessionPublication[],
  options?: { readonly canCancelTurn?: boolean; readonly sandbox?: boolean },
): Promise<PublishedSessionEvents & { readonly cancelled: boolean }> {
  let cancelled = false;
  const published = await publishEventsFromStep(
    target,
    "own",
    joinCommits(publications),
    options?.canCancelTurn
      ? () => {
          cancelled = true;
        }
      : undefined,
    options?.sandbox,
  );
  return { ...published, cancelled };
}

async function publishEventsFromStep(
  target: SessionStepState,
  origin: SessionEventOrigin,
  publications: readonly SessionPublication[],
  cancelTurn?: () => void,
  sandbox?: boolean,
): Promise<PublishedSessionEvents> {
  const published = publications.filter((entry) => !Array.isArray(entry) || entry.length > 0);
  if (published.length === 0) {
    return { serializedContext: target.serializedContext, sessionState: target.sessionState };
  }
  const restored = await restoreSessionStep(target);
  return (
    await publishFromSessionStep(restored, {
      cancelTurn,
      origin,
      ...(sandbox !== undefined && { sandbox }),
      async publish(emit) {
        for (const publication of published) await emit(publication);
      },
    })
  ).published;
}

export interface RestoredSessionStep {
  readonly ctx: ContextContainer;
  readonly durableSession: DurableSession;
  readonly sessionWritable: WritableStream<Uint8Array>;
  readonly rerun: boolean;
}

export interface RestoredSessionHistoryStep extends RestoredSessionStep {
  readonly history: HarnessModelMessage[];
}

export async function restoreSessionStep(step: SessionStepState): Promise<RestoredSessionStep> {
  return {
    ctx: await deserializeContext(step.serializedContext),
    durableSession: readDurableSession(step.sessionState),
    sessionWritable: step.sessionWritable,
    rerun: step.rerun,
  };
}

export interface SessionStepPublication<T, R, S extends HarnessSessionBase = HarnessSessionBase> {
  readonly cancelTurn?: () => void;
  readonly origin: SessionEventOrigin;
  readonly inputSource?: string;
  readonly sandbox?: boolean;
  publish(emit: HandleEventFn, session: S): Promise<T>;
  updateSession?(session: S, published: T): SessionUpdate<R, S>;
}

export interface SessionUpdate<R, S extends HarnessSessionBase = HarnessSessionBase> {
  readonly session: S;
  readonly result?: R;
}

export async function publishFromSessionStep<T, R = undefined>(
  step: RestoredSessionHistoryStep,
  publication: SessionStepPublication<T, R, HarnessSession>,
): Promise<{
  readonly published: PublishedSessionEvents & { readonly history: HarnessModelMessage[] };
  readonly result: R | undefined;
}>;
export async function publishFromSessionStep<T, R = undefined>(
  step: RestoredSessionStep,
  publication: SessionStepPublication<T, R>,
): Promise<{ readonly published: PublishedSessionEvents; readonly result: R | undefined }>;
export async function publishFromSessionStep<T, R>(
  step: RestoredSessionStep & { readonly history?: HarnessModelMessage[] },
  publication: SessionStepPublication<T, R>,
): Promise<{
  readonly published: PublishedSessionEvents & { readonly history?: HarnessModelMessage[] };
  readonly result: R | undefined;
}> {
  const { ctx } = step;
  const scoped = await publishInSessionScope(step, publication);
  const update: SessionUpdate<R> = publication.updateSession?.(scoped.session, scoped.result) ?? {
    session: scoped.session,
  };
  const projection = readSessionProjection(ctx);
  const session = reconcileSessionContinuationToken(
    ctx,
    saveSessionProjection(dropClosedRecords(update.session, projection), ctx),
  );
  return {
    published: {
      serializedContext: serializeContext(ctx),
      sessionState: createDurableSessionState({ session }),
      ...("history" in session && { history: session.history as HarnessModelMessage[] }),
    },
    result: update.result,
  };
}

async function publishInSessionScope<T>(
  step: RestoredSessionStep & { readonly history?: HarnessModelMessage[] },
  publication: SessionStepPublication<T, unknown>,
): Promise<{ readonly result: T; readonly session: HarnessSessionBase }> {
  const { ctx } = step;
  enterSessionProjection(ctx, step.durableSession.state);
  const orphaned = await readOrphanedLines({
    rerun: step.rerun,
    sessionId: step.durableSession.sessionId,
    position: nextLinePosition(ctx),
    sessionWritable: step.sessionWritable,
  });
  const hydrated = hydrateDurableSession(step.durableSession);
  const session =
    step.history === undefined
      ? hydrated
      : { ...hydrated, history: validateHarnessModelMessages(step.history) };
  const instrumentation = bindSessionInstrumentation({
    agentName: sessionAgent(ctx).id,
    ctx,
    rootSessionId: session.rootSessionId ?? session.sessionId,
    sessionId: session.sessionId,
  });

  const publisher = openSessionEventPublisher({
    cancelTurn: publication.cancelTurn,
    ctx,
    inputSource: publication.inputSource,
    orphaned,
    origin: publication.origin,
    sessionWritable: step.sessionWritable,
  });
  try {
    return await withContextScope(
      ctx,
      session,
      async (enrichedSession) => {
        const emit =
          instrumentation?.createHandleEvent({
            handleEvent: publisher.publish,
            relayed: publication.origin === "relayed",
          }) ?? publisher.publish;
        const result = await publication.publish(emit, enrichedSession);
        await publisher.finish();
        return { result, session: enrichedSession };
      },
      {
        drain: publisher.drain,
        ...(publication.sandbox !== undefined && { sandbox: publication.sandbox }),
      },
    );
  } finally {
    await instrumentation?.flush();
    await publisher.release();
  }
}

export function readSessionProjection(ctx: ContextContainer): SessionProjection {
  return currentProjection(ctx);
}
