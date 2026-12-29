import { HookNotFoundError } from "@workflow/errors";
import { deliverToHostedHook, resumeRoutedHook } from "#execution/hosts.js";
import {
  deliverWorldActorInboxToken,
  WORLD_ACTOR_INBOX_PREFIX,
} from "#hosts/world/world-workflow-tools.js";
import { isRunTargetGone } from "#shared/run-errors.js";

export async function resumeHookStep(
  token: string,
  payload: unknown,
  options?: { readonly ifPresent?: boolean },
): Promise<void> {
  "use step";

  try {
    if (token.startsWith(WORLD_ACTOR_INBOX_PREFIX)) {
      if (await deliverToHostedHook(token, payload)) return;
      const outcome = await deliverWorldActorInboxToken(token, payload);
      if (outcome === "delivered") return;
      if (outcome === "gone") throw new HookNotFoundError(token);
    }
    await resumeRoutedHook(token, payload);
  } catch (error) {
    if (options?.ifPresent === true && isRunTargetGone(error)) return;
    throw error;
  }
}
