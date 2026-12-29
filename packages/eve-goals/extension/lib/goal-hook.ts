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

type InFlightMode = "normal" | "retry" | "halt_failed";

function formatInFlight(
  turnId: string,
  startedAtMs: number,
  mode: InFlightMode = "normal",
): string {
  if (mode === "halt_failed") return `in_flight:halt_failed:${turnId}:${startedAtMs}`;
  if (mode === "retry") return `in_flight:retry:${turnId}:${startedAtMs}`;
  return `in_flight:${turnId}:${startedAtMs}`;
}

function parseInFlight(outcome: string | null | undefined): {
  turnId: string;
  startedAtMs: number;
  retrying: boolean;
  haltFailed: boolean;
} | null {
  if (!outcome?.startsWith("in_flight:")) return null;
  const lastColon = outcome.lastIndexOf(":");
  if (lastColon <= "in_flight:".length - 1) return null;
  const middle = outcome.slice("in_flight:".length, lastColon);
  const startedAtMs = Number(outcome.slice(lastColon + 1));
  if (!Number.isFinite(startedAtMs)) return null;
  if (middle.startsWith("halt_failed:")) {
    return {
      turnId: middle.slice("halt_failed:".length),
      startedAtMs,
      retrying: false,
      haltFailed: true,
    };
  }
  if (middle.startsWith("retry:")) {
    return {
      turnId: middle.slice("retry:".length),
      startedAtMs,
      retrying: true,
      haltFailed: false,
    };
  }
  return { turnId: middle, startedAtMs, retrying: false, haltFailed: false };
}

function delegatedChildLookupKey(
  parentSessionId: string | undefined,
  event: unknown,
  data: unknown,
): string | undefined {
  if (!parentSessionId || !data || typeof data !== "object") return undefined;
  const record = data as { kind?: unknown; owner?: unknown };
  if (record.kind === "model" && record.owner && typeof record.owner === "object") {
    const owner = record.owner as { callId?: unknown; runId?: unknown };
    if (typeof owner.callId === "string" && owner.callId.length > 0 && owner.runId === undefined) {
      return `${parentSessionId}::sub::${owner.callId}`;
    }
  }
  if (record.kind === "delegated-late") {
    const scope = (event as { scope?: { taskId?: unknown } } | null | undefined)?.scope;
    if (typeof scope?.taskId === "string" && scope.taskId.length > 0) {
      return `${parentSessionId}::sub::${scope.taskId}`;
    }
  }
  return undefined;
}

function isUnresolvedOutcome(outcome: string | null | undefined): boolean {
  return outcome === "usage_accounting_failed" || parseInFlight(outcome) !== null;
}

type SessionRole = "creator" | "worker" | "unknown";

async function classifySession(
  ledger: GoalEnforcement["ledger"],
  goalSlug: string,
  sessionId: string | undefined,
): Promise<SessionRole> {
  if (!sessionId) return "worker";
  if (!ledger.listEvents) return "unknown";
  try {
    const events = await ledger.listEvents(goalSlug);
    return events.some(
      (e) => e.event.type === "creator_session" && e.event.data?.sessionId === sessionId,
    )
      ? "creator"
      : "worker";
  } catch (error) {
    log("goal.hook.creator_lookup_failed", {
      goalSlug,
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
    return "unknown";
  }
}

function stopSession(
  ctx: { cancel(reason: string): void; end?(reason: string): void },
  role: SessionRole,
  reason: string,
): void {
  ctx.cancel(reason);
  if (role === "worker") {
    ctx.end?.(reason);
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

type ParentSessionContext = {
  parentSessionId?: string;
  session?: { parent?: { sessionId?: string } };
};

function sessionLookupCandidates(
  sessionId: string | undefined,
  ctx?: ParentSessionContext,
): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const add = (id: string | undefined) => {
    if (id && !seen.has(id)) {
      seen.add(id);
      candidates.push(id);
    }
  };
  add(sessionId);
  add(ctx?.parentSessionId);
  add(ctx?.session?.parent?.sessionId);
  for (let i = 0; i < candidates.length; i++) {
    const cur = candidates[i]!;
    const subIdx = cur.lastIndexOf("::sub::");
    if (subIdx > 0) {
      add(cur.slice(0, subIdx));
    }
  }
  return candidates;
}

async function resolveGoalSlug(
  ledger: GoalEnforcement["ledger"],
  sessionId: string | undefined,
  attrs: AttrMap,
  ctx?: ParentSessionContext,
): Promise<string | undefined> {
  const fromAttr = attrOf(attrs, "goalSlug");
  if (fromAttr) return fromAttr;
  for (const candidate of sessionLookupCandidates(sessionId, ctx)) {
    const row = await ledger.findSession(candidate);
    if (!row) continue;
    if (row.outcome === "controller_halted") return undefined;
    return row.goalSlug;
  }
  return undefined;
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

  async function writeDurableInFlight(
    ledger: GoalEnforcement["ledger"],
    goalSlug: string,
    sessionId: string | undefined,
    outcome: string,
    throwOnError = false,
  ): Promise<void> {
    if (!sessionId) return;
    try {
      const existing = await ledger.findSession(sessionId);
      const needsBind =
        !existing || (existing.goalSlug !== goalSlug && !isUnresolvedOutcome(existing.outcome));
      if (needsBind && ledger.registerSession) {
        await ledger.registerSession(sessionId, goalSlug);
      }
      await ledger.settleSession(sessionId, outcome);
    } catch (error) {
      log("goal.hook.settle_failed", {
        goalSlug,
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      if (throwOnError) throw error;
    }
  }

  async function persistHaltWithFence(
    enforcement: GoalEnforcement,
    goalSlug: string,
    reason: string,
    sessionId: string | undefined,
    role: SessionRole,
  ): Promise<void> {
    fencedGoals.set(goalSlug, reason);
    try {
      await enforcement.halt(goalSlug, "failed", reason, sessionId);
      fencedGoals.delete(goalSlug);
      if (role !== "unknown") {
        await settleOrSkip(
          enforcement.ledger,
          sessionId,
          role === "creator" ? "controller_halted" : "canceled",
          goalSlug,
        );
      }
    } catch (error) {
      log("goal.hook.halt_failed", {
        goalSlug,
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      const existing = sessionId
        ? await enforcement.ledger.findSession(sessionId).catch(() => null)
        : null;
      const existingInFlight = parseInFlight(existing?.outcome);
      const startedAtMs = existingInFlight?.haltFailed
        ? existingInFlight.startedAtMs
        : (enforcement.now ? enforcement.now() : new Date()).getTime();
      await writeDurableInFlight(
        enforcement.ledger,
        goalSlug,
        sessionId,
        formatInFlight(reason, startedAtMs, "halt_failed"),
      );
    }
  }

  return defineHook({
    events: {
      async "model.requested"(event, ctx) {
        try {
          const enforcement = getEnforcement();
          const sessionId = ctx.session.id;
          const attrs = ctx.session.auth?.current?.attributes as AttrMap;
          const goalSlug = await resolveGoalSlug(enforcement.ledger, sessionId, attrs, ctx);
          if (!goalSlug) return;

          const fenceReason = fencedGoals.get(goalSlug);
          if (fenceReason) {
            const role = await classifySession(enforcement.ledger, goalSlug, sessionId);
            log("goal.hook.model_cancelled", { goalSlug, sessionId, reason: "goal_halted" });
            stopSession(ctx, role, "goal_halted");
            await persistHaltWithFence(enforcement, goalSlug, fenceReason, sessionId, role);
            return;
          }

          if (await enforcement.ledger.isHalted(goalSlug)) {
            const role = await classifySession(enforcement.ledger, goalSlug, sessionId);
            if (role === "creator") {
              await settleOrSkip(enforcement.ledger, sessionId, "controller_halted", goalSlug);
              return;
            }
            log("goal.hook.model_cancelled", { goalSlug, sessionId, reason: "goal_halted" });
            stopSession(ctx, role, "goal_halted");
            if (role === "worker") {
              await settleOrSkip(enforcement.ledger, sessionId, "canceled", goalSlug);
            }
            return;
          }

          const row = await enforcement.ledger.get(goalSlug);
          const nowMs = (enforcement.now ? enforcement.now() : new Date()).getTime();
          if (row && !HALTED_GOAL_STATES.has(row.state) && isPastDeadline(row.deadlineAt, nowMs)) {
            const role = await classifySession(enforcement.ledger, goalSlug, sessionId);
            log("goal.hook.deadline_reached", { goalSlug, sessionId, deadlineAt: row.deadlineAt });
            stopSession(ctx, role, "timeout");
            if (role !== "unknown") {
              await settleOrSkip(
                enforcement.ledger,
                sessionId,
                role === "creator" ? "controller_halted" : "canceled",
                goalSlug,
              );
            }
            await persistHaltWithFence(enforcement, goalSlug, "timeout", sessionId, role);
            return;
          }
          if (
            row &&
            !HALTED_GOAL_STATES.has(row.state) &&
            row.spentUsdMicros >= row.budgetUsdMicros
          ) {
            const role = await classifySession(enforcement.ledger, goalSlug, sessionId);
            log("goal.hook.budget_exhausted", {
              goalSlug,
              sessionId,
              spentUsdMicros: row.spentUsdMicros,
              budgetUsdMicros: row.budgetUsdMicros,
            });
            stopSession(ctx, role, "budget_exhausted");
            if (role !== "unknown") {
              await settleOrSkip(
                enforcement.ledger,
                sessionId,
                role === "creator" ? "controller_halted" : "canceled",
                goalSlug,
              );
            }
            await persistHaltWithFence(enforcement, goalSlug, "budget_exhausted", sessionId, role);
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
            const role = await classifySession(enforcement.ledger, goalSlug, sessionId);
            log("goal.hook.pending_usage_blocked", {
              goalSlug,
              sessionId,
              expiredSession,
              reason: "usage_accounting_failed",
            });
            stopSession(ctx, role, "usage_accounting_failed");
            await persistHaltWithFence(
              enforcement,
              goalSlug,
              "usage_accounting_failed",
              sessionId,
              role,
            );
            return;
          }
          if (sessionId) {
            const sessionRow = await enforcement.ledger.findSession(sessionId);
            if (sessionRow && sessionRow.goalSlug !== goalSlug) {
              if (isUnresolvedOutcome(sessionRow.outcome)) {
                const role = await classifySession(
                  enforcement.ledger,
                  sessionRow.goalSlug,
                  sessionId,
                );
                log("goal.hook.pending_usage_blocked", {
                  goalSlug: sessionRow.goalSlug,
                  sessionId,
                  reason: "usage_accounting_failed",
                });
                stopSession(ctx, role, "usage_accounting_failed");
                await persistHaltWithFence(
                  enforcement,
                  sessionRow.goalSlug,
                  "usage_accounting_failed",
                  sessionId,
                  role,
                );
                return;
              }
            }
            const sameGoalRow = sessionRow?.goalSlug === goalSlug ? sessionRow : null;
            const prevInFlight = parseInFlight(sameGoalRow?.outcome);
            const sameTurnSteering = Boolean(
              prevInFlight &&
              !prevInFlight.haltFailed &&
              currentTurnId.length > 0 &&
              prevInFlight.turnId === currentTurnId,
            );
            if (
              sameGoalRow?.outcome === "usage_accounting_failed" ||
              prevInFlight?.haltFailed ||
              (prevInFlight && !sameTurnSteering)
            ) {
              const role = await classifySession(enforcement.ledger, goalSlug, sessionId);
              log("goal.hook.pending_usage_blocked", {
                goalSlug,
                sessionId,
                reason: "usage_accounting_failed",
              });
              stopSession(ctx, role, "usage_accounting_failed");
              await persistHaltWithFence(
                enforcement,
                goalSlug,
                "usage_accounting_failed",
                sessionId,
                role,
              );
              return;
            }
            if (sameGoalRow?.outcome !== "controller_halted") {
              await writeDurableInFlight(
                enforcement.ledger,
                goalSlug,
                sessionId,
                formatInFlight(currentTurnId, nowMs),
                true,
              );
            }
          }
        } catch (error) {
          log("goal.hook.enforcement_read_failed", {
            sessionId: ctx.session.id,
            error: error instanceof Error ? error.message : String(error),
          });
          ctx.cancel("goal_enforcement_failed");
        }
      },

      async "model.retried"(_event, ctx) {
        const enforcement = getEnforcement();
        const sessionId = ctx.session.id;
        if (!sessionId) return;
        const sessionRow = await enforcement.ledger.findSession(sessionId);
        const prevInFlight = parseInFlight(sessionRow?.outcome);
        if (!prevInFlight || prevInFlight.haltFailed) return;
        const nowMs = (enforcement.now ? enforcement.now() : new Date()).getTime();
        await settleOrSkip(
          enforcement.ledger,
          sessionId,
          formatInFlight(prevInFlight.turnId, nowMs, "retry"),
          sessionRow!.goalSlug,
        );
      },

      async "model.settled"(event, ctx) {
        const enforcement = getEnforcement();
        const sessionId = ctx.session.id;
        if (!sessionId) return;
        const outcome = String(event.data?.outcome ?? "");
        const sessionRow = await enforcement.ledger.findSession(sessionId);
        const prevInFlight = parseInFlight(sessionRow?.outcome);
        if (!prevInFlight || prevInFlight.haltFailed) return;
        if (outcome === "interrupted" || outcome === "abandoned") {
          await settleOrSkip(enforcement.ledger, sessionId, outcome, sessionRow!.goalSlug);
        } else if (prevInFlight.retrying) {
          const nowMs = (enforcement.now ? enforcement.now() : new Date()).getTime();
          await settleOrSkip(
            enforcement.ledger,
            sessionId,
            formatInFlight(prevInFlight.turnId, nowMs, "normal"),
            sessionRow!.goalSlug,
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
        const inFlight = parseInFlight(sessionRow.outcome);
        const fenceReason = fencedGoals.get(sessionRow.goalSlug);
        if (fenceReason || inFlight?.haltFailed || (wasCancelled && inFlight)) {
          const reason =
            fenceReason ?? (inFlight?.haltFailed ? inFlight.turnId : "usage_accounting_failed");
          const role = await classifySession(enforcement.ledger, sessionRow.goalSlug, sessionId);
          await persistHaltWithFence(enforcement, sessionRow.goalSlug, reason, sessionId, role);
        } else if (sessionRow.outcome !== "controller_halted") {
          await settleOrSkip(enforcement.ledger, sessionId, outcome, sessionRow.goalSlug);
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
        let resolvedGoalSlug: string | undefined;
        let resolvedSessionId: string | undefined = ctx.session.id;
        try {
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
              if (inFlight && !inFlight.retrying && !inFlight.haltFailed) {
                await settleOrSkip(enforcement.ledger, sid, "accounted", sessionRow!.goalSlug);
              }
            }
            return;
          }

          resolvedSessionId = usage.sessionId;
          const attrs = ctx.session.auth?.current?.attributes as AttrMap;
          const goalSlug = await resolveGoalSlug(enforcement.ledger, usage.sessionId, attrs, ctx);
          if (!goalSlug) return;
          resolvedGoalSlug = goalSlug;

          const childSessionKey = delegatedChildLookupKey(usage.sessionId, event, event.data);
          if (childSessionKey) {
            const childRow = await enforcement.ledger.findSession(childSessionKey);
            if (childRow?.goalSlug === goalSlug) {
              return;
            }
          }

          if (usage.unmetered) {
            const role = await classifySession(enforcement.ledger, goalSlug, usage.sessionId);
            log("goal.hook.unmetered_usage", { goalSlug, sessionId: usage.sessionId });
            stopSession(ctx, role, "unmetered_usage");
            await persistHaltWithFence(
              enforcement,
              goalSlug,
              "unmetered_usage",
              usage.sessionId,
              role,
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
            if (!sessionRow && enforcement.ledger.registerSession) {
              await writeDurableInFlight(enforcement.ledger, goalSlug, sessionId, "accounted");
            } else if (!inFlight?.retrying && !inFlight?.haltFailed) {
              await settleOrSkip(enforcement.ledger, sessionId, "accounted", goalSlug);
            }
          } catch (error) {
            const role = await classifySession(enforcement.ledger, goalSlug, sessionId);
            log("goal.hook.usage_record_failed", {
              goalSlug,
              sessionId,
              error: error instanceof Error ? error.message : String(error),
            });
            stopSession(ctx, role, "usage_accounting_failed");
            await persistHaltWithFence(
              enforcement,
              goalSlug,
              "usage_accounting_failed",
              sessionId,
              role,
            );
            return;
          }

          const alreadyHalted = HALTED_GOAL_STATES.has(updated.state);
          if (alreadyHalted) {
            const role = await classifySession(enforcement.ledger, goalSlug, sessionId);
            log("goal.hook.usage_cancelled", {
              goalSlug,
              sessionId,
              state: updated.state,
              reason: "goal_halted",
            });
            stopSession(ctx, role, "goal_halted");
            if (role !== "unknown") {
              await settleOrSkip(
                enforcement.ledger,
                sessionId,
                role === "creator" ? "controller_halted" : "canceled",
                goalSlug,
              );
            }
            return;
          }

          const budgetExhausted =
            updated.budgetUsdMicros > 0 && updated.spentUsdMicros >= updated.budgetUsdMicros;
          if (budgetExhausted) {
            const role = await classifySession(enforcement.ledger, goalSlug, sessionId);
            log("goal.hook.budget_exhausted", {
              goalSlug,
              sessionId,
              spentUsdMicros: updated.spentUsdMicros,
              budgetUsdMicros: updated.budgetUsdMicros,
              overshootUsdMicros: updated.spentUsdMicros - updated.budgetUsdMicros,
            });
            stopSession(ctx, role, "budget_exhausted");
            if (role === "creator") {
              await settleOrSkip(enforcement.ledger, sessionId, "controller_halted", goalSlug);
            }
            await persistHaltWithFence(enforcement, goalSlug, "budget_exhausted", sessionId, role);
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
        } catch (error) {
          log("goal.hook.usage_lookup_failed", {
            goalSlug: resolvedGoalSlug,
            sessionId: resolvedSessionId,
            error: error instanceof Error ? error.message : String(error),
          });
          ctx.cancel("usage_accounting_failed");
          const nowMs = (enforcement.now ? enforcement.now() : new Date()).getTime();
          if (resolvedGoalSlug) {
            const role = await classifySession(
              enforcement.ledger,
              resolvedGoalSlug,
              resolvedSessionId,
            );
            await persistHaltWithFence(
              enforcement,
              resolvedGoalSlug,
              "usage_accounting_failed",
              resolvedSessionId,
              role,
            );
          } else {
            await settleOrSkip(
              enforcement.ledger,
              resolvedSessionId,
              formatInFlight("usage_accounting_failed", nowMs, "halt_failed"),
              "unknown",
            );
          }
        }
      },
    },
  });
}
