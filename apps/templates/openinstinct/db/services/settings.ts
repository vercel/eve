import { eq } from "drizzle-orm";
import type { AccessScope } from "@shared/identity/access-scope";
import { db, settings } from "@db";
import { inWorkspace } from "./scope";

const gatewayModelKey = "gateway_model";
const defaultGatewayModel = "openai/gpt-6.1-sol-fast";

export async function getGatewayModel(scope: AccessScope) {
  const rows = await db
    .select({ value: settings.value })
    .from(settings)
    .where(inWorkspace(settings, scope, eq(settings.key, gatewayModelKey)))
    .limit(1);
  return rows[0]?.value ?? defaultGatewayModel;
}

export async function selectGatewayModel(scope: AccessScope, modelId: string) {
  await db
    .insert(settings)
    .values({
      key: gatewayModelKey,
      value: modelId,
      workspaceId: scope.workspaceId,
    })
    .onConflictDoUpdate({
      target: [settings.workspaceId, settings.key],
      set: { value: modelId },
    });
}
