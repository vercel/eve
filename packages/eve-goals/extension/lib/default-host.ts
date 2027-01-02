import { randomUUID } from "node:crypto";
import extension from "../extension.ts";
import { resolveGoalDeadlineAt } from "./goal-tools-core.ts";
export type { GoalEnforcement, GoalsHost, GoalStore, GoalTransport } from "./host.ts";
import type { GoalOperationId, GoalsHost, GoalStore, GoalTransport, GoalTurn } from "./host.ts";
import { GoalInputError } from "./input-error.ts";
import { createFileGoalStore } from "./stores/file.ts";
import { createLibsqlGoalStore, type LibsqlClient } from "./stores/libsql.ts";
import { createMemoryGoalStore } from "./stores/memory.ts";

/** No-op goal transport used when no external channel is configured. */
export const NOOP_GOAL_TRANSPORT: GoalTransport = {
  async post() {
    return { id: `noop-${Date.now()}` };
  },
  async reply() {
    return { id: `noop-${Date.now()}` };
  },
};

/** Options for creating a goals host (Board for threads/status, libSQL/SQLite for atomic ledger). */
export interface LocalGoalsHostOptions {
  readonly store?: GoalStore;
  readonly board?: GoalTransport;
  readonly libsql?: LibsqlClient;
  readonly dir?: string;
  readonly ownerHandle?: string;
  readonly ownerUserId?: string;
  readonly transport?: GoalTransport;
  readonly now?: () => Date;
}

function toBudgetMicros(budgetUsd: unknown): number {
  if (typeof budgetUsd !== "number" || !Number.isFinite(budgetUsd) || budgetUsd <= 0) {
    throw new GoalInputError("budgetUsd must be a positive number.", 400, "invalid_budget");
  }
  const micros = Math.round(budgetUsd * 1_000_000);
  if (micros <= 0) {
    throw new GoalInputError("budgetUsd is too small and rounds to zero.", 400, "invalid_budget");
  }
  return micros;
}

function readDefaultUsage(data: unknown, ctx: { readonly session: unknown }, eventId?: string) {
  if (!data || typeof data !== "object") return null;
  const record = data as Record<string, unknown>;
  const sessionObj = ctx.session as { id?: unknown } | null | undefined;
  const sessionId =
    typeof record.sessionId === "string"
      ? record.sessionId
      : typeof sessionObj?.id === "string"
        ? sessionObj.id
        : undefined;
  if (!sessionId) return null;

  const usageObj =
    record.usage && typeof record.usage === "object"
      ? (record.usage as Record<string, unknown>)
      : record;

  let costUsdMicros: number | undefined;
  if (typeof usageObj.costUsdMicros === "number" && Number.isFinite(usageObj.costUsdMicros)) {
    costUsdMicros = Math.round(usageObj.costUsdMicros);
  } else if (typeof usageObj.costUsd === "number" && Number.isFinite(usageObj.costUsd)) {
    costUsdMicros = Math.round(usageObj.costUsd * 1_000_000);
  } else {
    const tokens =
      (typeof usageObj.inputTokens === "number" ? usageObj.inputTokens : 0) +
      (typeof usageObj.outputTokens === "number" ? usageObj.outputTokens : 0);
    if (tokens > 0) {
      return { sessionId, unmetered: true as const };
    }
  }
  if (costUsdMicros === undefined || costUsdMicros <= 0) return null;

  const idempotencyKey =
    typeof record.idempotencyKey === "string" && record.idempotencyKey.length > 0
      ? record.idempotencyKey
      : typeof eventId === "string" && eventId.length > 0
        ? eventId
        : typeof record.id === "string" && record.id.length > 0
          ? record.id
          : randomUUID();

  return {
    sessionId,
    idempotencyKey,
    counts: {
      costUsdMicros,
      inputTokens: typeof usageObj.inputTokens === "number" ? usageObj.inputTokens : undefined,
      outputTokens: typeof usageObj.outputTokens === "number" ? usageObj.outputTokens : undefined,
      cacheReadTokens:
        typeof usageObj.cacheReadTokens === "number" ? usageObj.cacheReadTokens : undefined,
      cacheWriteTokens:
        typeof usageObj.cacheWriteTokens === "number" ? usageObj.cacheWriteTokens : undefined,
    },
  };
}

function sessionIdOf(ctx: unknown): string | undefined {
  if (!ctx || typeof ctx !== "object") return undefined;
  const raw = ctx as { sessionId?: unknown; session?: { id?: unknown } };
  if (typeof raw.sessionId === "string" && raw.sessionId.length > 0) return raw.sessionId;
  if (typeof raw.session?.id === "string" && raw.session.id.length > 0) return raw.session.id;
  return undefined;
}

/** Create a GoalsHost using Board for coordination/visibility and libSQL/SQLite for atomic spend and stop accounting. */
export function createLocalGoalsHost(options: LocalGoalsHostOptions = {}): GoalsHost {
  const now = options.now ?? (() => new Date());
  const store =
    options.store ??
    (options.libsql
      ? createLibsqlGoalStore(options.libsql, now)
      : options.dir
        ? createFileGoalStore(options.dir, now)
        : createMemoryGoalStore(now));
  const ownerHandle = options.ownerHandle ?? "local";
  const ownerUserId = options.ownerUserId ?? "local";
  const transport = options.board ?? options.transport ?? NOOP_GOAL_TRANSPORT;

  async function isCreatorSession(slug: string, sessionId: string): Promise<boolean> {
    const events = await store.listEvents(slug);
    return events.some(
      (e) => e.event.type === "creator_session" && e.event.data?.sessionId === sessionId,
    );
  }

  async function requireOwnedGoal(slug: string) {
    const existing = await store.get(slug);
    if (!existing) {
      throw new GoalInputError(`Goal "${slug}" was not found.`, 404, "goal_not_found");
    }
    if (existing.ownerUserId !== ownerUserId) {
      throw new GoalInputError(`Goal "${slug}" is not owned by this host.`, 403, "goal_forbidden");
    }
    return existing;
  }

  async function publishUpdate(
    slug: string,
    kickoffThread: string | null | undefined,
    text: string,
    labels: Record<string, string>,
  ): Promise<void> {
    if (kickoffThread && transport.reply) {
      await transport.reply(kickoffThread, { text, labels });
      return;
    }
    await transport.post(`${ownerHandle}/goals/${slug}`, { text, labels });
  }

  return {
    async turnOf(ctx): Promise<GoalTurn> {
      const raw = ctx as { sessionId?: unknown } | null | undefined;
      const sessionId = typeof raw?.sessionId === "string" ? raw.sessionId : undefined;
      const found = sessionId ? await store.findSession(sessionId) : null;
      return {
        owner: { userId: ownerUserId, handle: ownerHandle, scopeId: "local" },
        actor: ownerHandle,
        sessionId,
        channel: undefined,
        threadId: undefined,
        goalSlug: found?.goalSlug,
      };
    },
    transportFor() {
      return transport;
    },
    async runOperation(
      id: GoalOperationId,
      input: unknown,
      ctx?: unknown,
    ): Promise<Record<string, unknown>> {
      const data = (input ?? {}) as Record<string, unknown>;
      if (id === "goal.create") {
        const slug = typeof data.startKey === "string" ? data.startKey : `goal-${now().getTime()}`;
        const budgetUsdMicros = toBudgetMicros(data.budgetUsd);
        const timeoutSec = typeof data.timeoutSec === "number" ? data.timeoutSec : undefined;
        const deadlineAt = resolveGoalDeadlineAt(timeoutSec, now().getTime());
        const goalText = String(data.goal ?? "");
        const idempotentPostId = `goal-thread:${slug}`;
        const ctxSessionId = sessionIdOf(ctx);
        const existing = await store.get(slug);
        if (existing && existing.ownerUserId !== ownerUserId) {
          throw new GoalInputError(
            `Goal "${slug}" is not owned by this host.`,
            403,
            "goal_forbidden",
          );
        }
        const created = await store.create({
          slug,
          goal: goalText,
          ownerUserId,
          budgetUsdMicros,
          kickoffThread: "",
          deadlineAt,
          repo: typeof data.repo === "string" ? data.repo : null,
          metricCmd: typeof data.metricCmd === "string" ? data.metricCmd : null,
          creatorSessionId: ctxSessionId,
        });
        if (created.ownerUserId !== ownerUserId) {
          throw new GoalInputError(
            `Goal "${slug}" is not owned by this host.`,
            403,
            "goal_forbidden",
          );
        }
        if (created.state === "running" && !created.kickoffThread) {
          const posted = await transport.post(`${ownerHandle}/goals/${slug}`, {
            id: idempotentPostId,
            text: `Started goal ${created.slug}: ${created.goal}`,
            labels: {
              "goal.slug": created.slug,
              "goal.state": created.state,
              "goal.budgetUsd": String(created.budgetUsdMicros / 1_000_000),
            },
          });
          const confirmedId =
            (posted && typeof posted === "object" && "id" in posted && typeof posted.id === "string"
              ? posted.id
              : undefined) || idempotentPostId;
          if (store.setKickoffThread) {
            await store.setKickoffThread(created.slug, confirmedId);
          }
        }
        return { slug: created.slug, state: created.state, deadlineAt: created.deadlineAt };
      }
      const slug = String(data.slug ?? "");
      if (id === "goal.stop") {
        await requireOwnedGoal(slug);
        const halted = await store.halt(slug, "canceled", "Stopped via goal.stop");
        if (!halted) {
          throw new GoalInputError(`Goal "${slug}" was not found.`, 404, "goal_not_found");
        }
        const ctxSessionId = sessionIdOf(ctx);
        if (ctxSessionId && (await isCreatorSession(halted.slug, ctxSessionId))) {
          const bound = await store.findSession(ctxSessionId);
          if (bound?.goalSlug === halted.slug) {
            await store.settleSession(ctxSessionId, "controller_halted");
          }
        }
        await publishUpdate(halted.slug, halted.kickoffThread, `Stopped goal ${halted.slug}.`, {
          "goal.slug": halted.slug,
          "goal.state": halted.state,
        });
        return { slug: halted.slug, state: halted.state };
      }
      if (id === "goal.complete") {
        await requireOwnedGoal(slug);
        const halted = await store.halt(slug, "completed", "Completed via goal.complete");
        if (!halted) {
          throw new GoalInputError(`Goal "${slug}" was not found.`, 404, "goal_not_found");
        }
        const ctxSessionId = sessionIdOf(ctx);
        if (ctxSessionId && (await isCreatorSession(halted.slug, ctxSessionId))) {
          const bound = await store.findSession(ctxSessionId);
          if (bound?.goalSlug === halted.slug) {
            await store.settleSession(ctxSessionId, "controller_halted");
          }
        }
        await publishUpdate(halted.slug, halted.kickoffThread, `Completed goal ${halted.slug}.`, {
          "goal.slug": halted.slug,
          "goal.state": halted.state,
        });
        return { slug: halted.slug, state: halted.state };
      }
      if (id === "goal.budget.update") {
        await requireOwnedGoal(slug);
        const budgetUsdMicros = toBudgetMicros(data.budgetUsd);
        const updated = await store.updateBudget(slug, budgetUsdMicros);
        if (!updated) {
          throw new GoalInputError(`Goal "${slug}" was not found.`, 404, "goal_not_found");
        }
        const budgetUsd = updated.budgetUsdMicros / 1_000_000;
        await publishUpdate(
          updated.slug,
          updated.kickoffThread,
          `Updated budget for ${updated.slug} to $${budgetUsd}.`,
          {
            "goal.slug": updated.slug,
            "goal.state": updated.state,
            "goal.budgetUsd": String(budgetUsd),
          },
        );
        return { slug: updated.slug, state: updated.state, budgetUsd };
      }
      throw new Error(`Unsupported goal operation: ${String(id)}`);
    },
    enforcement: {
      ledger: store,
      async halt(slug, terminal, reason) {
        const halted = await store.halt(slug, terminal, reason);
        if (halted) {
          await publishUpdate(
            halted.slug,
            halted.kickoffThread,
            `Halted goal ${halted.slug} (${reason}).`,
            { "goal.slug": halted.slug, "goal.state": halted.state },
          );
        }
        return halted;
      },
      readUsage(event, ctx, eventId) {
        return readDefaultUsage(event, ctx, eventId);
      },
      now,
    },
  };
}

let cachedDefaultHost: GoalsHost | undefined;

/** Resolve the configured GoalsHost or lazily create a default host. */
export function resolveGoalsHost(): GoalsHost {
  const configured = extension.config?.host;
  if (configured) return configured;
  if (!cachedDefaultHost) {
    cachedDefaultHost = createLocalGoalsHost({
      store: extension.config?.store,
      board: extension.config?.board,
      libsql: extension.config?.libsql,
      dir: extension.config?.dir,
    });
  }
  return cachedDefaultHost;
}
