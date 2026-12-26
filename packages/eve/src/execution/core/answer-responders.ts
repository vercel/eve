import type { ContextContainer } from "#context/container.js";
import { AnswerRespondersKey } from "#context/keys.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import type { SessionAuthContext } from "#shared/session-types.js";

export function recordAnswerResponders(
  ctx: Pick<ContextContainer, "get" | "set">,
  view: Pick<SessionView, "interactions" | "responses">,
  answers: readonly {
    readonly interactionId: string;
    readonly responder?: SessionAuthContext | null;
    readonly responseId: string;
  }[],
  defaultResponder: SessionAuthContext | null,
): void {
  if (answers.length === 0) return;
  const map = new Map<string, SessionAuthContext | null>(
    Object.entries(ctx.get(AnswerRespondersKey) ?? {}),
  );
  const liveIds = new Set(
    Object.values(view.responses)
      .filter((r) => view.interactions[r.interactionId]?.status === "open")
      .map((r) => r.responseId),
  );
  for (const a of answers) {
    map.set(a.responseId, a.responder !== undefined ? a.responder : defaultResponder);
    if (view.interactions[a.interactionId]?.status === "open") liveIds.add(a.responseId);
  }
  const kept: [string, SessionAuthContext | null][] = [];
  const closed: [string, SessionAuthContext | null][] = [];
  for (const entry of map) (liveIds.has(entry[0]) ? kept : closed).push(entry);
  ctx.set(AnswerRespondersKey, Object.fromEntries([...kept, ...closed.slice(-32)]));
}
