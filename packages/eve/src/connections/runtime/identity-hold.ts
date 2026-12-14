import { type AlsContext, contextStorage } from "#context/container.js";
import { isInModelCallScope, withModelCall } from "#context/model-call-scope.js";
import { isTurnSteered } from "#context/turn-authority.js";
import { ConnectionAuthorizationFailedError } from "#connections/errors.js";

export { withModelCall };

export function turnSteered(ctx: AlsContext | undefined = contextStorage.getStore()): boolean {
  return isTurnSteered(ctx);
}

export function steeredModelCall(ctx?: AlsContext): boolean {
  return isInModelCallScope() && turnSteered(ctx);
}

export function turnSteeredMessage(subject: string): string {
  return (
    `Another person's message joined this turn after its caller last spoke, so ${subject} ` +
    `can't use the caller's identity. Ask the caller to confirm in this conversation, then try again.`
  );
}

export function holdCallerIdentity(
  connectionName: string,
  ctx?: AlsContext,
  subject = `connection "${connectionName}"`,
): void {
  if (!steeredModelCall(ctx)) return;
  throw new ConnectionAuthorizationFailedError(connectionName, {
    message: turnSteeredMessage(subject),
    reason: "turn_steered",
    retryable: false,
  });
}
