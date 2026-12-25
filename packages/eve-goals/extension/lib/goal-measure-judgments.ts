import type {
  GoalCriterion,
  GoalExperiment,
  GoalProgressEvent,
  GoalVerdict,
  GoalVerdictResult,
} from "./goal-progress.ts";
import { GoalInputError } from "./input-error.ts";
import { ORIGIN_THREAD_LABEL } from "./board-limits.ts";
import {
  buildJudgeBrief,
  countJudgmentSubmissionsForMeasurement,
  DEFAULT_JUDGE_TIER,
  findPreliminaryVerdictForMeasurement,
  judgeSubagentTierFor,
  MAX_JUDGMENT_SUBMISSIONS_PER_MEASUREMENT,
  validateJudgeSubmissions,
  type JudgeSubmission,
} from "./goal-judge-core.ts";
import type { JudgeTier } from "./goal-tools-core.ts";
import { acquireBoardMeasurementClaim } from "./goal-measure-finalize.ts";
import { verifyAndReadEvidenceBundle } from "./goal-measure-evidence.ts";
import { formatMeasurementReceipt } from "./goal-receipt.ts";
import {
  assertGoalDeadlineNotExpired,
  assertGoalNotHalted,
  clampTimeoutToDeadline,
  commitShaMatches,
  DEFAULT_GIT_TIMEOUT_MS,
  parseGoalDeadlineMs,
  postedMessageId,
  withGoalLock,
  type GoalToolRuntime,
  type SandboxCommandRunner,
} from "./goal-tools.ts";
import { computeVerdictAchieved } from "./goal-verdict-core.ts";
import type { GoalTurn as Turn } from "./host.ts";

export interface SubmitJudgmentsOptions {
  turn: Turn;
  runtime: GoalToolRuntime;
  sandbox: SandboxCommandRunner;
  verifierBoard: {
    reply?: (thread: string, body: { text: string }) => Promise<unknown>;
    post: (
      channel: string,
      body: { text: string; labels?: Record<string, string> },
    ) => Promise<unknown>;
  };
  journalChannel: string;
  targetThread?: string;
  originThread?: string;
  slug: string;
  experimentId: string;
  baseSha: string;
  headSha: string;
  dispatchedHead?: string;
  dispatchSeq: number;
  cwd?: string;
  deadlineAt?: string | null;
  events: readonly GoalProgressEvent[];
  judgeCriteria: readonly GoalCriterion[];
  judgments: readonly JudgeSubmission[];
}

export async function submitJudgeVerdict(options: SubmitJudgmentsOptions) {
  const {
    turn,
    runtime,
    sandbox,
    verifierBoard,
    journalChannel,
    targetThread,
    originThread,
    slug,
    experimentId,
    baseSha,
    headSha,
    dispatchedHead,
    dispatchSeq,
    cwd,
    deadlineAt,
    events,
    judgeCriteria,
    judgments,
  } = options;

  assertGoalDeadlineNotExpired(deadlineAt, Date.now());

  if (judgeCriteria.length === 0) {
    throw new GoalInputError(`Goal "${slug}" has no frozen judge criteria.`, 400);
  }

  const latestMeasured = events
    .filter(
      (event): event is { schema: "goal.experiment"; version: 1; data: GoalExperiment } =>
        event.schema === "goal.experiment" &&
        event.data.exp === experimentId &&
        event.data.state === "measured" &&
        event.data.seq > dispatchSeq &&
        commitShaMatches(event.data.base, baseSha) &&
        Boolean(event.data.head && commitShaMatches(event.data.head, headSha)),
    )
    .sort((a, b) => a.data.seq - b.data.seq)
    .pop();

  if (!latestMeasured || !latestMeasured.data.head) {
    throw new GoalInputError(
      `No preliminary measurement found for experiment "${experimentId}" at head "${headSha}" (run goal_verify without judgments first).`,
      409,
    );
  }

  const preliminary = findPreliminaryVerdictForMeasurement(events, latestMeasured.data.seq);
  if (!preliminary) {
    const existingVerdict = events
      .filter(
        (e): e is { schema: "goal.verdict"; version: 1; data: GoalVerdict } =>
          e.schema === "goal.verdict" && e.data.measured === latestMeasured.data.seq,
      )
      .sort((a, b) => a.data.seq - b.data.seq)
      .pop()?.data;
    if (
      existingVerdict &&
      (!existingVerdict.evidence ||
        existingVerdict.results.some((r) => r.kind !== "judge" && !r.pass))
    ) {
      throw new GoalInputError(
        `Deterministic checks did not pass for measurement #${latestMeasured.data.seq}; model-judge submissions are not eligible.`,
        409,
      );
    }
    throw new GoalInputError(
      `No preliminary verdict found for measurement #${latestMeasured.data.seq} of experiment "${experimentId}".`,
      409,
    );
  }
  const deterministicResults = preliminary.results.filter((r) => r.kind !== "judge");
  if (!preliminary.evidence || !deterministicResults.every((r) => r.pass)) {
    throw new GoalInputError(
      `Deterministic checks did not pass for measurement #${latestMeasured.data.seq}; model-judge submissions are not eligible.`,
      409,
    );
  }

  const existingSubmissions = countJudgmentSubmissionsForMeasurement(
    events,
    latestMeasured.data.seq,
  );
  if (existingSubmissions >= MAX_JUDGMENT_SUBMISSIONS_PER_MEASUREMENT) {
    throw new GoalInputError(
      `Maximum of ${MAX_JUDGMENT_SUBMISSIONS_PER_MEASUREMENT} judgment submissions reached for measurement #${latestMeasured.data.seq}.`,
      409,
    );
  }

  const verifyTimeoutMs = clampTimeoutToDeadline(
    DEFAULT_GIT_TIMEOUT_MS,
    parseGoalDeadlineMs(deadlineAt),
    Date.now(),
    deadlineAt ?? undefined,
  );
  const verifiedBundle = await verifyAndReadEvidenceBundle({
    runner: sandbox,
    cwd,
    slug,
    experimentId,
    baseSha: preliminary.base,
    headSha: preliminary.head,
    dispatchSeq,
    expectedManifestSha256: preliminary.evidence,
    gitTimeoutMs: verifyTimeoutMs,
  });

  const judgeResults = validateJudgeSubmissions(
    judgeCriteria,
    judgments,
    verifiedBundle.evidenceContents,
  );
  const allResults: GoalVerdictResult[] = [...deterministicResults, ...judgeResults];
  const achieved = computeVerdictAchieved(allResults);

  const claimKey = `judge:${latestMeasured.data.seq}`;
  return await withGoalLock(`${slug}:${claimKey}`, async () => {
    const holder = crypto.randomUUID();
    if (runtime.claimContractFreeze) {
      const claimed = await runtime.claimContractFreeze(slug, holder, claimKey);
      if (!claimed) {
        throw new GoalInputError(
          `Another judgment submission is already in progress for measurement #${latestMeasured.data.seq}.`,
          409,
        );
      }
    }
    try {
      const freshGoal = await runtime.getGoal(slug);
      if (!freshGoal) throw new GoalInputError(`No such goal "${slug}".`, 404);
      assertGoalNotHalted(freshGoal);
      assertGoalDeadlineNotExpired(freshGoal.deadlineAt ?? deadlineAt, Date.now());
      const freshEvents = await runtime.listProgress(slug);
      const freshLatestDispatch = freshEvents
        .filter(
          (event): event is { schema: "goal.experiment"; version: 1; data: GoalExperiment } =>
            event.schema === "goal.experiment" &&
            event.data.exp === experimentId &&
            event.data.state === "dispatched",
        )
        .sort((a, b) => a.data.seq - b.data.seq)
        .pop();
      if (!freshLatestDispatch || freshLatestDispatch.data.seq !== dispatchSeq) {
        throw new GoalInputError(
          `Experiment "${experimentId}" was redispatched while validating judgments; refusing to record stale verdict.`,
          409,
        );
      }
      const freshSubCount = countJudgmentSubmissionsForMeasurement(
        freshEvents,
        latestMeasured.data.seq,
      );
      if (freshSubCount >= MAX_JUDGMENT_SUBMISSIONS_PER_MEASUREMENT) {
        throw new GoalInputError(
          `Maximum of ${MAX_JUDGMENT_SUBMISSIONS_PER_MEASUREMENT} judgment submissions reached for measurement #${latestMeasured.data.seq}.`,
          409,
        );
      }
      if (
        runtime.isContractFreezeHeld &&
        !(await runtime.isContractFreezeHeld(slug, holder, claimKey))
      ) {
        throw new GoalInputError(
          `Judgment submission claim for measurement #${latestMeasured.data.seq} was lost; refusing to record verdict.`,
          409,
        );
      }

      const receiptText = formatMeasurementReceipt({
        experimentId,
        baseSha: preliminary.base,
        headSha: preliminary.head,
        evidenceManifestSha256: preliminary.evidence,
        judgments: judgeResults.map((r) => ({
          id: r.id,
          pass: r.pass,
          cites: r.cites,
          note: r.note,
        })),
        achieved,
      });
      const receiptOrigin = freshGoal.kickoffThread ?? originThread;
      const receiptLabels: Record<string, string> = {
        "goal.slug": slug,
        "goal.experiment": experimentId,
      };
      if (receiptOrigin) receiptLabels[ORIGIN_THREAD_LABEL] = receiptOrigin;
      const postedReceipt =
        targetThread && typeof verifierBoard.reply === "function"
          ? await verifierBoard.reply(targetThread, { text: receiptText })
          : await verifierBoard.post(journalChannel, {
              text: receiptText,
              labels: receiptLabels,
            });
      const receiptId = postedMessageId(postedReceipt) ?? targetThread ?? "journal";

      const passCount = allResults.filter((r) => r.pass).length;
      const verdictSummary = `Verdict ${experimentId}: achieved=${achieved} (${passCount}/${allResults.length} passed)`;
      const boardClaim = await acquireBoardMeasurementClaim({
        turn,
        slug,
        dispatchSeq,
        dispatchedHead,
        cmdTimeoutMs: verifyTimeoutMs,
        checkCount: judgeCriteria.length,
      });
      let boardClaimSettled = false;
      let measuredSeq = preliminary.measured;
      let verdictAppended: { seq: number; messageId: string };
      try {
        const recorded = runtime.appendMeasurement
          ? await runtime.appendMeasurement(turn, slug, {
              dispatchSeq,
              exp: experimentId,
              base: preliminary.base,
              head: preliminary.head,
              results: allResults as readonly Record<string, unknown>[],
              achieved,
              receipt: receiptId,
              evidence: preliminary.evidence,
              summary: verdictSummary,
            })
          : null;
        if (recorded) {
          measuredSeq = recorded.seq;
          verdictAppended = { seq: recorded.verdictSeq, messageId: recorded.verdictMessageId };
        } else {
          verdictAppended = await runtime.appendProgress(turn, slug, {
            schema: "goal.verdict",
            version: 1,
            expectedDispatchSeq: dispatchSeq,
            id: `goal:${slug}:judge:${preliminary.measured}:${freshSubCount + 1}`,
            data: {
              exp: experimentId,
              base: preliminary.base,
              head: preliminary.head,
              measured: preliminary.measured,
              achieved,
              results: allResults,
              evidence: preliminary.evidence,
              receipt: receiptId,
            },
            summary: verdictSummary,
          });
        }
        if (boardClaim?.owned) {
          await boardClaim.complete(`Measured ${experimentId} (achieved: ${achieved})`);
          boardClaimSettled = true;
        }
      } finally {
        if (boardClaim?.owned && !boardClaimSettled) {
          await boardClaim.release();
        }
      }

      return {
        ok: true,
        slug,
        experimentId,
        seq: measuredSeq,
        verdictSeq: verdictAppended.seq,
        verdictMessageId: verdictAppended.messageId,
        baseSha: preliminary.base,
        headSha: preliminary.head,
        achieved,
        results: allResults,
        evidence: preliminary.evidence,
        submissionCount: freshSubCount + 1,
      };
    } finally {
      if (runtime.releaseContractFreeze) {
        await runtime.releaseContractFreeze(slug, holder, claimKey);
      }
    }
  });
}

export async function replayPendingJudgeVerdict(options: {
  sandbox: SandboxCommandRunner;
  slug: string;
  experimentId: string;
  dispatchSeq: number;
  baseSha: string;
  headSha: string;
  cwd?: string;
  deadlineAt?: string | null;
  cmdTimeoutMs: number;
  measured: GoalExperiment;
  verdict: GoalVerdict;
  judgeCriteria: readonly GoalCriterion[];
  judgeTier?: JudgeTier;
}) {
  const {
    sandbox,
    slug,
    experimentId,
    dispatchSeq,
    baseSha,
    headSha,
    cwd,
    deadlineAt,
    cmdTimeoutMs,
    measured,
    verdict,
    judgeCriteria,
  } = options;
  if (!verdict.evidence) {
    throw new GoalInputError(
      `Preliminary verdict #${verdict.seq} for "${experimentId}" is missing its evidence manifest hash.`,
      409,
    );
  }
  const verifyTimeoutMs = clampTimeoutToDeadline(
    cmdTimeoutMs,
    parseGoalDeadlineMs(deadlineAt),
    Date.now(),
    deadlineAt ?? undefined,
  );
  const verified = await verifyAndReadEvidenceBundle({
    runner: sandbox,
    cwd,
    slug,
    experimentId,
    baseSha: verdict.base,
    headSha,
    dispatchSeq,
    expectedManifestSha256: verdict.evidence,
    gitTimeoutMs: verifyTimeoutMs,
  });
  const judgeTier = options.judgeTier ?? DEFAULT_JUDGE_TIER;
  const judgeSubagentTier = judgeSubagentTierFor(judgeTier);
  const judgeBrief = buildJudgeBrief({
    experimentId,
    baseSha: verdict.base,
    headSha,
    manifestPath: verified.manifestPath,
    manifestSha256: verified.manifestSha256,
    judgeTier,
    criteria: judgeCriteria,
    items: verified.manifest.items.map((item) => ({
      spec: item.spec,
      filePath: `${verified.bundleDir}/${item.file}`,
      isBinary: item.isBinary,
      truncated: item.truncated,
    })),
  });
  return {
    ok: true as const,
    replayed: true as const,
    slug,
    experimentId,
    seq: measured.seq,
    verdictSeq: verdict.seq,
    baseSha: verdict.base || baseSha,
    headSha,
    achieved: verdict.achieved,
    results: verdict.results ?? [],
    awaitingJudgments: true as const,
    evidence: verified.manifestSha256,
    evidenceDir: verified.bundleDir,
    manifestPath: verified.manifestPath,
    judgeTier,
    judgeSubagentTier,
    judgeBrief,
    changedFiles: [] as string[],
  };
}
