import { DEFAULT_GOAL_TIMEOUT_SEC, MAX_GOAL_TIMEOUT_SEC } from "./goal-operation-schemas.ts";
import { GoalInputError } from "./input-error.ts";

export const GOAL_STATES = ["running", "completed", "failed", "canceled"] as const;
export type GoalState = (typeof GOAL_STATES)[number];

export const HALTED_GOAL_STATES: ReadonlySet<GoalState> = new Set([
  "completed",
  "failed",
  "canceled",
]);

export interface GoalRecord {
  slug: string;
  goal: string;
  ownerUserId: string;
  teamId?: string;
  scopeId?: string;
  kickoffThread?: string | null;
  state: GoalState;
  reason: string | null;
  budgetUsdMicros: number;
  spentUsdMicros: number;
  deadlineAt: string | null;
  createdAt: string;
  updatedAt: string;
  repo?: string | null;
  metricCmd?: string | null;
}

export function resolveGoalDeadlineAt(timeoutSec: number | undefined, nowMs: number): string {
  const sec = Math.min(timeoutSec ?? DEFAULT_GOAL_TIMEOUT_SEC, MAX_GOAL_TIMEOUT_SEC);
  return new Date(nowMs + sec * 1000).toISOString();
}

export function parseGoalDeadlineMs(deadlineAt?: string | null): number | undefined {
  if (deadlineAt === undefined || deadlineAt === null || deadlineAt === "") {
    return undefined;
  }
  const deadlineMs = Date.parse(deadlineAt);
  if (!Number.isFinite(deadlineMs)) {
    throw new GoalInputError(`Invalid goal deadlineAt "${deadlineAt}".`, 400);
  }
  return deadlineMs;
}

export function isPastDeadline(deadlineAt: string | null | undefined, nowMs: number): boolean {
  if (!deadlineAt) return false;
  const deadlineMs = Date.parse(deadlineAt);
  return Number.isFinite(deadlineMs) && nowMs >= deadlineMs;
}
