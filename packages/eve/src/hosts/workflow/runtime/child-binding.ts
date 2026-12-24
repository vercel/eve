import type { RemoteChildBinding } from "#channel/types.js";
import { readInProcessRemoteBinding } from "#execution/hosts.js";
import { readFirstRunNamespaceValue, writeRunNamespaceValue } from "#hosts/workflow/run-storage.js";
import { isObject } from "#shared/guards.js";
import type { JsonValue } from "#shared/json.js";

export type { RemoteChildBinding };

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
