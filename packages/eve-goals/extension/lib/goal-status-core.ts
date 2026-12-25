import {
  foldGoal,
  HALTED_GOAL_STATES,
  type GoalDecision,
  type GoalExperiment,
  type GoalExperimentState,
  type GoalProgressEvent,
  type GoalStateValue,
  type GoalVerdict,
  type VerdictResultKind,
} from "./goal-progress-core.ts";
import { countDispatchedExperiments } from "./goal-dispatch-core.ts";

export interface GoalStatusInput {
  slug: string;
  state: GoalStateValue;
  reason: string | null;
  seq: number;
  budgetUsdMicros: number;
  spentUsdMicros: number;
  deadlineAt: string | null;
  request: {
    timeoutSec: number;
    maxExperiments?: number;
  };
}

export interface GoalStatusIncumbent {
  exp: string;
  head: string;
  seq: number;
  value?: number;
  delta?: number;
}

export interface GoalStatusTarget {
  metric?: {
    metric: string;
    direction: "min" | "max";
    baseline: number;
    target: number;
    unit?: string;
  };
  criteria?: {
    total: number;
    checkIds: string[];
    judgeIds: string[];
  };
}

export interface GoalStatusInFlightExperiment {
  exp: string;
  state: "dispatched" | "measured";
  base: string;
  head?: string;
  summary: string;
  seq: number;
  task?: string;
}

export interface GoalStatusFailingCheck {
  id: string;
  kind: VerdictResultKind;
  exp: string;
  exit?: number;
  value?: number;
  note?: string;
}

export interface GoalStatusOpenDecision {
  id: string;
  kind: GoalDecision["kind"];
  summary: string;
  seq: number;
}

export interface GoalStatusDigest {
  slug: string;
  seq: number;
  state: GoalStateValue;
  reason: string | null;
  incumbent: GoalStatusIncumbent | null;
  target: GoalStatusTarget | null;
  experimentsByState: Record<GoalExperimentState, number>;
  experimentsInFlight: GoalStatusInFlightExperiment[];
  settledExperimentIds: string[];
  dispatchedCount: number;
  maxExperiments: number | null;
  rejectsSinceLastKeep: number;
  failingChecks: GoalStatusFailingCheck[];
  openDecisions: GoalStatusOpenDecision[];
  spend: {
    spentUsd: number;
    budgetUsd: number;
    remainingUsd: number;
  };
  deadline: {
    deadlineAt: string | null;
    timeoutSec: number;
    remainingSec: number | null;
    expired: boolean;
  };
}

const SETTLED_STATES: ReadonlySet<GoalExperimentState> = new Set(["kept", "rejected", "landed"]);

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function resolveIncumbent(sorted: readonly GoalProgressEvent[]): GoalStatusIncumbent | null {
  let latest: GoalStatusIncumbent | null = null;
  for (const event of sorted) {
    if (event.schema !== "goal.experiment") continue;
    const { state, exp, head, seq, value, delta } = event.data;
    if ((state === "kept" || state === "landed") && typeof head === "string" && head.length > 0) {
      const next: GoalStatusIncumbent = {
        exp,
        head,
        seq,
      };
      if (value !== undefined) next.value = value;
      if (delta !== undefined) next.delta = delta;
      latest = next;
    }
  }
  return latest;
}

function countRejectsSinceLastKeep(
  sorted: readonly GoalProgressEvent[],
  incumbentSeq: number,
): number {
  let count = 0;
  for (const event of sorted) {
    if (event.schema !== "goal.experiment") continue;
    if (event.data.state === "rejected" && event.data.seq > incumbentSeq) {
      count += 1;
    }
  }
  return count;
}

function pickVerdictForFailingChecks(
  verdicts: Record<string, GoalVerdict> | undefined,
  incumbent: GoalStatusIncumbent | null,
): GoalVerdict | null {
  if (!verdicts) return null;
  if (incumbent && verdicts[incumbent.exp]) {
    return verdicts[incumbent.exp]!;
  }
  let latest: GoalVerdict | null = null;
  for (const verdict of Object.values(verdicts)) {
    if (!latest || verdict.seq > latest.seq) {
      latest = verdict;
    }
  }
  return latest;
}

export function buildGoalStatusDigest(
  goal: GoalStatusInput,
  events: readonly GoalProgressEvent[],
  nowMs: number,
): GoalStatusDigest {
  const sorted = [...events].sort((a, b) => a.data.seq - b.data.seq);
  const folded = foldGoal(sorted);

  const state: GoalStateValue =
    sorted.length === 0 ||
    (HALTED_GOAL_STATES.has(goal.state) && !HALTED_GOAL_STATES.has(folded.state))
      ? goal.state
      : folded.state;
  const reason =
    state === goal.state && HALTED_GOAL_STATES.has(goal.state)
      ? (goal.reason ?? folded.reason ?? null)
      : (folded.reason ?? goal.reason ?? null);

  const incumbent = resolveIncumbent(sorted);
  if (
    incumbent &&
    incumbent.value === undefined &&
    folded.metric &&
    folded.metric.sha === incumbent.head
  ) {
    incumbent.value = folded.metric.value;
  }

  let target: GoalStatusTarget | null = null;
  if (folded.contract || folded.criteria) {
    target = {};
    if (folded.contract) {
      const metric: NonNullable<GoalStatusTarget["metric"]> = {
        metric: folded.contract.metric,
        direction: folded.contract.direction ?? "min",
        baseline: folded.contract.baseline,
        target: folded.contract.target,
      };
      if (folded.contract.unit !== undefined) metric.unit = folded.contract.unit;
      target.metric = metric;
    }
    if (folded.criteria) {
      const checkIds: string[] = [];
      const judgeIds: string[] = [];
      for (const c of folded.criteria.criteria) {
        if (c.kind === "check") checkIds.push(c.id);
        else judgeIds.push(c.id);
      }
      target.criteria = {
        total: folded.criteria.criteria.length,
        checkIds,
        judgeIds,
      };
    }
  }

  const experimentsByState: Record<GoalExperimentState, number> = {
    proposed: 0,
    dispatched: 0,
    measured: 0,
    kept: 0,
    rejected: 0,
    landed: 0,
  };
  const experimentsInFlight: GoalStatusInFlightExperiment[] = [];
  const settledEntries: Array<{ exp: string; seq: number }> = [];

  for (const exp of Object.values(folded.experiments) as GoalExperiment[]) {
    experimentsByState[exp.state] += 1;
    if (exp.state === "dispatched" || exp.state === "measured") {
      const inFlight: GoalStatusInFlightExperiment = {
        exp: exp.exp,
        state: exp.state,
        base: exp.base,
        summary: exp.summary,
        seq: exp.seq,
      };
      if (exp.head !== undefined) inFlight.head = exp.head;
      if (exp.task !== undefined) inFlight.task = exp.task;
      experimentsInFlight.push(inFlight);
    } else if (SETTLED_STATES.has(exp.state)) {
      settledEntries.push({ exp: exp.exp, seq: exp.seq });
    }
  }
  experimentsInFlight.sort((a, b) => a.seq - b.seq);
  settledEntries.sort((a, b) => a.seq - b.seq);

  const rejectsSinceLastKeep = countRejectsSinceLastKeep(sorted, incumbent?.seq ?? 0);

  const verdict = pickVerdictForFailingChecks(folded.verdicts, incumbent);
  const failingChecks: GoalStatusFailingCheck[] = verdict
    ? verdict.results
        .filter((r) => !r.pass)
        .map((r) => {
          const failing: GoalStatusFailingCheck = {
            id: r.id,
            kind: r.kind,
            exp: verdict.exp,
          };
          if (r.exit !== undefined) failing.exit = r.exit;
          if (r.value !== undefined) failing.value = r.value;
          if (r.note !== undefined) failing.note = r.note;
          return failing;
        })
    : [];

  const openDecisions: GoalStatusOpenDecision[] = Object.values(folded.decisions)
    .filter((d) => d.state === "open")
    .sort((a, b) => a.seq - b.seq)
    .map((d) => ({
      id: d.id,
      kind: d.kind,
      summary: d.summary,
      seq: d.seq,
    }));

  const budgetUsd = roundUsd(goal.budgetUsdMicros / 1_000_000);
  const rowSpentUsd = goal.spentUsdMicros / 1_000_000;
  const ledgerSpentUsd = folded.spend?.spentUsd ?? 0;
  const spentUsd = roundUsd(Math.max(rowSpentUsd, ledgerSpentUsd));
  const remainingUsd = roundUsd(Math.max(0, budgetUsd - spentUsd));

  const deadlineMs = goal.deadlineAt ? Date.parse(goal.deadlineAt) : Number.NaN;
  const hasDeadline = Number.isFinite(deadlineMs);
  const remainingSec = hasDeadline ? Math.max(0, Math.floor((deadlineMs - nowMs) / 1000)) : null;
  const expired = hasDeadline ? nowMs >= deadlineMs : false;

  return {
    slug: goal.slug,
    seq: Math.max(folded.seq, goal.seq),
    state,
    reason,
    incumbent,
    target,
    experimentsByState,
    experimentsInFlight,
    settledExperimentIds: settledEntries.map((e) => e.exp),
    dispatchedCount: countDispatchedExperiments(sorted),
    maxExperiments: goal.request.maxExperiments ?? null,
    rejectsSinceLastKeep,
    failingChecks,
    openDecisions,
    spend: {
      spentUsd,
      budgetUsd,
      remainingUsd,
    },
    deadline: {
      deadlineAt: goal.deadlineAt,
      timeoutSec: goal.request.timeoutSec,
      remainingSec,
      expired,
    },
  };
}
