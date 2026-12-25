import { randomUUID } from "node:crypto";
import type {
  GoalCriterion,
  GoalExperiment,
  GoalProgressEvent,
  GoalVerdict,
  GoalVerdictResult,
} from "./goal-progress.ts";
import { GoalInputError } from "./input-error.ts";
import { log } from "./log.ts";
import { ORIGIN_THREAD_LABEL } from "./board-limits.ts";
import { goalMeasureTaskId, isHashedGoalSlug } from "./goal-ids.ts";
import { isPendingJudgeResult } from "./goal-log-v1-core.ts";
import type { CollectedEvidenceBundle } from "./goal-measure-evidence.ts";
import { formatMeasurementReceipt, type FormatMeasurementReceiptInput } from "./goal-receipt.ts";
import {
  commitShaMatches,
  postedMessageId,
  type GoalMeasurementAppendInput,
  type GoalToolRuntime,
  type runGitMeasurement,
  type SandboxCommandRunner,
} from "./goal-tools.ts";
import type { GoalTurn as Turn } from "./host.ts";

export interface FinalizedMeasureMeta {
  readonly seq: number;
  readonly messageId: string;
  readonly verdictSeq: number;
  readonly verdictMessageId: string;
  readonly awaitingJudgments?: boolean;
  readonly evidence?: string;
  readonly evidenceDir?: string;
  readonly manifestPath?: string;
  readonly judgeBrief?: string;
}

export async function resolveCanonicalHeadSha(input: {
  readonly inputHeadSha: string;
  readonly dispatchedHeadSha?: string;
  readonly getSandbox: () => Promise<SandboxCommandRunner>;
  readonly cwd?: string;
  readonly timeoutMs: number;
}): Promise<string> {
  if (input.dispatchedHeadSha && /^[0-9a-f]{40}$/i.test(input.dispatchedHeadSha)) {
    return input.dispatchedHeadSha.toLowerCase();
  }
  if (/^[0-9a-f]{40}$/i.test(input.inputHeadSha)) {
    return input.inputHeadSha.toLowerCase();
  }
  const sandbox = await input.getSandbox();
  const rev = await sandbox.run({
    command: `git rev-parse --verify ${JSON.stringify(`${input.inputHeadSha}^{commit}`)}`,
    workingDirectory: input.cwd,
    timeoutMs: Math.min(input.timeoutMs, 30_000),
  });
  const resolved = rev.stdout.trim().toLowerCase();
  if (rev.exitCode !== 0 || !/^[0-9a-f]{40}$/.test(resolved)) {
    throw new GoalInputError(`Could not resolve headSha "${input.inputHeadSha}" to a commit.`, 400);
  }
  if (!commitShaMatches(resolved, input.inputHeadSha)) {
    throw new GoalInputError(
      `headSha "${input.inputHeadSha}" did not resolve to an immutable commit SHA (resolved to ${resolved}).`,
      400,
    );
  }
  return resolved;
}

export async function buildFinalizedReplayResponse(input: {
  readonly runtime: GoalToolRuntime;
  readonly slug: string;
  readonly experimentId: string;
  readonly dispatchSeq: number;
  readonly unit: string;
  readonly result: Awaited<ReturnType<typeof runGitMeasurement>> & {
    finalizedMeta?: FinalizedMeasureMeta;
  };
  readonly judgeCriteria: readonly GoalCriterion[];
}) {
  const { runtime, slug, experimentId, dispatchSeq, unit, result, judgeCriteria } = input;
  const latestEvents = await runtime.listProgress(slug);
  const existingMeasured = latestEvents
    .filter(
      (e): e is { schema: "goal.experiment"; version: 1; data: GoalExperiment } =>
        e.schema === "goal.experiment" &&
        e.data.exp === experimentId &&
        e.data.state === "measured" &&
        e.data.seq > dispatchSeq &&
        typeof e.data.head === "string" &&
        commitShaMatches(e.data.head, result.headSha),
    )
    .sort((a, b) => a.data.seq - b.data.seq)
    .pop();
  const existingVerdict = latestEvents
    .filter(
      (e): e is { schema: "goal.verdict"; version: 1; data: GoalVerdict } =>
        e.schema === "goal.verdict" &&
        e.data.exp === experimentId &&
        e.data.seq > dispatchSeq &&
        typeof e.data.head === "string" &&
        commitShaMatches(e.data.head, result.headSha),
    )
    .sort((a, b) => a.data.seq - b.data.seq)
    .pop();
  if (!existingVerdict) {
    throw new GoalInputError(
      `Measurement for "${experimentId}" at head "${result.headSha}" was already finalized; create a new dispatch to measure again.`,
      409,
    );
  }

  const savedMeta = result.finalizedMeta;
  const hasPostJudgmentVerdict =
    (savedMeta !== undefined && existingVerdict.data.seq > savedMeta.verdictSeq) ||
    (judgeCriteria.length > 0 &&
      judgeCriteria.every((c) =>
        existingVerdict.data.results.some((r) => r.id === c.id && !isPendingJudgeResult(r)),
      ));
  const isPendingJudgment = Boolean(savedMeta?.awaitingJudgments) && !hasPostJudgmentVerdict;

  const replay: {
    ok: true;
    slug: string;
    experimentId: string;
    seq: number;
    messageId: string;
    verdictSeq: number;
    verdictMessageId: string;
    baseSha: string;
    headSha: string;
    achieved: boolean;
    results: GoalVerdictResult[];
    baseValue?: number;
    headValue?: number;
    delta?: number;
    unit?: string;
    awaitingJudgments?: boolean;
    evidence?: string | undefined;
    evidenceDir?: string | undefined;
    manifestPath?: string | undefined;
    judgeBrief?: string | undefined;
    changedFiles: string[];
  } = {
    ok: true,
    slug,
    experimentId,
    seq: existingMeasured?.data.seq ?? savedMeta?.seq ?? existingVerdict.data.seq,
    messageId: savedMeta?.messageId ?? "",
    verdictSeq: existingVerdict.data.seq,
    verdictMessageId:
      savedMeta && existingVerdict.data.seq === savedMeta.verdictSeq
        ? savedMeta.verdictMessageId
        : "",
    baseSha: result.baseSha,
    headSha: result.headSha,
    achieved: existingVerdict.data.achieved,
    results: existingVerdict.data.results,
    changedFiles: result.changedFiles,
  };
  if (result.metric) {
    replay.baseValue = result.metric.baseValue;
    replay.headValue = result.metric.headValue;
    replay.delta = result.metric.delta;
    replay.unit = unit;
  }
  if (isPendingJudgment && savedMeta) {
    replay.awaitingJudgments = true;
    replay.evidence = savedMeta.evidence;
    replay.evidenceDir = savedMeta.evidenceDir;
    replay.manifestPath = savedMeta.manifestPath;
    replay.judgeBrief = savedMeta.judgeBrief;
  }
  return replay;
}

export interface FinalizeMeasurementInput {
  readonly turn: Turn;
  readonly runtime: GoalToolRuntime;
  readonly verifierBoard: {
    reply?: (id: string, input: { text: string }) => Promise<unknown>;
    post: (
      channel: string,
      input: { text: string; labels?: Record<string, string> },
    ) => Promise<unknown>;
  };
  readonly journalChannel: string;
  readonly targetThread: string | undefined;
  readonly originThread?: string;
  readonly slug: string;
  readonly experimentId: string;
  readonly dispatchSeq: number;
  readonly attemptId: string | undefined;
  readonly unit: string;
  readonly result: Awaited<ReturnType<typeof runGitMeasurement>>;
  readonly verdictResults: readonly GoalVerdictResult[];
  readonly achieved: boolean;
  readonly needsJudge: boolean;
  readonly collectedEvidence: CollectedEvidenceBundle | null;
  readonly judgeBrief?: string;
  readonly freshEvents: readonly GoalProgressEvent[];
}

export interface FinalizeMeasurementOutput {
  readonly seq: number;
  readonly messageId: string;
  readonly verdictSeq: number;
  readonly verdictMessageId: string;
}

export async function finalizeMeasurementProgress(
  input: FinalizeMeasurementInput,
): Promise<FinalizeMeasurementOutput> {
  const {
    turn,
    runtime,
    verifierBoard,
    journalChannel,
    targetThread,
    originThread,
    slug,
    experimentId,
    dispatchSeq,
    attemptId,
    unit,
    result,
    verdictResults,
    achieved,
    needsJudge,
    collectedEvidence,
    judgeBrief,
    freshEvents,
  } = input;

  const holder = `fin_${randomUUID()}`;
  if (attemptId && runtime.claimMeasurementFinalization) {
    const claimed = await runtime.claimMeasurementFinalization(attemptId, holder);
    if (!claimed) {
      throw new GoalInputError(
        `Measurement "${experimentId}" (attempt ${attemptId}) is already being finalized or has already been finalized.`,
        409,
      );
    }
  }

  try {
    const isTrackedAttempt = Boolean(attemptId && runtime.claimMeasurementFinalization);
    const latestEvents = isTrackedAttempt ? await runtime.listProgress(slug) : freshEvents;
    const existingMeasured = isTrackedAttempt
      ? latestEvents
          .filter(
            (e): e is { schema: "goal.experiment"; version: 1; data: GoalExperiment } =>
              e.schema === "goal.experiment" &&
              e.data.exp === experimentId &&
              e.data.state === "measured" &&
              e.data.seq > dispatchSeq &&
              typeof e.data.head === "string" &&
              commitShaMatches(e.data.head, result.headSha),
          )
          .sort((a, b) => a.data.seq - b.data.seq)
          .pop()
      : undefined;

    const existingVerdict = isTrackedAttempt
      ? latestEvents
          .filter(
            (e): e is { schema: "goal.verdict"; version: 1; data: GoalVerdict } =>
              e.schema === "goal.verdict" &&
              e.data.exp === experimentId &&
              e.data.seq > dispatchSeq &&
              typeof e.data.head === "string" &&
              commitShaMatches(e.data.head, result.headSha),
          )
          .sort((a, b) => a.data.seq - b.data.seq)
          .pop()
      : undefined;

    let receiptId = existingVerdict?.data.receipt ?? targetThread ?? "journal";
    if (!existingMeasured && !existingVerdict) {
      const receiptInput: FormatMeasurementReceiptInput = {
        experimentId,
        baseSha: result.baseSha,
        headSha: result.headSha,
      };
      if (result.metric) {
        receiptInput.baseValue = result.metric.baseValue;
        receiptInput.headValue = result.metric.headValue;
        receiptInput.delta = result.metric.delta;
        receiptInput.unit = unit;
        receiptInput.baseOutput = result.metric.baseOutput;
        receiptInput.headOutput = result.metric.headOutput;
      }
      if (result.checks.length > 0) {
        receiptInput.checks = result.checks.map((c) => ({
          id: c.id,
          pass: c.exitCode === 0,
          exit: c.exitCode,
          output: c.output,
        }));
        receiptInput.achieved = achieved;
      }
      if (collectedEvidence) {
        receiptInput.evidenceManifestSha256 = collectedEvidence.manifestSha256;
      }
      const receiptText = formatMeasurementReceipt(receiptInput);
      const receiptLabels: Record<string, string> = {
        "goal.slug": slug,
        "goal.experiment": experimentId,
      };
      if (originThread) {
        receiptLabels[ORIGIN_THREAD_LABEL] = originThread;
      }
      const postedReceipt =
        targetThread && typeof verifierBoard.reply === "function"
          ? await verifierBoard.reply(targetThread, { text: receiptText })
          : await verifierBoard.post(journalChannel, {
              text: receiptText,
              labels: receiptLabels,
            });
      receiptId = postedMessageId(postedReceipt) ?? receiptId;
    }

    const passCount = verdictResults.filter((r) => r.pass).length;
    const detCount = verdictResults.filter((r) => r.kind !== "judge").length;
    const measuredSummary = result.metric
      ? `Measured ${experimentId}: ${result.metric.baseValue} -> ${result.metric.headValue}${unit ? ` ${unit}` : ""} (delta ${result.metric.delta})`
      : needsJudge
        ? `Measured ${experimentId}: ${passCount}/${detCount} deterministic checks passed; awaiting model judge`
        : `Measured ${experimentId}: ${passCount}/${verdictResults.length} checks passed (achieved: ${achieved})`;

    const idPrefix = `measure:${slug}:${dispatchSeq}:${attemptId ?? result.headSha}`;
    let appended: { seq: number; messageId: string };
    let verdictAppended: { seq: number; messageId: string };

    const measurementInput: GoalMeasurementAppendInput = {
      dispatchSeq,
      exp: experimentId,
      base: result.baseSha,
      head: result.headSha,
      results: verdictResults.map((verdict) => ({ ...verdict })),
      achieved,
      summary: measuredSummary,
    };
    if (result.metric) {
      measurementInput.metric = result.metric;
    }
    if (receiptId) {
      measurementInput.receipt = receiptId;
    }
    if (collectedEvidence) {
      measurementInput.evidence = collectedEvidence.manifestSha256;
    }
    const recorded =
      runtime.appendMeasurement && (!existingMeasured || !existingVerdict)
        ? await runtime.appendMeasurement(turn, slug, measurementInput)
        : null;

    if (recorded) {
      appended = { seq: recorded.seq, messageId: recorded.messageId };
      verdictAppended = { seq: recorded.verdictSeq, messageId: recorded.verdictMessageId };
    } else {
      const experimentData: Record<string, unknown> = {
        exp: experimentId,
        state: "measured",
        summary: measuredSummary,
        base: result.baseSha,
        head: result.headSha,
      };
      if (result.metric) {
        experimentData.value = result.metric.headValue;
        experimentData.delta = result.metric.delta;
      }
      if (targetThread) {
        experimentData.task = targetThread;
      }

      appended = existingMeasured
        ? {
            seq: existingMeasured.data.seq,
            messageId: `recovered_exp_${existingMeasured.data.seq}`,
          }
        : await runtime.appendProgress(turn, slug, {
            schema: "goal.experiment",
            version: 1,
            id: `${idPrefix}:exp`,
            expectedDispatchSeq: dispatchSeq,
            data: experimentData,
            summary: measuredSummary,
          });

      const verdictSummary = needsJudge
        ? `Preliminary verdict ${experimentId}: achieved=false (${passCount}/${detCount} deterministic passed; awaiting judge)`
        : `Verdict ${experimentId}: achieved=${achieved} (${passCount}/${verdictResults.length} passed)`;

      const verdictData: Record<string, unknown> = {
        exp: experimentId,
        base: result.baseSha,
        head: result.headSha,
        measured: appended.seq,
        achieved,
        results: [...verdictResults],
        receipt: receiptId,
      };
      if (collectedEvidence) {
        verdictData.evidence = collectedEvidence.manifestSha256;
      }

      verdictAppended = existingVerdict
        ? {
            seq: existingVerdict.data.seq,
            messageId: `recovered_verdict_${existingVerdict.data.seq}`,
          }
        : await runtime.appendProgress(turn, slug, {
            schema: "goal.verdict",
            version: 1,
            id: `${idPrefix}:verdict`,
            expectedDispatchSeq: dispatchSeq,
            data: verdictData,
            summary: verdictSummary,
          });
    }

    const finalizedMeta: {
      seq: number;
      messageId: string;
      verdictSeq: number;
      verdictMessageId: string;
      awaitingJudgments?: boolean;
      evidence?: string;
      evidenceDir?: string;
      manifestPath?: string;
      judgeBrief?: string | undefined;
    } = {
      seq: appended.seq,
      messageId: appended.messageId,
      verdictSeq: verdictAppended.seq,
      verdictMessageId: verdictAppended.messageId,
    };
    if (collectedEvidence) {
      finalizedMeta.awaitingJudgments = true;
      finalizedMeta.evidence = collectedEvidence.manifestSha256;
      finalizedMeta.evidenceDir = collectedEvidence.bundleDir;
      finalizedMeta.manifestPath = collectedEvidence.manifestPath;
      finalizedMeta.judgeBrief = judgeBrief;
    }

    if (attemptId && runtime.markMeasurementFinalized) {
      await runtime.markMeasurementFinalized(attemptId, { ...result, finalizedMeta });
    }

    return {
      seq: appended.seq,
      messageId: appended.messageId,
      verdictSeq: verdictAppended.seq,
      verdictMessageId: verdictAppended.messageId,
    };
  } catch (error) {
    if (attemptId && runtime.releaseMeasurementFinalization) {
      await runtime.releaseMeasurementFinalization(attemptId, holder);
    }
    throw error;
  }
}

export interface BoardMeasurementClaimHandle {
  readonly taskId: string;
  readonly owned: boolean;
  readonly state: "completed" | "claimed";
  complete(result: string): Promise<void>;
  release(): Promise<void>;
}

interface BoardTaskClaimClient {
  posted?(id: string): Promise<{ id: string }>;
  thread?(
    id: string,
    opts?: { limit?: number },
  ): Promise<{
    message: { task?: { state?: string; claim?: { actor: string; until: string } | null } | null };
  }>;
  as?(profile: string): {
    me(): Promise<{ actor?: string }>;
    tasks?: {
      claim(
        id: string,
        opts?: { lease?: number },
      ): Promise<{ complete(result?: string): Promise<unknown>; release(): Promise<unknown> }>;
    };
  };
}

export function findFinalizedBoardMeasurement(
  events: readonly GoalProgressEvent[],
  experimentId: string,
  dispatchSeq: number,
  headSha: string,
): { measured: GoalExperiment; verdict: GoalVerdict; pending: boolean } | null {
  const measured = events
    .filter(
      (e): e is { schema: "goal.experiment"; version: 1; data: GoalExperiment } =>
        e.schema === "goal.experiment" &&
        e.data.exp === experimentId &&
        e.data.state === "measured" &&
        e.data.seq > dispatchSeq &&
        typeof e.data.head === "string" &&
        commitShaMatches(e.data.head, headSha),
    )
    .sort((a, b) => a.data.seq - b.data.seq)
    .pop()?.data;
  if (!measured) return null;
  const verdict = events
    .filter(
      (e): e is { schema: "goal.verdict"; version: 1; data: GoalVerdict } =>
        e.schema === "goal.verdict" &&
        e.data.exp === experimentId &&
        e.data.seq > dispatchSeq &&
        e.data.measured === measured.seq &&
        typeof e.data.head === "string" &&
        commitShaMatches(e.data.head, headSha),
    )
    .sort((a, b) => a.data.seq - b.data.seq)
    .pop()?.data;
  return verdict
    ? { measured, verdict, pending: verdict.results.some(isPendingJudgeResult) }
    : null;
}

export async function acquireBoardMeasurementClaim(input: {
  readonly turn: Turn;
  readonly slug: string;
  readonly dispatchSeq: number;
  readonly dispatchedHead?: string;
  readonly cmdTimeoutMs: number;
  readonly checkCount: number;
}): Promise<BoardMeasurementClaimHandle | null> {
  const { turn, slug, dispatchSeq, dispatchedHead, cmdTimeoutMs, checkCount } = input;
  if (!isHashedGoalSlug(slug)) return null;
  const deployment = turn.deployment as BoardTaskClaimClient | undefined;
  if (!deployment?.posted || !deployment.thread || !deployment.as) return null;

  const taskId = goalMeasureTaskId(slug, dispatchSeq, dispatchedHead);
  const claimBoard = deployment.as(turn.row.profile);
  if (!claimBoard.tasks?.claim) return null;

  let posted: { id: string };
  try {
    posted = await deployment.posted(taskId);
  } catch (error) {
    throw new GoalInputError(
      `Measurement task "${taskId}" could not be resolved: ${error instanceof Error ? error.message : String(error)}`,
      409,
    );
  }

  const callerActor = (await claimBoard.me()).actor ?? turn.actor;
  const current = await deployment.thread(posted.id, { limit: 1 });
  const task = current.message.task ?? null;
  const existing = task?.claim ?? null;
  if (task?.state === "completed") {
    return {
      taskId,
      owned: false,
      state: "completed",
      complete: async () => {},
      release: async () => {},
    };
  }
  if (existing && existing.actor === callerActor && Date.parse(existing.until) > Date.now()) {
    return {
      taskId,
      owned: false,
      state: "claimed",
      complete: async () => {},
      release: async () => {},
    };
  }

  const leaseSec = Math.min(
    3600,
    Math.max(300, Math.ceil((cmdTimeoutMs * Math.max(2, checkCount + 1)) / 1000) + 60),
  );
  try {
    const held = await claimBoard.tasks.claim(posted.id, { lease: leaseSec });
    return {
      taskId,
      owned: true,
      state: "claimed",
      complete: async (result: string) => {
        try {
          await held.complete(result);
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          log("goal.measure.task_complete_failed", { slug, taskId, error: detail });
          throw new GoalInputError(
            `Measurement task "${taskId}" could not be completed after recording results: ${detail}`,
            502,
          );
        }
      },
      release: async () => {
        try {
          await held.release();
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          log("goal.measure.task_release_failed", { slug, taskId, error: detail });
          throw new GoalInputError(
            `Measurement task "${taskId}" could not be released: ${detail}`,
            502,
          );
        }
      },
    };
  } catch (error) {
    throw new GoalInputError(
      `Measurement task "${taskId}" could not be claimed: ${error instanceof Error ? error.message : String(error)}`,
      409,
    );
  }
}
