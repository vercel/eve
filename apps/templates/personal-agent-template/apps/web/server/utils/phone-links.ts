import { eq } from "drizzle-orm";
import { db, schema } from "@nuxthub/db";
import type { PhoneLinkRecord } from "#eve/types/phone-link";
import { firstRow } from "~~/server/utils/rows";

const E164_PATTERN = /^\+[1-9]\d{7,14}$/;

export function normalizePhoneNumber(value: string) {
  const trimmed = value.trim();
  if (!trimmed) {
    return "";
  }

  const normalized = trimmed.startsWith("+") ? trimmed : `+${trimmed.replace(/\D/g, "")}`;
  if (!E164_PATTERN.test(normalized)) {
    throw createError({
      statusCode: 400,
      statusMessage: "Phone number must be in E.164 format (e.g. +33612345678)",
    });
  }

  return normalized;
}

function rowToRecord(row: typeof schema.phoneLinks.$inferSelect): PhoneLinkRecord {
  return {
    appUserId: row.appUserId,
    phoneNumber: row.phoneNumber,
    linkedAt: row.linkedAt,
  };
}

async function findLink(where: ReturnType<typeof eq>) {
  const row = await firstRow(db.select().from(schema.phoneLinks).where(where).limit(1));
  return row ? rowToRecord(row) : undefined;
}

export function getPhoneLinkForAppUser(appUserId: string) {
  return findLink(eq(schema.phoneLinks.appUserId, appUserId));
}

export function getPhoneLinkByPhoneNumber(phoneNumber: string) {
  return findLink(eq(schema.phoneLinks.phoneNumber, normalizePhoneNumber(phoneNumber)));
}

export async function upsertPhoneLinkForAppUser(appUserId: string, phoneNumber: string) {
  await db.delete(schema.phoneLinks).where(eq(schema.phoneLinks.appUserId, appUserId));

  const [row] = await db
    .insert(schema.phoneLinks)
    .values({ appUserId, phoneNumber: normalizePhoneNumber(phoneNumber) })
    .returning();

  return rowToRecord(row!);
}

export async function deletePhoneLinkForAppUser(appUserId: string) {
  const deleted = await db
    .delete(schema.phoneLinks)
    .where(eq(schema.phoneLinks.appUserId, appUserId))
    .returning({ appUserId: schema.phoneLinks.appUserId });

  return deleted.length > 0;
}
