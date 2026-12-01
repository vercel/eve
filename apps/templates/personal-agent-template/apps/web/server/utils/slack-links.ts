import { and, eq } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { db, schema } from "@nuxthub/db";
import type { SlackLinkRecord, SlackLinkSummary } from "#eve/types/slack-link";
import { firstRow } from "~~/server/utils/rows";

export interface UpsertSlackLinkInput {
  appUserId: string;
  slackTeamId: string;
  slackUserId: string;
  slackUserName?: string;
  slackDisplayName?: string;
  slackEmail?: string;
}

function rowToRecord(row: typeof schema.slackLinks.$inferSelect): SlackLinkRecord {
  return {
    appUserId: row.appUserId,
    slackTeamId: row.slackTeamId,
    slackUserId: row.slackUserId,
    slackUserName: row.slackUserName ?? undefined,
    slackDisplayName: row.slackDisplayName ?? undefined,
    slackEmail: row.slackEmail ?? undefined,
    linkedAt: row.linkedAt,
  };
}

async function findLink(where: SQL | undefined) {
  const row = await firstRow(db.select().from(schema.slackLinks).where(where).limit(1));
  return row ? rowToRecord(row) : undefined;
}

export function getSlackLinkForMember(teamId: string, userId: string) {
  return findLink(
    and(eq(schema.slackLinks.slackTeamId, teamId), eq(schema.slackLinks.slackUserId, userId)),
  );
}

export function getSlackLinkForAppUser(appUserId: string) {
  return findLink(eq(schema.slackLinks.appUserId, appUserId));
}

export async function upsertSlackLink(input: UpsertSlackLinkInput) {
  await db.delete(schema.slackLinks).where(eq(schema.slackLinks.appUserId, input.appUserId));

  const [row] = await db.insert(schema.slackLinks).values(input).returning();

  return rowToRecord(row!);
}

export async function deleteSlackLinkForAppUser(appUserId: string) {
  const deleted = await db
    .delete(schema.slackLinks)
    .where(eq(schema.slackLinks.appUserId, appUserId))
    .returning({ appUserId: schema.slackLinks.appUserId });

  return deleted.length > 0;
}

export function toSlackLinkSummary(record?: SlackLinkRecord): SlackLinkSummary {
  if (!record) {
    return { linked: false };
  }

  return {
    linked: true,
    teamId: record.slackTeamId,
    userId: record.slackUserId,
    userName: record.slackUserName,
    displayName: record.slackDisplayName,
    email: record.slackEmail,
    linkedAt: record.linkedAt,
  };
}
