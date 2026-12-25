import {
  commitShaMatches,
  foldGoal,
  type GoalContract,
  type GoalCriteria,
  type GoalCriterion,
  type GoalExperiment,
  type GoalProgressEvent,
  type GoalVerdict,
  type GoalVerdictResult,
  type MetricContract,
} from "./goal-progress-core.ts";

import { isPendingJudgeResult } from "./goal-log-v1-core.ts";

const MAX_VERDICT_NOTE_CHARS = 300;

export function evaluateMetricResult(
  contract: MetricContract,
  headValue: number,
): GoalVerdictResult {
  const direction = contract.direction ?? (contract.target <= contract.baseline ? "min" : "max");
  const pass = direction === "min" ? headValue <= contract.target : headValue >= contract.target;
  return {
    id: "metric",
    kind: "metric",
    pass,
    value: headValue,
  };
}

export function evaluateCheckResult(
  criterion: Pick<GoalCriterion, "id">,
  exitCode: number,
  note?: string,
): GoalVerdictResult {
  const trimmed = note?.trim();
  const capped =
    trimmed && trimmed.length > 0 ? trimmed.slice(0, MAX_VERDICT_NOTE_CHARS) : undefined;
  const result: GoalVerdictResult = {
    id: criterion.id,
    kind: "check",
    pass: exitCode === 0,
    exit: exitCode,
  };
  if (capped) result.note = capped;
  return result;
}

export function computeVerdictAchieved(results: readonly GoalVerdictResult[]): boolean {
  return results.length > 0 && results.every((result) => result.pass);
}

function findFrozenRequirements(sorted: readonly GoalProgressEvent[]): {
  contractEvent?: { schema: "goal.contract"; version: 1; data: GoalContract };
  criteriaEvent?: { schema: "goal.criteria"; version: 1; data: GoalCriteria };
} {
  const contractEvent = sorted.find(
    (e): e is { schema: "goal.contract"; version: 1; data: GoalContract } =>
      e.schema === "goal.contract",
  );
  const criteriaEvent = sorted.find(
    (e): e is { schema: "goal.criteria"; version: 1; data: GoalCriteria } =>
      e.schema === "goal.criteria",
  );
  return { contractEvent, criteriaEvent };
}

function verdictCoversCurrentRequirements(
  verdict: GoalVerdict,
  contractEvent: { schema: "goal.contract"; version: 1; data: GoalContract } | undefined,
  criteriaEvent: { schema: "goal.criteria"; version: 1; data: GoalCriteria } | undefined,
  requireAllPass: boolean,
): boolean {
  if (!contractEvent && !criteriaEvent) return false;
  if (contractEvent && verdict.measured <= contractEvent.data.seq) return false;
  if (criteriaEvent && verdict.measured <= criteriaEvent.data.seq) return false;

  const byId = new Map<string, GoalVerdictResult>();
  for (const res of verdict.results) {
    if (byId.has(res.id)) return false;
    byId.set(res.id, res);
  }

  let expectedCount = 0;
  let deterministicFailed = false;
  if (contractEvent) {
    expectedCount += 1;
    const metricRes = byId.get("metric");
    if (!metricRes || metricRes.kind !== "metric") return false;
    if (typeof metricRes.value !== "number" || !Number.isFinite(metricRes.value)) return false;
    if (!metricRes.pass) deterministicFailed = true;
    if (requireAllPass) {
      if (!metricRes.pass) return false;
      if (!evaluateMetricResult(contractEvent.data, metricRes.value).pass) return false;
    }
  }
  if (criteriaEvent) {
    for (const c of criteriaEvent.data.criteria) {
      if (c.kind === "check") {
        expectedCount += 1;
        const critRes = byId.get(c.id);
        if (!critRes || critRes.kind !== "check") return false;
        if (!critRes.pass) deterministicFailed = true;
        if (requireAllPass && !critRes.pass) return false;
      }
    }
    for (const c of criteriaEvent.data.criteria) {
      if (c.kind === "judge") {
        const critRes = byId.get(c.id);
        if (!critRes) {
          if (requireAllPass || !deterministicFailed) return false;
          continue;
        }
        if (isPendingJudgeResult(critRes)) return false;
        expectedCount += 1;
        if (critRes.kind !== "judge") return false;
        if (requireAllPass && !critRes.pass) return false;
      }
    }
  }

  return verdict.results.length === expectedCount;
}

export function hasRedBaselineVerdict(events: readonly GoalProgressEvent[]): boolean {
  const sorted = [...events].sort((a, b) => a.data.seq - b.data.seq);
  const { contractEvent, criteriaEvent } = findFrozenRequirements(sorted);
  const folded = foldGoal(sorted);
  const verdicts = Object.values(folded.verdicts ?? {});
  return verdicts.some(
    (verdict) =>
      commitShaMatches(verdict.base, verdict.head) &&
      verdict.achieved === false &&
      computeVerdictAchieved(verdict.results) === false &&
      verdictCoversCurrentRequirements(verdict, contractEvent, criteriaEvent, false),
  );
}

export function hasAchievedKeptOrLandedVerdict(events: readonly GoalProgressEvent[]): boolean {
  const sorted = [...events].sort((a, b) => a.data.seq - b.data.seq);
  const { contractEvent, criteriaEvent } = findFrozenRequirements(sorted);
  const folded = foldGoal(sorted);
  const latestKeptOrLanded = Object.values(folded.experiments)
    .filter((exp): exp is GoalExperiment => exp.state === "kept" || exp.state === "landed")
    .sort((a, b) => a.seq - b.seq)
    .pop();
  if (!latestKeptOrLanded?.head) return false;

  const latestVerdict = sorted
    .filter(
      (event): event is { schema: "goal.verdict"; version: 1; data: GoalVerdict } =>
        event.schema === "goal.verdict" &&
        event.data.exp === latestKeptOrLanded.exp &&
        commitShaMatches(event.data.head, latestKeptOrLanded.head),
    )
    .pop();

  if (!latestVerdict) return false;
  return (
    latestVerdict.data.achieved === true &&
    computeVerdictAchieved(latestVerdict.data.results) === true &&
    verdictCoversCurrentRequirements(latestVerdict.data, contractEvent, criteriaEvent, true)
  );
}
