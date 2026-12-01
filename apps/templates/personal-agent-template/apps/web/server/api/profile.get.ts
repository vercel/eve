import { getProfileWithUser } from "~~/server/utils/profile";
import { notFound } from "~~/server/utils/errors";
import { requireSessionUserId } from "~~/server/utils/session";

export default defineEventHandler(async (event) => {
  const userId = await requireSessionUserId(event);
  const profile = await getProfileWithUser(userId);

  if (!profile) notFound("User not found");

  return { profile };
});
