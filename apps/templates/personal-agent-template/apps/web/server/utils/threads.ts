import { and, desc, eq } from "drizzle-orm";
import { db, schema } from "@nuxthub/db";
import type { EveSessionCursor, ThreadRecord, ThreadState, ThreadSummary } from "#eve/types/thread";
import { truncateThreadTitle } from "#eve/types/thread";
import { firstRow } from "~~/server/utils/rows";

const LIST_LIMIT = 50;

type ThreadRow = typeof schema.threads.$inferSelect;

function parseThreadState(value: string | null): ThreadState | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as ThreadState;
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.events)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function mergeThreadState(incoming: ThreadState): ThreadState {
  const { inbox, sessionId, streamIndex } = incoming.session;
  const session: EveSessionCursor = { sessionId, streamIndex };
  if (inbox) session.inbox = inbox;

  return { session, events: incoming.events, history: incoming.history };
}

function rowToSummary(row: ThreadRow): ThreadSummary {
  return {
    id: row.id,
    title: row.title,
    createdAt: row.createdAt.getTime(),
    updatedAt: row.updatedAt.getTime(),
  };
}

function rowToRecord(row: ThreadRow): ThreadRecord {
  return { ...rowToSummary(row), state: parseThreadState(row.state) };
}

export async function listThreadsForUser(userId: string): Promise<ThreadSummary[]> {
  const rows = await db
    .select()
    .from(schema.threads)
    .where(eq(schema.threads.userId, userId))
    .orderBy(desc(schema.threads.updatedAt))
    .limit(LIST_LIMIT);

  return rows.map(rowToSummary);
}

export async function getThreadForUser(userId: string, id: string) {
  const row = await firstRow(
    db
      .select()
      .from(schema.threads)
      .where(and(eq(schema.threads.id, id), eq(schema.threads.userId, userId)))
      .limit(1),
  );

  return row ? rowToRecord(row) : undefined;
}

export async function createThreadForUser(userId: string, input: { id?: string; title?: string }) {
  const id = input.id ?? crypto.randomUUID();
  const title = truncateThreadTitle(input.title?.trim() || "New chat");

  const [row] = await db.insert(schema.threads).values({ id, userId, title }).returning();

  if (!row) {
    throw createError({
      statusCode: 500,
      statusMessage: "Failed to create thread",
    });
  }

  return rowToRecord(row);
}

export async function updateThreadForUser(
  userId: string,
  id: string,
  patch: { title?: string; state?: ThreadState },
) {
  const values: { title?: string; state?: string; updatedAt: Date } = { updatedAt: new Date() };
  if (patch.title !== undefined) values.title = truncateThreadTitle(patch.title);
  if (patch.state !== undefined) values.state = JSON.stringify(mergeThreadState(patch.state));

  const [row] = await db
    .update(schema.threads)
    .set(values)
    .where(and(eq(schema.threads.id, id), eq(schema.threads.userId, userId)))
    .returning();

  return row ? rowToRecord(row) : undefined;
}

export async function deleteThreadForUser(userId: string, id: string) {
  const deleted = await db
    .delete(schema.threads)
    .where(and(eq(schema.threads.id, id), eq(schema.threads.userId, userId)))
    .returning({ id: schema.threads.id });

  return deleted.length > 0;
}
