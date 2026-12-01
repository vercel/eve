import { threadIdParamsSchema } from "~~/server/schemas/threads";
import { deleteThreadForUser } from "~~/server/utils/threads";
import { notFound } from "~~/server/utils/errors";
import { requireSessionUserId } from "~~/server/utils/session";

export default defineEventHandler(async (event) => {
  const { id } = await getValidatedRouterParams(event, threadIdParamsSchema.parse);
  const userId = await requireSessionUserId(event);

  if (!(await deleteThreadForUser(userId, id))) notFound("Thread not found");

  return { ok: true };
});
