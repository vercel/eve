import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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

function rowToRecord(row: Record<string, unknown>): GoalRecord {
  return {
    slug: String(row.slug),
    goal: String(row.goal),
    state: String(row.state) as GoalState,
    ownerUserId: String(row.owner_user_id),
    teamId: String(row.team_id),
    scopeId: String(row.scope_id),
    kickoffThread: String(row.kickoff_thread),
    budgetUsdMicros: Number(row.budget_usd_micros),
    spentUsdMicros: Number(row.spent_usd_micros),
    deadlineAt: typeof row.deadline_at === "string" ? row.deadline_at : null,
    reason: typeof row.reason === "string" ? row.reason : null,
    repo: typeof row.repo === "string" ? row.repo : null,
    metricCmd: typeof row.metric_cmd === "string" ? row.metric_cmd : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

/** Create a file-backed GoalStore rooted at `dir` using transactional SQLite storage. */
export function createFileGoalStore(dir: string, now: () => Date = () => new Date()): GoalStore {
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, "goals.sqlite"));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS goals (
      slug TEXT PRIMARY KEY,
      goal TEXT NOT NULL,
      state TEXT NOT NULL,
      owner_user_id TEXT NOT NULL,
      team_id TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      kickoff_thread TEXT NOT NULL,
      budget_usd_micros INTEGER NOT NULL,
      spent_usd_micros INTEGER NOT NULL,
      deadline_at TEXT,
      reason TEXT,
      repo TEXT,
      metric_cmd TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS goal_usage_keys (
      goal_slug TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      PRIMARY KEY (goal_slug, idempotency_key)
    );
    CREATE TABLE IF NOT EXISTS goal_sessions (
      session_id TEXT PRIMARY KEY,
      goal_slug TEXT NOT NULL,
      outcome TEXT
    );
    CREATE TABLE IF NOT EXISTS goal_events (
      goal_slug TEXT NOT NULL,
      seq INTEGER NOT NULL,
      event_json TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      PRIMARY KEY (goal_slug, seq)
    );
  `);

  function runTx<T>(fn: () => T): T {
    db.exec("BEGIN IMMEDIATE");
    try {
      const value = fn();
      db.exec("COMMIT");
      return value;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  runTx(() => {
    const entries = readdirSync(dir);
    const insertGoal = db.prepare(`INSERT OR IGNORE INTO goals (
      slug, goal, state, owner_user_id, team_id, scope_id, kickoff_thread,
      budget_usd_micros, spent_usd_micros, deadline_at, reason, repo, metric_cmd,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const insertSession = db.prepare(
      "INSERT OR IGNORE INTO goal_sessions (session_id, goal_slug, outcome) VALUES (?, ?, ?)",
    );
    const insertUsageKey = db.prepare(
      "INSERT OR IGNORE INTO goal_usage_keys (goal_slug, idempotency_key) VALUES (?, ?)",
    );
    const insertEvent = db.prepare(
      "INSERT OR IGNORE INTO goal_events (goal_slug, seq, event_json, recorded_at) VALUES (?, ?, ?, ?)",
    );
    const ts = now().toISOString();
    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(join(dir, entry), "utf8"));
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== "object") continue;
      if (entry === "_sessions.json") {
        const root = parsed as Record<string, unknown>;
        const sessionsMap =
          root.sessions && typeof root.sessions === "object"
            ? (root.sessions as Record<string, unknown>)
            : root;
        for (const [sid, val] of Object.entries(sessionsMap)) {
          if (typeof val === "string") {
            insertSession.run(sid, val, null);
          } else if (
            val &&
            typeof val === "object" &&
            typeof (val as { goalSlug?: unknown }).goalSlug === "string"
          ) {
            const v = val as { goalSlug: string; settled?: unknown; outcome?: unknown };
            const outcome =
              typeof v.settled === "string"
                ? v.settled
                : typeof v.outcome === "string"
                  ? v.outcome
                  : null;
            insertSession.run(sid, v.goalSlug, outcome);
          }
        }
        continue;
      }
      const root = parsed as Record<string, unknown>;
      const g =
        root.record && typeof root.record === "object"
          ? (root.record as Record<string, unknown>)
          : root;
      if (typeof g.slug !== "string" || typeof g.goal !== "string" || typeof g.state !== "string") {
        continue;
      }
      insertGoal.run(
        g.slug,
        g.goal,
        g.state,
        typeof g.ownerUserId === "string" ? g.ownerUserId : "local",
        typeof g.teamId === "string" ? g.teamId : "local",
        typeof g.scopeId === "string" ? g.scopeId : "local",
        typeof g.kickoffThread === "string" ? g.kickoffThread : "",
        typeof g.budgetUsdMicros === "number" ? g.budgetUsdMicros : 0,
        typeof g.spentUsdMicros === "number" ? g.spentUsdMicros : 0,
        typeof g.deadlineAt === "string" ? g.deadlineAt : null,
        typeof g.reason === "string" ? g.reason : null,
        typeof g.repo === "string" ? g.repo : null,
        typeof g.metricCmd === "string" ? g.metricCmd : null,
        typeof g.createdAt === "string" ? g.createdAt : ts,
        typeof g.updatedAt === "string" ? g.updatedAt : ts,
      );
      if (Array.isArray(root.usageKeys)) {
        for (const key of root.usageKeys) {
          if (typeof key === "string" && key.length > 0) {
            insertUsageKey.run(g.slug, key);
          }
        }
      }
      if (Array.isArray(root.events)) {
        for (const ev of root.events) {
          if (
            ev &&
            typeof ev === "object" &&
            typeof (ev as { seq?: unknown }).seq === "number" &&
            (ev as { event?: unknown }).event &&
            typeof (ev as { event?: unknown }).event === "object"
          ) {
            const stored = ev as { seq: number; recordedAt?: unknown; event: unknown };
            insertEvent.run(
              g.slug,
              stored.seq,
              JSON.stringify(stored.event),
              typeof stored.recordedAt === "string" ? stored.recordedAt : ts,
            );
          }
        }
      }
    }
  });

  function getRow(slug: string): GoalRecord | null {
    const row = db.prepare("SELECT * FROM goals WHERE slug = ?").get(slug) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToRecord(row) : null;
  }

  return {
    async create(input: CreateGoalStoreRecord): Promise<GoalRecord> {
      return runTx(() => {
        const existing = getRow(input.slug);
        if (existing) return existing;
        const iso = now().toISOString();
        const record: GoalRecord = {
          slug: input.slug,
          goal: input.goal,
          state: input.state ?? "running",
          ownerUserId: input.ownerUserId,
          teamId: input.teamId ?? "local",
          scopeId: input.scopeId ?? "local",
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
        db.prepare(
          `INSERT INTO goals (
            slug, goal, state, owner_user_id, team_id, scope_id, kickoff_thread,
            budget_usd_micros, spent_usd_micros, deadline_at, reason, repo, metric_cmd,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          record.slug,
          record.goal,
          record.state,
          record.ownerUserId,
          record.teamId ?? "local",
          record.scopeId ?? "local",
          record.kickoffThread ?? "",
          record.budgetUsdMicros,
          record.spentUsdMicros,
          record.deadlineAt ?? null,
          record.reason ?? null,
          record.repo ?? null,
          record.metricCmd ?? null,
          record.createdAt,
          record.updatedAt,
        );
        if (input.creatorSessionId) {
          db.prepare(
            "INSERT OR REPLACE INTO goal_sessions (session_id, goal_slug, outcome) VALUES (?, ?, NULL)",
          ).run(input.creatorSessionId, record.slug);
          db.prepare(
            "INSERT INTO goal_events (goal_slug, seq, event_json, recorded_at) VALUES (?, 1, ?, ?)",
          ).run(
            record.slug,
            JSON.stringify({
              type: "creator_session",
              data: { sessionId: input.creatorSessionId },
            }),
            iso,
          );
        }
        return record;
      });
    },

    async get(slug: string): Promise<GoalRecord | null> {
      return getRow(slug);
    },

    async setKickoffThread(slug: string, kickoffThread: string): Promise<void> {
      runTx(() => {
        db.prepare("UPDATE goals SET kickoff_thread = ?, updated_at = ? WHERE slug = ?").run(
          kickoffThread,
          now().toISOString(),
          slug,
        );
      });
    },

    async list(ownerUserId?: string): Promise<GoalRecord[]> {
      const rows = (
        ownerUserId
          ? db
              .prepare("SELECT * FROM goals WHERE owner_user_id = ? ORDER BY created_at ASC")
              .all(ownerUserId)
          : db.prepare("SELECT * FROM goals ORDER BY created_at ASC").all()
      ) as Record<string, unknown>[];
      return rows.map((row) => rowToRecord(row));
    },

    async isHalted(slug: string): Promise<boolean> {
      const row = getRow(slug);
      return row ? HALTED_GOAL_STATES.has(row.state) : false;
    },

    async halt(
      slug: string,
      terminal: "completed" | "failed" | "canceled",
      reason: string,
    ): Promise<GoalRecord | null> {
      return runTx(() => {
        const row = getRow(slug);
        if (!row) return null;
        if (HALTED_GOAL_STATES.has(row.state)) {
          if (row.state === terminal) return row;
          throw new GoalInputError(
            `Goal "${slug}" is already "${row.state}" and cannot transition to "${terminal}".`,
            409,
            "goal_state_conflict",
          );
        }
        const updatedAt = now().toISOString();
        db.prepare("UPDATE goals SET state = ?, reason = ?, updated_at = ? WHERE slug = ?").run(
          terminal,
          reason,
          updatedAt,
          slug,
        );
        return { ...row, state: terminal, reason, updatedAt };
      });
    },

    async updateBudget(slug: string, budgetUsdMicros: number): Promise<GoalRecord | null> {
      if (!Number.isFinite(budgetUsdMicros) || budgetUsdMicros <= 0) {
        throw new GoalInputError("budgetUsdMicros must be positive.", 400, "invalid_budget");
      }
      return runTx(() => {
        const row = getRow(slug);
        if (!row) return null;
        if (HALTED_GOAL_STATES.has(row.state)) {
          throw new GoalInputError(
            `Goal "${slug}" is already "${row.state}" and its budget cannot be updated.`,
            409,
            "goal_state_conflict",
          );
        }
        const updatedAt = now().toISOString();
        db.prepare("UPDATE goals SET budget_usd_micros = ?, updated_at = ? WHERE slug = ?").run(
          budgetUsdMicros,
          updatedAt,
          slug,
        );
        return { ...row, budgetUsdMicros, updatedAt };
      });
    },

    async recordUsage(input: GoalUsage): Promise<GoalUsageResult> {
      return runTx(() => {
        const row = getRow(input.goalSlug);
        if (!row) {
          return {
            applied: false,
            previousSpentUsdMicros: 0,
            spentUsdMicros: 0,
            budgetUsdMicros: 0,
            state: "failed",
          };
        }
        const existingKey = db
          .prepare("SELECT 1 FROM goal_usage_keys WHERE goal_slug = ? AND idempotency_key = ?")
          .get(input.goalSlug, input.idempotencyKey);
        if (existingKey) {
          return {
            applied: false,
            previousSpentUsdMicros: row.spentUsdMicros,
            spentUsdMicros: row.spentUsdMicros,
            budgetUsdMicros: row.budgetUsdMicros,
            state: row.state,
          };
        }
        const previousSpentUsdMicros = row.spentUsdMicros;
        const spentUsdMicros = previousSpentUsdMicros + Math.max(0, input.costUsdMicros);
        const updatedAt = now().toISOString();
        db.prepare("INSERT INTO goal_usage_keys (goal_slug, idempotency_key) VALUES (?, ?)").run(
          input.goalSlug,
          input.idempotencyKey,
        );
        db.prepare("UPDATE goals SET spent_usd_micros = ?, updated_at = ? WHERE slug = ?").run(
          spentUsdMicros,
          updatedAt,
          input.goalSlug,
        );
        return {
          applied: true,
          previousSpentUsdMicros,
          spentUsdMicros,
          budgetUsdMicros: row.budgetUsdMicros,
          state: row.state,
        };
      });
    },

    async registerSession(sessionId: string, goalSlug: string): Promise<void> {
      runTx(() => {
        db.prepare(
          "INSERT INTO goal_sessions (session_id, goal_slug, outcome) VALUES (?, ?, NULL) ON CONFLICT(session_id) DO UPDATE SET goal_slug = excluded.goal_slug, outcome = NULL",
        ).run(sessionId, goalSlug);
      });
    },

    async findSession(
      sessionId: string,
    ): Promise<{ goalSlug: string; outcome?: string | null } | null> {
      const row = db
        .prepare("SELECT goal_slug, outcome FROM goal_sessions WHERE session_id = ?")
        .get(sessionId) as { goal_slug: string; outcome?: string | null } | undefined;
      if (!row) return null;
      return typeof row.outcome === "string"
        ? { goalSlug: row.goal_slug, outcome: row.outcome }
        : { goalSlug: row.goal_slug };
    },

    async findExpiredInFlightSession(goalSlug: string, cutoffMs: number): Promise<string | null> {
      const rows = db
        .prepare(
          "SELECT session_id, outcome FROM goal_sessions WHERE goal_slug = ? AND outcome LIKE 'in_flight:%'",
        )
        .all(goalSlug) as Array<{ session_id: string; outcome: string }>;
      for (const row of rows) {
        const startedAtMs = Number(row.outcome.slice(row.outcome.lastIndexOf(":") + 1));
        if (Number.isFinite(startedAtMs) && startedAtMs <= cutoffMs) return row.session_id;
      }
      return null;
    },

    async settleSession(sessionId: string, outcome: string): Promise<void> {
      runTx(() => {
        db.prepare("UPDATE goal_sessions SET outcome = ? WHERE session_id = ?").run(
          outcome,
          sessionId,
        );
      });
    },

    async appendEvent(slug: string, event: GoalEvent): Promise<GoalStoredEvent> {
      return runTx(() => {
        const last = db
          .prepare("SELECT MAX(seq) AS max_seq FROM goal_events WHERE goal_slug = ?")
          .get(slug) as { max_seq: number | null } | undefined;
        const seq = (last?.max_seq ?? 0) + 1;
        const recordedAt = now().toISOString();
        db.prepare(
          "INSERT INTO goal_events (goal_slug, seq, event_json, recorded_at) VALUES (?, ?, ?, ?)",
        ).run(slug, seq, JSON.stringify(event), recordedAt);
        return { seq, event, recordedAt };
      });
    },

    async listEvents(slug: string): Promise<GoalStoredEvent[]> {
      const rows = db
        .prepare(
          "SELECT seq, event_json, recorded_at FROM goal_events WHERE goal_slug = ? ORDER BY seq ASC",
        )
        .all(slug) as Record<string, unknown>[];
      return rows.map((raw) => {
        const row = raw as { seq: number; event_json: string; recorded_at: string };
        return {
          seq: row.seq,
          event: JSON.parse(row.event_json) as GoalEvent,
          recordedAt: row.recorded_at,
        };
      });
    },
  };
}
