import { randomUUID } from "node:crypto";
import { join } from "node:path";
import extension from "../extension.ts";
import {
  HALTED_GOAL_STATES,
  type GoalProgressEvent,
  type GoalStateValue,
} from "./goal-progress.ts";
import type { GoalRecord, GoalToolRuntime } from "./goal-tools.ts";
import type { GoalOperationId, GoalsHost, GoalStore, GoalTransport, GoalTurn } from "./host.ts";
import { GoalInputError } from "./input-error.ts";
import { createFileGoalStore } from "./stores/file.ts";

export const NOOP_GOAL_TRANSPORT: GoalTransport = {
  async post() {
    return { id: `noop-${Date.now()}` };
  },
  async reply() {
    return { id: `noop-${Date.now()}` };
  },
};

export interface LocalGoalsHostOptions {
  readonly store?: GoalStore;
  readonly dir?: string;
  readonly ownerHandle?: string;
  readonly ownerUserId?: string;
  readonly transport?: GoalTransport;
}

function readNumber(obj: Record<string, unknown>, key: string): number | undefined {
  const val = obj[key];
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

function createLocalRuntime(store: GoalStore): GoalToolRuntime {
  return {
    async getGoal(slug: string): Promise<GoalRecord | null> {
      return store.get(slug);
    },
    async isEventsChannel(): Promise<boolean> {
      return false;
    },
    async updateState(slug: string, state: GoalStateValue, reason?: string | null): Promise<void> {
      if (state === "completed" || state === "failed" || state === "canceled") {
        await store.halt(slug, state, reason ?? `Transitioned to ${state}`);
      }
    },
    async appendProgress(turn, slug, input) {
      const seq = await store.nextSeq(slug);
      const data = {
        ...input.data,
        goal: slug,
        seq,
        at: new Date().toISOString(),
        by: turn.actor,
      };
      const event = {
        schema: input.schema,
        version: 1 as const,
        data,
      } as GoalProgressEvent;
      const stored = await store.appendEvent(slug, event);
      return {
        seq: stored.seq,
        messageId: `local:${slug}:${stored.seq}`,
        schema: input.schema,
        version: 1,
        data,
      };
    },
    async listProgress(slug: string): Promise<GoalProgressEvent[]> {
      const stored = await store.listEvents(slug);
      return stored.map((entry) => entry.event);
    },
    async haltGoal(slug, terminal, reason) {
      await store.halt(slug, terminal, reason);
    },
  };
}

export function createLocalGoalsHost(options: LocalGoalsHostOptions = {}): GoalsHost {
  const store =
    options.store ?? createFileGoalStore(options.dir ?? join(process.cwd(), ".eve", "goals"));
  const ownerHandle = options.ownerHandle ?? "local";
  const ownerUserId = options.ownerUserId ?? "local";
  const transport = options.transport ?? NOOP_GOAL_TRANSPORT;
  const localRuntime = createLocalRuntime(store);

  return {
    async turnOf(ctx): Promise<GoalTurn> {
      const sessionId = ctx.session.id;
      const found = sessionId ? await store.findSession(sessionId) : null;
      return {
        row: {
          id: "local",
          profile: "local",
          ownerHandle,
          role: "v",
        },
        owner: { userId: ownerUserId, handle: ownerHandle, scopeId: "local" },
        actor: ownerHandle,
        deployment: undefined,
        sessionId,
        channel: undefined,
        threadId: undefined,
        goalSlug: found?.goalSlug,
      };
    },
    async findAgent() {
      return {
        id: "local",
        profile: "local",
        ownerHandle,
        role: "v",
      };
    },
    transportFor() {
      return transport;
    },
    async verifierActor() {
      return undefined;
    },
    runtime() {
      return localRuntime;
    },
    async runOperation(id: GoalOperationId, input: unknown, ctx): Promise<Record<string, unknown>> {
      const data = (input ?? {}) as Record<string, unknown>;
      if (id === "goal.create") {
        const slug = typeof data.startKey === "string" ? data.startKey : `goal-${Date.now()}`;
        const budgetUsd = typeof data.budgetUsd === "number" ? data.budgetUsd : 1;
        const timeoutSec =
          typeof data.timeoutSec === "number" && data.timeoutSec > 0 ? data.timeoutSec : undefined;
        const deadlineAt =
          timeoutSec !== undefined ? new Date(Date.now() + timeoutSec * 1000).toISOString() : null;
        const created = await store.create({
          slug,
          goal: String(data.goal ?? ""),
          ownerUserId,
          budgetUsdMicros: Math.round(budgetUsd * 1_000_000),
          timeoutSec,
          deadlineAt,
          maxExperiments: typeof data.maxExperiments === "number" ? data.maxExperiments : null,
          maxInflight: typeof data.maxInflight === "number" ? data.maxInflight : null,
          repo: typeof data.repo === "string" ? data.repo : null,
          metricCmd: typeof data.metricCmd === "string" ? data.metricCmd : null,
          clientOptions:
            data.clientOptions && typeof data.clientOptions === "object"
              ? (data.clientOptions as GoalRecord["clientOptions"])
              : null,
        });
        const sessionId = ctx?.session?.id;
        if (sessionId) {
          await store.registerSession(sessionId, created.slug);
        }
        return { slug: created.slug, state: created.state };
      }
      const slug = String(data.slug ?? "");
      const existing = await store.get(slug);
      if (!existing) {
        throw new GoalInputError(`Goal "${slug}" not found.`, 404);
      }
      if (HALTED_GOAL_STATES.has(existing.state)) {
        throw new GoalInputError(`Goal "${slug}" is already ${existing.state}.`, 409);
      }
      if (id === "goal.stop") {
        const halted = await store.halt(slug, "canceled", "Stopped via goal.stop");
        return { state: halted?.state ?? "canceled" };
      }
      if (id === "goal.complete") {
        const halted = await store.halt(slug, "completed", "Completed via goal.complete");
        return { state: halted?.state ?? "completed" };
      }
      if (id === "goal.budget.update") {
        const budgetUsd = typeof data.budgetUsd === "number" ? data.budgetUsd : 1;
        const updated = await store.updateBudget(slug, Math.round(budgetUsd * 1_000_000));
        return { slug, state: updated?.state ?? "running", budgetUsd };
      }
      throw new Error(`Unsupported goal operation: ${String(id)}`);
    },
    enforcement: {
      ledger: store,
      async halt(slug, terminal, reason) {
        return store.halt(slug, terminal, reason);
      },
      transportFor() {
        return transport;
      },
      ownerHandleFor() {
        return ownerHandle;
      },
      readUsage(data, ctx) {
        const session = ctx.session as { id?: unknown } | null | undefined;
        const sessionId = typeof session?.id === "string" ? session.id : undefined;
        if (!sessionId || !data || typeof data !== "object") return null;
        const raw = data as Record<string, unknown>;
        const usageObj =
          raw.usage && typeof raw.usage === "object" ? (raw.usage as Record<string, unknown>) : raw;
        const directMicros =
          readNumber(raw, "costUsdMicros") ?? readNumber(usageObj, "costUsdMicros");
        const directUsd = readNumber(raw, "costUsd") ?? readNumber(usageObj, "costUsd");
        const costUsdMicros =
          directMicros !== undefined
            ? Math.round(directMicros)
            : directUsd !== undefined
              ? Math.round(directUsd * 1_000_000)
              : 0;
        if (costUsdMicros <= 0) return null;
        const idempotencyKey =
          (typeof raw.idempotencyKey === "string" && raw.idempotencyKey) ||
          (typeof raw.id === "string" && raw.id) ||
          (typeof raw.stepId === "string" && raw.stepId) ||
          `${sessionId}:${randomUUID()}`;
        const counts: {
          costUsdMicros: number;
          inputTokens?: number;
          outputTokens?: number;
          cacheReadTokens?: number;
          cacheWriteTokens?: number;
        } = { costUsdMicros };
        const inputTokens = readNumber(usageObj, "inputTokens");
        const outputTokens = readNumber(usageObj, "outputTokens");
        const cacheReadTokens = readNumber(usageObj, "cacheReadTokens");
        const cacheWriteTokens = readNumber(usageObj, "cacheWriteTokens");
        if (inputTokens !== undefined) counts.inputTokens = inputTokens;
        if (outputTokens !== undefined) counts.outputTokens = outputTokens;
        if (cacheReadTokens !== undefined) counts.cacheReadTokens = cacheReadTokens;
        if (cacheWriteTokens !== undefined) counts.cacheWriteTokens = cacheWriteTokens;
        return { sessionId, idempotencyKey, counts };
      },
    },
  };
}

let cachedDefaultHost: GoalsHost | undefined;

export function resolveGoalsHost(): GoalsHost {
  const configured = extension.config?.host;
  if (configured) return configured;
  if (!cachedDefaultHost) {
    cachedDefaultHost = createLocalGoalsHost({ dir: extension.config?.dir });
  }
  return cachedDefaultHost;
}
