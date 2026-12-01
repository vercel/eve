import { eq } from "drizzle-orm";
import { db, schema } from "@nuxthub/db";
import type { UserProfile, UserProfilePatch, UserProfileWithUser } from "#eve/types/profile";
import {
  deletePhoneLinkForAppUser,
  getPhoneLinkForAppUser,
  upsertPhoneLinkForAppUser,
} from "~~/server/utils/phone-links";
import { firstRow } from "~~/server/utils/rows";

function rowToProfile(row: typeof schema.userProfiles.$inferSelect): UserProfile {
  return {
    userId: row.userId,
    timezone: row.timezone,
    locale: row.locale,
    bio: row.bio,
    updatedAt: row.updatedAt.getTime(),
  };
}

export async function getProfileForUser(userId: string): Promise<UserProfile | undefined> {
  const row = await firstRow(
    db.select().from(schema.userProfiles).where(eq(schema.userProfiles.userId, userId)).limit(1),
  );

  return row ? rowToProfile(row) : undefined;
}

export async function getOrCreateProfileForUser(userId: string): Promise<UserProfile> {
  const existing = await getProfileForUser(userId);
  if (existing) {
    return existing;
  }

  const [row] = await db.insert(schema.userProfiles).values({ userId }).returning();
  if (!row) {
    throw createError({
      statusCode: 500,
      statusMessage: "Failed to create profile",
    });
  }

  return rowToProfile(row);
}

export async function getProfileWithUser(userId: string): Promise<UserProfileWithUser | undefined> {
  const row = await firstRow(
    db
      .select({ profile: schema.userProfiles, user: schema.user })
      .from(schema.user)
      .leftJoin(schema.userProfiles, eq(schema.userProfiles.userId, schema.user.id))
      .where(eq(schema.user.id, userId))
      .limit(1),
  );

  if (!row?.user) {
    return undefined;
  }

  const profile = row.profile ? rowToProfile(row.profile) : await getOrCreateProfileForUser(userId);
  const phoneLink = await getPhoneLinkForAppUser(userId);

  return {
    ...profile,
    name: row.user.name,
    email: row.user.email,
    phoneNumber: phoneLink?.phoneNumber,
  };
}

export async function updateProfileForUser(userId: string, patch: UserProfilePatch) {
  await getOrCreateProfileForUser(userId);

  if (patch.name !== undefined) {
    await db.update(schema.user).set({ name: patch.name.trim() }).where(eq(schema.user.id, userId));
  }

  await db
    .update(schema.userProfiles)
    .set({ timezone: patch.timezone, locale: patch.locale, bio: patch.bio })
    .where(eq(schema.userProfiles.userId, userId));

  if (patch.phoneNumber !== undefined) {
    const phone = patch.phoneNumber?.trim() ?? "";
    if (phone) {
      await upsertPhoneLinkForAppUser(userId, phone);
    } else {
      await deletePhoneLinkForAppUser(userId);
    }
  }

  return getProfileWithUser(userId);
}
