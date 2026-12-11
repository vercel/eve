import type { SessionCommand } from "#channel/types.js";
import { resumeSessionInbox } from "#hosts/workflow/session-inbox/resume.js";

export async function settleContinuationConflictStep(input: {
  readonly command: Extract<SessionCommand, { readonly kind: "send" }>;
  readonly continuationToken: string;
}): Promise<void> {
  "use step";

  await resumeSessionInbox(input.continuationToken, input.command);
}
