import { randomUUID } from "node:crypto";
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNull,
  lte,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import type { Interaction } from "eve/events";
import { z } from "zod";
import type { AccessScope } from "@shared/identity/access-scope";
import {
  computeNextRun,
  computeLatestRun,
  scheduleTimingSchema,
  type ScheduleTiming,
} from "@shared/schedules/timing";
import {
  scheduledRunOutcomeSchema,
  type ScheduledRunOutcome,
} from "@shared/schedules/outcome";
import { db, scheduledAgentJobs, scheduledAgentRuns } from "@db";

// eve exports the Interaction type without a runtime guard; check the fields
// the answer route and report prompt read before trusting a stored request.
const storedInteractionSchema = z.looseObject({
  interactionId: z.string().min(1),
  request: z.looseObject({
    kind: z.string().min(1),
    options: z
      .array(z.looseObject({ id: z.string(), label: z.string() }))
      .optional(),
    prompt: z.string(),
  }),
});
const pendingInputRequestsSchema = z
  .array(
    z.custom<Interaction>(
      (value) => storedInteractionSchema.safeParse(value).success
    )
  )
  .min(1);

const exhaustedRunOutcome = {
  kind: "blocked",
  summary: "The scheduled task could not complete after three attempts.",
  userActionNeeded: "Try the task again or update the schedule.",
} satisfies ScheduledRunOutcome;

interface CreateScheduledAgentJob {
  readonly conversationChannel: "eve" | "linq";
  readonly conversationId: string;
  readonly missedRunPolicy: "catch_up" | "run_latest";
  readonly prompt: string;
  readonly replyAnchorMessageId?: string;
  readonly timing: ScheduleTiming;
}

interface UpdateScheduledAgentJob {
  readonly prompt?: string;
  readonly status?: "active" | "deleted" | "paused";
  readonly timing?: ScheduleTiming;
}

type Conversation = Pick<
  CreateScheduledAgentJob,
  "conversationChannel" | "conversationId"
>;

const finishedRunStatuses = ["completed", "dead_letter"] as const;
const reportableRunStatuses = [
  ...finishedRunStatuses,
  "waiting_for_input",
] as const;
const maxRunAttempts = 3;
const errorLimit = 2_000;
const retryDelayMs = 5 * 60_000;
const reportLeaseMs = 5 * 60_000;
const inputRunLeaseMs = 6 * 60 * 60_000;

const bumpReportSequence = () => sql`${scheduledAgentRuns.reportSequence} + 1`;

function parseJob<T extends typeof scheduledAgentJobs.$inferSelect>(job: T) {
  return { ...job, timing: scheduleTimingSchema.parse(job.timing) };
}

function parseRun<T extends typeof scheduledAgentRuns.$inferSelect>(run: T) {
  return {
    ...run,
    pendingInputRequests: run.pendingInputRequests
      ? pendingInputRequestsSchema.parse(run.pendingInputRequests)
      : null,
    outcome: run.outcome ? scheduledRunOutcomeSchema.parse(run.outcome) : null,
  };
}

function ownedJobs(scope: AccessScope, conversation: Conversation) {
  return and(
    eq(scheduledAgentJobs.workspaceId, scope.workspaceId),
    eq(scheduledAgentJobs.createdByUserId, scope.userId),
    eq(
      scheduledAgentJobs.conversationChannel,
      conversation.conversationChannel
    ),
    eq(scheduledAgentJobs.conversationId, conversation.conversationId),
    sql`${scheduledAgentJobs.status} <> 'deleted'`
  );
}

function leasedRun(
  runId: string,
  leaseToken: string,
  status: "running" | "waiting_for_input" = "running"
) {
  return and(
    eq(scheduledAgentRuns.id, runId),
    eq(scheduledAgentRuns.status, status),
    eq(scheduledAgentRuns.leaseToken, leaseToken)
  );
}

async function updateRun(
  where: SQL | undefined,
  set: PgUpdateSetSource<typeof scheduledAgentRuns>
) {
  const [run] = await db
    .update(scheduledAgentRuns)
    .set(set)
    .where(where)
    .returning();
  return run;
}

async function readRunWithJob(runId: string) {
  const row = await db.query.scheduledAgentRuns.findFirst({
    where: eq(scheduledAgentRuns.id, runId),
    with: { job: true },
  });
  if (!row) return undefined;
  const { job, ...run } = row;
  return { job: parseJob(job), run: parseRun(run) };
}

function resumableInput(run: typeof scheduledAgentRuns.$inferSelect) {
  if (!run.leaseToken || !run.pendingInputRequests || !run.workerSessionId) {
    return undefined;
  }
  return { leaseToken: run.leaseToken, runId: run.id };
}

export async function createScheduledAgentJob(
  scope: AccessScope,
  input: CreateScheduledAgentJob,
  now = new Date()
) {
  const nextRunAt = computeNextRun(input.timing, now);
  if (!nextRunAt) throw new Error("That schedule has no future occurrence.");
  const [job] = await db
    .insert(scheduledAgentJobs)
    .values({
      createdAt: now,
      createdByUserId: scope.userId,
      conversationChannel: input.conversationChannel,
      conversationId: input.conversationId,
      missedRunPolicy: input.missedRunPolicy,
      nextRunAt,
      prompt: input.prompt,
      replyAnchorMessageId: input.replyAnchorMessageId,
      status: "active",
      timing: input.timing,
      updatedAt: now,
      workspaceId: scope.workspaceId,
    })
    .returning();
  if (!job) throw new Error("The schedule could not be created.");
  return parseJob(job);
}

export async function listScheduledAgentJobs(
  scope: AccessScope,
  conversation: Conversation
) {
  const jobs = await db.query.scheduledAgentJobs.findMany({
    orderBy: asc(scheduledAgentJobs.nextRunAt),
    where: ownedJobs(scope, conversation),
    with: {
      runs: {
        limit: 1,
        orderBy: desc(scheduledAgentRuns.scheduledFor),
      },
    },
  });
  return jobs.map(({ runs, ...job }) => {
    const parsed = parseJob(job);
    parsed.lastError = runs[0]?.lastError ?? parsed.lastError;
    return Object.assign(parsed, {
      latestRun: runs[0] ? parseRun(runs[0]) : null,
    });
  });
}

export async function updateScheduledAgentJob(
  scope: AccessScope,
  conversation: Conversation,
  id: string,
  patch: UpdateScheduledAgentJob,
  now = new Date()
) {
  const current = await db.query.scheduledAgentJobs.findFirst({
    where: and(eq(scheduledAgentJobs.id, id), ownedJobs(scope, conversation)),
  });
  if (!current) return undefined;
  const timing = patch.timing ?? scheduleTimingSchema.parse(current.timing);
  const status = patch.status ?? current.status;
  const shouldRecompute =
    patch.timing !== undefined ||
    (patch.status === "active" && current.status !== "active");
  const nextRunAt =
    status !== "active"
      ? null
      : shouldRecompute
        ? computeNextRun(timing, now)
        : current.nextRunAt;
  if (status === "active" && !nextRunAt) {
    throw new Error("That schedule has no future occurrence.");
  }
  const [job] = await db
    .update(scheduledAgentJobs)
    .set({
      ...patch,
      nextRunAt,
      revision: sql`${scheduledAgentJobs.revision} + 1`,
      timing,
      updatedAt: now,
    })
    .where(eq(scheduledAgentJobs.id, current.id))
    .returning();
  return job ? parseJob(job) : undefined;
}

export async function materializeDueScheduledAgentRuns(options: {
  readonly limit: number;
  readonly now: Date;
}) {
  return db.transaction(async (transaction) => {
    const due = await transaction
      .select()
      .from(scheduledAgentJobs)
      .where(
        and(
          eq(scheduledAgentJobs.status, "active"),
          lte(scheduledAgentJobs.nextRunAt, options.now)
        )
      )
      .orderBy(asc(scheduledAgentJobs.nextRunAt))
      .limit(options.limit)
      .for("update", { skipLocked: true });
    const createdRunIds = await Promise.all(
      due.map(async (job) => {
        if (!job.nextRunAt) return undefined;
        const timing = scheduleTimingSchema.parse(job.timing);
        const scheduledFor =
          job.missedRunPolicy === "catch_up"
            ? job.nextRunAt
            : (computeLatestRun(timing, options.now) ?? job.nextRunAt);
        const next = computeNextRun(timing, scheduledFor);
        const [run] = await transaction
          .insert(scheduledAgentRuns)
          .values({
            createdAt: options.now,
            jobId: job.id,
            scheduledFor,
            updatedAt: options.now,
          })
          .onConflictDoNothing({
            target: [scheduledAgentRuns.jobId, scheduledAgentRuns.scheduledFor],
          })
          .returning({ id: scheduledAgentRuns.id });
        await transaction
          .update(scheduledAgentJobs)
          .set({
            lastRunAt: scheduledFor,
            nextRunAt: next,
            status: next ? "active" : "completed",
            updatedAt: options.now,
          })
          .where(eq(scheduledAgentJobs.id, job.id));
        return run?.id;
      })
    );
    return createdRunIds.filter((id) => id !== undefined);
  });
}

export async function claimReadyScheduledAgentRuns(options: {
  readonly leaseForMs: number;
  readonly limit: number;
  readonly now: Date;
}) {
  return db.transaction(async (transaction) => {
    const ready = await transaction
      .select({ job: scheduledAgentJobs, run: scheduledAgentRuns })
      .from(scheduledAgentRuns)
      .innerJoin(
        scheduledAgentJobs,
        eq(scheduledAgentRuns.jobId, scheduledAgentJobs.id)
      )
      .where(
        and(
          or(
            eq(scheduledAgentRuns.status, "queued"),
            and(
              eq(scheduledAgentRuns.status, "running"),
              isNull(scheduledAgentRuns.workerSessionId),
              lte(scheduledAgentRuns.leaseExpiresAt, options.now)
            )
          ),
          or(
            isNull(scheduledAgentRuns.retryAt),
            lte(scheduledAgentRuns.retryAt, options.now)
          )
        )
      )
      .orderBy(asc(scheduledAgentRuns.scheduledFor))
      .limit(options.limit)
      .for("update", { of: scheduledAgentRuns, skipLocked: true });
    const exhausted = ready.filter(({ run }) => run.attempts >= maxRunAttempts);
    if (exhausted.length > 0) {
      await transaction
        .update(scheduledAgentRuns)
        .set({
          lastError: "Scheduled worker dispatch did not complete.",
          leaseExpiresAt: null,
          leaseToken: null,
          outcome: exhaustedRunOutcome,
          reportSequence: bumpReportSequence(),
          reportStatus: "pending",
          retryAt: null,
          status: "dead_letter",
          updatedAt: options.now,
        })
        .where(
          inArray(
            scheduledAgentRuns.id,
            exhausted.map(({ run }) => run.id)
          )
        );
    }
    const claimable = ready.filter(({ run }) => run.attempts < maxRunAttempts);
    if (claimable.length === 0) return [];
    const leaseToken = randomUUID();
    const leaseExpiresAt = new Date(options.now.getTime() + options.leaseForMs);
    const claimed = {
      leaseExpiresAt,
      leaseToken,
      retryAt: null,
      startedAt: null,
      status: "running",
    } as const;
    await transaction
      .update(scheduledAgentRuns)
      .set({
        ...claimed,
        attempts: sql`${scheduledAgentRuns.attempts} + 1`,
        deferredCompletionTurnId: null,
        updatedAt: options.now,
      })
      .where(
        inArray(
          scheduledAgentRuns.id,
          claimable.map(({ run }) => run.id)
        )
      );
    return claimable.map(({ job, run }) => ({
      job: parseJob(job),
      run: parseRun({ ...run, ...claimed, attempts: run.attempts + 1 }),
    }));
  });
}

export async function setScheduledRunSession(
  runId: string,
  leaseToken: string,
  workerSessionId: string
) {
  const run = await updateRun(leasedRun(runId, leaseToken), {
    workerSessionId,
    updatedAt: new Date(),
  });
  if (run) return true;
  const current = await db.query.scheduledAgentRuns.findFirst({
    columns: { workerSessionId: true },
    where: eq(scheduledAgentRuns.id, runId),
  });
  return current?.workerSessionId === workerSessionId;
}

export async function markScheduledAgentRunStarted(
  runId: string,
  leaseToken: string,
  workerSessionId: string,
  leaseForMs: number,
  now = new Date()
) {
  const run = await updateRun(leasedRun(runId, leaseToken), {
    leaseExpiresAt: new Date(now.getTime() + leaseForMs),
    startedAt: sql`coalesce(${scheduledAgentRuns.startedAt}, ${now})`,
    updatedAt: now,
    workerSessionId,
  });
  return run !== undefined;
}

export async function waitForScheduledAgentRunInput(
  runId: string,
  leaseToken: string,
  pendingInputRequests: readonly Interaction[],
  now = new Date()
) {
  const run = await updateRun(leasedRun(runId, leaseToken), {
    pendingInputRequests:
      pendingInputRequestsSchema.parse(pendingInputRequests),
    leaseExpiresAt: null,
    reportSequence: bumpReportSequence(),
    reportStatus: "pending",
    status: "waiting_for_input",
    updatedAt: now,
  });
  return run ? parseRun(run) : undefined;
}

export async function getScheduledAgentRunInput(
  scope: AccessScope,
  conversation: Conversation,
  runId: string
) {
  const pending = await db.query.scheduledAgentRuns.findFirst({
    where: and(
      eq(scheduledAgentRuns.id, runId),
      eq(scheduledAgentRuns.status, "waiting_for_input"),
      eq(scheduledAgentRuns.reportStatus, "delivered")
    ),
    with: { job: true },
  });
  if (
    !pending ||
    pending.job.workspaceId !== scope.workspaceId ||
    pending.job.createdByUserId !== scope.userId ||
    pending.job.conversationChannel !== conversation.conversationChannel ||
    pending.job.conversationId !== conversation.conversationId
  ) {
    return undefined;
  }
  return resumableInput(pending);
}

export async function getScheduledAgentRunInputForReport(
  runId: string,
  reportLeaseToken: string
) {
  const pending = await db.query.scheduledAgentRuns.findFirst({
    where: and(
      eq(scheduledAgentRuns.id, runId),
      eq(scheduledAgentRuns.status, "waiting_for_input"),
      eq(scheduledAgentRuns.reportStatus, "queued"),
      eq(scheduledAgentRuns.reportLeaseToken, reportLeaseToken)
    ),
  });
  return pending && resumableInput(pending);
}

export async function claimScheduledAgentRunInput(
  runId: string,
  leaseToken: string,
  now = new Date()
) {
  const claimed = await updateRun(
    leasedRun(runId, leaseToken, "waiting_for_input"),
    {
      leaseExpiresAt: new Date(now.getTime() + inputRunLeaseMs),
      status: "running",
      updatedAt: now,
    }
  );
  if (!claimed?.pendingInputRequests || !claimed.workerSessionId) {
    return undefined;
  }
  return readRunWithJob(claimed.id);
}

export async function restoreScheduledAgentRunInput(
  runId: string,
  leaseToken: string,
  errorMessage: string,
  now = new Date()
) {
  await updateRun(leasedRun(runId, leaseToken), {
    deferredCompletionTurnId: null,
    lastError: errorMessage.slice(0, errorLimit),
    leaseExpiresAt: null,
    status: "waiting_for_input",
    updatedAt: now,
  });
}

export async function finishScheduledAgentRunInput(
  runId: string,
  leaseToken: string,
  now = new Date()
) {
  await updateRun(leasedRun(runId, leaseToken), {
    deferredCompletionTurnId: null,
    pendingInputRequests: null,
    lastError: null,
    reportLeaseExpiresAt: null,
    reportLeaseToken: null,
    reportStatus: "not_ready",
    updatedAt: now,
  });
}

export async function completeScheduledAgentRun(
  runId: string,
  leaseToken: string,
  outcome: ScheduledRunOutcome,
  completedAt = new Date()
) {
  const reportable = outcome.kind !== "nothing_to_report";
  const run = await updateRun(leasedRun(runId, leaseToken), {
    completedAt,
    deferredCompletionTurnId: null,
    pendingInputRequests: null,
    lastError: null,
    leaseExpiresAt: null,
    leaseToken: null,
    outcome,
    reportSequence: reportable
      ? bumpReportSequence()
      : scheduledAgentRuns.reportSequence,
    reportStatus: reportable ? "pending" : "not_needed",
    status: "completed",
    updatedAt: completedAt,
  });
  return run ? { run: parseRun(run) } : undefined;
}

export async function releaseScheduledAgentRun(
  runId: string,
  leaseToken: string,
  errorMessage: string,
  now = new Date()
) {
  const holder = and(
    eq(scheduledAgentRuns.id, runId),
    eq(scheduledAgentRuns.leaseToken, leaseToken)
  );
  const run = await db.query.scheduledAgentRuns.findFirst({ where: holder });
  if (!run) return undefined;
  const dead = run.attempts >= maxRunAttempts;
  const released = await updateRun(holder, {
    deferredCompletionTurnId: null,
    lastError: errorMessage.slice(0, errorLimit),
    leaseExpiresAt: null,
    leaseToken: null,
    outcome: dead ? exhaustedRunOutcome : run.outcome,
    reportSequence: dead
      ? bumpReportSequence()
      : scheduledAgentRuns.reportSequence,
    reportStatus: dead ? "pending" : run.reportStatus,
    retryAt: dead ? null : new Date(now.getTime() + retryDelayMs),
    status: dead ? "dead_letter" : "queued",
    updatedAt: now,
  });
  return released?.status;
}

export async function claimScheduledReport(runId: string, now = new Date()) {
  const claimed = await updateRun(
    and(
      eq(scheduledAgentRuns.id, runId),
      inArray(scheduledAgentRuns.status, reportableRunStatuses),
      eq(scheduledAgentRuns.reportStatus, "pending")
    ),
    {
      reportLeaseExpiresAt: new Date(now.getTime() + reportLeaseMs),
      reportLeaseToken: randomUUID(),
      reportStatus: "queued",
      updatedAt: now,
    }
  );
  return claimed && readRunWithJob(claimed.id);
}

export async function listRecoverableScheduledReports(
  now = new Date(),
  limit = 25
) {
  return db.transaction(async (transaction) => {
    const reports = await transaction
      .select({
        conversationChannel: scheduledAgentJobs.conversationChannel,
        run: scheduledAgentRuns,
      })
      .from(scheduledAgentRuns)
      .innerJoin(
        scheduledAgentJobs,
        eq(scheduledAgentRuns.jobId, scheduledAgentJobs.id)
      )
      .where(
        and(
          inArray(scheduledAgentRuns.status, reportableRunStatuses),
          or(
            eq(scheduledAgentRuns.reportStatus, "pending"),
            and(
              eq(scheduledAgentRuns.reportStatus, "queued"),
              lte(scheduledAgentRuns.reportLeaseExpiresAt, now)
            )
          )
        )
      )
      .orderBy(asc(scheduledAgentRuns.updatedAt))
      .limit(limit)
      .for("update", { of: scheduledAgentRuns, skipLocked: true });
    const stale = reports
      .map(({ run }) => run)
      .filter((run) => run.reportStatus === "queued");
    if (stale.length > 0) {
      await transaction
        .update(scheduledAgentRuns)
        .set({
          reportLeaseExpiresAt: null,
          reportLeaseToken: null,
          reportStatus: "pending",
          updatedAt: now,
        })
        .where(
          and(
            inArray(
              scheduledAgentRuns.id,
              stale.map((run) => run.id)
            ),
            eq(scheduledAgentRuns.reportStatus, "queued"),
            lte(scheduledAgentRuns.reportLeaseExpiresAt, now)
          )
        );
    }
    return reports.map(({ conversationChannel, run }) => ({
      conversationChannel,
      runId: run.id,
    }));
  });
}

export async function releaseScheduledReport(
  runId: string,
  leaseToken: string,
  errorMessage: string
) {
  const run = await updateRun(
    and(
      eq(scheduledAgentRuns.id, runId),
      eq(scheduledAgentRuns.reportLeaseToken, leaseToken)
    ),
    {
      lastError: errorMessage.slice(0, errorLimit),
      reportLeaseExpiresAt: null,
      reportLeaseToken: null,
      reportStatus: "pending",
      updatedAt: new Date(),
    }
  );
  return run !== undefined;
}

export async function finalizeScheduledReport(
  runId: string,
  leaseToken: string,
  reportStatus: "delivered" | "suppressed"
) {
  const run = await updateRun(
    and(
      eq(scheduledAgentRuns.id, runId),
      eq(scheduledAgentRuns.reportLeaseToken, leaseToken),
      eq(scheduledAgentRuns.reportStatus, "queued"),
      inArray(
        scheduledAgentRuns.status,
        reportStatus === "suppressed"
          ? finishedRunStatuses
          : reportableRunStatuses
      )
    ),
    {
      reportLeaseExpiresAt: null,
      reportLeaseToken: null,
      reportStatus,
      updatedAt: new Date(),
    }
  );
  return run !== undefined;
}
