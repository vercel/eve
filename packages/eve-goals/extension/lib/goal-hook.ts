import { defineHook } from "eve/hooks";
import { HALTED_GOAL_STATES, isPastDeadline } from "./goal-tools-core.ts";
import type { GoalEnforcement } from "./host.ts";
import { log } from "./log.ts";

type AttrMap = Readonly<Record<string, string | readonly string[] | undefined>> | undefined;

function attrOf(attrs: AttrMap, key: string): string | undefined {
  const raw = attrs?.[key];
  return typeof raw === "string" ? raw : raw?.[0];
}

export const GOAL_SPEND_THRESHOLDS = [50, 80, 100] as const;
const PENDING_USAGE_LEASE_MS = 10 * 60_000;

export function crossedSpendThresholds(
  previousSpentUsdMicros: number,
  spentUsdMicros: number,
  budgetUsdMicros: number,
): number[] {
  if (budgetUsdMicros <= 0 || spentUsdMicros <= previousSpentUsdMicros) return [];
  return GOAL_SPEND_THRESHOLDS.filter(
    (pct) =>
      previousSpentUsdMicros * 100 < budgetUsdMicros * pct &&
      spentUsdMicros * 100 >= budgetUsdMicros * pct,
  );
}

async function resolveGoalSlug(
  ledger: GoalEnforcement["ledger"],
  sessionId: string | undefined,
  attrs: AttrMap,
): Promise<string | undefined> {
  const fromAttr = attrOf(attrs, "goalSlug");
  if (fromAttr) return fromAttr;
  if (!sessionId) return undefined;
  const row = await ledger.findSession(sessionId);
  if (row?.outcome === "controller_halted") return undefined;
  return row?.goalSlug;
}
function callKeyOf(event: unknown, sessionId: string): string {
  const scope = (event as { scope?: { runId?: unknown } } | null | undefined)?.scope;
  if (typeof scope?.runId === "string" && scope.runId.length > 0) return scope.runId;
  return sessionId;
}

export function createGoalHook(getEnforcement: () => GoalEnforcement) {
  const fencedGoals = new Set<string>();
  return defineHook({
    events: {
      async "model.requested"(event, ctx) {
        const enforcement = getEnforcement();
        const sessionId = ctx.session.id;
        const attrs = ctx.session.auth?.current?.attributes as AttrMap;
        const goalSlug = await resolveGoalSlug(enforcement.ledger, sessionId, attrs);
        if (!goalSlug) return;

        if (fencedGoals.has(goalSlug)) {
          log("goal.hook.model_cancelled", { goalSlug, sessionId, reason: "goal_halted" });
          ctx.cancel("goal_halted");
          ctx.end?.("goal_halted");
          await Promise.allSettled([
            enforcement.halt(goalSlug, "failed", "usage_accounting_failed", sessionId),
            sessionId ? enforcement.ledger.settleSession(sessionId, "canceled") : Promise.resolve(),
          ]);
          return;
        }

        if (await enforcement.ledger.isHalted(goalSlug)) {
          log("goal.hook.model_cancelled", { goalSlug, sessionId, reason: "goal_halted" });
          ctx.cancel("goal_halted");
          ctx.end?.("goal_halted");
          if (sessionId) {
            await enforcement.ledger.settleSession(sessionId, "canceled");
          }
          return;
        }

        const row = await enforcement.ledger.get(goalSlug);
        const nowMs = (enforcement.now ? enforcement.now() : new Date()).getTime();
        if (row && !HALTED_GOAL_STATES.has(row.state) && isPastDeadline(row.deadlineAt, nowMs)) {
          log("goal.hook.deadline_reached", { goalSlug, sessionId, deadlineAt: row.deadlineAt });
          ctx.cancel("timeout");
          ctx.end?.("timeout");
          if (sessionId) {
            await enforcement.ledger.settleSession(sessionId, "canceled");
          }
          void Promise.resolve()
            .then(() => enforcement.halt(goalSlug, "failed", "timeout", sessionId))
            .catch((error) => {
              log("goal.hook.halt_failed", {
                goalSlug,
                sessionId,
                error: error instanceof Error ? error.message : String(error),
              });
            });
          return;
        }
        if (
          row &&
          !HALTED_GOAL_STATES.has(row.state) &&
          row.spentUsdMicros >= row.budgetUsdMicros
        ) {
          log("goal.hook.budget_exhausted", {
            goalSlug,
            sessionId,
            spentUsdMicros: row.spentUsdMicros,
            budgetUsdMicros: row.budgetUsdMicros,
          });
          ctx.cancel("budget_exhausted");
          ctx.end?.("budget_exhausted");
          if (sessionId) {
            await enforcement.ledger.settleSession(sessionId, "canceled");
          }
          void Promise.resolve()
            .then(() => enforcement.halt(goalSlug, "failed", "budget_exhausted", sessionId))
            .catch((error) => {
              log("goal.hook.halt_failed", {
                goalSlug,
                sessionId,
                error: error instanceof Error ? error.message : String(error),
              });
            });
          return;
        }
        if (enforcement.ledger.listEvents && enforcement.ledger.appendEvent) {
          const events = await enforcement.ledger.listEvents(goalSlug);
          const pendingCalls = new Map<string, { sessionId?: string; startedAtMs: number }>();
          for (const stored of events) {
            const key =
              typeof stored.event.data?.key === "string" ? stored.event.data.key : undefined;
            if (stored.event.type === "usage_pending" && key) {
              const startedAtMs =
                typeof stored.event.data?.startedAtMs === "number"
                  ? stored.event.data.startedAtMs
                  : Date.parse(stored.recordedAt) || nowMs;
              const pendingSid =
                typeof stored.event.data?.sessionId === "string"
                  ? stored.event.data.sessionId
                  : undefined;
              pendingCalls.set(key, { sessionId: pendingSid, startedAtMs });
            }
            if (stored.event.type === "usage_settled") {
              if (key) {
                pendingCalls.delete(key);
              } else if (typeof stored.event.data?.sessionId === "string") {
                for (const [k, v] of pendingCalls) {
                  if (v.sessionId === stored.event.data.sessionId) pendingCalls.delete(k);
                }
              }
            }
          }
          let abandonedCount = 0;
          for (const entry of pendingCalls.values()) {
            const sameSession = Boolean(sessionId && entry.sessionId === sessionId);
            const expired = nowMs - entry.startedAtMs >= PENDING_USAGE_LEASE_MS;
            if (sameSession || expired) abandonedCount++;
          }
          if (abandonedCount > 0) {
            log("goal.hook.pending_usage_blocked", {
              goalSlug,
              sessionId,
              abandonedCount,
              reason: "usage_accounting_failed",
            });
            ctx.cancel("usage_accounting_failed");
            ctx.end?.("usage_accounting_failed");
            await Promise.allSettled([
              enforcement.halt(goalSlug, "failed", "usage_accounting_failed", sessionId),
            ]);
            return;
          }
          if (sessionId) {
            const key = callKeyOf(event, sessionId);
            await enforcement.ledger.appendEvent(goalSlug, {
              type: "usage_pending",
              data: { key, sessionId, startedAtMs: nowMs },
            });
          }
        }
      },

      async "turn.settled"(event, ctx) {
        const enforcement = getEnforcement();
        const sessionId = ctx.session.id;
        if (!sessionId) return;
        const outcome = typeof event.data?.outcome === "string" ? event.data.outcome : "completed";
        const sessionRow = await enforcement.ledger.findSession(sessionId);
        if (!sessionRow) return;
        if (sessionRow.outcome !== "controller_halted") {
          await enforcement.ledger.settleSession(sessionId, outcome);
        }
        const outcomeStr = String(outcome);
        const confirmedNoUsage = outcomeStr !== "canceled" && outcomeStr !== "cancelled";
        if (
          confirmedNoUsage &&
          !fencedGoals.has(sessionRow.goalSlug) &&
          enforcement.ledger.appendEvent
        ) {
          await enforcement.ledger.appendEvent(sessionRow.goalSlug, {
            type: "usage_settled",
            data: { sessionId },
          });
        }
        try {
          const row = await enforcement.ledger.get(sessionRow.goalSlug);
          if (row) {
            await enforcement.publishRootLabels?.(row, "turn_settled");
          }
        } catch (error) {
          log("goal.hook.turn_settled_label_failed", {
            goalSlug: sessionRow.goalSlug,
            sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      },

      async "usage.recorded"(event, ctx) {
        const enforcement = getEnforcement();
        const occurrenceKey = (ctx as { occurrence?: { idempotencyKey?: unknown } }).occurrence
          ?.idempotencyKey;
        const rawId = "id" in event ? (event as { id?: unknown }).id : undefined;
        const eventId =
          typeof occurrenceKey === "string" && occurrenceKey.length > 0
            ? occurrenceKey
            : typeof rawId === "string" && rawId.length > 0
              ? rawId
              : undefined;
        const usage = enforcement.readUsage(event.data, ctx, eventId);
        if (!usage) {
          const sid = ctx.session.id;
          if (sid && enforcement.ledger.appendEvent) {
            const attrs = ctx.session.auth?.current?.attributes as AttrMap;
            const slug = await resolveGoalSlug(enforcement.ledger, sid, attrs);
            if (slug) {
              await enforcement.ledger.appendEvent(slug, {
                type: "usage_settled",
                data: { key: callKeyOf(event, sid), sessionId: sid },
              });
            }
          }
          return;
        }

        const attrs = ctx.session.auth?.current?.attributes as AttrMap;
        const goalSlug = await resolveGoalSlug(enforcement.ledger, usage.sessionId, attrs);
        if (!goalSlug) return;

        if (usage.unmetered) {
          log("goal.hook.unmetered_usage", { goalSlug, sessionId: usage.sessionId });
          ctx.cancel("unmetered_usage");
          ctx.end?.("unmetered_usage");
          await enforcement.ledger.settleSession(usage.sessionId, "canceled");
          void Promise.resolve()
            .then(() => enforcement.halt(goalSlug, "failed", "unmetered_usage", usage.sessionId))
            .catch((error) => {
              log("goal.hook.halt_failed", {
                goalSlug,
                sessionId: usage.sessionId,
                error: error instanceof Error ? error.message : String(error),
              });
            });
          return;
        }

        if (usage.counts.costUsdMicros <= 0) return;
        const { sessionId, idempotencyKey, counts } = usage;

        let updated;
        try {
          updated = await enforcement.ledger.recordUsage({
            idempotencyKey,
            goalSlug,
            sessionId,
            ...counts,
          });
          if (enforcement.ledger.appendEvent) {
            await enforcement.ledger.appendEvent(goalSlug, {
              type: "usage_settled",
              data: { key: callKeyOf(event, sessionId), sessionId },
            });
          }
        } catch (error) {
          fencedGoals.add(goalSlug);
          log("goal.hook.usage_record_failed", {
            goalSlug,
            sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
          ctx.cancel("usage_accounting_failed");
          ctx.end?.("usage_accounting_failed");
          const [haltRes, settleRes] = await Promise.allSettled([
            enforcement.halt(goalSlug, "failed", "usage_accounting_failed", sessionId),
            enforcement.ledger.settleSession(sessionId, "canceled"),
          ]);
          if (haltRes.status === "rejected") {
            log("goal.hook.halt_failed", {
              goalSlug,
              sessionId,
              error:
                haltRes.reason instanceof Error ? haltRes.reason.message : String(haltRes.reason),
            });
          }
          if (settleRes.status === "rejected") {
            log("goal.hook.settle_failed", {
              goalSlug,
              sessionId,
              error:
                settleRes.reason instanceof Error
                  ? settleRes.reason.message
                  : String(settleRes.reason),
            });
          }
          return;
        }

        const alreadyHalted = HALTED_GOAL_STATES.has(updated.state);
        if (alreadyHalted) {
          log("goal.hook.usage_cancelled", {
            goalSlug,
            sessionId,
            state: updated.state,
            reason: "goal_halted",
          });
          ctx.cancel("goal_halted");
          ctx.end?.("goal_halted");
          await enforcement.ledger.settleSession(sessionId, "canceled");
          return;
        }

        const budgetExhausted =
          updated.budgetUsdMicros > 0 && updated.spentUsdMicros >= updated.budgetUsdMicros;
        if (budgetExhausted) {
          log("goal.hook.budget_exhausted", {
            goalSlug,
            sessionId,
            spentUsdMicros: updated.spentUsdMicros,
            budgetUsdMicros: updated.budgetUsdMicros,
            overshootUsdMicros: updated.spentUsdMicros - updated.budgetUsdMicros,
          });
          ctx.cancel("budget_exhausted");
          ctx.end?.("budget_exhausted");
          void Promise.resolve()
            .then(() => enforcement.halt(goalSlug, "failed", "budget_exhausted", sessionId))
            .catch((error) => {
              log("goal.hook.halt_failed", {
                goalSlug,
                sessionId,
                error: error instanceof Error ? error.message : String(error),
              });
            });
          return;
        }

        if (!updated.applied || !enforcement.publishRootLabels) return;
        const crossed = crossedSpendThresholds(
          updated.previousSpentUsdMicros,
          updated.spentUsdMicros,
          updated.budgetUsdMicros,
        );
        try {
          const row = await enforcement.ledger.get(goalSlug);
          if (row) {
            await enforcement.publishRootLabels(
              {
                ...row,
                spentUsdMicros: Math.max(row.spentUsdMicros, updated.spentUsdMicros),
                budgetUsdMicros: updated.budgetUsdMicros,
              },
              crossed.length > 0 ? "threshold" : "spend",
            );
          }
        } catch (error) {
          log("goal.hook.spend_label_failed", {
            goalSlug,
            sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      },
    },
  });
}
