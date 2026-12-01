import { index, pgTable, text } from "drizzle-orm/pg-core";
import { nowTimestamp } from "./columns";
import { membershipForeignKey } from "./workspaces";

export const agentSessions = pgTable(
  "agent_sessions",
  {
    sessionId: text("session_id").primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    createdByUserId: text("created_by_user_id").notNull(),
    createdAt: nowTimestamp("created_at"),
  },
  (table) => [
    membershipForeignKey("agent_sessions_membership_fkey", table),
    index("agent_sessions_workspace_idx").on(
      table.workspaceId,
      table.createdAt.desc().nullsFirst()
    ),
  ]
);
