import {
  commitShaMatches,
  foldGoal,
  type GoalExperiment,
  type GoalProgressEvent,
  type GoalStateValue,
} from "./goal-progress-core.ts";
import { GoalInputError } from "./input-error.ts";
import { evaluateMetricResult, hasAchievedKeptOrLandedVerdict } from "./goal-verdict-core.ts";

export const DEFAULT_MAX_INFLIGHT = 1;

export interface IncumbentHead {
  exp: string;
  head: string;
  seq: number;
}

export interface MaxExperimentsCheck {
  dispatchedCount: number;
  maxExperiments?: number;
  capReached: boolean;
}

export interface MaxInflightCheck {
  inflightCount: number;
  inflightExps: string[];
  maxInflight: number;
  capReached: boolean;
}

export interface StaleKeepCheck {
  stale: boolean;
  incumbent: IncumbentHead | null;
}

export interface QualificationDispatchContext {
  goalState?: GoalStateValue;
  baseSha?: string;
  headSha?: string;
}

const QUALIFICATION_STATES: ReadonlySet<GoalStateValue> = new Set([
  "requested",
  "opening",
  "qualifying",
]);

function sortedEvents(events: readonly GoalProgressEvent[]): GoalProgressEvent[] {
  return [...events].sort((a, b) => a.data.seq - b.data.seq);
}

function experimentEvents(
  events: readonly GoalProgressEvent[],
): Array<{ schema: "goal.experiment"; version: 1; data: GoalExperiment }> {
  return sortedEvents(events).filter(
    (event): event is { schema: "goal.experiment"; version: 1; data: GoalExperiment } =>
      event.schema === "goal.experiment",
  );
}

export function isQualificationBaselineDispatch(
  expId: string | undefined,
  context?: QualificationDispatchContext,
): boolean {
  return (
    expId === "baseline" &&
    context?.goalState === "qualifying" &&
    typeof context.baseSha === "string" &&
    typeof context.headSha === "string" &&
    commitShaMatches(context.baseSha, context.headSha)
  );
}

export function latestIncumbentHead(events: readonly GoalProgressEvent[]): IncumbentHead | null {
  let latest: IncumbentHead | null = null;
  for (const event of experimentEvents(events)) {
    const { state, head, exp, seq } = event.data;
    if ((state === "kept" || state === "landed") && typeof head === "string" && head.length > 0) {
      latest = { exp, head, seq };
    }
  }
  return latest;
}

export function assertDispatchBaseIsIncumbent(
  events: readonly GoalProgressEvent[],
  baseSha: string,
): IncumbentHead | null {
  const incumbent = latestIncumbentHead(events);
  if (!incumbent) return null;
  if (!commitShaMatches(incumbent.head, baseSha)) {
    throw new GoalInputError(
      `Dispatched experiment base "${baseSha}" must match the latest kept/landed incumbent head "${incumbent.head}" (from "${incumbent.exp}" #${incumbent.seq}).`,
      400,
    );
  }
  return incumbent;
}

export function countDispatchedExperiments(events: readonly GoalProgressEvent[]): number {
  let count = 0;
  let inQualification = true;
  for (const event of sortedEvents(events)) {
    if (event.schema === "goal.state") {
      inQualification = QUALIFICATION_STATES.has(event.data.state);
      continue;
    }
    if (event.schema !== "goal.experiment" || event.data.state !== "dispatched") {
      continue;
    }
    const isQualBaseline =
      inQualification &&
      event.data.exp === "baseline" &&
      typeof event.data.head === "string" &&
      commitShaMatches(event.data.base, event.data.head);
    if (!isQualBaseline) {
      count += 1;
    }
  }
  return count;
}

export function isMaxExperimentsReached(dispatchedCount: number, maxExperiments?: number): boolean {
  return (
    maxExperiments !== undefined &&
    Number.isInteger(maxExperiments) &&
    maxExperiments > 0 &&
    dispatchedCount >= maxExperiments
  );
}

export function checkMaxExperimentsCap(
  events: readonly GoalProgressEvent[],
  maxExperiments?: number,
  expId?: string,
  context?: QualificationDispatchContext,
): MaxExperimentsCheck {
  const dispatchedCount = countDispatchedExperiments(events);
  const exempt = isQualificationBaselineDispatch(expId, context);
  const capReached = !exempt && isMaxExperimentsReached(dispatchedCount, maxExperiments);
  const status: MaxExperimentsCheck = {
    dispatchedCount,
    capReached,
  };
  if (maxExperiments !== undefined) {
    status.maxExperiments = maxExperiments;
  }
  return status;
}

export function assertWithinMaxExperiments(
  events: readonly GoalProgressEvent[],
  maxExperiments?: number,
  expId?: string,
  context?: QualificationDispatchContext,
): MaxExperimentsCheck {
  const status = checkMaxExperimentsCap(events, maxExperiments, expId, context);
  if (status.capReached) {
    throw new GoalInputError(
      `Goal reached its maxExperiments cap (${status.dispatchedCount}/${status.maxExperiments}); cannot dispatch "${expId ?? "experiment"}".`,
      409,
    );
  }
  return status;
}

function isPendingCompletion(events: readonly GoalProgressEvent[]): boolean {
  const folded = foldGoal(events);
  if (folded.criteria) {
    return hasAchievedKeptOrLandedVerdict(events);
  }
  const exps = experimentEvents(events);
  let latestKept: GoalExperiment | null = null;
  for (const event of exps) {
    if (event.data.state === "kept" || event.data.state === "landed") {
      latestKept = event.data;
    }
  }
  if (!latestKept) return false;
  if (!folded.contract) return true;
  if (typeof latestKept.value !== "number" || !Number.isFinite(latestKept.value)) {
    return false;
  }
  return evaluateMetricResult(folded.contract, latestKept.value).pass;
}

export function isMaxExperimentsExhausted(
  events: readonly GoalProgressEvent[],
  maxExperiments?: number,
): boolean {
  if (maxExperiments === undefined || !Number.isInteger(maxExperiments) || maxExperiments <= 0) {
    return false;
  }
  const sorted = sortedEvents(events);
  const dispatchedCount = countDispatchedExperiments(sorted);
  if (dispatchedCount > maxExperiments) {
    return true;
  }
  if (dispatchedCount < maxExperiments) {
    return false;
  }

  let inQualification = true;
  const dispatchedStateByExp = new Map<string, GoalExperiment["state"]>();
  for (const event of sorted) {
    if (event.schema === "goal.state") {
      inQualification = QUALIFICATION_STATES.has(event.data.state);
      continue;
    }
    if (event.schema !== "goal.experiment") continue;
    const { exp, state, base, head } = event.data;
    if (state === "proposed") continue;
    if (state === "dispatched") {
      const isQualBaseline =
        inQualification &&
        exp === "baseline" &&
        typeof head === "string" &&
        commitShaMatches(base, head);
      if (!isQualBaseline) {
        dispatchedStateByExp.set(exp, state);
      }
      continue;
    }
    if (dispatchedStateByExp.has(exp)) {
      dispatchedStateByExp.set(exp, state);
    }
  }

  if (dispatchedStateByExp.size === 0) return false;
  for (const state of dispatchedStateByExp.values()) {
    if (state === "dispatched" || state === "measured") {
      return false;
    }
  }
  return !isPendingCompletion(sorted);
}

export function resolveMaxInflight(maxInflight?: number): number {
  return maxInflight !== undefined && Number.isInteger(maxInflight) && maxInflight > 0
    ? maxInflight
    : DEFAULT_MAX_INFLIGHT;
}

export function inFlightExperiments(events: readonly GoalProgressEvent[]): string[] {
  let inQualification = true;
  const inflight = new Set<string>();
  for (const event of sortedEvents(events)) {
    if (event.schema === "goal.state") {
      inQualification = QUALIFICATION_STATES.has(event.data.state);
      continue;
    }
    if (event.schema !== "goal.experiment") continue;
    const { exp, state, base, head } = event.data;
    if (state === "proposed") continue;
    if (state === "dispatched") {
      const isQualBaseline =
        inQualification &&
        exp === "baseline" &&
        typeof head === "string" &&
        commitShaMatches(base, head);
      if (!isQualBaseline) {
        inflight.add(exp);
      }
      continue;
    }
    if (state === "kept" || state === "rejected" || state === "landed") {
      inflight.delete(exp);
    }
  }
  return [...inflight].sort();
}

export function countInflightExperiments(events: readonly GoalProgressEvent[]): number {
  return inFlightExperiments(events).length;
}

export function checkMaxInflightCap(
  events: readonly GoalProgressEvent[],
  maxInflight?: number,
  expId?: string,
  context?: QualificationDispatchContext,
): MaxInflightCheck {
  const limit = resolveMaxInflight(maxInflight);
  const inflightExps = inFlightExperiments(events);
  const exempt = isQualificationBaselineDispatch(expId, context);
  const alreadyInflight = expId !== undefined && inflightExps.includes(expId);
  const capReached = !exempt && !alreadyInflight && inflightExps.length >= limit;
  return {
    inflightCount: inflightExps.length,
    inflightExps,
    maxInflight: limit,
    capReached,
  };
}

export function assertWithinMaxInflight(
  events: readonly GoalProgressEvent[],
  maxInflight?: number,
  expId?: string,
  context?: QualificationDispatchContext,
): MaxInflightCheck {
  const status = checkMaxInflightCap(events, maxInflight, expId, context);
  if (status.capReached) {
    throw new GoalInputError(
      `Goal reached its maxInflight cap (${status.inflightCount}/${status.maxInflight} in flight: ${status.inflightExps.join(", ")}); settle an in-flight experiment before dispatching "${expId ?? "experiment"}".`,
      409,
    );
  }
  return status;
}

export function checkKeepIncumbent(
  events: readonly GoalProgressEvent[],
  expId: string,
  dispatchSeq: number,
): StaleKeepCheck {
  const incumbent = latestIncumbentHead(events);
  const stale = incumbent !== null && incumbent.exp !== expId && incumbent.seq >= dispatchSeq;
  return { stale, incumbent };
}

export function assertKeepNotStale(
  events: readonly GoalProgressEvent[],
  expId: string,
  dispatchSeq: number,
): IncumbentHead | null {
  const { stale, incumbent } = checkKeepIncumbent(events, expId, dispatchSeq);
  if (stale && incumbent) {
    throw new GoalInputError(
      `Cannot keep/land "${expId}" (dispatched at #${dispatchSeq}): "${incumbent.exp}" was already kept/landed at #${incumbent.seq} (head ${incumbent.head}); rebase and re-dispatch from the new incumbent.`,
      409,
    );
  }
  return incumbent;
}

export function resolveMeasuredExperimentVerdict(
  events: readonly GoalProgressEvent[],
  expId: string,
  expState: string,
  resolvedData: Record<string, unknown>,
  measuredSeq?: number,
): { expectedDispatchSeq: number; data: Record<string, unknown> } {
  const latestDispatch = experimentEvents(events)
    .filter((event) => event.data.exp === expId && event.data.state === "dispatched")
    .pop();

  if (!latestDispatch) {
    throw new GoalInputError(
      `Cannot mark experiment "${expId}" as ${expState} without a dispatched goal.experiment@1 event in /events.`,
      400,
    );
  }

  const measuredForCurrentDispatch = experimentEvents(events).filter(
    (event) =>
      event.data.state === "measured" &&
      event.data.exp === expId &&
      event.data.seq > latestDispatch.data.seq &&
      commitShaMatches(event.data.base, latestDispatch.data.base) &&
      (latestDispatch.data.head === undefined ||
        (event.data.head !== undefined &&
          commitShaMatches(event.data.head, latestDispatch.data.head))),
  );

  if (measuredForCurrentDispatch.length === 0) {
    throw new GoalInputError(
      `Cannot mark experiment "${expId}" as ${expState} without a matching measured goal.experiment@1 event for current dispatch #${latestDispatch.data.seq}.`,
      400,
    );
  }

  const cited =
    measuredSeq !== undefined
      ? measuredForCurrentDispatch.find((event) => event.data.seq === measuredSeq)
      : measuredForCurrentDispatch[measuredForCurrentDispatch.length - 1];

  if (!cited) {
    throw new GoalInputError(
      `Cited measuredSeq ${measuredSeq} is not a valid measurement for experiment "${expId}" under current dispatch #${latestDispatch.data.seq}.`,
      400,
    );
  }

  if (
    resolvedData.base !== undefined &&
    (typeof resolvedData.base !== "string" || !commitShaMatches(cited.data.base, resolvedData.base))
  ) {
    throw new GoalInputError(
      `Conflicting base "${String(resolvedData.base)}" for experiment "${expId}": measurement #${cited.data.seq} recorded "${cited.data.base}".`,
      400,
    );
  }
  if (
    resolvedData.head !== undefined &&
    cited.data.head !== undefined &&
    (typeof resolvedData.head !== "string" || !commitShaMatches(cited.data.head, resolvedData.head))
  ) {
    throw new GoalInputError(
      `Conflicting head "${String(resolvedData.head)}" for experiment "${expId}": measurement #${cited.data.seq} recorded "${cited.data.head}".`,
      400,
    );
  }
  if (
    resolvedData.value !== undefined &&
    cited.data.value !== undefined &&
    resolvedData.value !== cited.data.value
  ) {
    throw new GoalInputError(
      `Conflicting value ${String(resolvedData.value)} for experiment "${expId}": measurement #${cited.data.seq} recorded ${cited.data.value}.`,
      400,
    );
  }
  if (
    resolvedData.delta !== undefined &&
    cited.data.delta !== undefined &&
    resolvedData.delta !== cited.data.delta
  ) {
    throw new GoalInputError(
      `Conflicting delta ${String(resolvedData.delta)} for experiment "${expId}": measurement #${cited.data.seq} recorded ${cited.data.delta}.`,
      400,
    );
  }

  const data: Record<string, unknown> = {
    ...resolvedData,
    base: cited.data.base,
  };
  if (cited.data.head !== undefined) {
    data.head = cited.data.head;
  }
  if (cited.data.value !== undefined) {
    data.value = cited.data.value;
  }
  if (cited.data.delta !== undefined) {
    data.delta = cited.data.delta;
  }
  return {
    expectedDispatchSeq: latestDispatch.data.seq,
    data,
  };
}
