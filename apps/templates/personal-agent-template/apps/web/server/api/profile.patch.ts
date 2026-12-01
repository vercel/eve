import { patchProfileBodySchema } from "~~/server/schemas/profile";
import { updateProfileForUser } from "~~/server/utils/profile";
import { notFound } from "~~/server/utils/errors";
import { requireSessionUserId } from "~~/server/utils/session";

export default defineEventHandler(async (event) => {
  const userId = await requireSessionUserId(event);
  const body = await readValidatedBody(event, patchProfileBodySchema.parse);
  const profile = await updateProfileForUser(userId, body);

  if (!profile) notFound("User not found");

  return { profile };
});
