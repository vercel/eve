import { relations, sql } from "drizzle-orm";
import type { Interaction } from "eve/events";
import {
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { enumCheck, nowTimestamp, timestamptz } from "./columns";
import { membershipForeignKey } from "./workspaces";

const conversationChannels = ["eve", "linq"] as const;
const missedRunPolicies = ["skip", "run_latest", "catch_up"] as const;
const jobStatuses = ["active", "paused", "completed", "deleted"] as const;
const runStatuses = [
  "queued",
  "running",
  "waiting_for_input",
  "completed",
  "dead_letter",
] as const;
const reportStatuses = [
  "not_ready",
  "not_needed",
  "pending",
  "queued",
  "delivered",
  "suppressed",
] as const;

export const scheduledAgentJobs = pgTable(
  "scheduled_agent_jobs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    createdByUserId: text("created_by_user_id").notNull(),
    prompt: text("prompt").notNull(),
    conversationChannel: text("conversation_channel", {
      enum: conversationChannels,
    }).notNull(),
    conversationId: text("conversation_id").notNull(),
    replyAnchorMessageId: text("reply_anchor_message_id"),
    timing: jsonb("timing").notNull(),
    missedRunPolicy: text("missed_run_policy", { enum: missedRunPolicies })
      .notNull()
      .default("run_latest"),
    status: text("status", { enum: jobStatuses }).notNull().default("active"),
    nextRunAt: timestamptz("next_run_at"),
    lastRunAt: timestamptz("last_run_at"),
    lastError: text("last_error"),
    revision: integer("revision").notNull().default(0),
    createdAt: nowTimestamp("created_at"),
    updatedAt: nowTimestamp("updated_at"),
  },
  (table) => [
    membershipForeignKey("scheduled_agent_jobs_membership_fkey", table),
    enumCheck(
      "scheduled_agent_jobs_conversation_channel_check",
      table.conversationChannel,
      conversationChannels
    ),
    check(
      "scheduled_agent_jobs_conversation_id_check",
      sql`${table.conversationId} <> ''`
    ),
    enumCheck(
      "scheduled_agent_jobs_missed_run_policy_check",
      table.missedRunPolicy,
      missedRunPolicies
    ),
    enumCheck("scheduled_agent_jobs_status_check", table.status, jobStatuses),
    index("scheduled_agent_jobs_due_idx").on(
      table.status,
      table.nextRunAt.asc().nullsLast()
    ),
    index("scheduled_agent_jobs_owner_idx").on(
      table.workspaceId,
      table.createdByUserId,
      table.conversationChannel,
      table.conversationId,
      table.nextRunAt.asc().nullsLast()
    ),
  ]
);

export const scheduledAgentRuns = pgTable(
  "scheduled_agent_runs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    jobId: uuid("job_id")
      .notNull()
      .references(() => scheduledAgentJobs.id, { onDelete: "cascade" }),
    scheduledFor: timestamptz("scheduled_for").notNull(),
    status: text("status", { enum: runStatuses }).notNull().default("queued"),
    workerSessionId: text("worker_session_id"),
    // Retained for installations still serving pre-1.0 sessions. New runs do not defer by turn.
    deferredCompletionTurnId: text("deferred_completion_turn_id"),
    pendingInputRequests: jsonb("pending_input_requests").$type<
      readonly Interaction[]
    >(),
    outcome: jsonb("outcome"),
    reportStatus: text("report_status", { enum: reportStatuses })
      .notNull()
      .default("not_ready"),
    reportSequence: integer("report_sequence").notNull().default(0),
    attempts: integer("attempts").notNull().default(0),
    retryAt: timestamptz("retry_at"),
    leaseToken: uuid("lease_token"),
    leaseExpiresAt: timestamptz("lease_expires_at"),
    reportLeaseToken: uuid("report_lease_token"),
    reportLeaseExpiresAt: timestamptz("report_lease_expires_at"),
    lastError: text("last_error"),
    startedAt: timestamptz("started_at"),
    completedAt: timestamptz("completed_at"),
    createdAt: nowTimestamp("created_at"),
    updatedAt: nowTimestamp("updated_at"),
  },
  (table) => [
    enumCheck("scheduled_agent_runs_status_check", table.status, runStatuses),
    enumCheck(
      "scheduled_agent_runs_report_status_check",
      table.reportStatus,
      reportStatuses
    ),
    uniqueIndex("scheduled_agent_runs_occurrence_idx").on(
      table.jobId,
      table.scheduledFor
    ),
    index("scheduled_agent_runs_ready_idx").on(
      table.status,
      table.retryAt.asc().nullsFirst()
    ),
    index("scheduled_agent_runs_report_idx").on(
      table.reportStatus,
      table.updatedAt.asc()
    ),
  ]
);

export const scheduledAgentJobsRelations = relations(
  scheduledAgentJobs,
  ({ many }) => ({ runs: many(scheduledAgentRuns) })
);

export const scheduledAgentRunsRelations = relations(
  scheduledAgentRuns,
  ({ one }) => ({
    job: one(scheduledAgentJobs, {
      fields: [scheduledAgentRuns.jobId],
      references: [scheduledAgentJobs.id],
    }),
  })
);
