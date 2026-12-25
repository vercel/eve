import type { GoalCriteriaPayload, GoalVerdict } from "./goal-progress-criteria.ts";
import type { GoalStateValue } from "./goal-progress-lifecycle.ts";
import type {
  GoalDecision,
  GoalExperiment,
  GoalProgressEvent,
  MetricContract,
} from "./goal-progress-core.ts";

export type GoalView = {
  slug: string;
  seq: number;
  state: GoalStateValue;
  reason?: string;
  lastHeartbeatAt?: string;
  contract?: MetricContract;
  criteria?: GoalCriteriaPayload;
  metric?: { baseline: number; target: number; value: number; sha: string };
  experiments: Record<string, GoalExperiment>;
  verdicts?: Record<string, GoalVerdict>;
  decisions: Record<string, GoalDecision>;
  spend?: { spentUsd: number; budgetUsd: number };
};

export const HEX_COMMIT_SHA_RE = /^[0-9a-f]{7,40}$/i;

export function commitShaMatches(
  a: string | undefined,
  b: string | undefined,
  allowNonHexExact = false,
): boolean {
  if (!a || !b) return false;
  if (allowNonHexExact && a === b) return true;
  if (!HEX_COMMIT_SHA_RE.test(a) || !HEX_COMMIT_SHA_RE.test(b)) return false;
  const la = a.toLowerCase(),
    lb = b.toLowerCase();
  return (
    la === lb ||
    (la.length === 40 && lb.length < 40 && la.startsWith(lb)) ||
    (lb.length === 40 && la.length < 40 && lb.startsWith(la))
  );
}

export function foldGoal(events: readonly GoalProgressEvent[], from?: GoalView): GoalView {
  const sorted = [...events].sort((a, b) => a.data.seq - b.data.seq);
  const firstGoal = from?.slug ?? sorted[0]?.data.goal ?? "";
  const view: GoalView = from
    ? {
        ...from,
        experiments: { ...from.experiments },
        decisions: { ...from.decisions },
      }
    : {
        slug: firstGoal,
        seq: 0,
        state: "requested",
        experiments: {},
        decisions: {},
      };
  if (from?.verdicts) view.verdicts = { ...from.verdicts };

  const isTerminal = (s: GoalStateValue) => s === "completed" || s === "failed" || s === "canceled";
  const alreadyAppliedAtSameSeq = (event: GoalProgressEvent): boolean => {
    switch (event.schema) {
      case "goal.contract":
        return view.contract !== undefined;
      case "goal.criteria":
        return view.criteria !== undefined;
      case "goal.verdict":
        return view.verdicts?.[event.data.exp]?.seq === event.data.seq;
      case "goal.experiment": {
        const cur = view.experiments[event.data.exp];
        return cur?.seq === event.data.seq && cur?.state === event.data.state;
      }
      default:
        return true;
    }
  };
  for (const event of sorted) {
    if (event.data.seq < view.seq) continue;
    if (event.data.seq === view.seq && alreadyAppliedAtSameSeq(event)) continue;
    if (event.data.seq > view.seq) view.seq = event.data.seq;
    if (!view.slug) view.slug = event.data.goal;
    switch (event.schema) {
      case "goal.state":
        if (!isTerminal(view.state)) {
          view.state = event.data.state;
          view.reason = event.data.reason;
        }
        if (event.data.spentUsd !== undefined && event.data.budgetUsd !== undefined) {
          view.spend = { spentUsd: event.data.spentUsd, budgetUsd: event.data.budgetUsd };
        }
        break;
      case "goal.contract":
        if (!view.contract) {
          const { goal: _g, seq: _s, at: _a, ...contract } = event.data;
          view.contract = contract;
        }
        break;
      case "goal.criteria":
        if (!view.criteria) {
          const { goal: _g, seq: _s, at: _a, ...criteria } = event.data;
          view.criteria = criteria;
        }
        break;
      case "goal.verdict": {
        const prevExp = view.experiments[event.data.exp];
        if (
          prevExp?.state === "dispatched" &&
          (!commitShaMatches(event.data.base, prevExp.base, true) ||
            (prevExp.head !== undefined && !commitShaMatches(event.data.head, prevExp.head, true)))
        ) {
        } else {
          if (!view.verdicts) view.verdicts = {};
          view.verdicts[event.data.exp] = event.data;
        }
        break;
      }
      case "goal.experiment": {
        const prev = view.experiments[event.data.exp];
        if (event.data.state === "dispatched" || event.data.state === "proposed") {
          const experiment: GoalExperiment = { ...event.data };
          if (event.data.predicted === undefined && prev?.predicted !== undefined) {
            experiment.predicted = prev.predicted;
          }
          if (event.data.task === undefined && prev?.task !== undefined) {
            experiment.task = prev.task;
          }
          view.experiments[event.data.exp] = experiment;
        } else if (
          event.data.state === "measured" &&
          prev?.state === "dispatched" &&
          (!commitShaMatches(event.data.base, prev.base, true) ||
            (prev.head !== undefined && !commitShaMatches(event.data.head, prev.head, true)))
        ) {
        } else {
          view.experiments[event.data.exp] = { ...prev, ...event.data };
        }
        break;
      }
      case "goal.metric":
        view.metric = {
          baseline: event.data.baseline,
          target: event.data.target,
          value: event.data.value,
          sha: event.data.sha,
        };
        break;
      case "goal.decision":
        view.decisions[event.data.id] = event.data;
        break;
      case "goal.spend":
        view.spend = { spentUsd: event.data.spentUsd, budgetUsd: event.data.budgetUsd };
        break;
      case "goal.opened":
        if (!isTerminal(view.state)) view.state = "opening";
        break;
      case "goal.heartbeat":
        view.lastHeartbeatAt = event.data.at;
        if (!isTerminal(view.state)) view.state = event.data.state;
        break;
      case "goal.completed":
        view.state = "completed";
        break;
      case "goal.failed":
        view.state = "failed";
        view.reason = event.data.reason;
        break;
      case "goal.baseline":
      case "goal.attempt":
        break;
    }
  }
  return view;
}

export function dedupeProgressEvents(
  events: readonly GoalProgressEvent[],
  seenSeqs: Set<number> = new Set(),
): GoalProgressEvent[] {
  const out: GoalProgressEvent[] = [];
  for (const event of events) {
    if (seenSeqs.has(event.data.seq)) continue;
    seenSeqs.add(event.data.seq);
    out.push(event);
  }
  return out;
}
