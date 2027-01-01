import type { Principal } from "#protocol/session-events/envelope.js";
import type { SessionAuthContext } from "#shared/session-types.js";

/** Category of external input or background work an active turn is currently waiting on. */
export type ActiveTurnWaitKind = "approval" | "question" | "sign_in" | "tasks";

/** Token-free summary of one working detached task owned by an active turn. */
export interface ActiveTurnTaskSummary {
  /** Task identifier. */
  readonly id: string;
  /** Tool or subagent name backing the task. */
  readonly tool: string;
  /** Optional human-readable label for the task. */
  readonly label?: string;
}

/**
 * Read-only, token-free snapshot of a session's active turn state.
 *
 * Exposes caller and steerer principals, wait categories, and working task summaries without
 * leaking auth tokens, raw attributes, tool inputs or outputs, or private messages.
 */
export interface ActiveTurnSnapshot {
  /** Whether the session is idle, actively running a turn, or paused awaiting input or tasks. */
  readonly status: "idle" | "running" | "paused";
  /** Active turn identifier when `status` is `"running"` or `"paused"`. */
  readonly turnId?: string;
  /** Principal that initiated the active turn, `null` when unauthenticated, or `undefined` when idle or truncated. */
  readonly caller?: Principal | null;
  /** Distinct non-caller principals whose messages joined the active turn via steering. */
  readonly steeredBy?: readonly Principal[];
  /** Categories of open waits currently holding the active turn. */
  readonly waitingOn?: readonly ActiveTurnWaitKind[];
  /** Working detached tasks belonging to the active turn. */
  readonly workingTasks?: readonly ActiveTurnTaskSummary[];
  /** Set when the bounded event-stream read did not reach `turn.started` for the active turn. */
  readonly truncated?: true;
}

export const IDLE_ACTIVE_TURN: ActiveTurnSnapshot = { status: "idle" };

const WAIT_KIND_ORDER: readonly ActiveTurnWaitKind[] = ["approval", "question", "sign_in", "tasks"];

export function normalizePrincipal(principal: Principal | null | undefined): Principal | null {
  if (principal === null || principal === undefined || principal.type === "anonymous") {
    return null;
  }
  return principal.issuer === undefined
    ? { id: principal.id, type: principal.type }
    : { id: principal.id, issuer: principal.issuer, type: principal.type };
}

export function authToPrincipal(auth: SessionAuthContext | null | undefined): Principal | null {
  if (auth === null || auth === undefined || auth.principalType === "anonymous") {
    return null;
  }
  return auth.issuer === undefined
    ? { id: auth.principalId, type: auth.principalType }
    : { id: auth.principalId, issuer: auth.issuer, type: auth.principalType };
}

export function principalIdentityKey(principal: Principal): string {
  return JSON.stringify([principal.issuer ?? null, principal.type, principal.id]);
}

export function waitKindOfInteraction(kind: string): ActiveTurnWaitKind | undefined {
  switch (kind) {
    case "approval":
    case "budget":
      return "approval";
    case "question":
      return "question";
    case "sign-in":
      return "sign_in";
    default:
      return undefined;
  }
}

export function orderWaitKinds(
  kinds: ReadonlySet<ActiveTurnWaitKind>,
): readonly ActiveTurnWaitKind[] | undefined {
  if (kinds.size === 0) return undefined;
  const ordered = WAIT_KIND_ORDER.filter((kind) => kinds.has(kind));
  return ordered.length > 0 ? ordered : undefined;
}

export interface SteeredByEntry {
  readonly canClear?: boolean;
  readonly kind: "message" | "question-answer";
  readonly principal: Principal | null | undefined;
}

export function foldSteeredBy(
  entries: readonly SteeredByEntry[],
  caller: Principal | null,
): readonly Principal[] | undefined {
  const callerKey = caller !== null ? principalIdentityKey(caller) : undefined;
  const seen = new Set<string>();
  const result: Principal[] = [];
  for (const entry of entries) {
    const normalized = normalizePrincipal(entry.principal);
    if (normalized === null) continue;
    const key = principalIdentityKey(normalized);
    if (entry.kind === "question-answer") {
      if (callerKey === undefined || key === callerKey) continue;
    } else if (key === callerKey) {
      if (entry.canClear !== false) {
        seen.clear();
        result.length = 0;
      }
      continue;
    }
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(normalized);
  }
  return result.length > 0 ? result : undefined;
}

export function dedupeSteeredBy(
  principals: readonly (Principal | null | undefined)[],
  caller: Principal | null | undefined,
): readonly Principal[] | undefined {
  const callerKey = caller != null ? principalIdentityKey(caller) : undefined;
  const seen = new Set<string>();
  const result: Principal[] = [];
  for (const candidate of principals) {
    const normalized = normalizePrincipal(candidate);
    if (normalized === null) continue;
    const key = principalIdentityKey(normalized);
    if (key === callerKey || seen.has(key)) continue;
    seen.add(key);
    result.push(normalized);
  }
  return result.length > 0 ? result : undefined;
}

export function nonEmptyLabel(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}
