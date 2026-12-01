import { and, eq, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import type { AccessScope } from "@shared/identity/access-scope";
import { db, workspaceMemberships, workspaces } from "@db";

export function inWorkspace(
  table: { readonly workspaceId: AnyPgColumn },
  scope: AccessScope,
  ...conditions: readonly (SQL | undefined)[]
) {
  return and(eq(table.workspaceId, scope.workspaceId), ...conditions);
}

export async function ensureScope(scope: AccessScope) {
  const createdAt = new Date();
  await db.transaction(async (transaction) => {
    await transaction
      .insert(workspaces)
      .values({ createdAt, id: scope.workspaceId })
      .onConflictDoNothing({ target: workspaces.id });
    await transaction
      .insert(workspaceMemberships)
      .values({
        createdAt,
        role: "owner",
        userId: scope.userId,
        workspaceId: scope.workspaceId,
      })
      .onConflictDoNothing({
        target: [workspaceMemberships.workspaceId, workspaceMemberships.userId],
      });
  });
}
