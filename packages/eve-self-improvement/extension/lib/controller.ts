import type { ToolContext } from "eve/tools";
import { z } from "zod";
import extension from "../extension.js";
import {
  digest,
  hmacSecret,
  isCandidatePath,
  namespace,
  permitted,
  type Config,
} from "./config.js";
import { requesterKey } from "./delegation.js";
import { ensurePseudonymKey, pseudonym } from "./observe.js";
import {
  correctionOutcomes,
  describeFinding,
  failureStudy,
  isFindingCooledDown,
  overview,
  rankFindings,
  summarizeUsage,
  telemetryGaps,
  uncategorizedFailures,
  withObservedPrincipals,
  withoutRoots,
} from "./analyze.js";
import { recoveryCheck, verifyRecovery, readCheckpoint } from "./recovery.js";
import type { RecoveryWrite } from "./storage.js";
import { significantGap } from "./failure-cases.js";
import { frictionFindings } from "./friction.js";
import { readAgentRuns } from "./agent-runs.js";
import { transcriptInsights } from "./transcripts.js";
import { readTraces, traceFindings } from "./traces.js";
import { allPassed } from "./gates.js";
import { createHostedRunner } from "./hosted.js";
import { boundFeedback, errorSummary, GitHub, Vercel } from "./providers.js";
import {
  inspectCandidate,
  markReady,
  mergeExact,
  reviewFingerprint,
  reconcileBaseUpdate,
  MergePolicyBlocked,
} from "./review.js";
import { receiptValid, verifyChange, verifyRelease } from "./verify.js";
import { store } from "./store.js";
import type {
  Active,
  Check,
  Evidence,
  Experiment,
  Finding,
  FindingEvidence,
  InvestigationRecord,
  Lease,
  Report,
  ReportStatus,
  TraceInsights,
  TriageEntry,
} from "./types.js";
import { nextAction, reportStatusFor } from "./cycle/decide.js";
import { createRevert } from "./revert.js";
import { reconcilePublication } from "./publish.js";
import { monitorRelease } from "./monitor.js";

export type Action = {
  action: "done" | "wait" | "code" | "analyze" | "review";
  lease?: Lease;
  payload?: string;
  report?: Report;
  prefix?: string;
};
const noAction = z.object({
  findingId: z.string(),
  decision: z.literal("no-action"),
  reason: z.string().min(1),
});
const hypothesis = z.object({
  findingId: z.string(),
  hypothesis: z.string().min(1).max(4000),
  change: z.string().min(1).max(4000),
  regression: z.string().min(1).max(4000),
  paths: z.array(z.string()).catch([]),
});
const reviewDecision = z.object({
  action: z.enum(["fix", "accept", "wait"]),
  reason: z.string().min(1).max(4000),
});
const hostFinding = z.object({
  id: z.string().min(1).max(128),
  target: z.string().min(1).max(128),
  metric: z.enum(["correction", "friction", "classification", "failure", "latency", "redundancy"]),
  count: z.number().int().positive(),
  samples: z.number().int().nonnegative(),
  principals: z.number().int().nonnegative(),
  summary: z.string().min(1).max(1000),
});
const hostSignals = z.array(hostFinding).max(20);
const terminal = new Set(["shipped", "merged", "superseded", "rejected", "rolled-back"]);
const date = () => new Date().toISOString().slice(0, 10);
function parseJson(text: string): unknown {
  return JSON.parse(text.replace(/^```(?:json)?\s*/, "").replace(/\s*```$/, ""));
}
const cycleDenied =
  "Self-improvement requires a caller the host authorizes, asking in their own turn; message claims do not authorize it";
/** Default and largest evidence windows a requested cycle may analyze, in hours. */
export const DEFAULT_WINDOW_HOURS = 24;
export const MAX_WINDOW_HOURS = 168;
export async function authorizeCycle(
  ctx: Pick<ToolContext, "session" | "toolName" | "conversation">,
): Promise<string> {
  const prefix = ctx.toolName.slice(0, -"cycle".length);
  if (!ctx.toolName.endsWith("__cycle") || ctx.session.parent) throw new Error(cycleDenied);
  if (await permitted(extension.config, ctx, "cycle")) return prefix;
  throw new Error(cycleDenied);
}
export function windowSeconds(c: Config, hours: number = DEFAULT_WINDOW_HOURS): number {
  const limit = Math.min(MAX_WINDOW_HOURS, c.privacy.retentionDays * 24);
  if (!Number.isInteger(hours) || hours < 1 || hours > limit)
    throw new Error(
      `Choose a whole-hour window between 1 and ${limit} hours; observations are retained for ${c.privacy.retentionDays} days`,
    );
  return hours * 3600;
}
export async function bindings(c: Config): Promise<Check> {
  const git = new GitHub(c),
    platform = new Vercel(c);
  const [repo, project] = await Promise.all([
    git.api(`/repos/${git.repo}`),
    platform.api(`/v9/projects/${c.project.projectId}`),
  ]);
  if (
    project.id !== c.project.projectId ||
    project.accountId !== c.project.teamId ||
    String(project.link?.repoId) !== String(repo.id) ||
    repo.full_name?.toLowerCase() !== git.repo.toLowerCase()
  )
    throw new Error(
      "GitHub repository identity and Vercel Git linkage do not match the configured project/team",
    );
  return {
    name: "repository and Vercel bindings",
    status: "passed",
    reason: "Verified repository ID, Vercel team/project and Git linkage",
  };
}
function reportFindings(experiment: Experiment | null): Finding[] {
  if (!experiment) return [];
  const seen = new Set<string>();
  const all: Finding[] = [];
  for (const finding of [
    ...(experiment.triage?.map((entry) => entry.finding) ?? []),
    experiment.finding,
  ]) {
    if (seen.has(finding.id)) continue;
    seen.add(finding.id);
    all.push(finding);
  }
  return all;
}
function reportFor(
  experiment: Experiment | null,
  status: ReportStatus,
  checks: Check[] = [],
  findings = reportFindings(experiment),
  runId = experiment?.runId,
): Report {
  const id = experiment?.reason?.startsWith("URGENT:")
    ? `alert:${namespace(extension.config)}:${experiment.id}:rollback`
    : runId
      ? `run:${namespace(extension.config)}:${runId}`
      : `daily:${namespace(extension.config)}:${date()}`;
  const report: Report = {
    id,
    date: date(),
    status,
    checks,
    findings,
    ...(experiment?.triage?.length && { triage: experiment.triage }),
    experiment: experiment
      ? {
          id: experiment.id,
          status: experiment.status,
          reason: experiment.reason,
          hypothesis: experiment.hypothesis,
          candidate: experiment.candidate,
          release: experiment.release,
        }
      : undefined,
  };
  if (experiment?.failureCoverage) report.failureCoverage = experiment.failureCoverage;
  if (experiment?.correctionOutcomes) report.correctionOutcomes = experiment.correctionOutcomes;
  if (experiment?.transcripts) report.transcripts = experiment.transcripts;
  if (experiment?.window) report.window = experiment.window;
  return report;
}
async function recordInvestigation(
  c: Config,
  e: Pick<Experiment, "finding" | "base">,
  outcome: InvestigationRecord["lastOutcome"],
  reason?: string,
): Promise<InvestigationRecord> {
  const db = store(c);
  const key = `investigation:${e.finding.id}`;
  const previous = await db.get<InvestigationRecord>(key);
  const now = Date.now();
  const rejected = outcome === "no-action" || outcome === "rejected";
  const sameBase = previous?.lastBase === e.base;
  const sameOutcome = sameBase && previous.lastOutcome === outcome;
  const consecutiveRejections =
    outcome === "merged" || outcome === "shipped"
      ? 0
      : rejected
        ? sameOutcome
          ? Math.max(1, previous.consecutiveRejections)
          : (previous?.consecutiveRejections ?? 0) + 1
        : (previous?.consecutiveRejections ?? 0);
  const totalInvestigations =
    sameBase && (previous.lastOutcome === outcome || previous.lastOutcome === "proposed")
      ? previous.totalInvestigations
      : (previous?.totalInvestigations ?? 0) + 1;
  const record: InvestigationRecord = {
    findingId: e.finding.id,
    target: e.finding.target,
    metric: e.finding.metric,
    createdAt: previous?.createdAt ?? now,
    updatedAt: now,
    lastCheckedAt: now,
    lastBase: e.base,
    lastOutcome: outcome,
    consecutiveRejections,
    totalInvestigations,
    lastFinding: {
      count: e.finding.count,
      samples: e.finding.samples,
      principals: e.finding.principals,
    },
    ...(reason && { lastReason: reason.slice(0, 600) }),
  };
  await db.put(key, record, c.privacy.ledgerDays);
  return record;
}
function analysisStorageKey(report: Report): string {
  return report.id.startsWith("run:")
    ? `analysis:run:${report.id.slice(report.id.lastIndexOf(":") + 1)}`
    : `analysis:${report.date}`;
}
async function save(c: Config, active: Active, recovery?: RecoveryWrite): Promise<void> {
  if (active.experiment?.feedback)
    active.experiment.feedback = boundFeedback(active.experiment.feedback);
  if (active.experiment) active.experiment.updatedAt = Date.now();
  await store(c).save(active.lease, active.experiment, recovery);
}
export async function prepare(
  ctx: Pick<ToolContext, "session" | "toolName" | "callId" | "conversation">,
  options: { hours?: number } = {},
): Promise<Action> {
  const prefix = await authorizeCycle(ctx),
    c = extension.config,
    db = store(c),
    span = windowSeconds(c, options.hours),
    runId = `${ctx.session.id}-${digest([ctx.callId, span]).slice(0, 12)}`,
    analysisId = `analysis:run:${runId}`;
  await ensurePseudonymKey(c);
  hmacSecret(c);
  const requester = ctx.session.auth.current
    ? requesterKey(c, ctx.session.auth.current)
    : undefined;
  const active = await db.acquire(`${ctx.session.id}:${ctx.callId}`);
  if (!active) return { action: "done", report: reportFor(null, "already-running", [], [], runId) };
  let stage = "purge";
  try {
    const cycleRoot = pseudonym(c, ctx.session.id);
    await db.put(
      `cycle-root:${cycleRoot}`,
      { root: cycleRoot, createdAt: Date.now() },
      c.privacy.retentionDays,
    );
    await db.purge();
    stage = "bindings";
    await bindings(c);
    stage = "release-monitor";

    if (active.experiment?.status === "shipped" && active.experiment.release?.deployment)
      await db.put("release:last", active.experiment);
    const previous = await db.get<Experiment>("release:last");
    if (
      previous?.release?.deployment &&
      previous.status !== "superseded" &&
      !previous.release.rollback &&
      active.experiment?.status !== "rolled-back" &&
      (!active.experiment || terminal.has(active.experiment.status) || !active.experiment.release)
    ) {
      const monitoredPrevious = await monitorRelease(c, previous);
      if (!["shipped", "superseded"].includes(monitoredPrevious.status)) {
        if (
          active.experiment &&
          active.experiment.id !== monitoredPrevious.id &&
          !terminal.has(active.experiment.status)
        )
          await db.put("resume:experiment", active.experiment);
        active.experiment = monitoredPrevious;
        await save(c, active);
      }
      await db.put("release:last", monitoredPrevious);
    }
    if (
      active.experiment &&
      terminal.has(active.experiment.status) &&
      active.experiment.status !== "rolled-back"
    ) {
      const pending = await db.get<Experiment>("resume:experiment");
      if (
        ((pending && pending.id !== active.experiment.id) ||
          active.experiment.id.startsWith("revert-")) &&
        active.experiment.status !== "shipped"
      ) {
        active.experiment.status = "blocked";
        active.experiment.reason =
          "Recovery has not shipped; new experiments and releases remain blocked";
        await save(c, active);
        return {
          action: "done",
          lease: active.lease,
          report: reportFor(active.experiment, "recovery-blocked", [], undefined, runId),
        };
      }
      active.experiment = pending?.id !== active.experiment.id ? pending : null;
      await save(c, active);
      if (pending) await db.put("resume:experiment", null);
    }
    if (active.experiment) {
      if (active.experiment.rootSession !== ctx.session.id)
        active.experiment.previousRootSessions = [
          ...new Set([
            ...(active.experiment.previousRootSessions ?? []),
            active.experiment.rootSession,
          ]),
        ].slice(-20);
      active.experiment.rootSession = ctx.session.id;
      if (requester) active.experiment.requester = requester;
      else delete active.experiment.requester;
      active.experiment.runId = runId;
      active.experiment.coordinatorSession = undefined;
      active.experiment.writerSession = undefined;
      if (active.experiment.status === "coding" && active.experiment.publishIntent)
        await reconcilePublication(c, active as Active & { experiment: Experiment });
      await save(c, active);
      const action = nextAction(active.experiment, { kind: "resume" });
      return {
        action,
        lease: active.lease,
        prefix,
        payload:
          action === "analyze"
            ? analysisPayload(active.experiment)
            : codingPayload(active.experiment),
      };
    }
    const existing = await db.get<Report>(analysisId);
    if (existing) {
      await db.release(active.lease);
      return { action: "done", report: existing };
    }
    stage = "agent-runs";
    const end = Math.floor(Date.now() / 1000) - 120;
    const evidence = await readAgentRuns(c, { from: end - span, to: end });
    stage = "observations";
    const observations = await db.observations((end - span) * 1000, end * 1000);
    evidence.observations = observations.values;
    evidence.observationsComplete = observations.complete && observations.values.length > 0;
    if (!observations.complete) {
      evidence.reasons.push(
        ...(observations.reasons?.length
          ? observations.reasons
          : [
              observations.values.length > 0
                ? "Turn telemetry query was partial or truncated"
                : "Turn telemetry query was truncated",
            ]),
      );
    }
    let baseline: Evidence | undefined;
    if (evidence.complete && evidence.observationsComplete) {
      try {
        const prior = await db.observations((end - 2 * span) * 1000, (end - span) * 1000);
        if (prior.complete && prior.values.length > 0) {
          baseline = {
            window: { from: end - 2 * span, to: end - span },
            complete: true,
            reasons: [],
            runs: [],
            observations: prior.values,
            observationsComplete: true,
          };
        }
      } catch {
        baseline = undefined;
      }
    }
    const history = await db.list<Experiment>("experiment:", 100);
    const excludedRoots = new Set([
      ...history.flatMap((e) =>
        [e.rootSession, ...(e.previousRootSessions ?? [])].map((session) => pseudonym(c, session)),
      ),
      ...(await db.list<{ root: string }>("cycle-root:", 1000)).map((entry) => entry.root),
    ]);
    evidence.runs = evidence.runs.filter(
      (run) =>
        !excludedRoots.has(pseudonym(c, run.id)) &&
        !(run.sessionId && excludedRoots.has(pseudonym(c, run.sessionId))),
    );
    let traces: TraceInsights | undefined;
    let tracesCheck: Check | undefined;
    if (c.telemetry.traces && evidence.complete) {
      stage = "traces";
      try {
        traces = await readTraces(
          c,
          evidence.runs.filter((run) => !run.scheduled),
          evidence.window,
        );
        const coverage = traces.coverage;
        tracesCheck = {
          name: "Agent Runs traces",
          status: coverage.read ? "passed" : "unavailable",
          reason: `Read ${coverage.read} of ${coverage.runs} runs' traces (${coverage.requested} requested, ${coverage.unavailable} without spans, ${coverage.failed} failed${coverage.reasons.length ? `: ${coverage.reasons.join(", ")}` : ""}${coverage.truncated ? "; truncated by the run limit or deadline" : ""}); content was discarded after aggregation`,
        };
      } catch (error) {
        console.error("[self-improvement] trace read failed:", { error: errorSummary(error) });
        tracesCheck = {
          name: "Agent Runs traces",
          status: "unavailable",
          reason: "Trace reads failed; inspect private provider logs",
        };
      }
    }
    let extraFindings: Finding[] = traces ? traceFindings(traces) : [];
    const roots = withoutRoots(evidence.observations, excludedRoots);
    const canLink =
      evidence.complete && evidence.observationsComplete && !roots.some((o) => o.kind === "gap");
    const corrections = canLink ? correctionOutcomes(roots) : undefined;
    const transcripts = c.telemetry.transcripts
      ? transcriptInsights(roots, canLink && !!c.telemetry.transcripts.includeFollowUps)
      : undefined;
    if (transcripts) extraFindings.push(...transcripts.patterns);
    if (evidence.complete) extraFindings.push(...(await frictionFindings(c)));
    let signalCount = 0;
    let signalsCheck: Check | undefined;
    if (c.signals) {
      try {
        const signals = hostSignals.parse(await c.signals(evidence.window));
        extraFindings = [...extraFindings, ...signals];
        signalCount = signals.length;
        signalsCheck = {
          name: "host signals",
          status: "passed",
          reason: `${signalCount} validated host signal finding(s) merged`,
        };
      } catch (error) {
        console.error("[self-improvement] host signals failed:", { error: errorSummary(error) });
        signalsCheck = {
          name: "host signals",
          status: "unavailable",
          reason:
            "Host signal provider failed or returned invalid findings; inspect private setup logs",
        };
      }
    }
    stage = "rank-and-save";
    const gaps = telemetryGaps(evidence.observations);
    if (gaps > 0)
      evidence.reasons.push(
        `${gaps} observation(s) could not be written; counts are lower bounds and rates may be overstated`,
      );
    const unexplained = uncategorizedFailures(evidence.observations, excludedRoots);
    const { failures, uncategorized, comparison } = unexplained;
    const study = failureStudy(evidence, baseline, excludedRoots);
    const failureCoverage =
      failures || study?.summary.blocked
        ? { failures, uncategorized, comparison, ...(study && { learning: study.summary }) }
        : undefined;
    if (significantGap(uncategorized, failures)) {
      const { withShape, missingText, unrecorded } = unexplained;
      evidence.reasons.push(
        `${uncategorized} of ${failures} tool failures have no error category: ${withShape} with an error shape, ${missingText} without usable error text, ${unrecorded} with neither signal recorded`,
      );
    }
    const base = await new GitHub(c).main();
    const now = Date.now();
    const investigations = await db.list<InvestigationRecord>("investigation:", 500);
    const findings = rankFindings(
      evidence,
      baseline,
      extraFindings,
      excludedRoots,
      (finding) => isFindingCooledDown(finding, history, base, now, investigations),
      study,
    );
    const eligible: { finding: Finding; evidence?: FindingEvidence }[] = [];
    for (const candidateFinding of findings) {
      if (await db.get(`experiment:${digest([candidateFinding.id, base]).slice(0, 24)}`)) continue;
      const described =
        candidateFinding.metric === "friction"
          ? undefined
          : describeFinding(evidence, candidateFinding, baseline, excludedRoots, study);
      const finding = described
        ? withObservedPrincipals(candidateFinding, described)
        : candidateFinding;
      eligible.push({ finding, ...(described && { evidence: described }) });
    }
    const first = eligible[0];
    if (!first) {
      const status = reportStatusFor(null, {
        kind: "no-selection",
        evidence,
        findingsCount: findings.length,
      });
      const reportChecks: Check[] = [
        {
          name: "Agent Runs metadata",
          status: evidence.complete ? "passed" : "unavailable",
          reason: evidence.reasons.join("; ") || "Complete fixed-window metadata query",
        },
        {
          name: "UX/turn evidence",
          status: evidence.observationsComplete ? "passed" : "unavailable",
          reason: `${observations.values.length} minimized observations${gaps ? `, ${gaps} unwritten` : ""}; absence of feedback is not proof of task success`,
        },
      ];
      if (tracesCheck) reportChecks.push(tracesCheck);
      if (signalsCheck) reportChecks.push(signalsCheck);
      const report = reportFor(null, status, reportChecks, findings, runId);
      if (corrections) report.correctionOutcomes = corrections;
      if (transcripts) report.transcripts = transcripts;
      if (failureCoverage) report.failureCoverage = failureCoverage;
      report.usage = summarizeUsage(evidence);
      report.window = evidence.window;
      await db.put(analysisId, report);
      await db.release(active.lease);
      return { action: "done", report };
    }
    const selected = first.finding;
    const findingEvidence = first.evidence;
    const queue = eligible.slice(1);
    const priorInvestigation = investigations.find((entry) => entry?.findingId === selected.id);
    active.experiment = {
      id: digest([selected.id, base]).slice(0, 24),
      createdAt: Date.now(),
      updatedAt: Date.now(),
      rootSession: ctx.session.id,
      status: "analyzing",
      window: evidence.window,
      base,
      finding: selected,
      ...(findingEvidence && { evidence: findingEvidence }),
      ...(failureCoverage && { failureCoverage }),
      ...(corrections && { correctionOutcomes: corrections }),
      ...(transcripts && { transcripts }),
      ...(traces && { traces }),
      ...(queue.length && { queue }),
      context: {
        source: {
          window: evidence.window,
          complete: evidence.complete,
          observationsComplete: evidence.observationsComplete,
          reasons: evidence.reasons,
          checks: [tracesCheck, signalsCheck].filter((check) => check !== undefined),
        },
        overview: {
          ...overview(evidence, excludedRoots),
          ...(unexplained.failures > 0 && { failureCoverage: unexplained }),
        },
        otherFindings: queue.map((item) => item.finding),
        history: history.map((e) => ({
          id: e.id,
          finding: e.finding,
          status: e.status,
          ...(e.reason && { reason: e.reason }),
        })),
        ...(priorInvestigation && { priorInvestigation }),
      },
      attempts: 0,
      checks: [],
    };
    if (requester) active.experiment.requester = requester;
    if (runId) active.experiment.runId = runId;
    await save(c, active);
    await db.put(analysisId, reportFor(active.experiment, "analyzing", [], undefined, runId));

    return {
      action: "analyze",
      lease: active.lease,
      prefix,
      payload: analysisPayload(active.experiment),
    };
  } catch (error) {
    console.error("[self-improvement] prepare failed:", { stage, error: errorSummary(error) });
    await db.release(active.lease);
    return {
      action: "done",
      report: reportFor(
        active.experiment,
        "setup-blocked",
        [
          {
            name: "hosted setup",
            status: "failed",
            reason:
              "Bindings, durable storage or metadata access failed; inspect private provider/setup logs. No authorization was bypassed.",
          },
        ],
        undefined,
        runId,
      ),
    };
  }
}
async function current(c: Config, lease: Lease): Promise<Active & { experiment: Experiment }> {
  const active = await store(c).active();
  if (
    !active?.experiment ||
    active.lease.owner !== lease.owner ||
    active.lease.fence !== lease.fence ||
    active.lease.until <= Date.now()
  )
    throw new Error("Self-improvement lease lost; stop and reconcile");
  await store(c).renew(lease);
  return active as Active & { experiment: Experiment };
}
export function codingPayload(e: Experiment) {
  return JSON.stringify({ ...e, recoveryRounds: undefined, queue: undefined, context: undefined });
}
export function analysisPayload(e: Experiment): string {
  const { context, queue: _queue, ...experiment } = { ...e, recoveryRounds: undefined };
  const { repository, policy } = extension.config;
  return JSON.stringify({
    experiment,
    ...context,
    applicationDirectory: repository.directory,
    changePolicy: { protectedPaths: policy.protectedPaths, maxFiles: policy.maxFiles },
  });
}
function preflight(c: Config, parsed: unknown) {
  const plan = hypothesis.parse(parsed);
  const { findingId, paths } = plan;
  if (
    !paths.length ||
    paths.length > c.policy.maxFiles ||
    new Set(paths).size !== paths.length ||
    paths.some((path) => path !== path.trim() || /^[a-z]:\/|[?*]/i.test(path))
  )
    return {
      findingId,
      reason: `Missing or invalid file plan: specify 1 to ${c.policy.maxFiles} distinct repository-relative file paths`,
    };
  if (paths.some((path) => !isCandidatePath(c, path))) {
    return {
      findingId,
      reason: "A planned file is protected or outside the configured change policy",
    };
  }
  return plan;
}
export async function acceptAnalysis(lease: Lease, text: string): Promise<Action> {
  const c = extension.config,
    active = await current(c, lease),
    e = active.experiment;
  const parsed = parseJson(text);
  const declined = noAction.safeParse(parsed);
  if (!declined.success && (parsed as { decision?: unknown } | null)?.decision === "no-action")
    throw new Error(
      `Analyst no-action decision needs findingId and a non-empty reason: ${declined.error.issues.map((issue) => `${issue.path.join(".") || "reply"} ${issue.message}`).join("; ")}`,
    );
  const plan = declined.success ? declined.data : preflight(c, parsed);
  if (plan.findingId !== e.finding.id)
    throw new Error(
      `Analyst ${declined.success ? "decision" : "hypothesis"} names a different finding`,
    );
  if ("reason" in plan) {
    const db = store(c);
    const savedContext = e.context;
    const remainingQueue = e.queue ?? [];
    const reason = declined.success
      ? `No change justified by the evidence: ${plan.reason.slice(0, 4000)}`
      : plan.reason;
    const triage: TriageEntry[] = [
      ...(e.triage ?? []),
      { finding: e.finding, outcome: "no-action", reason: plan.reason.slice(0, 400) },
    ];
    const { context: _context, queue: _queue, ...withoutTransient } = e;
    const rejectedExperiment: Experiment = {
      ...withoutTransient,
      status: "rejected",
      reason,
      updatedAt: Date.now(),
      ...(!remainingQueue.length && triage.length > 1 && { triage }),
    };
    const next = remainingQueue[0];
    if (next) {
      const rest = remainingQueue.slice(1);
      const priorInvestigation = await db.get<InvestigationRecord>(
        `investigation:${next.finding.id}`,
      );
      const now = Date.now();
      const nextExperiment: Experiment = {
        id: digest([next.finding.id, e.base]).slice(0, 24),
        createdAt: now,
        updatedAt: now,
        rootSession: e.rootSession,
        ...(e.previousRootSessions && { previousRootSessions: e.previousRootSessions }),
        ...(e.requester && { requester: e.requester }),
        ...(e.window && { window: e.window }),
        ...(e.runId && { runId: e.runId }),
        ...(e.coordinatorSession && { coordinatorSession: e.coordinatorSession }),
        status: "analyzing",
        base: e.base,
        finding: next.finding,
        ...(next.evidence && { evidence: next.evidence }),
        ...(e.failureCoverage && { failureCoverage: e.failureCoverage }),
        ...(e.correctionOutcomes && { correctionOutcomes: e.correctionOutcomes }),
        ...(e.transcripts && { transcripts: e.transcripts }),
        ...(e.traces && { traces: e.traces }),
        triage,
        ...(rest.length && { queue: rest }),
        ...(savedContext && {
          context: {
            source: savedContext.source,
            overview: savedContext.overview,
            otherFindings: rest.map((item) => item.finding),
            history: [
              { id: e.id, finding: e.finding, status: "rejected" as const, reason },
              ...savedContext.history,
            ].slice(0, 100),
            ...(priorInvestigation && { priorInvestigation }),
          },
        }),
        attempts: 0,
        checks: [],
      };
      active.experiment = nextExperiment;
      await save(c, active);
      try {
        await db.put(`experiment:${e.id}`, rejectedExperiment, c.privacy.ledgerDays);
      } catch (error) {
        console.error("[self-improvement] predecessor experiment write failed:", {
          error: errorSummary(error),
        });
      }
      try {
        await recordInvestigation(c, e, "no-action", plan.reason);
      } catch (error) {
        console.error("[self-improvement] investigation record write failed:", {
          error: errorSummary(error),
        });
      }
      return { action: "analyze", lease, payload: analysisPayload(nextExperiment) };
    }
    active.experiment = rejectedExperiment;
    await save(c, active);
    try {
      await recordInvestigation(c, e, "no-action", plan.reason);
    } catch (error) {
      console.error("[self-improvement] investigation record write failed:", {
        error: errorSummary(error),
      });
    }
    return { action: "done", lease };
  }
  e.hypothesis = plan;
  delete e.context;
  delete e.queue;
  e.status = "coding";
  e.writerSession = undefined;
  e.attempts++;
  await save(c, active);
  await recordInvestigation(c, e, "proposed", plan.hypothesis);
  return { action: "code", lease, payload: codingPayload(e) };
}
export async function codingComplete(lease: Lease, reply: string): Promise<void> {
  const c = extension.config,
    active = await current(c, lease),
    e = active.experiment;
  if (e.status === "coding") {
    if (e.publishIntent && (await reconcilePublication(c, active))) return;
    e.status = e.candidate ? "blocked" : "rejected";
    e.reason = `Maintainer did not publish a new executable candidate: ${reply.slice(0, 1000)}`;
    await save(c, active);
    await recordInvestigation(c, e, e.status, e.reason);
  }
}
export async function acceptReview(lease: Lease, text: string): Promise<Action> {
  const c = extension.config,
    active = await current(c, lease),
    e = active.experiment;
  const decision = reviewDecision.parse(parseJson(text));
  if (decision.action === "fix") {
    if (e.attempts >= c.policy.maxAttempts) {
      e.status = "blocked";
      e.reason =
        "Bounded coding attempts exhausted; preserve this PR/head and investigate before retrying";
    } else {
      e.status = "coding";
      e.reason = decision.reason;
      e.writerSession = undefined;
      e.publishIntent = undefined;
      e.attempts++;
    }
  } else if (decision.action === "accept") {
    if (!e.reviewDigest || !e.feedback || boundFeedback(e.feedback).truncated) {
      e.status = "review";
      e.reviewedDigest = undefined;
      e.reason =
        "Review feedback is missing, omitted or truncated; reconcile complete evidence before automatic acceptance";
      await save(c, active);
      return { action: "done", lease, payload: codingPayload(e) };
    }
    e.reviewedDigest = e.reviewDigest;
  } else e.reason = decision.reason;
  await save(c, active);
  return {
    action: nextAction(e, { kind: "review", decision: decision.action }),
    lease,
    payload: codingPayload(e),
  };
}
export async function advance(lease: Lease): Promise<Action> {
  const c = extension.config,
    active = await current(c, lease),
    e = active.experiment,
    git = new GitHub(c),
    platform = new Vercel(c);
  if (e.status === "rolled-back") {
    let revert;
    try {
      revert = await createRevert(c, e);
    } catch (error) {
      console.error("[self-improvement] revert publication failed:", {
        error: errorSummary(error),
      });
      e.reason =
        "Production remains rolled back. Signed revert publication is blocked or unconfirmed; reconcile its deterministic branch, main source and private Sandbox logs before another release.";
      await save(c, active);
      return {
        action: "done",
        lease,
        report: reportFor(
          e,
          reportStatusFor(e, { kind: "revert-blocked" }),
          e.release?.rollback?.checks,
        ),
      };
    }
    e.release!.rollback!.revertedBy = revert;
    await save(c, active);
    await store(c).put("release:last", e);
    const next: Experiment = {
      id: `revert-${e.id}`,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      rootSession: e.rootSession,
      status: "review",
      base: revert.base,
      finding: {
        ...e.finding,
        id: `revert-${e.finding.id}`,
        metric: "failure",
        target: "release",
        summary: "Reconcile main with the verified rollback",
      },
      attempts: 0,
      candidate: revert,
      checks: [],
    };
    active.experiment = next;
    await save(c, active);
    return { action: "wait", lease };
  }
  if (terminal.has(e.status))
    return { action: "done", lease, report: reportFor(e, e.status, e.checks) };
  if (e.status === "monitoring" || (e.status === "blocked" && e.release?.deployment)) {
    active.experiment = await monitorRelease(c, e);
    await save(c, active);
    if (["shipped", "rolled-back", "blocked"].includes(active.experiment.status))
      await recordInvestigation(
        c,
        active.experiment,
        active.experiment.status as "shipped" | "rolled-back" | "blocked",
        active.experiment.reason,
      );
    await store(c).put("release:last", active.experiment);
    return {
      action: active.experiment.status === "rolled-back" ? "wait" : "done",
      lease,
      report: reportFor(
        active.experiment,
        active.experiment.status,
        active.experiment.release?.checks,
      ),
    };
  }
  const key = `recovery:${digest(e.finding.target)}`;
  const stored = await store(c).get(key);
  let checkpoint: ReturnType<typeof readCheckpoint>;
  try {
    checkpoint = readCheckpoint(stored);
  } catch {
    e.previewHead = undefined;
    e.status = "blocked";
    e.reason = "Invalid recovery checkpoint. Reconcile the trusted ledger before continuing.";
    await save(c, active);
    return { action: "done", lease };
  }
  const rounds = e.recoveryRounds ?? [];
  const last = rounds.at(-1);
  const requiresReview = Boolean(e.evidence?.failureCase?.candidate || checkpoint || last);
  const canShip = c.policy.mode === "ship" && !requiresReview;
  if (
    e.status === "deploying" ||
    e.status === "merging" ||
    (e.status === "blocked" && e.release?.sha && !e.release.deployment)
  ) {
    if (!e.release) throw new Error("Release baseline missing; stop instead of deploying");
    const pr = await git.api(`/repos/${git.repo}/pulls/${e.candidate!.pr}`);
    if (pr.merged && /^[a-f0-9]{40}$/.test(pr.merge_commit_sha ?? "")) {
      const commit = await git.api(`/repos/${git.repo}/commits/${pr.merge_commit_sha}`);
      if (pr.head?.sha !== e.candidate!.head || commit.commit?.verification?.verified !== true)
        throw new Error("Uncertain merge does not match the verified candidate/signature");
      e.release.sha = pr.merge_commit_sha;
    } else if (e.status === "merging") {
      if (!canShip) {
        e.reason = "Release paused: current policy permits proposals, not new merges";
        await save(c, active);
        return { action: "done", lease };
      }
      const inspection = await inspectCandidate(c, e.candidate!, git);
      const fingerprint = reviewFingerprint(e.candidate!, inspection);
      if (
        e.reviewedDigest !== fingerprint ||
        (await git.main()) !== e.candidate!.base ||
        !allPassed(inspection.checks) ||
        inspection.pr.state === "closed"
      ) {
        e.status = "review";
        e.release = undefined;
        e.reviewDigest = fingerprint;
        e.feedback = inspection.feedback;
        await save(c, active);
        return e.reviewedDigest !== fingerprint
          ? { action: "review", lease, payload: reviewPayload(e.candidate!, inspection) }
          : { action: "wait", lease };
      }
      const baseline = await platform.deployment(c.project.productionUrl);
      const proof = await verifyRelease(c, baseline);
      if (!allPassed(proof.checks)) {
        e.reason = "Current production baseline could not be verified; merge remains paused";
        await save(c, active);
        return { action: "done", lease };
      }
      e.release.baseline = baseline;
      e.release.baselineChecks = proof.checks;
      await save(c, active);
      try {
        e.release.sha = await mergeExact(c, e.candidate!, e.reviewedDigest!, git);
      } catch (error) {
        if (!(error instanceof MergePolicyBlocked)) throw error;
        e.status = "review";
        e.release = undefined;
        e.reason =
          "GitHub merge policy is pending; review and baseline will be reconciled before retry";
        await save(c, active);
        return { action: "wait", lease };
      }
    }
    let deployed = await platform.deployment(c.project.productionUrl);
    if (deployed.sha !== e.release.sha && deployed.id !== e.release.baseline.id) {
      e.status = "superseded";
      e.reason = "Another production deployment superseded this release before deployment";
      await save(c, active);
      return { action: "done", lease };
    }
    if (deployed.sha !== e.release.sha && (await git.main()) !== e.release.sha) {
      e.status = "blocked";
      e.reason = "Target branch changed after merge; reconcile before deployment";
      await save(c, active);
      return { action: "done", lease };
    }
    e.status = "deploying";
    await save(c, active);
    if (deployed.sha !== e.release.sha) {
      if (!canShip) {
        e.reason = "Release paused: current policy permits proposals, not new deployments";
        await save(c, active);
        return { action: "done", lease };
      }
      if (e.release.deployStartedAt) {
        const attempts = await platform.deploymentAttempts(e.release.sha);
        if (Date.now() - e.release.deployStartedAt < 1_200_000) {
          e.reason = "Reconciled a pending/unconfirmed deployment; waiting without duplicating it";
          await save(c, active);
          return { action: "wait", lease };
        }
        if (attempts.some((attempt) => !["ERROR", "CANCELED"].includes(attempt.state))) {
          e.status = "blocked";
          e.reason =
            "Deployment did not reach the production alias within the reconciliation deadline; inspect the existing attempt before retrying";
          await save(c, active);
          return { action: "done", lease };
        }
      }
      if ((e.release.deployAttempts ?? 0) >= c.policy.maxAttempts) {
        e.status = "blocked";
        e.reason =
          "Bounded deployment attempts exhausted after reconciliation; inspect publisher/setup logs";
        await save(c, active);
        return { action: "done", lease };
      }
      if (boundFeedback(await git.feedback(e.candidate!)).truncated) {
        e.reason =
          "Review text is omitted or truncated; reconcile complete feedback before a new deployment";
        await save(c, active);
        return { action: "done", lease };
      }
      e.release.deployStartedAt = Date.now();
      e.release.deployAttempts = (e.release.deployAttempts ?? 0) + 1;
      await save(c, active);
      await createHostedRunner(c).deploy(e.release.sha);
      deployed = await platform.deployment(c.project.productionUrl, e.release.sha, "production");
    }
    e.release.deployment = deployed;
    e.status = "monitoring";
    await save(c, active);
    active.experiment = await monitorRelease(c, e);
    await save(c, active);
    if (["shipped", "rolled-back", "blocked"].includes(active.experiment.status))
      await recordInvestigation(
        c,
        active.experiment,
        active.experiment.status as "shipped" | "rolled-back" | "blocked",
        active.experiment.reason,
      );
    await store(c).put("release:last", active.experiment);
    return {
      action: active.experiment.status === "rolled-back" ? "wait" : "done",
      lease,
      report: reportFor(
        active.experiment,
        active.experiment.status,
        active.experiment.release?.checks,
      ),
    };
  }
  if (!e.candidate) return { action: "done", lease, report: reportFor(e, e.status) };
  const candidate = e.candidate;
  if (e.baseUpdate) {
    const intent = e.baseUpdate;
    if ((await reconcileBaseUpdate(candidate, intent, git)) === "waiting") {
      if (Date.now() - intent.startedAt >= 1_200_000) {
        if (intent.attempts >= c.policy.maxAttempts) {
          e.status = "blocked";
          e.reason =
            "Base-branch update remains unconfirmed after bounded reconciliation; preserve PR/head and inspect GitHub";
          await save(c, active);
          return { action: "done", lease };
        }
        if (!canShip) return { action: "done", lease };
        intent.startedAt = Date.now();
        intent.attempts++;
        await save(c, active);
        await git.api(`/repos/${git.repo}/pulls/${candidate.pr}/update-branch`, "PUT", {
          expected_head_sha: intent.expectedHead,
        });
      }
      return { action: "wait", lease };
    }
    e.base = candidate.base;
    e.baseUpdate = undefined;
    e.checks = [];
    e.verifiedHead = undefined;
    e.previewHead = undefined;
    e.reviewedDigest = undefined;
    await save(c, active);
  }
  const inspection = await inspectCandidate(c, candidate, git);
  e.feedback = inspection.feedback;
  if (inspection.pr.state === "closed" && !inspection.pr.merged) {
    e.status = "rejected";
    e.reason = "Candidate PR was closed; this finding/source pair will not be repeated";
    await save(c, active);
    await recordInvestigation(c, e, "rejected", e.reason);
    return { action: "done", lease };
  }
  if (checkpoint && last && (checkpoint.head !== last.head || checkpoint.seal !== last.seal)) {
    e.previewHead = undefined;
    e.status = "blocked";
    e.reason =
      "A newer recovery checkpoint exists for this tool. Reconcile it before verifying this proposal.";
    await save(c, active);
    return { action: "done", lease };
  }
  const replayPassed =
    last?.check.status === "passed" && last.head === candidate.head && last.base === candidate.base;
  if (requiresReview && !replayPassed) e.previewHead = undefined;
  if (inspection.pr.merged) {
    const sha = inspection.pr.merge_commit_sha;
    const verified =
      e.verifiedHead === candidate.head &&
      (!requiresReview || e.previewHead === candidate.head) &&
      inspection.pr.head?.sha === candidate.head &&
      /^[a-f0-9]{40}$/.test(sha ?? "") &&
      (await git.api(`/repos/${git.repo}/commits/${sha}`)).commit?.verification?.verified === true;
    e.status = verified ? "merged" : "blocked";
    e.reason = verified
      ? "The verified proposal was merged externally; no deployment was requested by this controller"
      : "PR was merged outside this release transaction without a matching verified head/signature; reconcile before releasing";
    await save(c, active);
    await recordInvestigation(c, e, e.status, e.reason);
    return { action: "done", lease };
  }
  if (e.verifiedHead !== candidate.head && e.attemptedHead !== candidate.head) {
    e.checks = await createHostedRunner(c).verify(candidate);
    e.attemptedHead = candidate.head;
    if (allPassed(e.checks)) e.verifiedHead = candidate.head;
    await save(c, active);
  }
  if (e.verifiedHead === candidate.head && e.previewHead !== candidate.head) {
    const checks = await verifyChange(
      c,
      candidate,
      platform,
      requiresReview
        ? async (preview) => {
            const prepare = c.verification.recovery;
            if (!prepare)
              return {
                name: recoveryCheck,
                status: "unavailable",
                reason: "Learned proposals require a trusted recovery challenge",
              };
            const { base, head } = candidate;
            const previous = checkpoint ?? last;
            const previousHeads = checkpoint?.heads ?? rounds.map((r) => r.head);
            if (last?.head !== head && previousHeads.includes(head))
              return {
                name: recoveryCheck,
                status: "failed",
                reason: "This tool has already been evaluated on this head",
              };
            let expected = checkpoint?.revision ?? null;
            return verifyRecovery({
              base,
              head,
              rounds,
              inherited: checkpoint,
              load: () =>
                prepare({
                  target: e.finding.target,
                  baseline: base,
                  head,
                  previousHeads: [...previousHeads],
                  ...(previous && {
                    previous: { head: previous.head, seal: previous.seal, count: previous.count },
                  }),
                  preview,
                }),
              save: async (round) => {
                const revision = digest([expected, head, round.seal, round.check.status]);
                const value = {
                  head,
                  revision,
                  seal: round.seal,
                  count: round.count,
                  heads: [...previousHeads, head],
                };
                e.recoveryRounds = [...rounds, round];
                await save(c, active, { key, expected, value });
                expected = revision;
              },
            });
          }
        : undefined,
    );
    e.checks = [
      ...e.checks.filter(
        (check) =>
          ![
            "exact preview",
            "fresh authenticated tool",
            "change-specific regression",
            "measured improvement",
            recoveryCheck,
          ].includes(check.name),
      ),
      ...checks,
    ];
    if (allPassed(checks)) e.previewHead = candidate.head;
  }
  if (e.verifiedHead === candidate.head && e.previewHead === candidate.head) {
    for (const id of candidate.addressedThreads)
      if (
        inspection.feedback.threads.some(
          (thread) => thread.id === id && !thread.resolved && thread.canAutoResolve === true,
        )
      )
        await git.resolveThread(id);
    await markReady(git, inspection.pr);
  }
  e.checks = [
    ...new Map(
      [
        ...e.checks,
        ...inspection.checks.filter((check) => !requiresReview || check.name !== recoveryCheck),
      ].map((check) => [check.name, check]),
    ).values(),
  ];
  e.reviewDigest = reviewFingerprint(candidate, inspection);
  const evidence = reviewPayload(candidate, inspection, e.checks);
  if (e.reviewedDigest !== e.reviewDigest) {
    await save(c, active);
    return { action: "review", lease, payload: evidence };
  }
  if (canShip) {
    const main = await git.main();
    if (main !== candidate.base && e.verifiedHead === candidate.head) {
      e.baseUpdate = {
        expectedHead: candidate.head,
        base: main,
        startedAt: Date.now(),
        attempts: 1,
      };
      await save(c, active);
      await git.api(`/repos/${git.repo}/pulls/${candidate.pr}/update-branch`, "PUT", {
        expected_head_sha: candidate.head,
      });
      return { action: "wait", lease };
    }
  }
  const ready =
    e.verifiedHead === candidate.head &&
    e.previewHead === candidate.head &&
    allPassed(inspection.checks) &&
    e.reviewedDigest === e.reviewDigest;
  if (!ready) {
    e.status = "review";
    e.reason = "Awaiting exact-head checks, review resolution or missing executable evidence";
    await save(c, active);
    const proposalSettled =
      !canShip &&
      e.verifiedHead === candidate.head &&
      e.reviewedDigest === e.reviewDigest &&
      e.checks.every((check) => check.status === "passed" || check.name === "up-to-date branch");
    return {
      action:
        proposalSettled ||
        e.checks.some((check) => check.status === "failed" || check.status === "unavailable")
          ? "done"
          : "wait",
      lease,
    };
  }
  e.status = "ready";
  if (!canShip) {
    e.reason = requiresReview
      ? "Learned failure association requires human review; no automatic merge or deployment"
      : "Verified proposal ready; this installation is configured for proposals";
    await save(c, active);
    return { action: "done", lease };
  }
  const baseline = await platform.deployment(c.project.productionUrl);
  const baselineProof = await verifyRelease(c, baseline);
  if (!allPassed(baselineProof.checks)) {
    e.reason = "Known-good production baseline could not be verified; release remains blocked";
    await save(c, active);
    return { action: "done", lease };
  }
  e.release = { sha: "", baseline, baselineChecks: baselineProof.checks };
  e.status = "merging";
  await save(c, active);
  return { action: "wait", lease };
}
function boundOutputs(
  outputs: Awaited<ReturnType<typeof inspectCandidate>>["outputs"],
  checks: Check[],
): Awaited<ReturnType<typeof inspectCandidate>>["outputs"] {
  const priority = new Set(
    checks.filter((check) => check.status !== "passed").map((check) => check.name),
  );
  const kept: {
    index: number;
    output: Awaited<ReturnType<typeof inspectCandidate>>["outputs"][number];
  }[] = [];
  const checkOutputs: {
    index: number;
    output: Awaited<ReturnType<typeof inspectCandidate>>["outputs"][number];
  }[] = [];
  let diffBytes = 0;
  for (const [index, output] of outputs.entries()) {
    if (output.name === "actual candidate diff") {
      kept.push({ index, output });
      diffBytes += Buffer.byteLength(JSON.stringify(output)) + 1;
    } else {
      checkOutputs.push({ index, output });
    }
  }
  const orderedChecks = checkOutputs.sort(
    (a, b) =>
      Number(!priority.has(a.output.name)) - Number(!priority.has(b.output.name)) ||
      a.index - b.index,
  );
  let remaining = Math.max(0, Math.min(80_000, 120_000 - diffBytes));
  for (const { output, index } of orderedChecks) {
    const text =
      output.text.length > 2000
        ? `${output.text.slice(0, 1800)}\n[Truncated; inspect the check run for full logs.]`
        : output.text;
    const bounded = { ...output, text };
    const bytes = Buffer.byteLength(JSON.stringify(bounded)) + 1;
    if (bytes > remaining) {
      const summary = { ...output, text: "" };
      const summaryBytes = Buffer.byteLength(JSON.stringify(summary)) + 1;
      if (summaryBytes <= remaining) {
        kept.push({ index, output: summary });
        remaining -= summaryBytes;
      }
      continue;
    }
    kept.push({ index, output: bounded });
    remaining -= bytes;
  }
  return kept.sort((a, b) => a.index - b.index).map((entry) => entry.output);
}
function reviewPayload(
  candidate: NonNullable<Experiment["candidate"]>,
  inspection: Awaited<ReturnType<typeof inspectCandidate>>,
  checks: Check[] = [],
): string {
  const combinedChecks = [...checks, ...inspection.checks];
  const payload = JSON.stringify({
    kind: "review",
    candidate,
    checks: combinedChecks,
    feedback: boundFeedback(inspection.feedback),
    outputs: boundOutputs(inspection.outputs, combinedChecks),
  });
  if (Buffer.byteLength(payload) > 200_000)
    throw new Error(
      "Review evidence exceeds bounded model context; inspect and reduce outside the candidate before shipping",
    );
  return payload;
}
export async function finish(lease: Lease | undefined, supplied?: Report): Promise<Report> {
  const c = extension.config,
    db = store(c);
  const active = lease ? await db.active() : null;
  const report =
    supplied ??
    reportFor(
      active?.experiment ?? null,
      reportStatusFor(active?.experiment),
      active?.experiment?.checks,
    );
  if (report.status === "already-running") return report;
  const storageKey = analysisStorageKey(report);
  await db.put(storageKey, report);
  const current =
    supplied !== undefined ||
    (active !== null &&
      lease !== undefined &&
      active.lease.owner === lease.owner &&
      active.lease.fence === lease.fence &&
      active.lease.until > Date.now());
  if (current && !["interrupted", "setup-blocked", "analyzing"].includes(report.status))
    await db.put("cycle:last", { status: report.status, at: new Date().toISOString() });
  if (lease) await db.release(lease);
  if (c.report) {
    try {
      const receipt = await c.report(report);
      if (!receiptValid(receipt, report.id)) throw new Error("Unconfirmed receipt");
      await db.put(`report:${report.id}`, { id: report.id, receipt });
    } catch {
      report.checks.push({
        name: "daily delivery",
        status: "unavailable",
        reason:
          "Delivery unconfirmed; reconcile the same report ID through the configured bot before retrying",
      });
      await db.put(storageKey, report);
    }
  }
  return report;
}
export async function fail(lease: Lease | undefined): Promise<Report> {
  const c = extension.config,
    db = store(c),
    active = lease ? await db.active() : null;
  if (
    active?.experiment &&
    lease &&
    active.lease.owner === lease.owner &&
    active.lease.fence === lease.fence
  ) {
    active.experiment.reason =
      "Run interrupted or provider operation failed; preserve branch/head, publishing intent, checks and baseline. Reconcile before retry.";
    await save(c, active);
  }
  return reportFor(active?.experiment ?? null, "interrupted", [
    {
      name: "maintenance run",
      status: "failed",
      reason:
        "Inspect private Workflow, Sandbox, review/setup and provider logs; stored state identifies the next action",
    },
  ]);
}
