import { HALTED_GOAL_STATES, type GoalRecord, type GoalState } from "../goal-tools-core.ts";
import type {
  CreateGoalStoreRecord,
  GoalEvent,
  GoalStore,
  GoalStoredEvent,
  GoalUsage,
  GoalUsageResult,
} from "../host.ts";
import { GoalInputError } from "../input-error.ts";

interface MemoryGoalEntry {
  record: GoalRecord;
  seq: number;
  events: GoalStoredEvent[];
  usageKeys: Set<string>;
}

/** Create an in-memory GoalStore for tests and ephemeral runs. */
export function createMemoryGoalStore(now: () => Date = () => new Date()): GoalStore {
  const goals = new Map<string, MemoryGoalEntry>();
  const sessions = new Map<string, { goalSlug: string; settled?: string }>();

  return {
    async create(input: CreateGoalStoreRecord): Promise<GoalRecord> {
      const existing = goals.get(input.slug);
      if (existing) return { ...existing.record };
      const ts = now().toISOString();
      const record: GoalRecord = {
        slug: input.slug,
        goal: input.goal,
        ownerUserId: input.ownerUserId,
        teamId: input.teamId ?? "local",
        scopeId: input.scopeId ?? "local",
        kickoffThread: input.kickoffThread ?? `local:${input.slug}`,
        state: input.state ?? "running",
        reason: null,
        budgetUsdMicros: input.budgetUsdMicros,
        spentUsdMicros: 0,
        deadlineAt: input.deadlineAt ?? null,
        createdAt: ts,
        updatedAt: ts,
        repo: input.repo ?? null,
        metricCmd: input.metricCmd ?? null,
      };
      const initialEvents: GoalStoredEvent[] = input.creatorSessionId
        ? [
            {
              seq: 1,
              recordedAt: ts,
              event: { type: "creator_session", data: { sessionId: input.creatorSessionId } },
            },
          ]
        : [];
      goals.set(input.slug, {
        record,
        seq: initialEvents.length,
        events: initialEvents,
        usageKeys: new Set(),
      });
      if (input.creatorSessionId) {
        sessions.set(input.creatorSessionId, { goalSlug: input.slug });
      }
      return { ...record };
    },

    async get(slug: string): Promise<GoalRecord | null> {
      const entry = goals.get(slug);
      return entry ? { ...entry.record } : null;
    },

    async setKickoffThread(slug: string, kickoffThread: string): Promise<void> {
      const entry = goals.get(slug);
      if (entry) {
        entry.record.kickoffThread = kickoffThread;
        entry.record.updatedAt = now().toISOString();
      }
    },

    async list(ownerUserId?: string): Promise<GoalRecord[]> {
      const out: GoalRecord[] = [];
      for (const entry of goals.values()) {
        if (!ownerUserId || entry.record.ownerUserId === ownerUserId) {
          out.push({ ...entry.record });
        }
      }
      return out;
    },

    async isHalted(slug: string): Promise<boolean> {
      const entry = goals.get(slug);
      return !entry || HALTED_GOAL_STATES.has(entry.record.state);
    },

    async findSession(
      sessionId: string,
    ): Promise<{ goalSlug: string; outcome?: string | null } | null> {
      const entry = sessions.get(sessionId);
      if (!entry) return null;
      return entry.settled
        ? { goalSlug: entry.goalSlug, outcome: entry.settled }
        : { goalSlug: entry.goalSlug };
    },

    async findExpiredInFlightSession(goalSlug: string, cutoffMs: number): Promise<string | null> {
      for (const [sid, entry] of sessions.entries()) {
        if (entry.goalSlug !== goalSlug || !entry.settled?.startsWith("in_flight:")) continue;
        const startedAtMs = Number(entry.settled.slice(entry.settled.lastIndexOf(":") + 1));
        if (Number.isFinite(startedAtMs) && startedAtMs <= cutoffMs) return sid;
      }
      return null;
    },

    async registerSession(sessionId: string, goalSlug: string): Promise<void> {
      sessions.set(sessionId, { goalSlug });
    },

    async settleSession(sessionId: string, outcome: string): Promise<void> {
      const entry = sessions.get(sessionId);
      if (entry) entry.settled = outcome;
    },

    async recordUsage(input: GoalUsage): Promise<GoalUsageResult> {
      const entry = goals.get(input.goalSlug);
      if (!entry) {
        return {
          applied: false,
          previousSpentUsdMicros: 0,
          spentUsdMicros: 0,
          budgetUsdMicros: 0,
          state: "failed",
        };
      }
      const previous = entry.record.spentUsdMicros;
      if (entry.usageKeys.has(input.idempotencyKey)) {
        return {
          applied: false,
          previousSpentUsdMicros: previous,
          spentUsdMicros: previous,
          budgetUsdMicros: entry.record.budgetUsdMicros,
          state: entry.record.state,
        };
      }
      entry.usageKeys.add(input.idempotencyKey);
      const nextSpent = previous + Math.max(0, Math.trunc(input.costUsdMicros));
      entry.record = { ...entry.record, spentUsdMicros: nextSpent, updatedAt: now().toISOString() };
      return {
        applied: true,
        previousSpentUsdMicros: previous,
        spentUsdMicros: nextSpent,
        budgetUsdMicros: entry.record.budgetUsdMicros,
        state: entry.record.state,
      };
    },

    async appendEvent(slug: string, event: GoalEvent): Promise<GoalStoredEvent> {
      const entry = goals.get(slug);
      if (!entry) throw new Error(`Goal "${slug}" not found.`);
      entry.seq += 1;
      const stored: GoalStoredEvent = {
        seq: entry.seq,
        event,
        recordedAt: now().toISOString(),
      };
      entry.events.push(stored);
      return stored;
    },

    async listEvents(slug: string): Promise<GoalStoredEvent[]> {
      const entry = goals.get(slug);
      return entry ? [...entry.events] : [];
    },

    async halt(
      slug: string,
      terminal: "completed" | "failed" | "canceled",
      reason: string,
    ): Promise<GoalRecord | null> {
      const entry = goals.get(slug);
      if (!entry) return null;
      if (HALTED_GOAL_STATES.has(entry.record.state)) {
        if (entry.record.state === terminal) return { ...entry.record };
        throw new GoalInputError(
          `Goal "${slug}" is already "${entry.record.state}" and cannot transition to "${terminal}".`,
          409,
          "goal_state_conflict",
        );
      }
      const nextState: GoalState = terminal;
      entry.record = { ...entry.record, state: nextState, reason, updatedAt: now().toISOString() };
      return { ...entry.record };
    },

    async updateBudget(slug: string, budgetUsdMicros: number): Promise<GoalRecord | null> {
      if (!Number.isFinite(budgetUsdMicros) || budgetUsdMicros <= 0) {
        throw new GoalInputError("budgetUsdMicros must be positive.", 400, "invalid_budget");
      }
      const entry = goals.get(slug);
      if (!entry) return null;
      if (HALTED_GOAL_STATES.has(entry.record.state)) {
        throw new GoalInputError(
          `Goal "${slug}" is already "${entry.record.state}" and its budget cannot be updated.`,
          409,
          "goal_state_conflict",
        );
      }
      entry.record = { ...entry.record, budgetUsdMicros, updatedAt: now().toISOString() };
      return { ...entry.record };
    },
  };
}
