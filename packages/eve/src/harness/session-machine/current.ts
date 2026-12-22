import { contextStorage } from "#context/container.js";
import type { ContextReader } from "#context/key.js";
import type { HarnessSessionBase, SessionPublication, SessionStateMap } from "#harness/types.js";
import type { SessionProjection } from "#protocol/session-projection.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { eventsOf } from "#harness/publication.js";
import { cascade } from "#harness/session-machine/cascade.js";
import { advanceProjection, saveProjection } from "#kernel/projection.js";
import { checkStreamLineIfRegistered } from "#protocol/session-events/checker-hook.js";
import { commitOf } from "./commit.js";
import type { StoredLine } from "#protocol/session-events/envelope.js";
import { linesOf } from "#protocol/session-lines.js";
import { copyView, foldLine } from "#protocol/session-projection/fold.js";
import type { SessionView as PublicSessionView } from "#protocol/session-projection/tables.js";
import { checksSessionEvents } from "#shared/dev-checks.js";
import { eveGlobal } from "#shared/eve-global.js";
import { storedProjection } from "./view.js";

export { advanceProjection as advance, saveProjection };

export function checkFoldedLine(view: PublicSessionView, line: StoredLine, position: number): void {
  if (!checksSessionEvents() || !("facts" in line)) return;
  checkStreamLineIfRegistered(view, line, position);
}

const liveProjections = eveGlobal(
  "eve.session-machine.live-projections",
  () => new WeakMap<ContextReader, { projection: SessionProjection }>(),
);
const appliedSessions = eveGlobal(
  "eve.session-machine.applied-sessions",
  () => new WeakMap<ContextReader, HarnessSessionBase>(),
);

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

export function liveProjection(ctx: ContextReader | undefined): SessionProjection | undefined {
  return ctx === undefined ? undefined : liveProjections.get(ctx)?.projection;
}

export function currentProjection(ctx: ContextReader | undefined): SessionProjection {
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

export function previewPublication(
  ctx: ContextReader,
  publication: SessionPublication,
): { readonly publication: SessionPublication; readonly view: PublicSessionView } {
  const live = liveProjections.get(ctx);
  if (live === undefined) throw new Error("Session lifecycle requires an initialized projection.");
  const events = cascade(live.projection.view, eventsOf(publication));
  const view = copyView(live.projection.view);
  let position = view.position;
  for (const line of linesOf(events, new Date().toISOString())) {
    if ("facts" in line) foldLine(view, line, position, { retention: "operational" });
    position += 1;
  }
  return {
    publication: Array.isArray(publication) ? commitOf(events) : publication,
    view,
  };
}

export function foldPublication(
  ctx: ContextReader,
  publication: SessionPublication,
): SessionPublication {
  const live = liveProjections.get(ctx);
  if (live === undefined) throw new Error("Session lifecycle requires an initialized projection.");
  const events = cascade(live.projection.view, eventsOf(publication));
  live.projection = foldCascadedEvents(live.projection, events, new Date().toISOString());
  return Array.isArray(publication) ? commitOf(events) : publication;
}

export function foldPublishedEvents(
  projection: SessionProjection,
  events: readonly SessionEvent[],
  timestamp: string,
): SessionProjection {
  return foldCascadedEvents(projection, cascade(projection.view, events), timestamp);
}

function foldCascadedEvents(
  projection: SessionProjection,
  events: readonly SessionEvent[],
  timestamp: string,
): SessionProjection {
  let current = projection;
  for (const line of linesOf(events, timestamp)) {
    const position = current.view.position;
    checkFoldedLine(current.view, line, position);
    const lineEvents = "facts" in line ? line.facts : [line.progress];
    current = advanceProjection(current, line, position, lineEvents);
  }
  return current;
}
