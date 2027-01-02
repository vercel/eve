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

/** Minimal libSQL statement executor shared by clients and transactions. */
export interface LibsqlExecutor {
  execute(
    stmt: string | { sql: string; args?: Array<string | number | null> },
  ): Promise<{ rows: Array<Record<string, unknown>> }>;
}

/** Minimal libSQL transaction handle compatible with `@libsql/client`. */
export interface LibsqlTransaction extends LibsqlExecutor {
  commit(): Promise<void>;
  rollback(): Promise<void>;
}

/** Minimal libSQL client contract compatible with `@libsql/client`. */
export interface LibsqlClient extends LibsqlExecutor {
  transaction(mode?: "write" | "read" | "deferred"): Promise<LibsqlTransaction>;
}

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

/** Create an opt-in libSQL-backed GoalStore using any `@libsql/client`-compatible client. */
export function createLibsqlGoalStore(
  client: LibsqlClient,
  now: () => Date = () => new Date(),
): GoalStore {
  let initialized: Promise<void> | undefined;

  async function ensureSchema(): Promise<void> {
    if (!initialized) {
      initialized = (async () => {
        try {
          await client.execute("PRAGMA journal_mode = WAL");
          await client.execute("PRAGMA busy_timeout = 5000");
        } catch {
          void 0;
        }
        await client.execute(`CREATE TABLE IF NOT EXISTS goals (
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
        )`);
        await client.execute(`CREATE TABLE IF NOT EXISTS goal_usage_keys (
          goal_slug TEXT NOT NULL,
          idempotency_key TEXT NOT NULL,
          cost_usd_micros INTEGER NOT NULL DEFAULT 0,
          recorded_at TEXT NOT NULL DEFAULT '',
          balance_after_micros INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (goal_slug, idempotency_key)
        )`);
        const needsUpgrade = async (exec: LibsqlExecutor) => {
          const colsRes = await exec.execute("PRAGMA table_info(goal_usage_keys)");
          const existingCols = new Set(colsRes.rows.map((r) => String(r.name ?? "")));
          const trigRes = await exec.execute(
            "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'goal_usage_keys_after_insert'",
          );
          const trigSql = typeof trigRes.rows[0]?.sql === "string" ? trigRes.rows[0].sql : "";
          return {
            missingCost: !existingCols.has("cost_usd_micros"),
            missingRecordedAt: !existingCols.has("recorded_at"),
            missingBalance: !existingCols.has("balance_after_micros"),
            missingTrigger: !trigSql.includes("balance_after_micros"),
          };
        };
        const pre = await needsUpgrade(client);
        if (pre.missingCost || pre.missingRecordedAt || pre.missingBalance || pre.missingTrigger) {
          const tx = await client.transaction("write");
          try {
            const cur = await needsUpgrade(tx);
            if (cur.missingCost) {
              await tx.execute(
                "ALTER TABLE goal_usage_keys ADD COLUMN cost_usd_micros INTEGER NOT NULL DEFAULT 0",
              );
            }
            if (cur.missingRecordedAt) {
              await tx.execute(
                "ALTER TABLE goal_usage_keys ADD COLUMN recorded_at TEXT NOT NULL DEFAULT ''",
              );
            }
            if (cur.missingBalance) {
              await tx.execute(
                "ALTER TABLE goal_usage_keys ADD COLUMN balance_after_micros INTEGER NOT NULL DEFAULT 0",
              );
            }
            if (cur.missingTrigger) {
              await tx.execute("DROP TRIGGER IF EXISTS goal_usage_keys_after_insert");
              await tx.execute(`CREATE TRIGGER goal_usage_keys_after_insert
                AFTER INSERT ON goal_usage_keys
                BEGIN
                  UPDATE goals
                  SET spent_usd_micros = spent_usd_micros + NEW.cost_usd_micros,
                      updated_at = NEW.recorded_at
                  WHERE slug = NEW.goal_slug;
                  UPDATE goal_usage_keys
                  SET balance_after_micros = (SELECT spent_usd_micros FROM goals WHERE slug = NEW.goal_slug)
                  WHERE goal_slug = NEW.goal_slug AND idempotency_key = NEW.idempotency_key;
                END`);
            }
            await tx.commit();
          } catch (error) {
            await tx.rollback();
            throw error;
          }
        }
        await client.execute(`CREATE TABLE IF NOT EXISTS goal_sessions (
          session_id TEXT PRIMARY KEY,
          goal_slug TEXT NOT NULL,
          outcome TEXT
        )`);
        await client.execute(`CREATE TABLE IF NOT EXISTS goal_events (
          goal_slug TEXT NOT NULL,
          seq INTEGER NOT NULL,
          event_json TEXT NOT NULL,
          recorded_at TEXT NOT NULL,
          PRIMARY KEY (goal_slug, seq)
        )`);
      })().catch((error) => {
        initialized = undefined;
        throw error;
      });
    }
    await initialized;
  }

  async function runTx<T>(fn: (tx: LibsqlExecutor) => Promise<T>): Promise<T> {
    await ensureSchema();
    const tx = await client.transaction("write");
    try {
      const value = await fn(tx);
      await tx.commit();
      return value;
    } catch (error) {
      await tx.rollback();
      throw error;
    }
  }

  async function getRowFrom(exec: LibsqlExecutor, slug: string): Promise<GoalRecord | null> {
    const res = await exec.execute({ sql: "SELECT * FROM goals WHERE slug = ?", args: [slug] });
    const row = res.rows[0];
    return row ? rowToRecord(row) : null;
  }

  async function getRow(slug: string): Promise<GoalRecord | null> {
    await ensureSchema();
    return getRowFrom(client, slug);
  }

  return {
    async create(input: CreateGoalStoreRecord): Promise<GoalRecord> {
      return runTx(async (tx) => {
        const existing = await getRowFrom(tx, input.slug);
        if (existing) return existing;
        const iso = now().toISOString();
        const record: GoalRecord = {
          slug: input.slug,
          goal: input.goal,
          state: input.state ?? "running",
          ownerUserId: input.ownerUserId,
          teamId: input.teamId ?? "libsql",
          scopeId: input.scopeId ?? "libsql",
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
        await tx.execute({
          sql: `INSERT INTO goals (
            slug, goal, state, owner_user_id, team_id, scope_id, kickoff_thread,
            budget_usd_micros, spent_usd_micros, deadline_at, reason, repo, metric_cmd,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [
            record.slug,
            record.goal,
            record.state,
            record.ownerUserId,
            record.teamId ?? "libsql",
            record.scopeId ?? "libsql",
            record.kickoffThread ?? "",
            record.budgetUsdMicros,
            record.spentUsdMicros,
            record.deadlineAt ?? null,
            record.reason ?? null,
            record.repo ?? null,
            record.metricCmd ?? null,
            record.createdAt,
            record.updatedAt,
          ],
        });
        if (input.creatorSessionId) {
          await tx.execute({
            sql: "INSERT OR REPLACE INTO goal_sessions (session_id, goal_slug, outcome) VALUES (?, ?, NULL)",
            args: [input.creatorSessionId, record.slug],
          });
          await tx.execute({
            sql: "INSERT INTO goal_events (goal_slug, seq, event_json, recorded_at) VALUES (?, 1, ?, ?)",
            args: [
              record.slug,
              JSON.stringify({
                type: "creator_session",
                data: { sessionId: input.creatorSessionId },
              }),
              iso,
            ],
          });
        }
        return record;
      });
    },

    async get(slug: string): Promise<GoalRecord | null> {
      return getRow(slug);
    },

    async setKickoffThread(slug: string, kickoffThread: string): Promise<void> {
      await runTx(async (tx) => {
        await tx.execute({
          sql: "UPDATE goals SET kickoff_thread = ?, updated_at = ? WHERE slug = ?",
          args: [kickoffThread, now().toISOString(), slug],
        });
      });
    },

    async list(ownerUserId?: string): Promise<GoalRecord[]> {
      await ensureSchema();
      const res = ownerUserId
        ? await client.execute({
            sql: "SELECT * FROM goals WHERE owner_user_id = ? ORDER BY created_at ASC",
            args: [ownerUserId],
          })
        : await client.execute("SELECT * FROM goals ORDER BY created_at ASC");
      return res.rows.map(rowToRecord);
    },

    async isHalted(slug: string): Promise<boolean> {
      const row = await getRow(slug);
      return row ? HALTED_GOAL_STATES.has(row.state) : false;
    },

    async halt(
      slug: string,
      terminal: "completed" | "failed" | "canceled",
      reason: string,
    ): Promise<GoalRecord | null> {
      return runTx(async (tx) => {
        const row = await getRowFrom(tx, slug);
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
        await tx.execute({
          sql: "UPDATE goals SET state = ?, reason = ?, updated_at = ? WHERE slug = ?",
          args: [terminal, reason, updatedAt, slug],
        });
        return { ...row, state: terminal, reason, updatedAt };
      });
    },

    async updateBudget(slug: string, budgetUsdMicros: number): Promise<GoalRecord | null> {
      if (!Number.isFinite(budgetUsdMicros) || budgetUsdMicros <= 0) {
        throw new GoalInputError("budgetUsdMicros must be positive.", 400, "invalid_budget");
      }
      return runTx(async (tx) => {
        const row = await getRowFrom(tx, slug);
        if (!row) return null;
        if (HALTED_GOAL_STATES.has(row.state)) {
          throw new GoalInputError(
            `Goal "${slug}" is already "${row.state}" and its budget cannot be updated.`,
            409,
            "goal_state_conflict",
          );
        }
        const updatedAt = now().toISOString();
        await tx.execute({
          sql: "UPDATE goals SET budget_usd_micros = ?, updated_at = ? WHERE slug = ?",
          args: [budgetUsdMicros, updatedAt, slug],
        });
        return { ...row, budgetUsdMicros, updatedAt };
      });
    },

    async recordUsage(input: GoalUsage): Promise<GoalUsageResult> {
      await ensureSchema();
      const before = await getRowFrom(client, input.goalSlug);
      if (!before) {
        return {
          applied: false,
          previousSpentUsdMicros: 0,
          spentUsdMicros: 0,
          budgetUsdMicros: 0,
          state: "failed",
        };
      }
      const delta = Math.max(0, Math.trunc(input.costUsdMicros));
      const updatedAt = now().toISOString();
      const inserted = await client.execute({
        sql: "INSERT OR IGNORE INTO goal_usage_keys (goal_slug, idempotency_key, cost_usd_micros, recorded_at) VALUES (?, ?, ?, ?) RETURNING idempotency_key",
        args: [input.goalSlug, input.idempotencyKey, delta, updatedAt],
      });
      const applied = inserted.rows.length > 0;
      const after = (await getRowFrom(client, input.goalSlug)) ?? before;
      let spentUsdMicros = after.spentUsdMicros;
      if (applied) {
        const keyRow = await client.execute({
          sql: "SELECT balance_after_micros FROM goal_usage_keys WHERE goal_slug = ? AND idempotency_key = ?",
          args: [input.goalSlug, input.idempotencyKey],
        });
        const captured = keyRow.rows[0]?.balance_after_micros;
        if (captured !== undefined && captured !== null) {
          spentUsdMicros = Number(captured);
        }
      }
      return {
        applied,
        previousSpentUsdMicros: applied ? Math.max(0, spentUsdMicros - delta) : spentUsdMicros,
        spentUsdMicros,
        budgetUsdMicros: after.budgetUsdMicros,
        state: after.state,
      };
    },

    async registerSession(sessionId: string, goalSlug: string): Promise<void> {
      await ensureSchema();
      await client.execute({
        sql: "INSERT INTO goal_sessions (session_id, goal_slug, outcome) VALUES (?, ?, NULL) ON CONFLICT(session_id) DO UPDATE SET goal_slug = excluded.goal_slug, outcome = NULL",
        args: [sessionId, goalSlug],
      });
    },

    async findSession(
      sessionId: string,
    ): Promise<{ goalSlug: string; outcome?: string | null } | null> {
      await ensureSchema();
      const res = await client.execute({
        sql: "SELECT goal_slug, outcome FROM goal_sessions WHERE session_id = ?",
        args: [sessionId],
      });
      const row = res.rows[0];
      if (!row) return null;
      return typeof row.outcome === "string"
        ? { goalSlug: String(row.goal_slug), outcome: row.outcome }
        : { goalSlug: String(row.goal_slug) };
    },

    async findExpiredInFlightSession(goalSlug: string, cutoffMs: number): Promise<string | null> {
      await ensureSchema();
      const res = await client.execute({
        sql: "SELECT session_id, outcome FROM goal_sessions WHERE goal_slug = ? AND outcome LIKE 'in_flight:%'",
        args: [goalSlug],
      });
      for (const row of res.rows) {
        const outcome = typeof row.outcome === "string" ? row.outcome : "";
        const startedAtMs = Number(outcome.slice(outcome.lastIndexOf(":") + 1));
        if (Number.isFinite(startedAtMs) && startedAtMs <= cutoffMs) {
          return String(row.session_id);
        }
      }
      return null;
    },

    async settleSession(sessionId: string, outcome: string): Promise<void> {
      await ensureSchema();
      await client.execute({
        sql: "UPDATE goal_sessions SET outcome = ? WHERE session_id = ?",
        args: [outcome, sessionId],
      });
    },

    async appendEvent(slug: string, event: GoalEvent): Promise<GoalStoredEvent> {
      return runTx(async (tx) => {
        const last = await tx.execute({
          sql: "SELECT MAX(seq) AS max_seq FROM goal_events WHERE goal_slug = ?",
          args: [slug],
        });
        const seq = Number(last.rows[0]?.max_seq ?? 0) + 1;
        const recordedAt = now().toISOString();
        await tx.execute({
          sql: "INSERT INTO goal_events (goal_slug, seq, event_json, recorded_at) VALUES (?, ?, ?, ?)",
          args: [slug, seq, JSON.stringify(event), recordedAt],
        });
        return { seq, event, recordedAt };
      });
    },

    async listEvents(slug: string): Promise<GoalStoredEvent[]> {
      await ensureSchema();
      const res = await client.execute({
        sql: "SELECT seq, event_json, recorded_at FROM goal_events WHERE goal_slug = ? ORDER BY seq ASC",
        args: [slug],
      });
      return res.rows.map((row) => ({
        seq: Number(row.seq),
        event: JSON.parse(String(row.event_json)) as GoalEvent,
        recordedAt: String(row.recorded_at),
      }));
    },
  };
}
