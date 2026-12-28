import {
  readInProcessRemoteBinding,
  readInProcessRun,
  registerInProcessRemoteBinding,
} from "#execution/hosts.js";
import { workflowStorage } from "#hosts/runtime/workflow-host.js";
import {
  createEveSessionStreamRoutePath,
  createEveSubagentStreamRoutePath,
} from "#protocol/routes.js";
import { isObject } from "#shared/guards.js";
import { parseJsonValue, type JsonValue } from "#shared/json.js";

const REMOTE_REPLY_SECRET_PREFIX = "eve.remote-reply.";

export interface RemoteReplySecretBinding {
  readonly active: true;
  readonly callId: string;
  readonly childSessionId?: string;
  readonly name: string;
}

function parseRemoteReplySecretBinding(value: unknown): RemoteReplySecretBinding | undefined {
  if (!isObject(value) || value.active !== true) return undefined;
  if (typeof value.callId !== "string" || value.callId.length === 0) return undefined;
  if (typeof value.name !== "string" || value.name.length === 0) return undefined;
  if (value.childSessionId !== undefined && typeof value.childSessionId !== "string") {
    return undefined;
  }
  return {
    active: true,
    callId: value.callId,
    ...(typeof value.childSessionId === "string" &&
      value.childSessionId.length > 0 && { childSessionId: value.childSessionId }),
    name: value.name,
  };
}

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
  await workflowStorage.writeRunNamespaceValue(parentSessionId, key, stored);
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
    const value = await workflowStorage.readLatestRunNamespaceValue(parentSessionId, key);
    return parseRemoteReplySecretBinding(value);
  } catch {
    return undefined;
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

export function childStreamPath(input: {
  readonly callId: string;
  readonly kind: "local" | "remote";
  readonly parentSessionId: string;
  readonly sessionId: string;
}): string {
  return input.kind === "remote"
    ? createEveSubagentStreamRoutePath({
        callId: input.callId,
        childSessionId: input.sessionId,
        parentSessionId: input.parentSessionId,
      })
    : createEveSessionStreamRoutePath(input.sessionId);
}

export function remoteChildBindingFrom(input: {
  readonly callId: string;
  readonly dynamicBinding?: unknown;
  readonly earlierProtocol?: number;
  readonly name: string;
  readonly resolverId?: string;
  readonly sessionId: string;
  readonly streamPath: string;
  readonly url: string;
}): RemoteChildBinding {
  return {
    callId: input.callId,
    childSessionId: input.sessionId,
    ...(input.dynamicBinding !== undefined && {
      dynamicBinding: parseJsonValue(input.dynamicBinding),
    }),
    ...(input.earlierProtocol !== undefined && { earlierProtocol: input.earlierProtocol }),
    name: input.name,
    ...(input.resolverId !== undefined && { resolverId: input.resolverId }),
    streamPath: input.streamPath,
    url: input.url,
  };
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
