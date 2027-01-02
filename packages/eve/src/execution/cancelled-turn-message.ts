import { stageAttachmentsToSandbox } from "#execution/attachments/staging.js";
import { delegatedUserMetadata } from "#execution/step/intake.js";
import type { ContextAccessor } from "#context/key.js";
import {
  createFrameworkUserMessage,
  createUserMessage,
  frameworkMessageKindForStepInput,
  normalizeMessage,
  userContentOf,
} from "#harness/messages.js";
import { changeHistory } from "#harness/session-machine/history.js";
import type { HarnessSession, HarnessStepInput } from "#harness/types.js";

export async function preserveCancelledTurnMessage(
  session: HarnessSession,
  input: HarnessStepInput | undefined,
  ctx: ContextAccessor,
): Promise<HarnessSession> {
  const message = normalizeMessage(input?.message);
  if (message === undefined) return session;
  const content = await stageAttachmentsToSandbox(userContentOf(message), ctx);
  const frameworkMessageKind = frameworkMessageKindForStepInput(input);
  return changeHistory(session, {
    append: [
      frameworkMessageKind === undefined
        ? createUserMessage("user", content, delegatedUserMetadata(ctx, session, input?.urlGrants))
        : createFrameworkUserMessage(frameworkMessageKind, content),
    ],
  });
}
