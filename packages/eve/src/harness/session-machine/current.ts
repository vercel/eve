import { contextStorage } from "#context/container.js";
import type { ContextReader } from "#context/key.js";
import type { HarnessSessionBase, SessionPublication, SessionStateMap } from "#harness/types.js";
import type { SessionProjection } from "#protocol/session-projection.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { eventsOf } from "#harness/publication.js";
import { cascade } from "#harness/session-machine/cascade.js";
import type { StoredLine } from "#protocol/session-events/envelope.js";
import type { SessionView as PublicSessionView } from "#protocol/session-projection/tables.js";
import {
  advanceProjection,
  checkFoldedLine,
  foldEvents,
  saveProjection,
} from "#kernel/projection.js";
import { storedProjection } from "./view.js";

export { advanceProjection as advance, checkFoldedLine, saveProjection };

const liveProjections = new WeakMap<ContextReader, { projection: SessionProjection }>();
const appliedSessions = new WeakMap<ContextReader, HarnessSessionBase>();

export function enterSessionProjection(
  ctx: ContextReader,
  state: SessionStateMap | undefined,
): void {
  liveProjections.set(ctx, { projection: storedProjection(state) });
}

export function enterSessionProjectionAt(
  ctx: ContextReader,
  projection: SessionProjection | undefined,
): void {
  liveProjections.set(ctx, { projection: projection ?? storedProjection(undefined) });
}

export function ensureSessionProjection(
  ctx: ContextReader,
  state: SessionStateMap | undefined,
): void {
  if (!liveProjections.has(ctx)) enterSessionProjection(ctx, state);
}

export function liveProjection(
  ctx: ContextReader | undefined = contextStorage.getStore(),
): SessionProjection | undefined {
  return ctx === undefined ? undefined : liveProjections.get(ctx)?.projection;
}

export function currentProjection(
  ctx: ContextReader | undefined = contextStorage.getStore(),
): SessionProjection {
  const live = ctx === undefined ? undefined : liveProjections.get(ctx);
  if (live === undefined) throw new Error("Session lifecycle requires an initialized projection.");
  return live.projection;
}

export function projectionFor(
  ctx: ContextReader,
  state: SessionStateMap | undefined,
): SessionProjection {
  return liveProjections.get(ctx)?.projection ?? storedProjection(state);
}

export function nextLinePosition(ctx: ContextReader): number {
  return currentProjection(ctx).view.position;
}

export function recordPublishedLine(
  ctx: ContextReader,
  line: StoredLine,
  position: number,
  events: readonly SessionEvent[],
): void {
  const live = liveProjections.get(ctx);
  if (live === undefined)
    throw new Error("Session publication requires an initialized projection.");
  live.projection = advanceProjection(live.projection, line, position, events);
}

export function enteredView(ctx: ContextReader): PublicSessionView | undefined {
  return liveProjections.get(ctx)?.projection.view;
}

export function currentView(
  ctx: ContextReader | undefined = contextStorage.getStore(),
): PublicSessionView {
  return currentProjection(ctx).view;
}

export function recordAppliedSession(ctx: ContextReader, session: HarnessSessionBase): void {
  appliedSessions.set(ctx, session);
}

export function appliedSession<T extends HarnessSessionBase>(ctx: ContextReader): T | undefined {
  return appliedSessions.get(ctx) as T | undefined;
}

export function saveSessionProjection<T extends HarnessSessionBase>(
  session: T,
  ctx: ContextReader,
): T {
  return saveProjection(session, currentProjection(ctx));
}

export interface StepProjection {
  read(): SessionProjection;
  record(publication: SessionPublication): void;
}

export function stepProjection(
  ctx: ContextReader,
  state: SessionStateMap | undefined,
): StepProjection {
  ensureSessionProjection(ctx, state);
  return {
    read: () => currentProjection(ctx),
    record: (publication) => foldPublication(ctx, publication),
  };
}

export function foldPublication(ctx: ContextReader, publication: SessionPublication): void {
  const live = liveProjections.get(ctx);
  if (live === undefined) throw new Error("Session lifecycle requires an initialized projection.");
  const events = cascade(live.projection.view, eventsOf(publication));
  live.projection = foldEvents(live.projection, events);
}
