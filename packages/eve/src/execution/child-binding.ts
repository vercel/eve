import { readInProcessRemoteBinding, registerInProcessRemoteBinding } from "#execution/hosts.js";
import { workflowStorage } from "#hosts/runtime/workflow-host.js";
import { isObject } from "#shared/guards.js";
import type { JsonValue } from "#shared/json.js";

const REMOTE_REPLY_SECRET_PREFIX = "eve.remote-reply.";

export async function recordRemoteReplySecret(
  parentSessionId: string,
  secret: string,
): Promise<void> {
  const key = `${REMOTE_REPLY_SECRET_PREFIX}${secret}`;
  registerInProcessRemoteBinding(parentSessionId, key, { active: true });
  try {
    await workflowStorage.writeRunNamespaceValue(parentSessionId, key, { active: true });
  } catch {}
}

export async function hasRemoteReplySecret(
  parentSessionId: string,
  secret: string,
): Promise<boolean> {
  const key = `${REMOTE_REPLY_SECRET_PREFIX}${secret}`;
  if (readInProcessRemoteBinding(parentSessionId, key) !== undefined) return true;
  try {
    const value = await workflowStorage.readFirstRunNamespaceValue(parentSessionId, key);
    return isObject(value) && value.active === true;
  } catch {
    return false;
  }
}

export interface RemoteChildBinding {
  readonly callId: string;
  readonly childSessionId: string;
  readonly name: string;
  readonly streamPath: string;
  readonly url: string;
  readonly resolverId?: string;
  readonly dynamicBinding?: JsonValue;
  readonly earlierProtocol?: number;
}

function namespaceOf(childSessionId: string): string {
  return `eve.child.${childSessionId}`;
}

export async function recordRemoteChildBinding(
  parentSessionId: string,
  binding: RemoteChildBinding,
): Promise<void> {
  await workflowStorage.writeRunNamespaceValue(
    parentSessionId,
    namespaceOf(binding.childSessionId),
    binding,
  );
}

export async function readRemoteChildBinding(
  parentSessionId: string,
  childSessionId: string,
): Promise<RemoteChildBinding | undefined> {
  const inProcess = readInProcessRemoteBinding<RemoteChildBinding>(parentSessionId, childSessionId);
  if (inProcess !== undefined) return inProcess;
  const value = await workflowStorage.readFirstRunNamespaceValue(
    parentSessionId,
    namespaceOf(childSessionId),
  );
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
