import {
  HALTED_GOAL_STATES,
  type GoalProgressEvent,
  type GoalStateValue,
} from "../goal-progress.ts";
import type { GoalRecord } from "../goal-tools.ts";
import type {
  CreateGoalStoreRecord,
  GoalAttemptClaim,
  GoalStore,
  GoalStoredEvent,
  GoalUsage,
  GoalUsageResult,
} from "../host.ts";

interface MemoryGoalEntry {
  record: GoalRecord;
  seq: number;
  events: GoalStoredEvent[];
  usageKeys: Set<string>;
  claims: Map<string, { holder: string; finalized: boolean; result?: string }>;
}

/** Creates an in-memory GoalStore backed by Maps for tests and short-lived hosts. */
export function createMemoryGoalStore(now: () => Date = () => new Date()): GoalStore {
  const goals = new Map<string, MemoryGoalEntry>();
  const sessions = new Map<string, { goalSlug: string; settled?: string }>();

  return {
    async create(input: CreateGoalStoreRecord): Promise<GoalRecord> {
      const existing = goals.get(input.slug);
      if (existing) return { ...existing.record };
      const request: GoalRecord["request"] = {
        slug: input.slug,
        goal: input.goal,
        budgetUsd: input.budgetUsdMicros / 1_000_000,
        timeoutSec: input.timeoutSec ?? 3600,
      };
      if (input.maxExperiments != null) request.maxExperiments = input.maxExperiments;
      if (input.repo) request.repo = input.repo;
      if (input.metricCmd) request.metricCmd = input.metricCmd;
      const clientOptions: GoalRecord["clientOptions"] =
        input.clientOptions || input.maxInflight != null ? { ...input.clientOptions } : null;
      if (clientOptions && input.maxInflight != null) {
        clientOptions.maxInflight = input.maxInflight;
      }
      const record: GoalRecord = {
        slug: input.slug,
        goal: input.goal,
        teamId: input.teamId ?? "local",
        scopeId: input.scopeId ?? "local",
        ownerUserId: input.ownerUserId,
        kickoffThread: input.kickoffThread ?? `local:${input.slug}`,
        progressRoot: null,
        request,
        state: input.state ?? "running",
        reason: null,
        seq: 0,
        budgetUsdMicros: input.budgetUsdMicros,
        spentUsdMicros: 0,
        deadlineAt: input.deadlineAt ?? null,
        options: null,
        clientOptions,
      };
      goals.set(input.slug, {
        record,
        seq: 0,
        events: [],
        usageKeys: new Set(),
        claims: new Map(),
      });
      return { ...record };
    },

    async get(slug: string): Promise<GoalRecord | null> {
      const entry = goals.get(slug);
      return entry ? { ...entry.record } : null;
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

    async findSession(sessionId: string): Promise<{ goalSlug: string } | null> {
      const entry = sessions.get(sessionId);
      return entry ? { goalSlug: entry.goalSlug } : null;
    },

    async registerSession(sessionId: string, goalSlug: string): Promise<void> {
      sessions.set(sessionId, { goalSlug });
    },

    async reopenSession(sessionId: string): Promise<void> {
      const entry = sessions.get(sessionId);
      if (entry) delete entry.settled;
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
      entry.record = { ...entry.record, spentUsdMicros: nextSpent };
      return {
        applied: true,
        previousSpentUsdMicros: previous,
        spentUsdMicros: nextSpent,
        budgetUsdMicros: entry.record.budgetUsdMicros,
        state: entry.record.state,
      };
    },

    async nextSeq(slug: string): Promise<number> {
      const entry = goals.get(slug);
      if (!entry) throw new Error(`Goal "${slug}" not found.`);
      entry.seq += 1;
      return entry.seq;
    },

    async setProgressRoot(slug: string, root: string): Promise<void> {
      const entry = goals.get(slug);
      if (!entry) return;
      entry.record = { ...entry.record, progressRoot: root };
    },

    async appendEvent(slug: string, event: GoalProgressEvent): Promise<GoalStoredEvent> {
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
      _reason: string,
    ): Promise<GoalRecord | null> {
      const entry = goals.get(slug);
      if (!entry) return null;
      const nextState: GoalStateValue = terminal;
      entry.record = { ...entry.record, state: nextState };
      return { ...entry.record };
    },

    async updateBudget(slug: string, budgetUsdMicros: number): Promise<GoalRecord | null> {
      const entry = goals.get(slug);
      if (!entry) return null;
      entry.record = { ...entry.record, budgetUsdMicros };
      return { ...entry.record };
    },

    async claimAttempt(slug: string, attemptId: string, holder: string): Promise<GoalAttemptClaim> {
      const entry = goals.get(slug);
      if (!entry) return { ok: false, attemptId };
      const existing = entry.claims.get(attemptId);
      if (existing) {
        if (existing.holder === holder && !existing.finalized) {
          return { ok: true, attemptId, holder };
        }
        return { ok: false, attemptId, holder: existing.holder };
      }
      entry.claims.set(attemptId, { holder, finalized: false });
      return { ok: true, attemptId, holder };
    },

    async finalizeAttempt(
      slug: string,
      attemptId: string,
      holder: string,
      result?: string,
    ): Promise<boolean> {
      const entry = goals.get(slug);
      if (!entry) return false;
      const existing = entry.claims.get(attemptId);
      if (!existing || existing.holder !== holder || existing.finalized) return false;
      existing.finalized = true;
      existing.result = result;
      return true;
    },
  };
}
