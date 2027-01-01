import {
  parseSignInCallbackSecret,
  signInCallbackSecretsForUrls,
  signInCallbackUrlsForEvents,
} from "#execution/hitl/authorization-attempts.js";
import {
  readInProcessRemoteBinding,
  readInProcessRun,
  registerInProcessRemoteBinding,
} from "#execution/hosts.js";
import type { AuthorizationChallenge } from "#harness/authorization.js";
import { workflowStorage } from "#hosts/runtime/workflow-storage.js";
import type { SessionEvent } from "#protocol/session-event.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import { isObject } from "#shared/guards.js";

export { parseSignInCallbackSecret };

const SIGN_IN_SECRET_PREFIX = "eve.sign-in.";

export interface SignInCallbackSecretBinding {
  readonly active: true;
  readonly attemptId: string;
  readonly connectionName: string;
}

function parseSignInCallbackSecretBinding(value: unknown): SignInCallbackSecretBinding | undefined {
  if (!isObject(value) || value.active !== true) return undefined;
  if (typeof value.attemptId !== "string" || value.attemptId.length === 0) return undefined;
  if (typeof value.connectionName !== "string" || value.connectionName.length === 0) {
    return undefined;
  }
  return {
    active: true,
    attemptId: value.attemptId,
    connectionName: value.connectionName,
  };
}

export async function recordSignInCallbackSecret(
  sessionId: string,
  secret: string,
  binding: Omit<SignInCallbackSecretBinding, "active">,
): Promise<void> {
  const key = `${SIGN_IN_SECRET_PREFIX}${secret}`;
  const stored: SignInCallbackSecretBinding = {
    active: true,
    attemptId: binding.attemptId,
    connectionName: binding.connectionName,
  };
  if (readInProcessRun(sessionId) !== undefined) {
    registerInProcessRemoteBinding(sessionId, key, stored);
    return;
  }
  await workflowStorage.writeRunNamespaceValue(sessionId, key, stored);
}

export async function readSignInCallbackSecret(
  sessionId: string,
  secret: string,
): Promise<SignInCallbackSecretBinding | undefined> {
  const key = `${SIGN_IN_SECRET_PREFIX}${secret}`;
  if (readInProcessRun(sessionId) !== undefined) {
    return parseSignInCallbackSecretBinding(readInProcessRemoteBinding<unknown>(sessionId, key));
  }
  try {
    const value = await workflowStorage.readLatestRunNamespaceValue(sessionId, key);
    return parseSignInCallbackSecretBinding(value);
  } catch {
    return undefined;
  }
}

export async function revokeSignInCallbackSecret(sessionId: string, secret: string): Promise<void> {
  const key = `${SIGN_IN_SECRET_PREFIX}${secret}`;
  const revoked = { active: false };
  if (readInProcessRun(sessionId) !== undefined) {
    registerInProcessRemoteBinding(sessionId, key, revoked);
    return;
  }
  try {
    await workflowStorage.writeRunNamespaceValue(sessionId, key, revoked);
  } catch {}
}

export async function revokeSignInCallbackSecretsForUrls(
  urls: Iterable<string | undefined>,
): Promise<void> {
  for (const { secret, sessionId } of signInCallbackSecretsForUrls(urls)) {
    await revokeSignInCallbackSecret(sessionId, secret);
  }
}

export async function revokeOpenSignInCallbackSecrets(
  view: SessionView,
  signIns?: readonly AuthorizationChallenge[],
): Promise<void> {
  const urls: (string | undefined)[] = [];
  if (signIns !== undefined) {
    for (const challenge of signIns) urls.push(challenge.hookUrl);
  }
  for (const row of Object.values(view.interactions)) {
    if (row.status === "open") urls.push(row.request.signIn?.callbackUrl);
  }
  if (urls.length > 0) await revokeSignInCallbackSecretsForUrls(urls);
}

export async function revokeSignInCallbackSecretsForEvents(
  view: SessionView,
  events: readonly SessionEvent[],
): Promise<void> {
  const urls = signInCallbackUrlsForEvents(view, events);
  if (urls.length > 0) await revokeSignInCallbackSecretsForUrls(urls);
}
