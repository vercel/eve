import type { RemoteChildBinding } from "#channel/types.js";
import {
  childStreamPath,
  parseRemoteReplySecretBinding,
  REMOTE_REPLY_SECRET_PREFIX,
  remoteChildBindingFrom,
  type RemoteReplySecretBinding,
} from "#execution/child-binding.js";
import {
  readInProcessRemoteBinding,
  readInProcessRun,
  registerInProcessRemoteBinding,
} from "#execution/hosts.js";
import {
  readFirstRunNamespaceValue,
  readLatestRunNamespaceValue,
  writeRunNamespaceValue,
} from "#hosts/workflow/run-storage.js";
import { isObject } from "#shared/guards.js";
import type { JsonValue } from "#shared/json.js";

export {
  childStreamPath,
  remoteChildBindingFrom,
  type RemoteChildBinding,
  type RemoteReplySecretBinding,
};

export async function recordRemoteReplySecret(
  parentSessionId: string,
  secret: string,
  binding: Omit<RemoteReplySecretBinding, "active">,
): Promise<void> {
  const key = `${REMOTE_REPLY_SECRET_PREFIX}${secret}`;
  const stored: RemoteReplySecretBinding = {
    active: true,
    callId: binding.callId,
    ...(binding.childSessionId !== undefined && { childSessionId: binding.childSessionId }),
    name: binding.name,
  };
  if (readInProcessRun(parentSessionId) !== undefined) {
    registerInProcessRemoteBinding(parentSessionId, key, stored);
    return;
  }
  await writeRunNamespaceValue(parentSessionId, key, stored);
  registerInProcessRemoteBinding(parentSessionId, key, stored);
}

export async function readRemoteReplySecret(
  parentSessionId: string,
  secret: string,
): Promise<RemoteReplySecretBinding | undefined> {
  const key = `${REMOTE_REPLY_SECRET_PREFIX}${secret}`;
  const inProcess = readInProcessRemoteBinding<unknown>(parentSessionId, key);
  if (inProcess !== undefined) return parseRemoteReplySecretBinding(inProcess);
  if (readInProcessRun(parentSessionId) !== undefined) return undefined;
  try {
    const value = await readLatestRunNamespaceValue(parentSessionId, key);
    return parseRemoteReplySecretBinding(value);
  } catch {
    return undefined;
  }
}

function namespaceOf(childSessionId: string): string {
  return `eve.child.${childSessionId}`;
}

export async function recordRemoteChildBinding(
  parentSessionId: string,
  binding: RemoteChildBinding,
): Promise<void> {
  await writeRunNamespaceValue(parentSessionId, namespaceOf(binding.childSessionId), binding);
}

export async function readRemoteChildBinding(
  parentSessionId: string,
  childSessionId: string,
): Promise<RemoteChildBinding | undefined> {
  const inProcess = readInProcessRemoteBinding<RemoteChildBinding>(parentSessionId, childSessionId);
  if (inProcess !== undefined) return inProcess;
  const value = await readFirstRunNamespaceValue(parentSessionId, namespaceOf(childSessionId));
  return value === undefined ? undefined : parseBinding(value, childSessionId);
}

function parseBinding(value: unknown, childSessionId: string): RemoteChildBinding | undefined {
  if (!isObject(value)) return undefined;
  const { callId, dynamicBinding, earlierProtocol, name, resolverId, streamPath, url } = value;
  if (
    typeof callId !== "string" ||
    typeof name !== "string" ||
    typeof streamPath !== "string" ||
    typeof url !== "string"
  )
    return undefined;
  const binding: { -readonly [K in keyof RemoteChildBinding]: RemoteChildBinding[K] } = {
    callId,
    childSessionId,
    name,
    streamPath,
    url,
  };
  if (typeof resolverId === "string") binding.resolverId = resolverId;
  if (dynamicBinding !== undefined) binding.dynamicBinding = dynamicBinding as JsonValue;
  if (typeof earlierProtocol === "number") binding.earlierProtocol = earlierProtocol;
  return binding;
}
