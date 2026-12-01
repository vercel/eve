import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { shoppers } from "@/lib/db/schema";
import type { AccessScope } from "@/lib/auth/scope";

export type DatabaseTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export async function ensureShopper(scope: AccessScope) {
  await db.insert(shoppers).values({ id: scope.userId }).onConflictDoNothing();
}

// Serializes capacity checks and writes for one shopper, including new IDs.
export async function lockShopper(transaction: DatabaseTransaction, scope: AccessScope) {
  await transaction
    .select({ id: shoppers.id })
    .from(shoppers)
    .where(eq(shoppers.id, scope.userId))
    .for("update");
}
