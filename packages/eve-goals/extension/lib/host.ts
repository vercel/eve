import type { ToolContext } from "eve/tools";
import type { GoalChannels, GoalProgressEvent, GoalStateValue } from "./goal-progress.ts";
import type { GoalBundleSubject } from "./goal-bundles.ts";
import type { GoalRecord, GoalToolRuntime } from "./goal-tools.ts";

/** Optional transport seam for posting progress or reading threads (default: no-op). */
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

export interface GoalTransportMessage {
  id?: string;
  text?: string;
  by?: { principal?: string; actor?: string };
}

export interface GoalAgentRow extends GoalBundleSubject {
  readonly id: string;
  readonly profile: string;
  readonly ownerHandle: string;
}

export interface GoalTurn {
  readonly row: GoalAgentRow;
  readonly owner: { readonly userId: string; readonly handle: string; readonly scopeId?: string };
  readonly actor: string;
  /** Optional external client (for example a team Board client) used to claim measurement tasks. */
  readonly deployment: unknown;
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
  state: GoalStateValue;
}

export interface GoalLedger {
  get(slug: string): Promise<GoalRecord | null>;
  isHalted(slug: string): Promise<boolean>;
  findSession(sessionId: string): Promise<{ goalSlug: string } | null>;
  reopenSession(sessionId: string): Promise<void>;
  settleSession(sessionId: string, outcome: string): Promise<void>;
  recordUsage(input: GoalUsage): Promise<GoalUsageResult>;
  nextSeq(slug: string): Promise<number>;
  setProgressRoot(slug: string, root: string): Promise<void>;
}

export interface GoalStoredEvent {
  readonly seq: number;
  readonly event: GoalProgressEvent;
  readonly recordedAt: string;
}

export interface GoalAttemptClaim {
  readonly ok: boolean;
  readonly attemptId: string;
  readonly holder?: string;
}

export interface CreateGoalStoreRecord {
  readonly slug: string;
  readonly goal: string;
  readonly ownerUserId: string;
  readonly budgetUsdMicros: number;
  readonly teamId?: string;
  readonly scopeId?: string;
  readonly kickoffThread?: string;
  readonly state?: GoalStateValue;
  readonly deadlineAt?: string | null;
  readonly timeoutSec?: number;
  readonly maxExperiments?: number | null;
  readonly maxInflight?: number | null;
  readonly repo?: string | null;
  readonly metricCmd?: string | null;
  readonly clientOptions?: GoalRecord["clientOptions"];
}

/** Minimal standalone storage port for goals: pure state + append-only event log + spend ledger + attempt claims. */
export interface GoalStore extends GoalLedger {
  create(input: CreateGoalStoreRecord): Promise<GoalRecord>;
  list(ownerUserId?: string): Promise<GoalRecord[]>;
  appendEvent(slug: string, event: GoalProgressEvent): Promise<GoalStoredEvent>;
  listEvents(slug: string): Promise<GoalStoredEvent[]>;
  halt(
    slug: string,
    terminal: "completed" | "failed" | "canceled",
    reason: string,
  ): Promise<GoalRecord | null>;
  updateBudget(slug: string, budgetUsdMicros: number): Promise<GoalRecord | null>;
  registerSession(sessionId: string, goalSlug: string): Promise<void>;
  claimAttempt(slug: string, attemptId: string, holder: string): Promise<GoalAttemptClaim>;
  finalizeAttempt(
    slug: string,
    attemptId: string,
    holder: string,
    result?: string,
  ): Promise<boolean>;
}

export type GoalStreamResolver = (
  handle: string,
  slug: string,
  overrides?: Partial<GoalChannels> | null,
) => GoalChannels;

export function resolveGoalStreams(
  handle: string,
  slug: string,
  overrides?: Partial<GoalChannels> | null,
  resolver?: GoalStreamResolver,
): GoalChannels {
  if (resolver) return resolver(handle, slug, overrides);
  const base = `${handle}/goals/${slug}`;
  return {
    human: overrides?.human ?? base,
    events: overrides?.events ?? `${base}/events`,
    journal: overrides?.journal ?? `${base}/journal`,
  };
}

export function sameGoalScope(
  goal: Pick<GoalRecord, "scopeId">,
  owner: Pick<GoalTurn["owner"], "scopeId">,
): boolean {
  if (!goal.scopeId || !owner.scopeId) return true;
  return goal.scopeId === owner.scopeId;
}

/** What the goal hook needs from the service to stop work and record spend. */
export interface GoalEnforcement {
  readonly ledger: GoalLedger;
  halt(
    slug: string,
    terminal: "failed",
    reason: string,
    triggeringSessionId?: string,
  ): Promise<unknown>;
  transportFor?(goal: GoalRecord):
    | (GoalTransport & {
        me?(): Promise<{ principal?: string; actor?: string }>;
        thread?(
          id: string,
        ): Promise<{ message?: GoalTransportMessage; replies?: readonly GoalTransportMessage[] }>;
      })
    | undefined;
  ownerHandleFor(goal: GoalRecord): string | undefined | Promise<string | undefined>;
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
  resolveStreams?: GoalStreamResolver;
  /** Reads the cost and tokens of a root session's usage event; `null` when there is nothing to count. */
  readUsage(
    data: unknown,
    ctx: { readonly session: unknown },
  ): {
    sessionId: string;
    idempotencyKey: string;
    counts: Omit<GoalUsage, "idempotencyKey" | "goalSlug" | "sessionId">;
  } | null;
  now?(): Date;
}

/** Everything the goals extension needs from the service that mounts it. */
export interface GoalsHost {
  turnOf(ctx: ToolContext): Promise<GoalTurn>;
  findAgent(agentId: string): Promise<GoalAgentRow | null>;
  /** Optional transport client acting as the turn's agent, limited to one channel. */
  transportFor?(turn: GoalTurn, channel: string): GoalTransport & Record<string, any>;
  resolveStreams?: GoalStreamResolver;
  verifierActor(agentId: string, journalChannel: string): Promise<string | undefined>;
  runtime(): GoalToolRuntime | undefined;
  /** Runs one goal operation for the person behind the turn, after the service checks they own the goal. */
  runOperation(
    id: GoalOperationId,
    input: unknown,
    ctx: ToolContext,
  ): Promise<Record<string, unknown>>;
  readonly enforcement: GoalEnforcement;
}
