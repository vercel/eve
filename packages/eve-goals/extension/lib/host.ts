import type { ToolContext } from "eve/tools";
import type { GoalRecord, GoalState } from "./goal-tools-core.ts";
/** Transport adapter for publishing goal threads and lifecycle updates (e.g. Board). */
export interface GoalTransport {
  post(
    channel: string,
    input: { text: string; labels?: Record<string, string>; id?: string },
  ): Promise<unknown>;
  reply?(
    id: string,
    input: { text: string; labels?: Record<string, string>; id?: string },
  ): Promise<unknown>;
}

export interface GoalTurn {
  readonly owner: { readonly userId: string; readonly handle: string; readonly scopeId?: string };
  readonly actor: string;
  readonly sessionId: string | undefined;
  readonly channel: string | undefined;
  readonly threadId: string | undefined;
  readonly goalSlug: string | undefined;
}

export type GoalOperationId = "goal.create" | "goal.stop" | "goal.complete" | "goal.budget.update";

export interface GoalUsage {
  idempotencyKey: string;
  goalSlug: string;
  sessionId: string;
  costUsdMicros: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export interface GoalUsageResult {
  applied: boolean;
  previousSpentUsdMicros: number;
  spentUsdMicros: number;
  budgetUsdMicros: number;
  state: GoalState;
}

export interface GoalLedger {
  get(slug: string): Promise<GoalRecord | null>;
  isHalted(slug: string): Promise<boolean>;
  findSession(sessionId: string): Promise<{ goalSlug: string; outcome?: string | null } | null>;
  registerSession?(sessionId: string, goalSlug: string): Promise<void>;
  findExpiredInFlightSession?(goalSlug: string, cutoffMs: number): Promise<string | null>;
  settleSession(sessionId: string, outcome: string): Promise<void>;
  recordUsage(input: GoalUsage): Promise<GoalUsageResult>;
  appendEvent?(slug: string, event: GoalEvent): Promise<GoalStoredEvent>;
  listEvents?(slug: string): Promise<GoalStoredEvent[]>;
}

export interface GoalEvent {
  readonly type: string;
  readonly data?: Record<string, unknown>;
}

export interface GoalStoredEvent {
  readonly seq: number;
  readonly event: GoalEvent;
  readonly recordedAt: string;
}

export interface CreateGoalStoreRecord {
  readonly slug: string;
  readonly goal: string;
  readonly ownerUserId: string;
  readonly budgetUsdMicros: number;
  readonly teamId?: string;
  readonly scopeId?: string;
  readonly kickoffThread?: string;
  readonly state?: GoalState;
  readonly deadlineAt?: string | null;
  readonly repo?: string | null;
  readonly metricCmd?: string | null;
  readonly creatorSessionId?: string;
}
/** Durable ledger and session store for goal state, budget, and idempotent spend accounting. */
export interface GoalStore extends GoalLedger {
  create(input: CreateGoalStoreRecord): Promise<GoalRecord>;
  setKickoffThread?(slug: string, kickoffThread: string): Promise<void>;
  list(ownerUserId?: string): Promise<GoalRecord[]>;
  halt(
    slug: string,
    terminal: "completed" | "failed" | "canceled",
    reason: string,
  ): Promise<GoalRecord | null>;
  updateBudget(slug: string, budgetUsdMicros: number): Promise<GoalRecord | null>;
  registerSession(sessionId: string, goalSlug: string): Promise<void>;
  appendEvent(slug: string, event: GoalEvent): Promise<GoalStoredEvent>;
  listEvents(slug: string): Promise<GoalStoredEvent[]>;
}

export function sameGoalScope(
  goal: Pick<GoalRecord, "scopeId">,
  owner: Pick<GoalTurn["owner"], "scopeId">,
): boolean {
  if (!goal.scopeId || !owner.scopeId) return true;
  return goal.scopeId === owner.scopeId;
}
/** Enforcement contract consumed by the goal runtime hook. */
export interface GoalEnforcement {
  readonly ledger: GoalLedger;
  halt(
    slug: string,
    terminal: "failed",
    reason: string,
    triggeringSessionId?: string,
  ): Promise<unknown>;
  publishRootLabels?(
    goal: Pick<
      GoalRecord,
      | "slug"
      | "teamId"
      | "scopeId"
      | "kickoffThread"
      | "state"
      | "spentUsdMicros"
      | "budgetUsdMicros"
    >,
    trigger: "turn_settled" | "threshold" | "spend",
  ): Promise<unknown>;
  readUsage(
    data: unknown,
    ctx: { readonly session: unknown },
    eventId?: string,
  ):
    | {
        sessionId: string;
        idempotencyKey: string;
        counts: Omit<GoalUsage, "idempotencyKey" | "goalSlug" | "sessionId">;
        unmetered?: false;
      }
    | {
        sessionId: string;
        unmetered: true;
      }
    | null;
  now?(): Date;
}
/** Host contract wiring goal tool operations, enforcement, and optional transport. */
export interface GoalsHost {
  turnOf(ctx: ToolContext): Promise<GoalTurn>;
  transportFor?(slug: string): GoalTransport | undefined;
  runOperation(
    id: GoalOperationId,
    input: unknown,
    ctx: ToolContext,
  ): Promise<Record<string, unknown>>;
  readonly enforcement: GoalEnforcement;
}
