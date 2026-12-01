import { relations, sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { browserImageSourceKinds } from "@shared/browser/artifact";
import { enumCheck, nowTimestamp, timestamptz } from "./columns";
import { membershipForeignKey } from "./workspaces";

const browserTraceStatuses = [
  "running",
  "success",
  "failure",
  "error",
  "cancelled",
] as const;
const browserImageStatuses = ["pending", "ready"] as const;

export const browserSessions = pgTable(
  "browser_sessions",
  {
    sessionId: text("session_id").primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    createdByUserId: text("created_by_user_id").notNull(),
    createdAt: nowTimestamp("created_at"),
    workerSessionId: text("worker_session_id"),
  },
  (table) => [
    membershipForeignKey("browser_sessions_membership_fkey", table),
    index("browser_sessions_workspace_idx").on(
      table.workspaceId,
      table.createdAt.desc().nullsFirst()
    ),
    index("browser_sessions_worker_idx").on(
      table.workspaceId,
      table.workerSessionId
    ),
  ]
);

export const browserTraces = pgTable(
  "browser_traces",
  {
    sessionId: text("session_id").primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    createdByUserId: text("created_by_user_id").notNull(),
    task: text("task").notNull(),
    status: text("status", { enum: browserTraceStatuses }).notNull(),
    resultMessage: text("result_message"),
    startedAt: timestamptz("started_at").notNull(),
    completedAt: timestamptz("completed_at"),
    durationMs: integer("duration_ms"),
  },
  (table) => [
    membershipForeignKey("browser_traces_membership_fkey", table),
    enumCheck(
      "browser_traces_status_check",
      table.status,
      browserTraceStatuses
    ),
    check(
      "browser_traces_duration_ms_check",
      sql`${table.durationMs} IS NULL OR ${table.durationMs} >= 0`
    ),
    index("browser_traces_workspace_started_idx").on(
      table.workspaceId,
      table.startedAt.desc().nullsFirst()
    ),
  ]
);

export const browserTraceEvents = pgTable(
  "browser_trace_events",
  {
    id: text("id").primaryKey(),
    traceSessionId: text("trace_session_id").notNull(),
    at: timestamptz("at").notNull(),
    type: text("type").notNull(),
    label: text("label").notNull(),
    detail: text("detail").notNull(),
  },
  (table) => [
    foreignKey({
      name: "browser_trace_events_trace_fkey",
      columns: [table.traceSessionId],
      foreignColumns: [browserTraces.sessionId],
    }).onDelete("cascade"),
    index("browser_trace_events_trace_idx").on(table.traceSessionId, table.id),
  ]
);

export const browserTraceDomains = pgTable(
  "browser_trace_domains",
  {
    traceSessionId: text("trace_session_id").notNull(),
    domain: text("domain").notNull(),
    firstSeenAt: timestamptz("first_seen_at").notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.traceSessionId, table.domain],
      name: "browser_trace_domains_pkey",
    }),
    foreignKey({
      name: "browser_trace_domains_trace_fkey",
      columns: [table.traceSessionId],
      foreignColumns: [browserTraces.sessionId],
    }).onDelete("cascade"),
    index("browser_trace_domains_domain_idx").on(table.domain),
  ]
);

export const browserImageArtifacts = pgTable(
  "browser_image_artifacts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    createdByUserId: text("created_by_user_id").notNull(),
    rootSessionId: text("root_session_id").notNull(),
    workerSessionId: text("worker_session_id").notNull(),
    browserSessionId: text("browser_session_id").notNull(),
    status: text("status", { enum: browserImageStatuses }).notNull(),
    label: text("label").notNull(),
    filename: text("filename"),
    mediaType: text("media_type"),
    byteSize: integer("byte_size"),
    contentHash: text("content_hash"),
    storagePathname: text("storage_pathname").notNull(),
    sourceKind: text("source_kind", {
      enum: browserImageSourceKinds,
    }).notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    createdAt: nowTimestamp("created_at"),
  },
  (table) => [
    membershipForeignKey("browser_image_artifacts_membership_fkey", table),
    enumCheck(
      "browser_image_artifacts_status_check",
      table.status,
      browserImageStatuses
    ),
    enumCheck(
      "browser_image_artifacts_source_kind_check",
      table.sourceKind,
      browserImageSourceKinds
    ),
    check(
      "browser_image_artifacts_ready_fields_check",
      sql`${table.status} = 'pending' OR (${table.filename} IS NOT NULL AND ${table.mediaType} IS NOT NULL AND ${table.byteSize} > 0 AND ${table.contentHash} IS NOT NULL)`
    ),
    uniqueIndex("browser_image_artifacts_workspace_idempotency_uidx").on(
      table.workspaceId,
      table.idempotencyKey
    ),
    index("browser_image_artifacts_workspace_created_idx").on(
      table.workspaceId,
      table.createdAt.desc().nullsFirst()
    ),
  ]
);

export const browserTracesRelations = relations(browserTraces, ({ many }) => ({
  domains: many(browserTraceDomains),
  events: many(browserTraceEvents),
}));

export const browserTraceEventsRelations = relations(
  browserTraceEvents,
  ({ one }) => ({
    trace: one(browserTraces, {
      fields: [browserTraceEvents.traceSessionId],
      references: [browserTraces.sessionId],
    }),
  })
);

export const browserTraceDomainsRelations = relations(
  browserTraceDomains,
  ({ one }) => ({
    trace: one(browserTraces, {
      fields: [browserTraceDomains.traceSessionId],
      references: [browserTraces.sessionId],
    }),
  })
);
