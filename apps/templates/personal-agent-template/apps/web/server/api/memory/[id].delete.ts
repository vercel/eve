import { memoryIdParamsSchema } from "~~/server/schemas/memory";
import { deleteMemoryEntry } from "~~/server/utils/memory";
import { notFound } from "~~/server/utils/errors";
import { requireSessionUserId } from "~~/server/utils/session";

export default defineEventHandler(async (event) => {
  const userId = await requireSessionUserId(event);
  const { id } = await getValidatedRouterParams(event, memoryIdParamsSchema.parse);

  if (!(await deleteMemoryEntry(userId, id))) notFound("Memory entry not found");

  return { ok: true };
});
