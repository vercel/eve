import type { RemoteChildBinding } from "#channel/types.js";
import { registerInProcessRemoteBinding } from "#execution/hosts.js";
import {
  createEveSessionStreamRoutePath,
  createEveSubagentStreamRoutePath,
} from "#protocol/routes.js";
import { isObject } from "#shared/guards.js";
import { parseJsonValue } from "#shared/json.js";

export type { RemoteChildBinding };

export const REMOTE_REPLY_SECRET_PREFIX = "eve.remote-reply.";

export interface RemoteReplySecretBinding {
  readonly active: true;
  readonly callId: string;
  readonly childSessionId?: string;
  readonly name: string;
}

export function parseRemoteReplySecretBinding(
  value: unknown,
): RemoteReplySecretBinding | undefined {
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

export function recordInProcessRemoteReplySecret(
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
  registerInProcessRemoteBinding(parentSessionId, key, stored);
  return Promise.resolve();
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
