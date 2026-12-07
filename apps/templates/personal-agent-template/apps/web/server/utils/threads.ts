import { and, desc, eq } from "drizzle-orm";
import { db, schema } from "@nuxthub/db";
import type { EveSessionCursor, ThreadRecord, ThreadState, ThreadSummary } from "#eve/types/thread";
import { truncateThreadTitle } from "#eve/types/thread";

const LIST_LIMIT = 50;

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

function serializeThreadState(state: ThreadState | undefined) {
  return state ? JSON.stringify(state) : null;
}

function mergeThreadState(incoming: ThreadState): ThreadState {
  const { inbox, sessionId, streamIndex } = incoming.session;
  const session: EveSessionCursor = { sessionId, streamIndex };
  if (inbox) session.inbox = inbox;

  return { session, events: incoming.events, history: incoming.history };
}

function rowToSummary(row: typeof schema.threads.$inferSelect): ThreadSummary {
  return {
    id: row.id,
    title: row.title,
    createdAt: row.createdAt.getTime(),
    updatedAt: row.updatedAt.getTime(),
  };
}

function rowToRecord(row: typeof schema.threads.$inferSelect): ThreadRecord {
  return {
    ...rowToSummary(row),
    state: parseThreadState(row.state),
  };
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
  const [row] = await db
    .select()
    .from(schema.threads)
    .where(and(eq(schema.threads.id, id), eq(schema.threads.userId, userId)))
    .limit(1);

  return row ? rowToRecord(row) : undefined;
}

export async function createThreadForUser(userId: string, input: { id?: string; title?: string }) {
  const id = input.id ?? crypto.randomUUID();
  const title = input.title?.trim() || "New chat";

  await db.insert(schema.threads).values({
    id,
    userId,
    title: truncateThreadTitle(title),
  });

  const created = await getThreadForUser(userId, id);
  if (!created) {
    throw createError({
      statusCode: 500,
      statusMessage: "Failed to create thread",
    });
  }

  return created;
}

export async function updateThreadForUser(
  userId: string,
  id: string,
  patch: {
    title?: string;
    state?: ThreadState;
  },
) {
  const existing = await getThreadForUser(userId, id);
  if (!existing) {
    return undefined;
  }

  const updates: { updatedAt: Date; title?: string; state?: string | null } = {
    updatedAt: new Date(),
  };
  if (patch.title !== undefined) {
    updates.title = truncateThreadTitle(patch.title);
  }
  if (patch.state !== undefined) {
    updates.state = serializeThreadState(mergeThreadState(patch.state));
  }
  await db
    .update(schema.threads)
    .set(updates)
    .where(and(eq(schema.threads.id, id), eq(schema.threads.userId, userId)));

  return getThreadForUser(userId, id);
}

export async function deleteThreadForUser(userId: string, id: string) {
  const existing = await getThreadForUser(userId, id);
  if (!existing) {
    return false;
  }

  await db
    .delete(schema.threads)
    .where(and(eq(schema.threads.id, id), eq(schema.threads.userId, userId)));

  return true;
}
