import { HALTED_GOAL_STATES } from "../goal-tools-core.ts";
import type { GoalRecord, GoalState } from "../goal-tools-core.ts";
import type {
  CreateGoalStoreRecord,
  GoalEvent,
  GoalStore,
  GoalStoredEvent,
  GoalUsage,
  GoalUsageResult,
} from "../host.ts";
import { GoalInputError } from "../input-error.ts";

/** Minimal Board client contract used by `createBoardGoalStore`. */
export interface GoalBoardClient {
  post(input: {
    channel: string;
    text: string;
    labels?: Record<string, string>;
  }): Promise<{ id: string }>;
  reply(input: {
    thread: string;
    text: string;
    labels?: Record<string, string>;
  }): Promise<{ id: string }>;
  label(input: { thread: string; set: Record<string, string> }): Promise<unknown>;
  listThreads(input: {
    channel: string;
    label?: Record<string, string>;
  }): Promise<Array<{ id: string; text: string; labels?: Record<string, string> }>>;
}

/** Options for `createBoardGoalStore`. */
export interface BoardGoalStoreOptions {
  readonly channel?: string;
  readonly now?: () => Date;
}

const GOAL_STATE_LABEL = "goal.record";

/** Create a Board-backed GoalStore that persists goal records on Board threads. */
export function createBoardGoalStore(
  board: GoalBoardClient,
  options: BoardGoalStoreOptions = {},
): GoalStore {
  const channel = options.channel ?? "goals/store";
  const now = options.now ?? (() => new Date());
  const threads = new Map<string, string>();
  const cache = new Map<string, GoalRecord>();
  const usageKeys = new Map<string, Set<string>>();
  const sessions = new Map<string, { goalSlug: string; outcome?: string }>();
  const events = new Map<string, GoalStoredEvent[]>();

  async function hydrate(): Promise<void> {
    if (cache.size > 0) return;
    const listed = await board.listThreads({ channel });
    for (const thread of listed) {
      const encoded = thread.labels?.[GOAL_STATE_LABEL];
      if (!encoded) continue;
      const parsed = JSON.parse(encoded) as GoalRecord;
      threads.set(parsed.slug, thread.id);
      cache.set(parsed.slug, parsed);
    }
  }

  async function persist(record: GoalRecord): Promise<void> {
    const threadId = threads.get(record.slug);
    const encoded = JSON.stringify(record);
    if (threadId) {
      await board.label({ thread: threadId, set: { [GOAL_STATE_LABEL]: encoded } });
    } else {
      const created = await board.post({
        channel,
        text: `Goal ${record.slug}: ${record.goal}`,
        labels: { "goal.slug": record.slug, [GOAL_STATE_LABEL]: encoded },
      });
      threads.set(record.slug, created.id);
    }
    cache.set(record.slug, record);
  }

  return {
    async create(input: CreateGoalStoreRecord): Promise<GoalRecord> {
      await hydrate();
      const existing = cache.get(input.slug);
      if (existing) return { ...existing };
      const iso = now().toISOString();
      const record: GoalRecord = {
        slug: input.slug,
        goal: input.goal,
        state: input.state ?? "running",
        ownerUserId: input.ownerUserId,
        teamId: input.teamId ?? "board",
        scopeId: input.scopeId ?? "board",
        kickoffThread: input.kickoffThread ?? "",
        budgetUsdMicros: input.budgetUsdMicros,
        spentUsdMicros: 0,
        deadlineAt: input.deadlineAt ?? null,
        reason: null,
        repo: input.repo ?? null,
        metricCmd: input.metricCmd ?? null,
        createdAt: iso,
        updatedAt: iso,
      };
      await persist(record);
      return { ...record };
    },

    async get(slug: string): Promise<GoalRecord | null> {
      await hydrate();
      const row = cache.get(slug);
      return row ? { ...row } : null;
    },

    async list(ownerUserId?: string): Promise<GoalRecord[]> {
      await hydrate();
      const all = [...cache.values()];
      return (ownerUserId ? all.filter((r) => r.ownerUserId === ownerUserId) : all).map((r) => ({
        ...r,
      }));
    },

    async isHalted(slug: string): Promise<boolean> {
      await hydrate();
      const row = cache.get(slug);
      return row ? HALTED_GOAL_STATES.has(row.state) : false;
    },

    async halt(
      slug: string,
      terminal: "completed" | "failed" | "canceled",
      reason: string,
    ): Promise<GoalRecord | null> {
      await hydrate();
      const row = cache.get(slug);
      if (!row) return null;
      if (HALTED_GOAL_STATES.has(row.state)) {
        if (row.state === terminal) return { ...row };
        throw new GoalInputError(
          `Goal "${slug}" is already "${row.state}" and cannot transition to "${terminal}".`,
          409,
          "goal_state_conflict",
        );
      }
      const next: GoalRecord = {
        ...row,
        state: terminal as GoalState,
        reason,
        updatedAt: now().toISOString(),
      };
      await persist(next);
      return { ...next };
    },

    async updateBudget(slug: string, budgetUsdMicros: number): Promise<GoalRecord | null> {
      if (!Number.isFinite(budgetUsdMicros) || budgetUsdMicros <= 0) {
        throw new GoalInputError("budgetUsdMicros must be positive.", 400, "invalid_budget");
      }
      await hydrate();
      const row = cache.get(slug);
      if (!row) return null;
      if (HALTED_GOAL_STATES.has(row.state)) {
        throw new GoalInputError(
          `Goal "${slug}" is already "${row.state}" and its budget cannot be updated.`,
          409,
          "goal_state_conflict",
        );
      }
      const next: GoalRecord = { ...row, budgetUsdMicros, updatedAt: now().toISOString() };
      await persist(next);
      return { ...next };
    },

    async recordUsage(input: GoalUsage): Promise<GoalUsageResult> {
      await hydrate();
      const row = cache.get(input.goalSlug);
      if (!row) {
        return {
          applied: false,
          previousSpentUsdMicros: 0,
          spentUsdMicros: 0,
          budgetUsdMicros: 0,
          state: "failed",
        };
      }
      let keys = usageKeys.get(input.goalSlug);
      if (!keys) {
        keys = new Set();
        usageKeys.set(input.goalSlug, keys);
      }
      if (keys.has(input.idempotencyKey)) {
        return {
          applied: false,
          previousSpentUsdMicros: row.spentUsdMicros,
          spentUsdMicros: row.spentUsdMicros,
          budgetUsdMicros: row.budgetUsdMicros,
          state: row.state,
        };
      }
      keys.add(input.idempotencyKey);
      const previousSpentUsdMicros = row.spentUsdMicros;
      const spentUsdMicros = previousSpentUsdMicros + Math.max(0, Math.trunc(input.costUsdMicros));
      const next: GoalRecord = { ...row, spentUsdMicros, updatedAt: now().toISOString() };
      await persist(next);
      return {
        applied: true,
        previousSpentUsdMicros,
        spentUsdMicros,
        budgetUsdMicros: next.budgetUsdMicros,
        state: next.state,
      };
    },

    async registerSession(sessionId: string, goalSlug: string): Promise<void> {
      sessions.set(sessionId, { goalSlug });
    },

    async findSession(sessionId: string): Promise<{ goalSlug: string } | null> {
      const entry = sessions.get(sessionId);
      return entry ? { goalSlug: entry.goalSlug } : null;
    },

    async settleSession(sessionId: string, outcome: string): Promise<void> {
      const entry = sessions.get(sessionId);
      if (entry) entry.outcome = outcome;
    },

    async appendEvent(slug: string, event: GoalEvent): Promise<GoalStoredEvent> {
      await hydrate();
      const list = events.get(slug) ?? [];
      const stored: GoalStoredEvent = {
        seq: list.length + 1,
        event,
        recordedAt: now().toISOString(),
      };
      list.push(stored);
      events.set(slug, list);
      const threadId = threads.get(slug);
      if (threadId) {
        await board.reply({ thread: threadId, text: JSON.stringify(stored) });
      }
      return stored;
    },

    async listEvents(slug: string): Promise<GoalStoredEvent[]> {
      return [...(events.get(slug) ?? [])];
    },
  };
}
