import { retryOutcomes, isFailure, blocked } from "./retries.js";
import { studyFailures, unexplained } from "./failure-cases.js";
import { hasCause, refineFailureSignature } from "./classify.js";
import { digest } from "./config.js";
import { metricPriority } from "./gates.js";
import { isTranscriptLabel } from "./transcripts.js";
import type {
  CorrectionAttribution,
  Evidence,
  Experiment,
  FailureCoverage,
  FailureTheme,
  Finding,
  FindingEvidence,
  InvestigationRecord,
  Metric,
  Observation,
  TelemetryOverview,
} from "./types.js";

const p95 = (values: number[]) => values.sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1];
const isNegativeFeedback = (o: Observation): boolean =>
  o.kind === "feedback" &&
  (o.feedback === "correction" || o.feedback === "failure") &&
  (o.confidence ?? 0) >= 0.8;

type CorrectionOutcome = "completed" | "failed" | "cancelled" | "unknown";

const feedbackKey = ({ session, turn, principal }: Observation) =>
  JSON.stringify([session, turn, principal]);

export function correctionOutcomes(
  observations: readonly Observation[],
): Record<CorrectionOutcome, number> | undefined {
  const corrected = new Map<string, CorrectionOutcome | undefined>();
  for (const o of observations) {
    if (!o.delegated && isNegativeFeedback(o)) corrected.set(feedbackKey(o), undefined);
  }
  if (!corrected.size) return;

  for (const o of observations) {
    if (o.kind !== "turn" || o.target !== "agent" || o.delegated) continue;
    if (!o.session || !o.turn || !o.principal) continue;
    const key = feedbackKey(o);
    if (!corrected.has(key)) continue;
    const previous = corrected.get(key);
    const { outcome } = o;
    if (
      (previous !== undefined && previous !== outcome) ||
      (outcome !== "completed" && outcome !== "failed" && outcome !== "cancelled")
    )
      corrected.set(key, "unknown");
    else corrected.set(key, outcome);
  }

  const counts = { completed: 0, failed: 0, cancelled: 0, unknown: 0 };
  for (const outcome of corrected.values()) counts[outcome ?? "unknown"]++;
  return counts;
}

const isCall = (o: Observation): boolean => o.kind === "tool" || o.kind === "turn";
export function withoutRoots(
  observations: readonly Observation[],
  excludedRoots: ReadonlySet<string>,
): Observation[] {
  return observations.filter(
    (o) => !excludedRoots.has(o.session) && !(o.delegated && excludedRoots.has(o.delegated.root)),
  );
}
export function failureStudy(
  evidence: Evidence,
  baseline?: Evidence,
  excludedRoots: ReadonlySet<string> = new Set(),
) {
  const eligible = (window: Evidence) => {
    if (!window.complete || !window.observationsComplete) return;
    const observations = withoutRoots(window.observations, excludedRoots);
    return observations.some((o) => o.kind === "gap") ? undefined : observations;
  };
  const observations = eligible(evidence);
  if (!observations) return;
  const prior =
    baseline && baseline.window.to <= evidence.window.from ? eligible(baseline) : undefined;
  return studyFailures(observations, prior);
}

const DAY_MS = 86_400_000;
export const MAX_RANKED_FINDINGS = 10;

function materiallyWorsened(
  current: Pick<Finding, "metric" | "count" | "samples">,
  prior: Pick<Finding, "count" | "samples">,
): boolean {
  if (current.metric === "latency") return false;
  if (current.count < prior.count + 3) return false;
  if (current.samples > 0 && prior.samples > 0)
    return current.count / current.samples >= (prior.count / prior.samples) * 1.5;
  return current.count >= prior.count * 1.5;
}

const activeExperimentStatuses = new Set<Experiment["status"]>([
  "analyzing",
  "coding",
  "review",
  "ready",
  "merging",
  "deploying",
  "monitoring",
]);

export function isFindingCooledDown(
  finding: Finding,
  history: readonly Experiment[],
  base: string,
  now = Date.now(),
  investigations: readonly InvestigationRecord[] = [],
): boolean {
  if (history.some((e) => e.base === base && e.finding.id === finding.id)) return true;
  const recorded = investigations.find((entry) => entry?.findingId === finding.id);
  const prior = history
    .filter((e) => e.finding.id === finding.id)
    .sort((a, b) => (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt));
  const latest = prior[0];
  const recordedAt = recorded ? (recorded.updatedAt ?? recorded.lastCheckedAt) : -1;
  const latestAt = latest ? latest.updatedAt || latest.createdAt : -1;
  const latestSupersedes =
    recorded !== undefined &&
    latest !== undefined &&
    (latestAt > recordedAt ||
      (latest.base === recorded.lastBase &&
        recorded.lastOutcome === "proposed" &&
        !activeExperimentStatuses.has(latest.status)));
  const triaged = history
    .flatMap((e) =>
      (e.triage ?? [])
        .filter((entry) => entry.finding.id === finding.id)
        .map((entry) => ({
          base: e.base,
          at: e.updatedAt || e.createdAt,
          finding: entry.finding,
        })),
    )
    .sort((a, b) => b.at - a.at)[0];
  const triagedUncovered =
    triaged !== undefined &&
    triaged.at > Math.max(recordedAt, latestAt) &&
    !(
      recorded &&
      recorded.lastBase === triaged.base &&
      (recorded.lastOutcome === "no-action" || recorded.lastOutcome === "rejected")
    ) &&
    !(latest && latest.base === triaged.base && latest.status === "rejected");
  if (triagedUncovered) {
    if (triaged.base === base) return true;
    const streak =
      recorded && (recorded.lastOutcome === "no-action" || recorded.lastOutcome === "rejected")
        ? recorded.consecutiveRejections + 1
        : 1;
    const cooldownMs = Math.min(7, 1 << Math.min(streak, 3)) * DAY_MS;
    if (now - triaged.at >= cooldownMs) return false;
    return !materiallyWorsened(finding, triaged.finding);
  }
  if (recorded && !latestSupersedes) {
    if (recorded.lastBase === base) return true;
    if (recorded.lastOutcome !== "no-action" && recorded.lastOutcome !== "rejected") return false;
    const streak = Math.max(1, recorded.consecutiveRejections);
    const cooldownMs = Math.min(7, 1 << Math.min(streak, 3)) * DAY_MS;
    if (now - recorded.lastCheckedAt >= cooldownMs) return false;
    return !materiallyWorsened(finding, recorded.lastFinding);
  }
  if (!latest || latest.status !== "rejected") return false;
  let consecutive = 0;
  for (const entry of prior) {
    if (entry.status !== "rejected") break;
    consecutive++;
  }
  if (
    recorded &&
    latest.base === recorded.lastBase &&
    recorded.lastOutcome === "proposed" &&
    recorded.consecutiveRejections + 1 > consecutive
  )
    consecutive = recorded.consecutiveRejections + 1;
  const cooldownMs = Math.min(7, 1 << Math.min(consecutive, 3)) * DAY_MS;
  if (now - latestAt >= cooldownMs) return false;
  return !materiallyWorsened(finding, latest.finding);
}

export function rankFindings(
  evidence: Evidence,
  baseline?: Evidence,
  extraFindings: readonly Finding[] = [],
  excludedRoots: ReadonlySet<string> = new Set(),
  attempted: ReadonlySet<string> | ((finding: Finding) => boolean) = new Set(),
  study = failureStudy(evidence, baseline, excludedRoots),
): Finding[] {
  if (!evidence.complete) return [];
  const findings: Finding[] = [...(study?.findings ?? [])];
  const observations = withoutRoots(evidence.observations, excludedRoots);
  const targets = new Set(
    observations.filter((o) => o.kind === "tool" || o.kind === "turn").map((o) => o.target),
  );
  for (const target of targets) {
    const calls = observations.filter((o) => o.target === target && isCall(o) && !blocked(o));
    const turnKey = (o: Observation) => `${o.session}:${o.turn}`;
    const turns = new Set(calls.map(turnKey));
    const feedback = observations.filter(
      (o) =>
        isNegativeFeedback(o) &&
        (o.target === target || target === "agent") &&
        turns.has(turnKey(o)),
    );
    const corrected = new Set(feedback.map(turnKey));
    const principals = new Set(feedback.map((o) => o.principal));
    const finding = (
      metric: Finding["metric"],
      count: number,
      summary: string,
      principalCount = principals.size,
      sampleCount = calls.length,
    ): Finding => ({
      id: digest([target, metric]).slice(0, 24),
      target,
      metric,
      count,
      samples: sampleCount,
      principals: principalCount,
      summary,
    });
    if (corrected.size >= 3 && principals.size >= 2)
      findings.push(
        finding(
          "correction",
          corrected.size,
          `${corrected.size}/${turns.size} distinct turns corrected or reported failed across ${principals.size} principals`,
          principals.size,
          turns.size,
        ),
      );
    const failed = calls.filter(isFailure);
    const signatureFindings: Finding[] = [];
    const bySignature = new Map<string, Observation[]>();
    const unsplitFailed: Observation[] = [];
    for (const o of failed) {
      if (target !== "agent" && o.attributes) {
        const refined = refineFailureSignature(target, o.attributes);
        const signature =
          refined ?? (typeof o.attributes.failure === "string" ? o.attributes.failure : undefined);
        if (signature && !signature.endsWith(":other")) {
          const group = bySignature.get(signature) ?? [];
          group.push(o);
          bySignature.set(signature, group);
          continue;
        }
      }
      unsplitFailed.push(o);
    }
    for (const [signature, group] of bySignature) {
      if (group.length < 2) {
        unsplitFailed.push(...group);
        continue;
      }
      const sigPrincipals = new Set(group.map((o) => o.principal));
      signatureFindings.push({
        id: digest([target, "failure", signature]).slice(0, 24),
        target,
        metric: "failure",
        count: group.length,
        samples: calls.length,
        principals: sigPrincipals.size,
        summary: `${group.length}/${calls.length} ${target} executions failed with ${signature} across ${sigPrincipals.size} principals`,
      });
    }
    findings.push(...signatureFindings);
    const remainingDegraded = unsplitFailed.filter((o) => o.outcome !== "failed").length;
    if (unsplitFailed.length >= 2)
      findings.push(
        finding(
          "failure",
          unsplitFailed.length,
          remainingDegraded
            ? `${unsplitFailed.length}/${calls.length} ${signatureFindings.length ? "remaining " : ""}observed executions failed (${unsplitFailed.length - remainingDegraded} threw, ${remainingDegraded} returned a failure result)`
            : `${unsplitFailed.length}/${calls.length} ${signatureFindings.length ? "remaining " : ""}observed executions failed`,
          new Set(unsplitFailed.map((o) => o.principal)).size,
        ),
      );

    if (!evidence.observationsComplete) continue;

    if (corrected.size) {
      const priorCalls =
        baseline?.observations.filter((o) => o.target === target && isCall(o) && !blocked(o)) ?? [];
      const priorTurns = new Set(priorCalls.map(turnKey));
      const priorCorrections = new Set(
        baseline?.observations
          .filter((o) => isNegativeFeedback(o) && priorTurns.has(turnKey(o)))
          .map(turnKey),
      );
      if (
        !baseline?.complete ||
        !baseline.observationsComplete ||
        !priorTurns.size ||
        corrected.size / turns.size > priorCorrections.size / priorTurns.size
      )
        continue;
    }
    const measured = calls.filter(
      (o) => o.durationMs !== undefined && Number.isFinite(o.durationMs) && o.durationMs >= 0,
    );
    const durations = measured.map((o) => o.durationMs!);
    if (durations.length >= 5 && p95(durations) > 2000)
      findings.push(
        finding(
          "latency",
          durations.length,
          `p95 ${Math.round(p95(durations))}ms across ${durations.length} completed ${target === "agent" ? "turns" : "tool calls"}`,
          new Set(measured.map((o) => o.principal)).size,
        ),
      );
    const fingerprints = new Set<string>();
    const repeatedPrincipals = new Set<string>();
    let repeated = 0;
    for (const call of calls)
      if (call.fingerprint) {
        const key = `${turnKey(call)}:${call.fingerprint}`;
        if (fingerprints.has(key)) {
          repeated++;
          repeatedPrincipals.add(call.principal);
        } else fingerprints.add(key);
      }
    if (repeated >= 2)
      findings.push(
        finding(
          "redundancy",
          repeated,
          `${repeated} repeated HMAC argument fingerprints within turns; verify that repetition was unnecessary`,
          repeatedPrincipals.size,
        ),
      );
  }
  const failedRuns = evidence.runs.filter((r) => !r.scheduled && r.status === "failed");
  if (failedRuns.length >= 2 && !findings.some((f) => f.metric === "failure"))
    findings.push({
      id: digest(["agent-runs", "failure"]).slice(0, 24),
      target: "agent",
      metric: "failure",
      count: failedRuns.length,
      samples: evidence.runs.filter((r) => !r.scheduled).length,
      principals: 0,
      summary: `${failedRuns.length} terminal failed runs; inspect a reproducible cause before changing code`,
    });
  const skipped =
    typeof attempted === "function" ? attempted : (item: Finding) => attempted.has(item.id);
  const merged = new Map<string, Finding>();
  for (const item of [...findings, ...extraFindings]) {
    const existing = merged.get(item.id);
    if (!existing || item.count > existing.count) merged.set(item.id, item);
  }
  const byMetric = new Map<Metric, Finding[]>();
  const compareWithinMetric = (a: Finding, b: Finding) =>
    b.principals - a.principals ||
    b.count - a.count ||
    Number(a.target === "agent") - Number(b.target === "agent");
  for (const item of merged.values()) {
    if (skipped(item)) continue;
    const bucket = byMetric.get(item.metric) ?? [];
    bucket.push(item);
    byMetric.set(item.metric, bucket);
  }
  const metrics = [...byMetric.keys()].sort((a, b) => metricPriority(b) - metricPriority(a));
  for (const metric of metrics) {
    const bucket = byMetric.get(metric)!.sort(compareWithinMetric);
    if (metric === "classification") byMetric.set(metric, bucket.slice(0, 1));
  }
  const diverse: Finding[] = [];
  for (let round = 0; diverse.length < MAX_RANKED_FINDINGS; round++) {
    let added = false;
    for (const metric of metrics) {
      const candidate = byMetric.get(metric)?.[round];
      if (!candidate) continue;
      diverse.push(candidate);
      added = true;
      if (diverse.length >= MAX_RANKED_FINDINGS) break;
    }
    if (!added) break;
  }
  return diverse;
}
export function summarizeUsage(evidence: Evidence) {
  const runs = evidence.runs.filter((r) => !r.scheduled);
  const priced = runs.filter((r) => r.usage?.costUsd !== undefined);
  return {
    runs: runs.length,
    pricedRuns: priced.length,
    reportedCostUsd: priced.length ? priced.reduce((sum, r) => sum + r.usage!.costUsd!, 0) : null,
  };
}

const MAX_ATTRIBUTE_KEYS = 12;
const MAX_ATTRIBUTE_VALUES = 8;
const turnKey = (o: Observation) => `${o.session}:${o.turn}`;
function top<T>(counts: Map<string, T>, size: number, weight: (value: T) => number) {
  return [...counts.entries()].sort((a, b) => weight(b[1]) - weight(a[1])).slice(0, size);
}
function share(values: readonly string[]): number {
  if (!values.length) return 0;
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return Math.round((Math.max(...counts.values()) / values.length) * 1000) / 1000;
}
function errorKey(o: Observation): string | undefined {
  if (o.error) return o.error.name ? `${o.error.name}:${o.error.code}` : o.error.code;
  if (o.degraded) {
    const status = o.attributes?.status ?? o.attributes?.exitCode;
    return status === undefined ? "degraded" : `degraded:${String(status)}`;
  }
  return undefined;
}
function callsFor(observations: readonly Observation[], target: string): Observation[] {
  return observations
    .filter((o) => isCall(o) && o.target === target)
    .map((o) => {
      if (!isFailure(o) || !o.attributes) return o;
      const failure = refineFailureSignature(target, o.attributes);
      return failure === undefined ? o : { ...o, attributes: { ...o.attributes, failure } };
    });
}

function toolFailureKey(o: Observation): string {
  const refined = o.attributes ? refineFailureSignature(o.target, o.attributes) : undefined;
  if (refined) return refined;
  if (typeof o.attributes?.failure === "string") return o.attributes.failure;
  if (typeof o.attributes?.errorCategory === "string" && o.attributes.errorCategory)
    return `${o.target}:${o.attributes.errorCategory}`;
  const err = errorKey(o);
  return err ? `${o.target}:${err}` : `${o.target}:other`;
}

function rootTargetTurns(observations: readonly Observation[], target: string) {
  const turns = new Map<string, string>();
  for (const o of observations) {
    if (o.delegated || !isCall(o) || blocked(o) || o.target !== target) continue;
    if (!o.session || !o.turn || !o.principal) continue;
    const key = feedbackKey(o);
    const rev = o.revision ? o.revision.slice(0, 12) : "unknown";
    const existing = turns.get(key);
    if (existing === undefined) turns.set(key, rev);
    else if (existing !== rev) turns.set(key, "unknown");
  }
  return turns;
}

export function correctionAttribution(
  observations: readonly Observation[],
  target = "agent",
  baselineObservations?: readonly Observation[],
): CorrectionAttribution | undefined {
  const targetTurns = rootTargetTurns(observations, target);
  const corrected = new Map<
    string,
    {
      session: string;
      principal: string;
      outcome?: CorrectionOutcome;
      transcript?: string;
      targets: Set<string>;
      failures: Set<string>;
    }
  >();
  for (const o of observations) {
    if (o.delegated || !isNegativeFeedback(o)) continue;
    if (!o.session || !o.turn || !o.principal) continue;
    if (o.target !== target && target !== "agent") continue;
    const key = feedbackKey(o);
    if (!targetTurns.has(key)) continue;
    const entry = corrected.get(key) ?? {
      session: o.session,
      principal: o.principal,
      targets: new Set<string>(),
      failures: new Set<string>(),
    };
    entry.targets.add(o.target);
    corrected.set(key, entry);
  }
  if (!corrected.size) return;

  for (const o of observations) {
    if (o.kind !== "turn" || o.target !== "agent" || o.delegated) continue;
    if (!o.session || !o.turn || !o.principal) continue;
    const entry = corrected.get(feedbackKey(o));
    if (!entry) continue;
    const { outcome } = o;
    if (
      (entry.outcome !== undefined && entry.outcome !== outcome) ||
      (outcome !== "completed" && outcome !== "failed" && outcome !== "cancelled")
    )
      entry.outcome = "unknown";
    else entry.outcome = outcome;
    const turnError = o.error ? errorKey(o) : undefined;
    if (turnError) entry.failures.add(`agent:${turnError}`);
    if (o.transcript !== undefined) {
      const label = isTranscriptLabel(o.transcript) ? o.transcript : "unavailable";
      if (entry.transcript === undefined) entry.transcript = label;
      else if (entry.transcript !== label) entry.transcript = "unavailable";
    }
  }

  const toolTotalTurns = new Map<string, Set<string>>();
  const toolStats = new Map<
    string,
    { turns: Set<string>; failedTurns: Set<string>; principals: Set<string> }
  >();
  for (const o of observations) {
    if (o.kind !== "tool" || o.delegated || blocked(o)) continue;
    if (!o.session || !o.turn || !o.principal) continue;
    const key = feedbackKey(o);
    const total = toolTotalTurns.get(o.target) ?? new Set<string>();
    total.add(key);
    toolTotalTurns.set(o.target, total);
    const entry = corrected.get(key);
    if (!entry) continue;
    const stats = toolStats.get(o.target) ?? {
      turns: new Set<string>(),
      failedTurns: new Set<string>(),
      principals: new Set<string>(),
    };
    stats.turns.add(key);
    stats.principals.add(o.principal);
    if (isFailure(o)) {
      stats.failedTurns.add(key);
      entry.failures.add(toolFailureKey(o));
    }
    toolStats.set(o.target, stats);
  }

  const outcomes = { completed: 0, failed: 0, cancelled: 0, unknown: 0 };
  const sessions: string[] = [];
  const principals: string[] = [];
  const revisionTotals = new Map<string, number>();
  for (const rev of targetTurns.values()) {
    revisionTotals.set(rev, (revisionTotals.get(rev) ?? 0) + 1);
  }
  const revisionCorrected = new Map<string, { corrections: number; principals: Set<string> }>();
  const failureCounts = new Map<string, { turns: number; principals: Set<string> }>();
  const targetCounts = new Map<string, number>();
  const transcripts: Record<string, number> = {};

  for (const [key, entry] of corrected) {
    outcomes[entry.outcome ?? "unknown"]++;
    sessions.push(entry.session);
    principals.push(entry.principal);
    const rev = targetTurns.get(key) ?? "unknown";
    const revEntry = revisionCorrected.get(rev) ?? { corrections: 0, principals: new Set() };
    revEntry.corrections++;
    revEntry.principals.add(entry.principal);
    revisionCorrected.set(rev, revEntry);
    for (const failKey of entry.failures) {
      const f = failureCounts.get(failKey) ?? { turns: 0, principals: new Set() };
      f.turns++;
      f.principals.add(entry.principal);
      failureCounts.set(failKey, f);
    }
    for (const reportedTarget of entry.targets) {
      targetCounts.set(reportedTarget, (targetCounts.get(reportedTarget) ?? 0) + 1);
    }
    if (entry.transcript) transcripts[entry.transcript] = (transcripts[entry.transcript] ?? 0) + 1;
  }

  let baselineSummary: CorrectionAttribution["baseline"];
  if (baselineObservations) {
    const priorTurns = rootTargetTurns(baselineObservations, target);
    if (priorTurns.size > 0) {
      const priorCorrected = new Set<string>();
      const priorPrincipals = new Set<string>();
      for (const o of baselineObservations) {
        if (o.delegated || !isNegativeFeedback(o)) continue;
        if (!o.session || !o.turn || !o.principal) continue;
        if (o.target !== target && target !== "agent") continue;
        const key = feedbackKey(o);
        if (!priorTurns.has(key)) continue;
        priorCorrected.add(key);
        priorPrincipals.add(o.principal);
      }
      baselineSummary = {
        turns: priorTurns.size,
        corrections: priorCorrected.size,
        principals: priorPrincipals.size,
      };
    }
  }

  return {
    turns: corrected.size,
    sessions: new Set(sessions).size,
    principals: new Set(principals).size,
    concentration: {
      topSessionShare: share(sessions),
      topPrincipalShare: share(principals),
    },
    outcomes,
    revisions: top(revisionCorrected, 5, (v) => v.corrections * 1e6 + v.principals.size).map(
      ([revision, counts]) => ({
        revision,
        turns: revisionTotals.get(revision) ?? 0,
        corrections: counts.corrections,
        principals: counts.principals.size,
      }),
    ),
    tools: top(
      toolStats,
      MAX_ATTRIBUTE_VALUES,
      (v) => v.turns.size * 1e6 + v.failedTurns.size * 1e3 + v.principals.size,
    ).map(([toolTarget, stats]) => ({
      target: toolTarget,
      turns: stats.turns.size,
      failedTurns: stats.failedTurns.size,
      principals: stats.principals.size,
      totalTurns: toolTotalTurns.get(toolTarget)?.size ?? stats.turns.size,
    })),
    failures: top(
      failureCounts,
      MAX_ATTRIBUTE_VALUES,
      (v) => v.turns * 1e6 + v.principals.size,
    ).map(([key, counts]) => ({
      key,
      turns: counts.turns,
      principals: counts.principals.size,
    })),
    transcripts,
    targets: top(targetCounts, MAX_ATTRIBUTE_VALUES, (v) => v).map(([reportedTarget, turns]) => ({
      target: reportedTarget,
      turns,
    })),
    ...(baselineSummary && { baseline: baselineSummary }),
  };
}

export function withObservedPrincipals(finding: Finding, evidence: FindingEvidence): Finding {
  const principals = finding.metric === "failure" ? evidence.failedPrincipals : evidence.principals;
  return finding.principals === 0 && principals > 0 ? { ...finding, principals } : finding;
}

export function describeFinding(
  evidence: Evidence,
  finding: Finding,
  baseline?: Evidence,
  excludedRoots: ReadonlySet<string> = new Set(),
  study = finding.metric === "classification"
    ? failureStudy(evidence, baseline, excludedRoots)
    : undefined,
): FindingEvidence {
  const observations = withoutRoots(evidence.observations, excludedRoots);
  const attempts = callsFor(observations, finding.target);
  const calls = attempts.filter((o) => !blocked(o));
  const failed = calls.filter(isFailure);
  const turnOutcomes = new Map<string, string>();
  for (const o of observations)
    if (o.kind === "turn" && o.outcome) turnOutcomes.set(turnKey(o), o.outcome);
  const outcomes: Record<string, number> = {};
  for (const o of calls) {
    const key = o.degraded && o.outcome !== "failed" ? "degraded" : (o.outcome ?? "unknown");
    outcomes[key] = (outcomes[key] ?? 0) + 1;
  }
  const errors = new Map<string, number>();
  for (const o of failed) {
    const key = errorKey(o);
    if (key) errors.set(key, (errors.get(key) ?? 0) + 1);
  }
  const attributeCounts = new Map<string, Map<string, { calls: number; failures: number }>>();
  for (const o of calls)
    for (const [key, value] of Object.entries(o.attributes ?? {})) {
      const values = attributeCounts.get(key) ?? new Map();
      attributeCounts.set(key, values);
      const entry = values.get(String(value)) ?? { calls: 0, failures: 0 };
      entry.calls++;
      if (isFailure(o)) entry.failures++;
      values.set(String(value), entry);
    }
  const attributes: FindingEvidence["attributes"] = {};
  for (const [key, values] of top(attributeCounts, MAX_ATTRIBUTE_KEYS, (v) => v.size))
    attributes[key] = top(values, MAX_ATTRIBUTE_VALUES, (v) => v.failures * 1e6 + v.calls).map(
      ([value, counts]) => ({ value, ...counts }),
    );
  const turnImpact: Record<string, number> = {};
  for (const key of new Set(failed.map(turnKey))) {
    const outcome = turnOutcomes.get(key) ?? "unknown";
    turnImpact[outcome] = (turnImpact[outcome] ?? 0) + 1;
  }
  const available =
    evidence.complete &&
    evidence.observationsComplete &&
    !observations.some((o) => o.kind === "gap");
  const retries = retryOutcomes(available ? attempts : []);
  const { recovered } = retries;
  const revisions = new Map<string, { calls: number; failures: number }>();
  for (const o of calls) {
    const key = o.revision ? o.revision.slice(0, 12) : "unknown";
    const entry = revisions.get(key) ?? { calls: 0, failures: 0 };
    entry.calls++;
    if (isFailure(o)) entry.failures++;
    revisions.set(key, entry);
  }
  const durations = calls.flatMap((o) =>
    o.durationMs !== undefined && Number.isFinite(o.durationMs) && o.durationMs >= 0
      ? [o.durationMs]
      : [],
  );
  const sorted = [...durations].sort((a, b) => a - b);
  const turns = new Set(calls.map(turnKey));
  const feedback = { corrections: 0, failures: 0, successes: 0 };
  for (const o of observations)
    if (
      o.kind === "feedback" &&
      turns.has(turnKey(o)) &&
      (o.target === finding.target || o.target === "agent")
    ) {
      if (o.feedback === "correction") feedback.corrections++;
      else if (o.feedback === "failure") feedback.failures++;
      else if (o.feedback === "success") feedback.successes++;
    }
  const priorObservations = baseline
    ? withoutRoots(baseline.observations, excludedRoots)
    : undefined;
  const prior = priorObservations
    ? callsFor(priorObservations, finding.target).filter((o) => !blocked(o))
    : [];
  const cleanBaseline =
    baseline?.complete &&
    baseline.observationsComplete &&
    priorObservations &&
    !priorObservations.some((o) => o.kind === "gap")
      ? priorObservations
      : undefined;
  const attribution = available
    ? correctionAttribution(observations, finding.target, cleanBaseline)
    : undefined;
  const failureCase =
    finding.metric === "classification" ? study?.cases.get(finding.id) : undefined;
  const delegatedCalls = calls.filter((o) => o.delegated);
  const signatureOf = (o: Observation) =>
    typeof o.attributes?.failure === "string" ? o.attributes.failure : undefined;
  const priorSignatures = new Map<string, number>();
  for (const o of prior.filter(isFailure)) {
    const signature = signatureOf(o);
    if (signature) priorSignatures.set(signature, (priorSignatures.get(signature) ?? 0) + 1);
  }
  const bySignature = new Map<string, Observation[]>();
  for (const o of failed) {
    const signature = signatureOf(o);
    if (signature) {
      const group = bySignature.get(signature) ?? [];
      group.push(o);
      bySignature.set(signature, group);
    }
  }
  const signatures = top(bySignature, MAX_ATTRIBUTE_VALUES, (group) => group.length).map(
    ([signature, group]) => ({
      signature,
      failures: group.length,
      sessions: new Set(group.map((o) => o.session)).size,
      principals: new Set(group.map((o) => o.principal)).size,
      unrecovered: group.filter((o) => !recovered.has(o)).length,
      ...(baseline && prior.length && { baselineFailures: priorSignatures.get(signature) ?? 0 }),
    }),
  );
  return {
    target: finding.target,
    metric: finding.metric,
    window: evidence.window,
    samples: calls.length,
    failures: failed.length,
    sessions: new Set(calls.map((o) => o.session)).size,
    turns: turns.size,
    principals: new Set(calls.map((o) => o.principal)).size,
    failedPrincipals: new Set(failed.map((o) => o.principal)).size,
    delegated: { calls: delegatedCalls.length, failures: delegatedCalls.filter(isFailure).length },
    outcomes,
    errors: top(errors, 10, (v) => v).map(([key, count]) => ({ key, count })),
    attributes,
    concentration: {
      topSessionShare: share(failed.map((o) => o.session)),
      topPrincipalShare: share(failed.map((o) => o.principal)),
    },
    turnImpact,
    ...(failureCase && { failureCase }),
    recovery: {
      available,
      recoveredInTurn: recovered.size,
      retriedSameInput: retries.retried.size,
      repeatedFailures: retries.repeatedFailures.size,
      blockedRepeats: attempts.length - calls.length,
      selfHealedAdjusted: retries.selfHealedAdjusted.size,
      recoveredAfterHuman: retries.recoveredAfterHuman.size,
      unrecovered: failed.length - recovered.size,
    },
    revisions: top(revisions, 5, (v) => v.calls).map(([revision, counts]) => ({
      revision,
      ...counts,
    })),
    ...(sorted.length && {
      latencyMs: {
        p50: sorted[Math.ceil(sorted.length * 0.5) - 1]!,
        p95: sorted[Math.ceil(sorted.length * 0.95) - 1]!,
        max: sorted[sorted.length - 1]!,
      },
    }),
    feedback,
    ...(attribution && { correctionAttribution: attribution }),
    ...(baseline &&
      prior.length && {
        baseline: {
          window: baseline.window,
          samples: prior.length,
          failures: prior.filter(isFailure).length,
        },
      }),
    signatures,
    telemetryGaps: telemetryGaps(evidence.observations),
  };
}

export function uncategorizedFailures(
  observations: readonly Observation[],
  excludedRoots: ReadonlySet<string> = new Set(),
): FailureCoverage {
  const failed = withoutRoots(observations, excludedRoots).filter(
    (o) => o.kind === "tool" && isFailure(o),
  );
  const shapes = new Map<string, number>();
  type Group = FailureCoverage["groups"][number];
  const groups = new Map<string, Group>();
  const comparison = { compared: 0, resolved: 0, changed: 0, lost: 0, unresolved: 0 };
  let uncategorized = 0,
    withShape = 0,
    missingText = 0;
  for (const o of failed) {
    if (o.classification) {
      comparison.compared++;
      if (o.classification !== "unchanged") comparison[o.classification]++;
    }
    if (!unexplained(o)) continue;
    uncategorized++;
    const { failure, exitCode, status, errorShape, errorTextMissing } = o.attributes ?? {};
    const group: Omit<Group, "count"> = { target: o.target };
    if (typeof failure === "string") group.signature = failure;
    if (typeof exitCode === "number") group.exitCode = exitCode;
    if (typeof status === "string") group.status = status;
    if (typeof errorShape === "string") {
      group.shape = errorShape;
      withShape++;
      shapes.set(errorShape, (shapes.get(errorShape) ?? 0) + 1);
    } else if (errorTextMissing === true) {
      group.missingText = true;
      missingText++;
    }
    const key = JSON.stringify(group);
    const existing = groups.get(key);
    if (existing) existing.count++;
    else groups.set(key, { ...group, count: 1 });
  }
  const common = top(groups, MAX_ATTRIBUTE_VALUES, (group) => group.count).map(
    ([, group]) => group,
  );
  return {
    failures: failed.length,
    uncategorized,
    ...(comparison.compared && { comparison }),
    withShape,
    missingText,
    unrecorded: uncategorized - withShape - missingText,
    groups: common,
    remaining: uncategorized - common.reduce((sum, group) => sum + group.count, 0),
    shapes: top(shapes, 5, (count) => count).map(([shape, count]) => ({ shape, count })),
  };
}

export function telemetryGaps(observations: readonly Observation[]): number {
  return observations.reduce((sum, o) => (o.kind === "gap" ? sum + (o.count ?? 0) : sum), 0);
}

export function overview(
  evidence: Evidence,
  excludedRoots: ReadonlySet<string> = new Set(),
): TelemetryOverview {
  const observations = withoutRoots(evidence.observations, excludedRoots);
  const tools = new Map<string, { calls: number; failures: number; delegated: number }>();
  const themes = new Map<
    string,
    { failures: number; principals: Set<string>; tools: Map<string, number> }
  >();
  const turns: Record<string, number> = {};
  const feedback: Record<string, number> = {};
  let rejectedCalls = 0;
  for (const o of observations) {
    if (o.kind === "tool" && !blocked(o)) {
      const entry = tools.get(o.target) ?? { calls: 0, failures: 0, delegated: 0 };
      entry.calls++;
      if (isFailure(o)) {
        entry.failures++;
        const rawCategory = o.attributes?.errorCategory;
        const category =
          typeof rawCategory === "string" && rawCategory !== "other" && rawCategory
            ? rawCategory
            : undefined;
        const theme =
          category ??
          (o.error?.code && hasCause(undefined, o.error.code) ? o.error.code : undefined);
        if (theme) {
          const stats = themes.get(theme) ?? {
            failures: 0,
            principals: new Set<string>(),
            tools: new Map<string, number>(),
          };
          stats.failures++;
          stats.principals.add(o.principal);
          stats.tools.set(o.target, (stats.tools.get(o.target) ?? 0) + 1);
          themes.set(theme, stats);
        }
      }
      if (o.delegated) entry.delegated++;
      if (o.outcome === "rejected") rejectedCalls++;
      tools.set(o.target, entry);
    } else if (o.kind === "turn")
      turns[o.outcome ?? "unknown"] = (turns[o.outcome ?? "unknown"] ?? 0) + 1;
    else if (o.kind === "feedback" && o.feedback)
      feedback[o.feedback] = (feedback[o.feedback] ?? 0) + 1;
  }
  const failureThemes: FailureTheme[] = [...themes.entries()]
    .sort(
      (a, b) =>
        b[1].principals.size - a[1].principals.size ||
        b[1].failures - a[1].failures ||
        a[0].localeCompare(b[0]),
    )
    .slice(0, MAX_ATTRIBUTE_VALUES)
    .map(([theme, stats]) => ({
      theme,
      failures: stats.failures,
      tools: stats.tools.size,
      principals: stats.principals.size,
      topTools: [...stats.tools.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 3)
        .map(([target]) => target),
    }));
  const runs: Record<string, number> = {};
  for (const run of evidence.runs) runs[run.status] = (runs[run.status] ?? 0) + 1;
  return {
    window: evidence.window,
    ...(failureThemes.length && { failureThemes }),
    tools: top(tools, 25, (v) => v.failures * 1e6 + v.calls).map(([target, counts]) => ({
      target,
      ...counts,
    })),
    turns,
    rejectedCalls,
    feedback,
    runs,
    telemetryGaps: telemetryGaps(evidence.observations),
  };
}
