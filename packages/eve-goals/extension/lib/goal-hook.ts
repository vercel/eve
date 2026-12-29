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
const IN_FLIGHT_EXPIRY_MS = 10 * 60_000;

function turnIdOf(event: unknown): string {
  const scope = (event as { scope?: { turnId?: unknown } } | null | undefined)?.scope;
  return typeof scope?.turnId === "string" ? scope.turnId : "";
}

function formatInFlight(turnId: string, startedAtMs: number, retrying = false): string {
  return retrying
    ? `in_flight:retry:${turnId}:${startedAtMs}`
    : `in_flight:${turnId}:${startedAtMs}`;
}

function parseInFlight(
  outcome: string | null | undefined,
): { turnId: string; startedAtMs: number; retrying: boolean } | null {
  if (!outcome?.startsWith("in_flight:")) return null;
  const lastColon = outcome.lastIndexOf(":");
  if (lastColon <= "in_flight:".length - 1) return null;
  const middle = outcome.slice("in_flight:".length, lastColon);
  const startedAtMs = Number(outcome.slice(lastColon + 1));
  if (!Number.isFinite(startedAtMs)) return null;
  if (middle.startsWith("retry:")) {
    return { turnId: middle.slice("retry:".length), startedAtMs, retrying: true };
  }
  return { turnId: middle, startedAtMs, retrying: false };
}

function isDelegatedUsageEvent(data: unknown): boolean {
  if (!data || typeof data !== "object") return false;
  const record = data as { kind?: unknown; owner?: unknown };
  if (record.kind === "delegated-late") return true;
  if (record.kind === "model" && record.owner && typeof record.owner === "object") {
    const owner = record.owner as { callId?: unknown; runId?: unknown };
    if (typeof owner.callId === "string" && owner.callId.length > 0 && owner.runId === undefined) {
      return true;
    }
  }
  return false;
}

async function isCreatorSession(
  ledger: GoalEnforcement["ledger"],
  goalSlug: string,
  sessionId: string | undefined,
): Promise<boolean> {
  if (!sessionId || !ledger.listEvents) return false;
  try {
    const events = await ledger.listEvents(goalSlug);
    return events.some(
      (e) => e.event.type === "creator_session" && e.event.data?.sessionId === sessionId,
    );
  } catch {
    return false;
  }
}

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
export function createGoalHook(getEnforcement: () => GoalEnforcement) {
  const fencedGoals = new Map<string, string>();

  async function settleOrSkip(
    ledger: GoalEnforcement["ledger"],
    sessionId: string | undefined,
    outcome: string,
    goalSlug: string,
  ): Promise<void> {
    if (!sessionId) return;
    try {
      await ledger.settleSession(sessionId, outcome);
    } catch (error) {
      log("goal.hook.settle_failed", {
        goalSlug,
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async function persistHaltWithFence(
    enforcement: GoalEnforcement,
    goalSlug: string,
    reason: string,
    sessionId: string | undefined,
    creator: boolean,
  ): Promise<void> {
    fencedGoals.set(goalSlug, reason);
    try {
      await enforcement.halt(goalSlug, "failed", reason, sessionId);
      fencedGoals.delete(goalSlug);
      await settleOrSkip(
        enforcement.ledger,
        sessionId,
        creator ? "controller_halted" : "canceled",
        goalSlug,
      );
    } catch (error) {
      log("goal.hook.halt_failed", {
        goalSlug,
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return defineHook({
    events: {
      async "model.requested"(event, ctx) {
        const enforcement = getEnforcement();
        const sessionId = ctx.session.id;
        const attrs = ctx.session.auth?.current?.attributes as AttrMap;
        const goalSlug = await resolveGoalSlug(enforcement.ledger, sessionId, attrs);
        if (!goalSlug) return;

        const fenceReason = fencedGoals.get(goalSlug);
        if (fenceReason) {
          const creator = await isCreatorSession(enforcement.ledger, goalSlug, sessionId);
          if (!creator) {
            log("goal.hook.model_cancelled", { goalSlug, sessionId, reason: "goal_halted" });
            ctx.cancel("goal_halted");
            ctx.end?.("goal_halted");
          }
          await persistHaltWithFence(enforcement, goalSlug, fenceReason, sessionId, creator);
          return;
        }

        if (await enforcement.ledger.isHalted(goalSlug)) {
          const creator = await isCreatorSession(enforcement.ledger, goalSlug, sessionId);
          if (creator) {
            await settleOrSkip(enforcement.ledger, sessionId, "controller_halted", goalSlug);
            return;
          }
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
          const creator = await isCreatorSession(enforcement.ledger, goalSlug, sessionId);
          log("goal.hook.deadline_reached", { goalSlug, sessionId, deadlineAt: row.deadlineAt });
          if (!creator) {
            ctx.cancel("timeout");
            ctx.end?.("timeout");
          }
          if (sessionId) {
            await enforcement.ledger.settleSession(
              sessionId,
              creator ? "controller_halted" : "canceled",
            );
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
          const creator = await isCreatorSession(enforcement.ledger, goalSlug, sessionId);
          log("goal.hook.budget_exhausted", {
            goalSlug,
            sessionId,
            spentUsdMicros: row.spentUsdMicros,
            budgetUsdMicros: row.budgetUsdMicros,
          });
          if (!creator) {
            ctx.cancel("budget_exhausted");
            ctx.end?.("budget_exhausted");
          }
          if (sessionId) {
            await enforcement.ledger.settleSession(
              sessionId,
              creator ? "controller_halted" : "canceled",
            );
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
        const currentTurnId = turnIdOf(event);
        const expiredSession = enforcement.ledger.findExpiredInFlightSession
          ? await enforcement.ledger.findExpiredInFlightSession(
              goalSlug,
              nowMs - IN_FLIGHT_EXPIRY_MS,
            )
          : null;
        if (expiredSession) {
          const creator = await isCreatorSession(enforcement.ledger, goalSlug, sessionId);
          log("goal.hook.pending_usage_blocked", {
            goalSlug,
            sessionId,
            expiredSession,
            reason: "usage_accounting_failed",
          });
          if (!creator) {
            ctx.cancel("usage_accounting_failed");
            ctx.end?.("usage_accounting_failed");
          }
          await persistHaltWithFence(
            enforcement,
            goalSlug,
            "usage_accounting_failed",
            sessionId,
            creator,
          );
          return;
        }
        if (sessionId) {
          const sessionRow = await enforcement.ledger.findSession(sessionId);
          const prevInFlight = parseInFlight(sessionRow?.outcome);
          const sameTurnSteering = Boolean(
            prevInFlight && currentTurnId.length > 0 && prevInFlight.turnId === currentTurnId,
          );
          if (
            sessionRow?.outcome === "usage_accounting_failed" ||
            (prevInFlight && !sameTurnSteering)
          ) {
            const creator = await isCreatorSession(enforcement.ledger, goalSlug, sessionId);
            log("goal.hook.pending_usage_blocked", {
              goalSlug,
              sessionId,
              reason: "usage_accounting_failed",
            });
            if (!creator) {
              ctx.cancel("usage_accounting_failed");
              ctx.end?.("usage_accounting_failed");
            }
            await persistHaltWithFence(
              enforcement,
              goalSlug,
              "usage_accounting_failed",
              sessionId,
              creator,
            );
            return;
          }
          if (sessionRow && sessionRow.outcome !== "controller_halted") {
            await enforcement.ledger.settleSession(sessionId, formatInFlight(currentTurnId, nowMs));
          }
        }
      },

      async "model.retried"(_event, ctx) {
        const enforcement = getEnforcement();
        const sessionId = ctx.session.id;
        if (!sessionId) return;
        const sessionRow = await enforcement.ledger.findSession(sessionId);
        const prevInFlight = parseInFlight(sessionRow?.outcome);
        if (!prevInFlight) return;
        const nowMs = (enforcement.now ? enforcement.now() : new Date()).getTime();
        await enforcement.ledger.settleSession(
          sessionId,
          formatInFlight(prevInFlight.turnId, nowMs, true),
        );
      },

      async "model.settled"(event, ctx) {
        const enforcement = getEnforcement();
        const sessionId = ctx.session.id;
        if (!sessionId) return;
        const outcome = String(event.data?.outcome ?? "");
        const sessionRow = await enforcement.ledger.findSession(sessionId);
        const prevInFlight = parseInFlight(sessionRow?.outcome);
        if (!prevInFlight) return;
        if (outcome === "interrupted" || outcome === "abandoned") {
          await enforcement.ledger.settleSession(sessionId, outcome);
        } else if (prevInFlight.retrying) {
          const nowMs = (enforcement.now ? enforcement.now() : new Date()).getTime();
          await enforcement.ledger.settleSession(
            sessionId,
            formatInFlight(prevInFlight.turnId, nowMs, false),
          );
        }
      },

      async "turn.settled"(event, ctx) {
        const enforcement = getEnforcement();
        const sessionId = ctx.session.id;
        if (!sessionId) return;
        const outcome = typeof event.data?.outcome === "string" ? event.data.outcome : "completed";
        const sessionRow = await enforcement.ledger.findSession(sessionId);
        if (!sessionRow) return;
        const outcomeStr = String(outcome);
        const wasCancelled = outcomeStr === "canceled" || outcomeStr === "cancelled";
        if (wasCancelled && parseInFlight(sessionRow.outcome)) {
          await enforcement.ledger.settleSession(sessionId, "usage_accounting_failed");
          await Promise.allSettled([
            enforcement.halt(sessionRow.goalSlug, "failed", "usage_accounting_failed", sessionId),
          ]);
        } else if (sessionRow.outcome !== "controller_halted") {
          await enforcement.ledger.settleSession(sessionId, outcome);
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
        if (isDelegatedUsageEvent(event.data)) return;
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
          if (sid) {
            const sessionRow = await enforcement.ledger.findSession(sid);
            const inFlight = parseInFlight(sessionRow?.outcome);
            if (inFlight && !inFlight.retrying) {
              await enforcement.ledger.settleSession(sid, "accounted");
            }
          }
          return;
        }

        const attrs = ctx.session.auth?.current?.attributes as AttrMap;
        const goalSlug = await resolveGoalSlug(enforcement.ledger, usage.sessionId, attrs);
        if (!goalSlug) return;

        if (usage.unmetered) {
          const creator = await isCreatorSession(enforcement.ledger, goalSlug, usage.sessionId);
          log("goal.hook.unmetered_usage", { goalSlug, sessionId: usage.sessionId });
          if (!creator) {
            ctx.cancel("unmetered_usage");
            ctx.end?.("unmetered_usage");
          }
          await persistHaltWithFence(
            enforcement,
            goalSlug,
            "unmetered_usage",
            usage.sessionId,
            creator,
          );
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
          const sessionRow = await enforcement.ledger.findSession(sessionId);
          const inFlight = parseInFlight(sessionRow?.outcome);
          if (!inFlight?.retrying) {
            await enforcement.ledger.settleSession(sessionId, "accounted");
          }
        } catch (error) {
          const creator = await isCreatorSession(enforcement.ledger, goalSlug, sessionId);
          log("goal.hook.usage_record_failed", {
            goalSlug,
            sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
          if (!creator) {
            ctx.cancel("usage_accounting_failed");
            ctx.end?.("usage_accounting_failed");
          }
          await persistHaltWithFence(
            enforcement,
            goalSlug,
            "usage_accounting_failed",
            sessionId,
            creator,
          );
          return;
        }

        const alreadyHalted = HALTED_GOAL_STATES.has(updated.state);
        if (alreadyHalted) {
          const creator = await isCreatorSession(enforcement.ledger, goalSlug, sessionId);
          if (creator) {
            await settleOrSkip(enforcement.ledger, sessionId, "controller_halted", goalSlug);
            return;
          }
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
          const creator = await isCreatorSession(enforcement.ledger, goalSlug, sessionId);
          log("goal.hook.budget_exhausted", {
            goalSlug,
            sessionId,
            spentUsdMicros: updated.spentUsdMicros,
            budgetUsdMicros: updated.budgetUsdMicros,
            overshootUsdMicros: updated.spentUsdMicros - updated.budgetUsdMicros,
          });
          if (!creator) {
            ctx.cancel("budget_exhausted");
            ctx.end?.("budget_exhausted");
          } else {
            await settleOrSkip(enforcement.ledger, sessionId, "controller_halted", goalSlug);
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
