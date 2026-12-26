import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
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

interface PersistedGoalFile {
  record: GoalRecord;
  seq: number;
  events: GoalStoredEvent[];
  usageKeys: string[];
  claims: Record<string, { holder: string; finalized: boolean; result?: string }>;
}

interface PersistedSessionsFile {
  sessions: Record<string, { goalSlug: string; settled?: string }>;
}

function safeFileSlug(slug: string): string {
  return slug.replace(/[^a-zA-Z0-9._-]/g, "_");
}

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  await rename(tmp, filePath);
}

async function readJsonOrNull<T>(filePath: string): Promise<T | null> {
  try {
    const raw = await readFile(filePath, "utf8");
    return JSON.parse(raw) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw error;
  }
}

/** Creates a file-backed GoalStore that persists one JSON file per goal under `dir`. */
export function createFileGoalStore(dir: string, now: () => Date = () => new Date()): GoalStore {
  const locks = new Map<string, Promise<void>>();
  const withLock = <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const prev = locks.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    locks.set(key, tail);
    void tail.finally(() => {
      if (locks.get(key) === tail) locks.delete(key);
    });
    return next;
  };

  const goalPath = (slug: string) => join(dir, `${safeFileSlug(slug)}.json`);
  const sessionsPath = () => join(dir, "_sessions.json");

  const ensureDir = () => mkdir(dir, { recursive: true });

  const loadGoal = (slug: string) => readJsonOrNull<PersistedGoalFile>(goalPath(slug));

  const saveGoal = async (slug: string, data: PersistedGoalFile) => {
    await ensureDir();
    await atomicWriteJson(goalPath(slug), data);
  };

  const loadSessions = async (): Promise<PersistedSessionsFile> =>
    (await readJsonOrNull<PersistedSessionsFile>(sessionsPath())) ?? { sessions: {} };

  const saveSessions = async (data: PersistedSessionsFile) => {
    await ensureDir();
    await atomicWriteJson(sessionsPath(), data);
  };

  return {
    create(input: CreateGoalStoreRecord): Promise<GoalRecord> {
      return withLock(`goal:${safeFileSlug(input.slug)}`, async () => {
        const existing = await loadGoal(input.slug);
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
        await saveGoal(input.slug, {
          record,
          seq: 0,
          events: [],
          usageKeys: [],
          claims: {},
        });
        return { ...record };
      });
    },

    async get(slug: string): Promise<GoalRecord | null> {
      const entry = await loadGoal(slug);
      return entry ? { ...entry.record } : null;
    },

    async list(ownerUserId?: string): Promise<GoalRecord[]> {
      let names: string[];
      try {
        names = await readdir(dir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return [];
        throw error;
      }
      const out: GoalRecord[] = [];
      for (const name of names) {
        if (!name.endsWith(".json") || name === "_sessions.json") continue;
        const entry = await readJsonOrNull<PersistedGoalFile>(join(dir, name));
        if (!entry) continue;
        if (!ownerUserId || entry.record.ownerUserId === ownerUserId) {
          out.push({ ...entry.record });
        }
      }
      return out;
    },

    async isHalted(slug: string): Promise<boolean> {
      const entry = await loadGoal(slug);
      return !entry || HALTED_GOAL_STATES.has(entry.record.state);
    },

    async findSession(sessionId: string): Promise<{ goalSlug: string } | null> {
      const data = await loadSessions();
      const entry = data.sessions[sessionId];
      return entry ? { goalSlug: entry.goalSlug } : null;
    },

    registerSession(sessionId: string, goalSlug: string): Promise<void> {
      return withLock("_sessions", async () => {
        const data = await loadSessions();
        data.sessions[sessionId] = { goalSlug };
        await saveSessions(data);
      });
    },

    reopenSession(sessionId: string): Promise<void> {
      return withLock("_sessions", async () => {
        const data = await loadSessions();
        const entry = data.sessions[sessionId];
        if (!entry) return;
        delete entry.settled;
        await saveSessions(data);
      });
    },

    settleSession(sessionId: string, outcome: string): Promise<void> {
      return withLock("_sessions", async () => {
        const data = await loadSessions();
        const entry = data.sessions[sessionId];
        if (!entry) return;
        entry.settled = outcome;
        await saveSessions(data);
      });
    },

    recordUsage(input: GoalUsage): Promise<GoalUsageResult> {
      return withLock(`goal:${safeFileSlug(input.goalSlug)}`, async () => {
        const entry = await loadGoal(input.goalSlug);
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
        if (entry.usageKeys.includes(input.idempotencyKey)) {
          return {
            applied: false,
            previousSpentUsdMicros: previous,
            spentUsdMicros: previous,
            budgetUsdMicros: entry.record.budgetUsdMicros,
            state: entry.record.state,
          };
        }
        entry.usageKeys.push(input.idempotencyKey);
        const nextSpent = previous + Math.max(0, Math.trunc(input.costUsdMicros));
        entry.record = { ...entry.record, spentUsdMicros: nextSpent };
        await saveGoal(input.goalSlug, entry);
        return {
          applied: true,
          previousSpentUsdMicros: previous,
          spentUsdMicros: nextSpent,
          budgetUsdMicros: entry.record.budgetUsdMicros,
          state: entry.record.state,
        };
      });
    },

    nextSeq(slug: string): Promise<number> {
      return withLock(`goal:${safeFileSlug(slug)}`, async () => {
        const entry = await loadGoal(slug);
        if (!entry) throw new Error(`Goal "${slug}" not found.`);
        entry.seq += 1;
        await saveGoal(slug, entry);
        return entry.seq;
      });
    },

    setProgressRoot(slug: string, root: string): Promise<void> {
      return withLock(`goal:${safeFileSlug(slug)}`, async () => {
        const entry = await loadGoal(slug);
        if (!entry) return;
        entry.record = { ...entry.record, progressRoot: root };
        await saveGoal(slug, entry);
      });
    },

    appendEvent(slug: string, event: GoalProgressEvent): Promise<GoalStoredEvent> {
      return withLock(`goal:${safeFileSlug(slug)}`, async () => {
        const entry = await loadGoal(slug);
        if (!entry) throw new Error(`Goal "${slug}" not found.`);
        entry.seq += 1;
        const stored: GoalStoredEvent = {
          seq: entry.seq,
          event,
          recordedAt: now().toISOString(),
        };
        entry.events.push(stored);
        await saveGoal(slug, entry);
        return stored;
      });
    },

    async listEvents(slug: string): Promise<GoalStoredEvent[]> {
      const entry = await loadGoal(slug);
      return entry ? [...entry.events] : [];
    },

    halt(
      slug: string,
      terminal: "completed" | "failed" | "canceled",
      _reason: string,
    ): Promise<GoalRecord | null> {
      return withLock(`goal:${safeFileSlug(slug)}`, async () => {
        const entry = await loadGoal(slug);
        if (!entry) return null;
        const nextState: GoalStateValue = terminal;
        entry.record = { ...entry.record, state: nextState };
        await saveGoal(slug, entry);
        return { ...entry.record };
      });
    },

    updateBudget(slug: string, budgetUsdMicros: number): Promise<GoalRecord | null> {
      return withLock(`goal:${safeFileSlug(slug)}`, async () => {
        const entry = await loadGoal(slug);
        if (!entry) return null;
        entry.record = { ...entry.record, budgetUsdMicros };
        await saveGoal(slug, entry);
        return { ...entry.record };
      });
    },

    claimAttempt(slug: string, attemptId: string, holder: string): Promise<GoalAttemptClaim> {
      return withLock(`goal:${safeFileSlug(slug)}`, async () => {
        const entry = await loadGoal(slug);
        if (!entry) return { ok: false, attemptId };
        const existing = entry.claims[attemptId];
        if (existing) {
          if (existing.holder === holder && !existing.finalized) {
            return { ok: true, attemptId, holder };
          }
          return { ok: false, attemptId, holder: existing.holder };
        }
        entry.claims[attemptId] = { holder, finalized: false };
        await saveGoal(slug, entry);
        return { ok: true, attemptId, holder };
      });
    },

    finalizeAttempt(
      slug: string,
      attemptId: string,
      holder: string,
      result?: string,
    ): Promise<boolean> {
      return withLock(`goal:${safeFileSlug(slug)}`, async () => {
        const entry = await loadGoal(slug);
        if (!entry) return false;
        const existing = entry.claims[attemptId];
        if (!existing || existing.holder !== holder || existing.finalized) return false;
        existing.finalized = true;
        existing.result = result;
        await saveGoal(slug, entry);
        return true;
      });
    },
  };
}
