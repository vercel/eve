import {
  formatGoalProgressBlock,
  goalProgressLabels,
  parseGoalProgressBlock,
  type GoalProgressEvent,
  type GoalStateValue,
} from "./goal-progress.ts";
import { defineHook } from "eve/hooks";
import { ORIGIN_THREAD_LABEL } from "./board-limits.ts";
import { isMaxExperimentsExhausted, type GoalRecord } from "./goal-tools.ts";
import { resolveGoalStreams, type GoalEnforcement } from "./host.ts";
import { log } from "./log.ts";

const HALTED_STATES = new Set<GoalStateValue>(["halting", "completed", "failed", "canceled"]);

type AttrMap = Readonly<Record<string, string | readonly string[] | undefined>> | undefined;

function attrOf(attrs: AttrMap, key: string): string | undefined {
  const raw = attrs?.[key];
  return typeof raw === "string" ? raw : raw?.[0];
}

function isPastDeadline(deadlineAt: string | null | undefined, nowMs: number): boolean {
  if (!deadlineAt) return false;
  const deadlineMs = Date.parse(deadlineAt);
  return Number.isFinite(deadlineMs) && nowMs >= deadlineMs;
}

function postedMessageId(posted: unknown): string {
  if (typeof posted === "object" && posted !== null) {
    const id =
      (posted as { id?: unknown; message?: { id?: unknown } }).id ??
      (posted as { message?: { id?: unknown } }).message?.id;
    if (typeof id === "string") return id;
  }
  return "";
}

export const GOAL_SPEND_THRESHOLDS = [50, 80, 100] as const;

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
  return row?.goalSlug;
}

export function createGoalHook(getEnforcement: () => GoalEnforcement) {
  return defineHook({
    events: {
      async "model.requested"(_event, ctx) {
        const enforcement = getEnforcement();
        const sessionId = ctx.session.id;
        const attrs = ctx.session.auth?.current?.attributes as AttrMap;
        const goalSlug = await resolveGoalSlug(enforcement.ledger, sessionId, attrs);
        if (!goalSlug) return;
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
        if (row && !HALTED_STATES.has(row.state) && isPastDeadline(row.deadlineAt, nowMs)) {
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
        const maxExperiments = row?.request.maxExperiments;
        if (row && maxExperiments !== undefined && row.progressRoot) {
          const board = enforcement.transportFor?.(row);
          if (board?.thread && board?.me) {
            try {
              const me = await board.me();
              const thread = await board.thread(row.progressRoot);
              const messages = [thread.message, ...(thread.replies ?? [])];
              const events: GoalProgressEvent[] = [];
              for (const msg of messages) {
                if (!msg?.by || msg.by.principal !== me.principal || msg.by.actor !== me.actor)
                  continue;
                const parsed = parseGoalProgressBlock(msg.text ?? "");
                if (parsed && parsed.schema !== "goal.request" && parsed.data.goal === goalSlug) {
                  events.push(parsed);
                }
              }
              if (isMaxExperimentsExhausted(events, maxExperiments)) {
                log("goal.hook.max_experiments_reached", { goalSlug, sessionId, maxExperiments });
                ctx.cancel("max_experiments_reached");
                ctx.end?.("max_experiments_reached");
                if (sessionId) {
                  await enforcement.ledger.settleSession(sessionId, "canceled");
                }
                void Promise.resolve()
                  .then(() =>
                    enforcement.halt(goalSlug, "failed", "max_experiments_reached", sessionId),
                  )
                  .catch((error) => {
                    log("goal.hook.halt_failed", {
                      goalSlug,
                      sessionId,
                      error: error instanceof Error ? error.message : String(error),
                    });
                  });
                return;
              }
            } catch (error) {
              log("goal.hook.max_experiments_check_failed", {
                goalSlug,
                sessionId,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          }
        }
        if (sessionId) {
          await enforcement.ledger.reopenSession(sessionId);
        }
      },
      async "turn.settled"(event, ctx) {
        const enforcement = getEnforcement();
        const sessionId = ctx.session.id;
        if (!sessionId) return;
        const outcome = typeof event.data?.outcome === "string" ? event.data.outcome : "completed";
        const sessionRow = await enforcement.ledger.findSession(sessionId);
        if (!sessionRow) return;
        await enforcement.ledger.settleSession(sessionId, outcome);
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
        const usage = enforcement.readUsage(event.data, ctx);
        if (!usage || usage.counts.costUsdMicros <= 0) return;

        const { sessionId, idempotencyKey, counts } = usage;
        const attrs = ctx.session.auth?.current?.attributes as AttrMap;
        const goalSlug = await resolveGoalSlug(enforcement.ledger, sessionId, attrs);
        if (!goalSlug) return;

        const updated = await enforcement.ledger.recordUsage({
          idempotencyKey,
          goalSlug,
          sessionId,
          ...counts,
        });

        const alreadyHalted = HALTED_STATES.has(updated.state);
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
        }

        const budgetExhausted =
          !alreadyHalted &&
          updated.budgetUsdMicros > 0 &&
          updated.spentUsdMicros >= updated.budgetUsdMicros;
        if (budgetExhausted) {
          log("goal.hook.budget_exhausted", {
            goalSlug,
            sessionId,
            spentUsdMicros: updated.spentUsdMicros,
            budgetUsdMicros: updated.budgetUsdMicros,
            overshootUsdMicros: updated.spentUsdMicros - updated.budgetUsdMicros,
          });
          ctx.cancel("budget_exhausted");
          ctx.end("budget_exhausted");
          void Promise.resolve()
            .then(() => enforcement.halt(goalSlug, "failed", "budget_exhausted", sessionId))
            .catch((error) => {
              log("goal.hook.halt_failed", {
                goalSlug,
                sessionId,
                error: error instanceof Error ? error.message : String(error),
              });
            });
        }

        if (!updated.applied) return;

        const crossed = crossedSpendThresholds(
          updated.previousSpentUsdMicros,
          updated.spentUsdMicros,
          updated.budgetUsdMicros,
        );

        const publishSideEffects = async () => {
          let row: GoalRecord | null = null;
          try {
            row = await enforcement.ledger.get(goalSlug);
          } catch (error) {
            log("goal.hook.spend_lookup_failed", {
              goalSlug,
              sessionId,
              error: error instanceof Error ? error.message : String(error),
            });
            return;
          }
          const board = row ? enforcement.transportFor?.(row) : undefined;
          if (!row || !board) return;

          if (crossed.length > 0) {
            try {
              const ownerHandle = (await enforcement.ownerHandleFor(row)) ?? row.ownerUserId;
              const channels = resolveGoalStreams(
                ownerHandle,
                goalSlug,
                row.clientOptions?.channels,
                enforcement.resolveStreams,
              );
              const spentUsd = updated.spentUsdMicros / 1_000_000;
              const budgetUsd = updated.budgetUsdMicros / 1_000_000;
              let progressRoot = row.progressRoot;
              for (const pct of crossed) {
                const seq = await enforcement.ledger.nextSeq(goalSlug);
                const spendData: Record<string, unknown> = {
                  goal: goalSlug,
                  seq,
                  at: new Date().toISOString(),
                  spentUsd,
                  budgetUsd,
                };
                const text = formatGoalProgressBlock(
                  "goal.spend",
                  1,
                  spendData,
                  `Goal spend reached ${pct}% ($${spentUsd.toFixed(4)} / $${budgetUsd.toFixed(2)})`,
                );
                const labels = goalProgressLabels(goalSlug, "goal.spend", seq, spendData);
                const spendId = `goal:${goalSlug}:${seq}`;
                let posted: unknown;
                if (progressRoot && typeof board.reply === "function") {
                  posted = await board.reply(progressRoot, { text, labels, id: spendId });
                } else {
                  posted = await board.post(channels.events, {
                    text,
                    labels: row.kickoffThread
                      ? { ...labels, [ORIGIN_THREAD_LABEL]: row.kickoffThread }
                      : labels,
                    id: spendId,
                  });
                }
                if (!progressRoot) {
                  progressRoot = postedMessageId(posted);
                  await enforcement.ledger.setProgressRoot(goalSlug, progressRoot);
                }
              }
            } catch (error) {
              log("goal.hook.spend_post_failed", {
                goalSlug,
                sessionId,
                thresholds: crossed,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          }

          if (!budgetExhausted) {
            await enforcement.publishRootLabels?.(
              {
                ...row,
                spentUsdMicros: Math.max(row.spentUsdMicros, updated.spentUsdMicros),
                budgetUsdMicros: updated.budgetUsdMicros,
              },
              crossed.length > 0 ? "threshold" : "spend",
            );
          }
        };

        if (alreadyHalted) {
          void publishSideEffects();
          return;
        }
        await publishSideEffects();
      },
    },
  });
}
