import {
  foldGoal,
  validateGoalProgressBlock,
  type GoalProgressSchemaName,
  type GoalStateValue,
} from "../lib/goal-progress.ts";
import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";
import { NOOP_GOAL_TRANSPORT, resolveGoalsHost } from "../lib/default-host.ts";
import { resolveGoalStreams, sameGoalScope } from "../lib/host.ts";
import { GoalInputError } from "../lib/input-error.ts";
import { ORIGIN_THREAD_LABEL } from "../lib/board-limits.ts";
import {
  assertDispatchBaseIsIncumbent,
  assertGoalNotHalted,
  assertKeepNotStale,
  assertWithinMaxInflight,
  checkMaxExperimentsCap,
  HEX_COMMIT_SHA_RE,
  isLegalGoalTransition,
  isMaxExperimentsExhausted,
  latestIncumbentHead,
  parseContractGuards,
  postedMessageId,
  type GoalProgressAppendInput,
  requireGoalOrchestrator,
  requireGoalRuntime,
  resolveBundledGoalTool,
  resolveMeasuredExperimentVerdict,
  validateGoalFreeze,
  withGoalLock,
} from "../lib/goal-tools.ts";
import { hasAchievedKeptOrLandedVerdict, hasRedBaselineVerdict } from "../lib/goal-verdict-core.ts";
import { isHashedGoalSlug } from "../lib/goal-ids.ts";
import { goalFailure as failure } from "../lib/input-error.ts";

const REPORT_SCHEMAS = [
  "goal.state",
  "goal.contract",
  "goal.criteria",
  "goal.metric",
  "goal.experiment",
  "goal.decision",
  "goal.spend",
] as const;

const DISALLOWED_STATE_WIRE_FIELDS = ["spentUsd", "budgetUsd", "overshootUsd"] as const;

/** Append validated typed goal.*@1 progress blocks to /events. */
export const goalReportTool = defineTool({
  description:
    "Append a validated typed goal.*@1 progress block to /events and optionally post a concise note to the goal's human channel. Board-backed goals (goal-<16hex> slugs) support goal.state, goal.contract, goal.criteria, and goal.experiment (dispatched, kept, rejected, landed); goal.metric, goal.decision, and goal.spend are legacy-only. Only the goal's orchestrator can call this (goal.verdict is verifier-only via goal_verify). Report terminal states (completed, failed, canceled) directly instead of halting. For goal.contract and goal.criteria, each normalized protected:<glob> guard must be at most 512 characters and is validated before freezing once. When criteria are frozen, transitioning to running requires a red baseline verdict and reporting completed requires an achieved verdict on the latest kept/landed head.",
  inputSchema: z.object({
    schema: z
      .enum(REPORT_SCHEMAS)
      .describe(
        "Typed goal.*@1 progress block schema to emit (Board goals accept goal.state, goal.contract, goal.criteria, goal.experiment; goal.metric, goal.decision, and goal.spend are legacy-only).",
      ),
    data: z
      .record(z.string(), z.unknown())
      .describe(
        "Block payload matching the immutable @1 schema (goal, seq, and at are populated automatically). Shapes: " +
          "goal.contract: { command, metric, unit?, direction?: 'min'|'max', baseline, target, guards?: ['protected:<glob>', 'extract:<json-pointer>', 'setup:<cmd>', 'timeout:<seconds>'] }; " +
          "goal.criteria: { criteria: [{ id, kind: 'check'|'judge', text, command?, evidence? }], guards?: ['protected:<glob>', 'setup:<cmd>', 'timeout:<seconds>', 'judge:<fast|frontier>'] }; " +
          "goal.state: { state: 'qualifying'|'running'|'blocked'|'awaiting_approval'|'completed'|'failed'|'canceled', by, reason? }; " +
          "goal.experiment: { exp, state: 'proposed'|'dispatched'|'kept'|'rejected'|'landed', summary, base (required 7-40 hex commit SHA for proposed/dispatched; on dispatched must match the latest kept/landed head SHA when one exists, and dispatches halt and fail closed once maxExperiments is reached), head?, value?, delta? }; for kept/landed verdicts base, head, value and delta are derived from a matching goal_verify event (pin it with measuredSeq); only goal_verify emits 'measured'; " +
          "legacy-only shapes (rejected on Board goals): goal.decision: { id, kind: 'plan'|'ask'|'approval', state: 'made'|'open'|'answered', summary }; " +
          "goal.metric: { sha, value, baseline, target, exps, receipt }; " +
          "goal.spend: { spentUsd, budgetUsd }.",
      ),
    measuredSeq: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        "For goal.experiment kept/landed verdicts: optional seq of a specific prior measured goal.experiment@1 event from the current dispatch (defaults to the latest matching measurement for the current dispatch). Not serialized onto the Board block.",
      ),
    summary: z
      .string()
      .min(1)
      .optional()
      .describe("Optional one-line human summary placed above the fenced JSON block."),
    note: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Optional concise note posted to the goal's human channel for contracts, decisions, or kept experiments.",
      ),
  }),
  async execute(input, ctx) {
    try {
      const host = resolveGoalsHost();
      const turn = await host.turnOf(ctx);
      const runtime = requireGoalRuntime(host.runtime());
      const slug = requireGoalOrchestrator(turn);
      const goal = await runtime.getGoal(slug);
      if (!goal || goal.ownerUserId !== turn.owner.userId || !sameGoalScope(goal, turn.owner)) {
        throw new GoalInputError(`No such goal "${slug}".`, 404);
      }
      assertGoalNotHalted(goal);

      if (
        isHashedGoalSlug(slug) &&
        (input.schema === "goal.metric" ||
          input.schema === "goal.decision" ||
          input.schema === "goal.spend" ||
          (input.schema === "goal.experiment" && input.data.state === "proposed"))
      ) {
        throw new GoalInputError(
          `Board goals do not support "${input.schema}"${input.schema === "goal.experiment" ? ' with state "proposed"' : ""} via goal_report. Use goal.state, goal.contract, goal.criteria, or goal.experiment (dispatched/kept/rejected/landed).`,
          400,
        );
      }

      let resolvedData: Record<string, unknown> = { ...input.data };
      let expectedDispatchSeq: number | undefined;

      if (
        input.summary !== undefined &&
        (/[\r\n]/.test(input.summary) || /`{3,}/.test(input.summary))
      ) {
        throw new GoalInputError("summary must be a single line without fenced code blocks.", 400);
      }

      if (input.measuredSeq !== undefined && input.schema !== "goal.experiment") {
        throw new GoalInputError(
          `measuredSeq is only valid on goal.experiment verdicts ("kept", "landed", "rejected"), not "${input.schema}".`,
          400,
        );
      }

      const triggering: {
        triggeringSessionId?: string;
        triggeringAgentId?: string;
        triggeringThreadId?: string;
      } = {
        triggeringAgentId: turn.row.id,
      };
      if (turn.sessionId) {
        triggering.triggeringSessionId = turn.sessionId;
      }
      if (turn.threadId) {
        triggering.triggeringThreadId = turn.threadId;
      }

      if (input.schema === "goal.state") {
        for (const field of DISALLOWED_STATE_WIRE_FIELDS) {
          if (field in resolvedData) {
            throw new GoalInputError(
              `Field "${field}" is not part of the immutable goal.state@1 Board schema; report spend via schema "goal.spend".`,
              400,
            );
          }
        }
        const nextState = resolvedData.state as GoalStateValue | undefined;
        if (nextState === "halting") {
          throw new GoalInputError(
            'State "halting" is reserved for the goal supervisor; report a terminal state ("completed", "failed", or "canceled") to trigger cleanup.',
            409,
          );
        }
        const isIdempotentActiveRetry =
          typeof nextState === "string" &&
          nextState === goal.state &&
          nextState !== "completed" &&
          nextState !== "failed" &&
          nextState !== "canceled";
        if (
          typeof nextState === "string" &&
          !isIdempotentActiveRetry &&
          !isLegalGoalTransition(goal.state, nextState)
        ) {
          throw new GoalInputError(
            `Illegal goal state transition from "${goal.state}" to "${nextState}".`,
            409,
          );
        }
        if (nextState === "completed" && runtime.assertSpendSettled) {
          await runtime.assertSpendSettled(slug, triggering);
        }
      }

      if (input.schema === "goal.experiment") {
        const expState = resolvedData.state;
        if (expState === "measured") {
          throw new GoalInputError(
            'Cannot report "measured" experiment state via goal_report; delegate measurement to the goal-scoped verifier using goal_verify.',
            400,
          );
        }
        if (
          input.measuredSeq !== undefined &&
          (expState === "proposed" || expState === "dispatched")
        ) {
          throw new GoalInputError(
            `measuredSeq is not valid on "${String(expState)}" experiments; cite measurements only on verdicts ("kept", "landed", "rejected").`,
            400,
          );
        }
        const expId = typeof resolvedData.exp === "string" ? resolvedData.exp : undefined;
        if (expState === "dispatched") {
          if (runtime.assertSpendSettled) {
            await runtime.assertSpendSettled(slug, triggering);
          }
          if (typeof resolvedData.base !== "string" || !HEX_COMMIT_SHA_RE.test(resolvedData.base)) {
            throw new GoalInputError(
              `Dispatched experiment base "${String(resolvedData.base ?? "")}" must be an immutable Git commit SHA (7-40 hex chars), not a mutable ref.`,
              400,
            );
          }
          if (
            resolvedData.head !== undefined &&
            (typeof resolvedData.head !== "string" || !HEX_COMMIT_SHA_RE.test(resolvedData.head))
          ) {
            throw new GoalInputError(
              `Dispatched experiment head "${String(resolvedData.head)}" must be an immutable Git commit SHA (7-40 hex chars), not a mutable ref.`,
              400,
            );
          }
        }
        if (expState === "kept" || expState === "landed" || input.measuredSeq !== undefined) {
          if (!expId) {
            throw new GoalInputError("goal.experiment requires a non-empty exp identifier.", 400);
          }
          const events = await runtime.listProgress(slug);
          const resolved = resolveMeasuredExperimentVerdict(
            events,
            expId,
            String(expState),
            resolvedData,
            input.measuredSeq,
          );
          expectedDispatchSeq = resolved.expectedDispatchSeq;
          resolvedData = resolved.data;
          if (expState === "kept" || expState === "landed") {
            assertKeepNotStale(events, expId, expectedDispatchSeq);
          }
        }
      }

      const candidate = {
        ...resolvedData,
        goal: slug,
        seq: 1,
        at:
          typeof resolvedData.at === "string" && resolvedData.at.trim()
            ? resolvedData.at
            : new Date().toISOString(),
      };
      const check = validateGoalProgressBlock(input.schema, 1, candidate);
      if (!check.ok) {
        throw new GoalInputError(`Invalid ${input.schema} block: ${check.message}`, 400);
      }
      await validateGoalFreeze({
        slug,
        goalState: goal.state,
        block: check.block,
        resolveJudgeModels: runtime.resolveJudgeModels,
      });

      if (input.schema === "goal.state") {
        const nextState = resolvedData.state as GoalStateValue;
        if (nextState === "running" || nextState === "completed") {
          const events = await runtime.listProgress(slug);
          const folded = foldGoal(events);
          if (folded.criteria) {
            if (nextState === "running" && !hasRedBaselineVerdict(events)) {
              throw new GoalInputError(
                `Cannot transition goal "${slug}" to "running" while criteria are frozen without a red baseline verdict covering the current frozen requirements (achieved: false on base).`,
                409,
              );
            }
            if (nextState === "completed" && !hasAchievedKeptOrLandedVerdict(events)) {
              throw new GoalInputError(
                `Cannot report goal "${slug}" as "completed" while criteria are frozen without a matching-head goal.verdict@1 covering all current frozen contract and criteria with achieved: true for the latest kept or landed experiment.`,
                409,
              );
            }
          }
        }
        if (nextState === "completed" || nextState === "failed" || nextState === "canceled") {
          if (!runtime.haltGoal) {
            throw new GoalInputError(
              `Goal runtime does not support haltGoal cleanup for terminal state "${nextState}".`,
              500,
            );
          }
          const reason =
            typeof resolvedData.reason === "string" && resolvedData.reason.trim()
              ? resolvedData.reason.trim()
              : (input.summary ?? `Goal transitioned to ${nextState}`);
          await runtime.haltGoal(slug, nextState, reason, triggering);
          const afterHalt = await runtime.listProgress(slug);
          const foldedAfterHalt = afterHalt.length > 0 ? foldGoal(afterHalt) : null;
          if (!foldedAfterHalt || foldedAfterHalt.state !== nextState) {
            throw new GoalInputError(
              `Goal "${slug}" halted in storage, but terminal state "${nextState}" was not persisted on /events (folded state: "${foldedAfterHalt?.state ?? "none"}").`,
              500,
            );
          }
          return {
            ok: true,
            slug,
            seq: foldedAfterHalt.seq,
            schema: "goal.state" as const,
            halted: true,
            state: foldedAfterHalt.state,
          };
        }
        if (nextState === goal.state) {
          const channels = resolveGoalStreams(
            turn.owner.handle,
            slug,
            goal.clientOptions?.channels,
            host.resolveStreams,
          );
          await runtime.reconcileGoalCheckinSchedule?.(
            turn,
            slug,
            turn.row.profile,
            channels.journal,
          );
          return {
            ok: true,
            slug,
            seq: goal.seq,
            schema: "goal.state" as const,
            state: goal.state,
          };
        }
      }

      const performSingleFreeze = async (kind: "contract" | "criteria") => {
        const schemaName = kind === "contract" ? "goal.contract" : "goal.criteria";
        const label = kind === "contract" ? "metric contract" : "criteria";
        const holder = crypto.randomUUID();
        if (runtime.claimContractFreeze) {
          const claimed = await runtime.claimContractFreeze(slug, holder, kind);
          if (!claimed) {
            throw new GoalInputError(
              `Goal "${slug}" already has a ${kind} freeze in progress or committed; retry if an earlier writer failed.`,
              409,
            );
          }
        }
        try {
          const existingEvents = await runtime.listProgress(slug);
          const foldedExisting = foldGoal(existingEvents);
          if (kind === "contract" ? foldedExisting.contract : foldedExisting.criteria) {
            throw new GoalInputError(
              `Goal "${slug}" already has frozen ${label}; cannot overwrite.`,
              409,
            );
          }
          const otherKind = kind === "contract" ? "criteria" : "contract";
          const timeoutSec = parseContractGuards(
            resolvedData.guards as readonly string[] | undefined,
          ).timeoutSec;
          const frozenTimeoutSec = parseContractGuards(
            foldedExisting[otherKind]?.guards,
          ).timeoutSec;
          if (
            timeoutSec !== undefined &&
            frozenTimeoutSec !== undefined &&
            timeoutSec !== frozenTimeoutSec
          ) {
            throw new GoalInputError(
              `Guard "timeout:${timeoutSec}" in this ${kind} conflicts with "timeout:${frozenTimeoutSec}" already frozen in the goal's ${otherKind}; use "timeout:${frozenTimeoutSec}" or leave it out.`,
              400,
            );
          }
          if (
            runtime.isContractFreezeHeld &&
            !(await runtime.isContractFreezeHeld(slug, holder, kind))
          ) {
            throw new GoalInputError(
              `Goal "${slug}" ${kind} freeze lease was taken over by another worker.`,
              409,
            );
          }
          const appended = await runtime.appendProgress(turn, slug, {
            schema: schemaName,
            version: 1,
            data: resolvedData,
            summary: input.summary,
            id: `goal:${slug}:${kind}`,
          });
          const afterEvents = await runtime.listProgress(slug);
          const latestState = afterEvents.length > 0 ? foldGoal(afterEvents).state : goal.state;
          return { appended, latestState };
        } finally {
          if (runtime.releaseContractFreeze) {
            await runtime.releaseContractFreeze(slug, holder, kind);
          }
        }
      };

      const performAppend = async (dispatchFence?: {
        expectedIncumbentSeq?: number | null;
        dispatchLeaseHolder?: string;
      }) => {
        const progressInput: GoalProgressAppendInput = {
          schema: input.schema as Exclude<GoalProgressSchemaName, "goal.request">,
          version: 1,
          data: resolvedData,
          summary: input.summary,
        };
        if (expectedDispatchSeq !== undefined) {
          progressInput.expectedDispatchSeq = expectedDispatchSeq;
        }
        if (dispatchFence?.expectedIncumbentSeq !== undefined) {
          progressInput.expectedIncumbentSeq = dispatchFence.expectedIncumbentSeq;
        }
        if (dispatchFence?.dispatchLeaseHolder) {
          progressInput.dispatchLeaseHolder = dispatchFence.dispatchLeaseHolder;
        }
        const appended = await runtime.appendProgress(turn, slug, progressInput);
        const afterEvents = await runtime.listProgress(slug);
        const latestState = afterEvents.length > 0 ? foldGoal(afterEvents).state : goal.state;
        return { appended, latestState };
      };

      const enforceCapHalt = async (events: Awaited<ReturnType<typeof runtime.listProgress>>) => {
        if (runtime.enforceMaxExperimentsCap)
          return runtime.enforceMaxExperimentsCap(slug, events, triggering);
        if (isMaxExperimentsExhausted(events, goal.request.maxExperiments) && runtime.haltGoal) {
          await runtime.haltGoal(slug, "failed", "max_experiments_reached", triggering);
          return { halted: true, state: "failed" as GoalStateValue };
        }
        return null;
      };

      const performSerializedDispatch = async () => {
        const expId = typeof resolvedData.exp === "string" ? resolvedData.exp : undefined;
        const baseSha = resolvedData.base as string;
        const headSha = typeof resolvedData.head === "string" ? resolvedData.head : undefined;
        return withGoalLock(`dispatch:${slug}`, async () => {
          const holder = crypto.randomUUID();
          if (
            runtime.claimContractFreeze &&
            !(await runtime.claimContractFreeze(slug, holder, "dispatch"))
          ) {
            throw new GoalInputError(
              `Goal "${slug}" already has an experiment dispatch in progress; retry once settled.`,
              409,
            );
          }
          try {
            const events = await runtime.listProgress(slug);
            assertDispatchBaseIsIncumbent(events, baseSha);
            const dispatchCtx = { goalState: goal.state, baseSha, headSha };
            const cap = checkMaxExperimentsCap(
              events,
              goal.request.maxExperiments,
              expId,
              dispatchCtx,
            );
            if (cap.capReached) {
              await enforceCapHalt(events);
              throw new GoalInputError(
                `Goal "${slug}" reached its maxExperiments cap (${cap.dispatchedCount}/${cap.maxExperiments}); cannot dispatch "${expId ?? "experiment"}".`,
                409,
              );
            }
            assertWithinMaxInflight(events, goal.options?.maxInflight, expId, dispatchCtx);
            const incumbent = latestIncumbentHead(events);
            if (
              runtime.isContractFreezeHeld &&
              !(await runtime.isContractFreezeHeld(slug, holder, "dispatch"))
            ) {
              throw new GoalInputError(
                `Goal "${slug}" dispatch lease was taken over by another worker.`,
                409,
              );
            }
            const fence: {
              expectedIncumbentSeq?: number | null;
              dispatchLeaseHolder?: string;
            } = {
              expectedIncumbentSeq: incumbent ? incumbent.seq : null,
            };
            if (runtime.claimContractFreeze) {
              fence.dispatchLeaseHolder = holder;
            }
            return await performAppend(fence);
          } finally {
            await runtime.releaseContractFreeze?.(slug, holder, "dispatch");
          }
        });
      };

      const isDispatchedExperiment =
        input.schema === "goal.experiment" && resolvedData.state === "dispatched";
      const isSettledExperimentVerdict =
        input.schema === "goal.experiment" &&
        (resolvedData.state === "rejected" ||
          resolvedData.state === "kept" ||
          resolvedData.state === "landed");
      const freezeKind =
        input.schema === "goal.contract"
          ? "contract"
          : input.schema === "goal.criteria"
            ? "criteria"
            : null;

      let { appended, latestState } =
        freezeKind !== null
          ? runtime.claimContractFreeze
            ? await performSingleFreeze(freezeKind)
            : await withGoalLock(`${freezeKind}:${slug}`, () => performSingleFreeze(freezeKind))
          : isDispatchedExperiment
            ? await performSerializedDispatch()
            : await performAppend();

      if (input.schema === "goal.state") {
        const channels = resolveGoalStreams(
          turn.owner.handle,
          slug,
          goal.clientOptions?.channels,
          host.resolveStreams,
        );
        await runtime.reconcileGoalCheckinSchedule?.(
          turn,
          slug,
          turn.row.profile,
          channels.journal,
        );
      }

      let haltedByCap = false;
      if (isSettledExperimentVerdict && goal.request.maxExperiments !== undefined) {
        const capHalt = await enforceCapHalt(await runtime.listProgress(slug));
        if (capHalt?.halted) {
          haltedByCap = true;
          latestState = capHalt.state;
        }
      }

      let noteMessageId: string | undefined;
      const shouldPostNote =
        Boolean(input.note) &&
        (input.schema === "goal.contract" ||
          input.schema === "goal.criteria" ||
          input.schema === "goal.decision" ||
          (input.schema === "goal.experiment" && resolvedData.state === "kept"));

      if (shouldPostNote && input.note) {
        const channels = resolveGoalStreams(
          turn.owner.handle,
          slug,
          goal.clientOptions?.channels,
          host.resolveStreams,
        );
        const orchBoard = host.transportFor?.(turn, channels.human) ?? NOOP_GOAL_TRANSPORT;
        const labels: Record<string, string> = {
          "goal.slug": slug,
          "goal.state": latestState,
        };
        if (goal.kickoffThread) {
          labels[ORIGIN_THREAD_LABEL] = goal.kickoffThread;
        }
        const posted = await orchBoard.post(channels.human, {
          text: input.note,
          labels,
        });
        noteMessageId = postedMessageId(posted);
      }

      const outcome: {
        ok: true;
        slug: string;
        seq: number;
        messageId: string;
        schema: string;
        noteMessageId?: string;
        halted?: boolean;
        state: string;
      } = {
        ok: true,
        slug,
        seq: appended.seq,
        messageId: appended.messageId,
        schema: appended.schema,
        state: latestState,
      };
      if (noteMessageId) {
        outcome.noteMessageId = noteMessageId;
      }
      if (haltedByCap) {
        outcome.halted = true;
      }
      return outcome;
    } catch (error) {
      return failure(error);
    }
  },
});

/** Dynamic goal_report tool registration for the goals extension. */
export default defineDynamic((ctx) =>
  resolveBundledGoalTool(
    ctx,
    { get: (id) => resolveGoalsHost().findAgent(id) },
    "goal_report",
    goalReportTool,
  ),
);
