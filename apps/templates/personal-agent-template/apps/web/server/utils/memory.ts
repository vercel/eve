import { and, asc, desc, eq } from "drizzle-orm";
import { db, schema } from "@nuxthub/db";
import {
  MEMORY_CATEGORIES,
  type MemoryByCategory,
  type MemoryCategory,
  type MemoryEntry,
  type MemorySource,
} from "#eve/types/memory";
import { normalizeMemoryContent, parseMemoryImport } from "~~/server/utils/memory-import";
import { firstRow } from "~~/server/utils/rows";

function emptyByCategory(): MemoryByCategory {
  return {
    work_context: [],
    personal_context: [],
    active_focus: [],
    instructions_preferences: [],
    project_history: [],
  };
}

type MemoryRow = typeof schema.userMemory.$inferSelect;

function rowToEntry(row: MemoryRow): MemoryEntry {
  return {
    id: row.id,
    category: row.category as MemoryCategory,
    content: row.content,
    source: row.source as MemorySource,
    createdAt: row.createdAt.getTime(),
    updatedAt: row.updatedAt.getTime(),
  };
}

/** Keeps only the most recently updated entry of each category. */
function latestByCategory(rows: MemoryRow[]): MemoryByCategory {
  const result = emptyByCategory();

  for (const row of rows) {
    const category = row.category as MemoryCategory;
    if (!MEMORY_CATEGORIES.includes(category)) {
      continue;
    }

    const entry = rowToEntry(row);
    const current = result[category][0];
    if (!current || entry.updatedAt >= current.updatedAt) {
      result[category] = [entry];
    }
  }

  return result;
}

export async function listMemoryForUser(userId: string): Promise<MemoryByCategory> {
  const rows = await db
    .select()
    .from(schema.userMemory)
    .where(eq(schema.userMemory.userId, userId))
    .orderBy(asc(schema.userMemory.createdAt));

  return latestByCategory(rows);
}

async function getLatestMemoryForCategory(userId: string, category: MemoryCategory) {
  const row = await firstRow(
    db
      .select()
      .from(schema.userMemory)
      .where(and(eq(schema.userMemory.userId, userId), eq(schema.userMemory.category, category)))
      .orderBy(desc(schema.userMemory.updatedAt))
      .limit(1),
  );

  return row ? rowToEntry(row) : undefined;
}

export async function setMemoryForCategory(
  userId: string,
  input: { category: MemoryCategory; content: string; source: MemorySource },
) {
  const content = input.content.trim();
  if (!content) {
    throw createError({
      statusCode: 400,
      statusMessage: "Memory content cannot be empty",
    });
  }

  const latest = await getLatestMemoryForCategory(userId, input.category);
  if (latest && normalizeMemoryContent(latest.content) === normalizeMemoryContent(content)) {
    return { entry: latest, saved: false as const, reason: "unchanged" as const };
  }

  await db
    .delete(schema.userMemory)
    .where(
      and(eq(schema.userMemory.userId, userId), eq(schema.userMemory.category, input.category)),
    );

  const [row] = await db
    .insert(schema.userMemory)
    .values({
      id: crypto.randomUUID(),
      userId,
      category: input.category,
      content,
      source: input.source,
    })
    .returning();

  return {
    entry: row ? rowToEntry(row) : undefined,
    saved: true as const,
  };
}

export async function importMemoryForUser(userId: string, raw: string) {
  const sections = parseMemoryImport(raw);
  const created: MemoryEntry[] = [];
  const skipped: MemoryCategory[] = [];

  for (const category of MEMORY_CATEGORIES) {
    const content = sections[category]?.trim();
    if (!content) {
      continue;
    }

    const result = await setMemoryForCategory(userId, { category, content, source: "import" });

    if (result.saved && result.entry) {
      created.push(result.entry);
    } else if (!result.saved && result.reason === "unchanged") {
      skipped.push(category);
    }
  }

  return { created, skipped, memory: await listMemoryForUser(userId) };
}

export async function deleteMemoryEntry(userId: string, id: string) {
  const existing = await firstRow(
    db
      .select()
      .from(schema.userMemory)
      .where(and(eq(schema.userMemory.id, id), eq(schema.userMemory.userId, userId)))
      .limit(1),
  );

  if (!existing) {
    return false;
  }

  await db
    .delete(schema.userMemory)
    .where(
      and(eq(schema.userMemory.userId, userId), eq(schema.userMemory.category, existing.category)),
    );

  return true;
}

export async function updateMemoryEntry(userId: string, id: string, content: string) {
  const trimmed = content.trim();
  if (!trimmed) {
    throw createError({
      statusCode: 400,
      statusMessage: "Memory content cannot be empty",
    });
  }

  const [row] = await db
    .update(schema.userMemory)
    .set({ content: trimmed, source: "manual" })
    .where(and(eq(schema.userMemory.id, id), eq(schema.userMemory.userId, userId)))
    .returning();

  return row ? rowToEntry(row) : undefined;
}
