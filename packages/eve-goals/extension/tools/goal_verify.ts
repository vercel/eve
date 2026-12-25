import {
  foldGoal,
  type GoalCriterion,
  type GoalExperiment,
  type GoalVerdictResult,
} from "../lib/goal-progress.ts";
import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";
import { NOOP_GOAL_TRANSPORT, resolveGoalsHost } from "../lib/default-host.ts";
import { resolveGoalStreams, sameGoalScope } from "../lib/host.ts";
import { GoalInputError } from "../lib/input-error.ts";
import {
  buildJudgeBrief,
  DEFAULT_JUDGE_TIER,
  judgeSubagentTierFor,
  type JudgeSubmission,
} from "../lib/goal-judge-core.ts";
import {
  collectJudgeEvidence,
  type CollectedEvidenceBundle,
} from "../lib/goal-measure-evidence.ts";
import {
  acquireBoardMeasurementClaim,
  buildFinalizedReplayResponse,
  finalizeMeasurementProgress,
  findFinalizedBoardMeasurement,
  resolveCanonicalHeadSha,
  type FinalizedMeasureMeta,
} from "../lib/goal-measure-finalize.ts";
import { isHashedGoalSlug } from "../lib/goal-ids.ts";
import { PENDING_JUDGE_NOTE, SKIPPED_JUDGE_NOTE } from "../lib/goal-log-v1-core.ts";
import { replayPendingJudgeVerdict, submitJudgeVerdict } from "../lib/goal-measure-judgments.ts";
import {
  formatMeasurementReceipt,
  type FormatMeasurementReceiptInput,
} from "../lib/goal-receipt.ts";
import {
  assertGoalDeadlineNotExpired,
  assertGoalNotHalted,
  clampTimeoutToDeadline,
  commitShaMatches,
  HEX_COMMIT_SHA_RE,
  MAX_MEASURE_TIMEOUT_SEC,
  mergeFrozenGuards,
  MIN_MEASURE_TIMEOUT_SEC,
  parseGoalDeadlineMs,
  postedMessageId,
  requireGoalRuntime,
  requireGoalVerifier,
  resolveBundledGoalTool,
  resolveMeasureTimeoutMs,
  runGitMeasurement,
  type RunGitMeasurementOptions,
  validateProtectedPaths,
} from "../lib/goal-tools.ts";
import {
  computeVerdictAchieved,
  evaluateCheckResult,
  evaluateMetricResult,
} from "../lib/goal-verdict-core.ts";
import { goalFailure as failure } from "../lib/input-error.ts";
import { log } from "../lib/log.ts";

export { formatMeasurementReceipt, type FormatMeasurementReceiptInput };

const JudgeSubmissionInputSchema = z
  .object({
    id: z.string().min(1),
    pass: z.boolean(),
    cites: z
      .array(
        z
          .object({
            evidence: z.string().min(1),
            quote: z.string().min(1),
          })
          .strict(),
      )
      .max(2)
      .optional(),
    note: z.string().max(300).optional(),
  })
  .strict();

/** Measure a dispatched experiment and record goal.verdict@1 events. */
export const goalMeasureTool = defineTool({
  description:
    "Measure a dispatched experiment against the goal's frozen goal.contract@1, frozen goal.criteria@1, or both. Enforces clean working tree, exact HEAD SHA, latest dispatched base/head binding, and protected path checks; runs frozen metric/check commands, collects capped evidence bundles + sha256 manifests for frozen kind:'judge' criteria after deterministic results pass, returns a fixed judge brief, validates submitted model-judge judgments with verbatim quotes (at most 2 submissions per measurement), records escaped receipts in /journal, and appends measured goal.experiment@1 plus goal.verdict@1 events. Only a goal-scoped verifier can call this.",
  inputSchema: z.object({
    experimentId: z
      .string()
      .min(1)
      .describe("Experiment ID with a dispatched goal.experiment@1 event in /events."),
    headSha: z
      .string()
      .min(7)
      .describe(
        "Commit SHA checked out at HEAD to measure against the latest dispatched base SHA.",
      ),
    baseSha: z
      .string()
      .min(7)
      .optional()
      .describe(
        "Optional base SHA; if provided, must match the latest dispatched event's recorded base SHA.",
      ),
    extract: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Optional RFC 6901 JSON pointer to extract the numeric metric (cannot override a frozen `extract:<pointer>` guard in the contract).",
      ),
    setup: z
      .array(z.string().min(1))
      .optional()
      .describe(
        "Optional setup commands run before the metric/check commands when no `setup:<cmd>` guards are frozen.",
      ),
    protectedPaths: z
      .array(z.string().min(1))
      .optional()
      .describe(
        "Optional extra protected path globs (each at most 512 normalized characters) merged with any frozen `protected:<glob>` guards.",
      ),
    timeoutSec: z
      .number()
      .int()
      .min(MIN_MEASURE_TIMEOUT_SEC)
      .max(MAX_MEASURE_TIMEOUT_SEC)
      .optional()
      .describe(
        "Optional per-command timeout in seconds (1-3600, default 300). Cannot override a frozen `timeout:<seconds>` guard and is clamped to the remaining goal deadline.",
      ),
    cwd: z
      .string()
      .min(1)
      .optional()
      .describe("Working directory of the checked-out Git repository in the sandbox."),
    journalThreadId: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Optional /journal thread ID to post the measurement receipt with escaped output excerpts into.",
      ),
    judgments: z
      .array(JudgeSubmissionInputSchema)
      .min(1)
      .optional()
      .describe(
        "Optional model-judge submissions for frozen kind:'judge' criteria against the preliminary verdict's evidence bundle (max 2 submissions per measurement).",
      ),
  }),
  async execute(input, ctx) {
    try {
      const host = resolveGoalsHost();
      const turn = await host.turnOf(ctx);
      const runtime = requireGoalRuntime(host.runtime());
      const slug = requireGoalVerifier(turn);
      const goal = await runtime.getGoal(slug);
      if (!goal || goal.ownerUserId !== turn.owner.userId || !sameGoalScope(goal, turn.owner)) {
        throw new GoalInputError(`No such goal "${slug}".`, 404);
      }
      assertGoalNotHalted(goal);

      const events = await runtime.listProgress(slug);
      const folded = foldGoal(events);
      const contract = folded.contract;
      const criteria = folded.criteria;
      if (!contract && !criteria) {
        throw new GoalInputError(
          `Goal "${slug}" has neither a frozen metric contract nor frozen criteria.`,
          409,
        );
      }

      const latestDispatch = events
        .filter(
          (event): event is { schema: "goal.experiment"; version: 1; data: GoalExperiment } =>
            event.schema === "goal.experiment" &&
            event.data.exp === input.experimentId &&
            event.data.state === "dispatched",
        )
        .sort((a, b) => a.data.seq - b.data.seq)
        .pop();

      if (!latestDispatch) {
        throw new GoalInputError(
          `Experiment "${input.experimentId}" has no dispatched goal.experiment@1 event in /events; dispatch it via goal_report before measuring.`,
          400,
        );
      }

      const dispatchSeq = latestDispatch.data.seq;
      const baseSha = latestDispatch.data.base;
      if (!HEX_COMMIT_SHA_RE.test(baseSha)) {
        throw new GoalInputError(
          `Dispatched experiment "${input.experimentId}" base "${baseSha}" must be an immutable Git commit SHA, not a mutable ref.`,
          400,
        );
      }
      if (!HEX_COMMIT_SHA_RE.test(input.headSha)) {
        throw new GoalInputError(
          `headSha "${input.headSha}" must be an immutable Git commit SHA, not a mutable ref.`,
          400,
        );
      }
      if (input.baseSha && !commitShaMatches(baseSha, input.baseSha)) {
        throw new GoalInputError(
          `baseSha "${input.baseSha}" does not match latest dispatched experiment "${input.experimentId}" base "${baseSha}".`,
          400,
        );
      }
      if (latestDispatch.data.head && !commitShaMatches(latestDispatch.data.head, input.headSha)) {
        throw new GoalInputError(
          `headSha "${input.headSha}" does not match latest dispatched experiment "${input.experimentId}" head "${latestDispatch.data.head}".`,
          400,
        );
      }

      const judgeCriteria: GoalCriterion[] = (criteria?.criteria ?? []).filter(
        (item) => item.kind === "judge",
      );
      const channels = resolveGoalStreams(
        turn.owner.handle,
        slug,
        goal.clientOptions?.channels,
        host.resolveStreams,
      );
      const verifierBoard = host.transportFor?.(turn, channels.journal) ?? NOOP_GOAL_TRANSPORT;
      const targetThread =
        input.journalThreadId ??
        (!turn.channel || turn.channel === channels.journal ? turn.threadId : undefined);

      if (input.judgments) {
        const sandbox = await ctx.getSandbox();
        return await submitJudgeVerdict({
          turn,
          runtime,
          sandbox,
          verifierBoard,
          journalChannel: channels.journal,
          targetThread,
          originThread: goal.kickoffThread ?? undefined,
          slug,
          experimentId: input.experimentId,
          baseSha,
          headSha: input.headSha,
          dispatchedHead: latestDispatch.data.head,
          dispatchSeq,
          cwd: input.cwd,
          deadlineAt: goal.deadlineAt,
          events,
          judgeCriteria,
          judgments: input.judgments as readonly JudgeSubmission[],
        });
      }

      const parsedGuards = mergeFrozenGuards(contract?.guards, criteria?.guards);
      if (parsedGuards.extract && input.extract && input.extract !== parsedGuards.extract) {
        throw new GoalInputError(
          `Cannot override frozen contract extract pointer "${parsedGuards.extract}" with "${input.extract}".`,
          400,
        );
      }
      const extract = parsedGuards.extract ?? input.extract ?? "/";
      const setup = parsedGuards.setup.length > 0 ? parsedGuards.setup : (input.setup ?? []);
      const protectedPaths = [
        ...new Set([...parsedGuards.protectedPaths, ...(input.protectedPaths ?? [])]),
      ];
      validateProtectedPaths(protectedPaths);
      const cmdTimeoutMs = resolveMeasureTimeoutMs({
        frozenTimeoutSec: parsedGuards.timeoutSec,
        inputTimeoutSec: input.timeoutSec,
        deadlineAt: goal.deadlineAt,
        nowMs: Date.now(),
      });

      const unit = contract?.unit ?? "";
      const checkSpecs = (criteria?.criteria ?? [])
        .filter(
          (item): item is typeof item & { kind: "check"; command: string } =>
            item.kind === "check" && Boolean(item.command),
        )
        .map((item) => ({ id: item.id, command: item.command }));

      type RunGitResult = Awaited<ReturnType<typeof runGitMeasurement>> & {
        finalizedMeta?: FinalizedMeasureMeta;
      };
      const canonicalHeadSha = await resolveCanonicalHeadSha({
        inputHeadSha: input.headSha,
        dispatchedHeadSha: latestDispatch.data.head,
        getSandbox: () => ctx.getSandbox(),
        cwd: input.cwd,
        timeoutMs: cmdTimeoutMs,
      });
      const pendingSaved = runtime.findPendingMeasurement
        ? await runtime.findPendingMeasurement(slug, dispatchSeq, canonicalHeadSha)
        : null;

      let attemptId: string | undefined = pendingSaved?.attemptId;
      let result: RunGitResult | undefined = pendingSaved
        ? (pendingSaved.resultJson as RunGitResult)
        : undefined;
      let alreadyFinalized = Boolean(pendingSaved?.finalized);
      let measurementError: unknown;
      const boardClaim = await acquireBoardMeasurementClaim({
        turn,
        slug,
        dispatchSeq,
        dispatchedHead: latestDispatch.data.head,
        cmdTimeoutMs,
        checkCount: checkSpecs.length,
      });
      let boardClaimSettled = false;
      let primaryError: unknown;

      try {
        const boardFinalized =
          !pendingSaved && isHashedGoalSlug(slug)
            ? findFinalizedBoardMeasurement(
                events,
                input.experimentId,
                dispatchSeq,
                canonicalHeadSha,
              )
            : null;
        if (boardFinalized) {
          if (boardFinalized.pending)
            return await replayPendingJudgeVerdict({
              sandbox: await ctx.getSandbox(),
              slug,
              experimentId: input.experimentId,
              dispatchSeq,
              baseSha,
              headSha: canonicalHeadSha,
              cwd: input.cwd,
              deadlineAt: goal.deadlineAt,
              cmdTimeoutMs,
              measured: boardFinalized.measured,
              verdict: boardFinalized.verdict,
              judgeCriteria,
              judgeTier: parsedGuards.judgeTier,
            });
          if (boardClaim?.owned) {
            await boardClaim.complete(
              `Measured ${input.experimentId} (achieved: ${boardFinalized.verdict.achieved})`,
            );
            boardClaimSettled = true;
          } else if (boardClaim && boardClaim.state !== "completed") {
            throw new GoalInputError(
              `Measurement task "${boardClaim.taskId}" is still claimed (unsettled); cannot confirm settlement until the active claim is completed or released.`,
              409,
            );
          }
          return {
            ok: true,
            replayed: true,
            slug,
            experimentId: input.experimentId,
            seq: boardFinalized.measured.seq,
            verdictSeq: boardFinalized.verdict.seq,
            baseSha,
            headSha: canonicalHeadSha,
            achieved: boardFinalized.verdict.achieved,
            results: boardFinalized.verdict.results ?? [],
            changedFiles: [],
          };
        }
        if (!pendingSaved) {
          if (runtime.assertSpendSettled) {
            const spendOptions: {
              triggeringSessionId?: string;
              triggeringAgentId?: string;
              triggeringThreadId?: string;
            } = {
              triggeringAgentId: turn.row.id,
            };
            if (turn.sessionId) {
              spendOptions.triggeringSessionId = turn.sessionId;
            }
            if (turn.threadId) {
              spendOptions.triggeringThreadId = turn.threadId;
            }
            await runtime.assertSpendSettled(slug, spendOptions);
          }
          let shouldRunCommand = true;
          if (runtime.claimMeasurementAttempt) {
            const claimed = await runtime.claimMeasurementAttempt(slug, {
              dispatchSeq,
              experimentId: input.experimentId,
              headSha: canonicalHeadSha,
            });
            attemptId = claimed.attemptId;
            if (!claimed.claimed) {
              shouldRunCommand = false;
              if (claimed.status === "in_flight") {
                throw new GoalInputError(
                  `Measurement for "${input.experimentId}" at head "${canonicalHeadSha}" is already in flight.`,
                  409,
                );
              }
              if (claimed.resultJson !== undefined && claimed.resultJson !== null) {
                result = claimed.resultJson as RunGitResult;
                alreadyFinalized = Boolean(claimed.finalized);
              } else {
                throw new GoalInputError(
                  `Measurement claim for "${input.experimentId}" at head "${canonicalHeadSha}" is in status "${claimed.status}" without a saved result; refusing to execute without a winning claim.`,
                  409,
                );
              }
            }
          } else if (runtime.beginPaidWork) {
            attemptId = await runtime.beginPaidWork(slug, {
              dispatchSeq,
              experimentId: input.experimentId,
              headSha: canonicalHeadSha,
            });
          }

          if (shouldRunCommand) {
            try {
              const sandbox = await ctx.getSandbox();
              const runMeasurement = (runner: typeof sandbox) => {
                const options: RunGitMeasurementOptions = {
                  runner,
                  cwd: input.cwd,
                  baseSha,
                  headSha: canonicalHeadSha,
                  setup,
                  protectedPaths,
                  cmdTimeoutMs,
                  deadlineAt: goal.deadlineAt,
                };
                if (contract) {
                  options.metric = { cmd: contract.command, extract };
                }
                if (checkSpecs.length > 0) {
                  options.checks = checkSpecs;
                }
                return runGitMeasurement(options);
              };
              result = runtime.withMeasurementSandbox
                ? await runtime.withMeasurementSandbox(
                    slug,
                    sandbox,
                    {
                      session: ctx.session,
                      conversation: ctx.conversation,
                      abortSignal: ctx.abortSignal,
                    },
                    (leasedRunner) => runMeasurement(leasedRunner as typeof sandbox),
                  )
                : await runMeasurement(sandbox);
              if (attemptId && runtime.completePaidWork) {
                await runtime.completePaidWork(attemptId, {
                  status: "completed",
                  resultJson: result,
                });
              }
            } catch (error) {
              measurementError = error;
              if (attemptId && runtime.completePaidWork) {
                try {
                  await runtime.completePaidWork(attemptId, {
                    status: "failed",
                    error: error instanceof Error ? error.message : String(error),
                  });
                } catch (failWriteError) {
                  log("goal.measure.complete_failed_write_error", {
                    slug,
                    attemptId,
                    error:
                      failWriteError instanceof Error
                        ? failWriteError.message
                        : String(failWriteError),
                  });
                }
              }
            }
          }
        }

        if (measurementError !== undefined) {
          throw measurementError;
        }
        if (!result) {
          throw new GoalInputError(
            `Measurement for "${input.experimentId}" did not produce a result.`,
            500,
          );
        }

        const verdictResults: GoalVerdictResult[] = [];
        if (contract && result.metric) {
          verdictResults.push(evaluateMetricResult(contract, result.metric.headValue));
        }
        for (const c of result.checks) {
          verdictResults.push(evaluateCheckResult({ id: c.id }, c.exitCode));
        }

        const deterministicPassed = verdictResults.every((r) => r.pass);
        const needsJudge = judgeCriteria.length > 0 && deterministicPassed;
        if (judgeCriteria.length > 0) {
          const note = needsJudge ? PENDING_JUDGE_NOTE : SKIPPED_JUDGE_NOTE;
          for (const c of judgeCriteria) {
            verdictResults.push({ id: c.id, kind: "judge", pass: false, note });
          }
        }

        if (alreadyFinalized) {
          if (boardClaim?.owned) {
            await boardClaim.complete(
              `Measured ${input.experimentId} (achieved: ${deterministicPassed})`,
            );
            boardClaimSettled = true;
          } else if (boardClaim && boardClaim.state !== "completed") {
            throw new GoalInputError(
              `Measurement task "${boardClaim.taskId}" is still claimed (unsettled); cannot confirm settlement until the active claim is completed or released.`,
              409,
            );
          }
          return buildFinalizedReplayResponse({
            runtime,
            slug,
            experimentId: input.experimentId,
            dispatchSeq,
            unit,
            result,
            judgeCriteria,
          });
        }

        const judgeTier = parsedGuards.judgeTier ?? DEFAULT_JUDGE_TIER;
        const judgeSubagentTier = judgeSubagentTierFor(judgeTier);
        let collectedEvidence: CollectedEvidenceBundle | null = null;
        let judgeBrief: string | undefined;
        if (needsJudge) {
          const sandbox = await ctx.getSandbox();
          const evidenceTimeoutMs = clampTimeoutToDeadline(
            cmdTimeoutMs,
            parseGoalDeadlineMs(goal.deadlineAt),
            Date.now(),
            goal.deadlineAt ?? undefined,
          );
          collectedEvidence = await collectJudgeEvidence({
            runner: sandbox,
            cwd: input.cwd,
            slug,
            experimentId: input.experimentId,
            baseSha: result.baseSha,
            headSha: result.headSha,
            dispatchSeq,
            judgeCriteria,
            cmdTimeoutMs: evidenceTimeoutMs,
          });
          judgeBrief = buildJudgeBrief({
            experimentId: input.experimentId,
            baseSha: result.baseSha,
            headSha: result.headSha,
            manifestPath: collectedEvidence.manifestPath,
            manifestSha256: collectedEvidence.manifestSha256,
            judgeTier,
            criteria: judgeCriteria,
            items: collectedEvidence.items.map((item) => ({
              spec: item.spec,
              filePath: item.filePath,
              isBinary: item.isBinary,
              truncated: item.truncated,
            })),
          });
        }

        const achieved =
          judgeCriteria.length === 0 ? computeVerdictAchieved(verdictResults) : false;

        const freshGoal = await runtime.getGoal(slug);
        if (!freshGoal) {
          throw new GoalInputError(`No such goal "${slug}".`, 404);
        }
        assertGoalNotHalted(freshGoal);
        assertGoalDeadlineNotExpired(freshGoal.deadlineAt ?? goal.deadlineAt, Date.now());
        const freshEvents = await runtime.listProgress(slug);
        const freshLatestDispatch = freshEvents
          .filter(
            (event): event is { schema: "goal.experiment"; version: 1; data: GoalExperiment } =>
              event.schema === "goal.experiment" &&
              event.data.exp === input.experimentId &&
              event.data.state === "dispatched",
          )
          .sort((a, b) => a.data.seq - b.data.seq)
          .pop();
        if (!freshLatestDispatch || freshLatestDispatch.data.seq !== dispatchSeq) {
          throw new GoalInputError(
            `Experiment "${input.experimentId}" was redispatched at seq ${freshLatestDispatch?.data.seq ?? "none"} while measuring dispatch #${dispatchSeq}; refusing to record stale measurement.`,
            409,
          );
        }

        const finalized = await finalizeMeasurementProgress({
          turn,
          runtime,
          verifierBoard,
          journalChannel: channels.journal,
          targetThread,
          originThread: goal.kickoffThread ?? undefined,
          slug,
          experimentId: input.experimentId,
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
        });

        if (boardClaim?.owned && !needsJudge) {
          await boardClaim.complete(`Measured ${input.experimentId} (achieved: ${achieved})`);
          boardClaimSettled = true;
        }

        const outcome: {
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
          evidence?: string;
          evidenceDir?: string;
          manifestPath?: string;
          judgeTier?: string;
          judgeSubagentTier?: string;
          judgeBrief?: string | undefined;
          changedFiles: string[];
        } = {
          ok: true,
          slug,
          experimentId: input.experimentId,
          seq: finalized.seq,
          messageId: finalized.messageId,
          verdictSeq: finalized.verdictSeq,
          verdictMessageId: finalized.verdictMessageId,
          baseSha: result.baseSha,
          headSha: result.headSha,
          achieved,
          results: verdictResults,
          changedFiles: result.changedFiles,
        };
        if (result.metric) {
          outcome.baseValue = result.metric.baseValue;
          outcome.headValue = result.metric.headValue;
          outcome.delta = result.metric.delta;
          outcome.unit = unit;
        }
        if (collectedEvidence) {
          outcome.awaitingJudgments = true;
          outcome.evidence = collectedEvidence.manifestSha256;
          outcome.evidenceDir = collectedEvidence.bundleDir;
          outcome.manifestPath = collectedEvidence.manifestPath;
          outcome.judgeTier = judgeTier;
          outcome.judgeSubagentTier = judgeSubagentTier;
          outcome.judgeBrief = judgeBrief;
        }
        return outcome;
      } catch (err) {
        primaryError = err;
        throw err;
      } finally {
        if (boardClaim?.owned && !boardClaimSettled) {
          try {
            await boardClaim.release();
          } catch (releaseErr) {
            if (primaryError === undefined) throw releaseErr;
            const pMsg =
              primaryError instanceof Error ? primaryError.message : String(primaryError);
            const rMsg = releaseErr instanceof Error ? releaseErr.message : String(releaseErr);
            throw new GoalInputError(`${pMsg}; additionally, ${rMsg}`, 502);
          }
        }
      }
    } catch (error) {
      return failure(error);
    }
  },
});

/** Dynamic goal_verify tool registration for the goals extension. */
export default defineDynamic((ctx) =>
  resolveBundledGoalTool(
    ctx,
    { get: (id) => resolveGoalsHost().findAgent(id) },
    "goal_verify",
    goalMeasureTool,
  ),
);
