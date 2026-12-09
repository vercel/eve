import { isConnectionAuthorizationFailedError } from "#connections/errors.js";
import { SIGN_IN_DECLINED } from "#harness/hitl/sign-ins.js";
import type { AuthorizationSignal } from "#harness/authorization.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import { displayProperName } from "#protocol/session-projection/display-name.js";
import {
  handleAuthorizationError,
  type ScopedAuthorization,
  type ScopedAuthorizationRequiredError,
} from "#runtime/connections/scoped-authorization.js";
import { supportsInteractiveAuthorization } from "#shared/connection-types.js";
import { credentialFailureCode } from "./credential.js";
import { ModelCredentialFailure, rejectsCredential } from "./errors.js";

export async function prepareModelSignIn(
  required: ScopedAuthorizationRequiredError,
): Promise<AuthorizationSignal> {
  if (!supportsInteractiveAuthorization(required.scoped.authorization)) {
    throw new ModelCredentialFailure("MODEL_AUTHORIZATION_FAILED", required.scoped, required.cause);
  }
  try {
    return await handleAuthorizationError(required, { evictToken: false });
  } catch (error) {
    throw new ModelCredentialFailure(credentialFailureCode(error), required.scoped, error);
  }
}

export function credentialFailureMessage(
  { code, cause, scoped }: ModelCredentialFailure,
  view: SessionView,
): string {
  const name = providerName(view, scoped);
  switch (code) {
    case "MODEL_AUTHORIZATION_FAILED":
      return signInFailureMessage(name, cause);
    case "MODEL_CREATE_FAILED":
      return `eve couldn't build the model from the ${name} credential.`;
    case "MODEL_CREDENTIAL_FAILED":
      return `eve couldn't get the ${name} credential.`;
  }
}

function signInFailureMessage(name: string, error: unknown): string {
  if (!isConnectionAuthorizationFailedError(error)) {
    return rejectsCredential(error)
      ? `${name} rejected the credential.`
      : `The turn got no ${name} credential.`;
  }
  switch (error.reason) {
    case SIGN_IN_DECLINED:
    case "sign_in_cancelled":
      return `The ${name} sign-in ended without a credential.`;
    case "sign_in_unavailable":
      return `A scheduled turn can't ask for the ${name} sign-in.`;
    case "principal_required":
      return `The ${name} credential needs a signed-in user.`;
    case "token_rejected_after_authorization":
      return `${name} rejected the credential from the sign-in.`;
    case "app_not_installed":
    case "authorization_callback_unavailable":
      return `The turn got no ${name} credential.`;
    default:
      return `${name}: ${error.message}`;
  }
}

function providerName(view: SessionView, signIn: ScopedAuthorization): string {
  const cards = Object.values(view.interactions).flatMap((row) => row.request.signIn ?? []);
  const card = cards.findLast((asked) => asked.name === signIn.scope);
  return signIn.authorization.displayName ?? card?.displayName ?? displayProperName(signIn.scope);
}
