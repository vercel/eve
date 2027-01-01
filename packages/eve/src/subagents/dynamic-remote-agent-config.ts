import {
  expectAgentToolExposure,
  expectBoolean,
  expectFunction,
  expectObjectRecord,
  expectOnlyKnownKeys,
  expectString,
  getOptionalStringRecordProperty,
} from "#internal/authored-module.js";
import { isLocalDevelopmentServer } from "#internal/application/dev-environment.js";
import type { HeadersValue } from "#client/types.js";
import type { OutboundAuthFn } from "#shared/outbound-auth.js";
import { EVE_SESSION_ROUTE_PATH } from "#protocol/routes.js";
import type { AgentToolExposure } from "#shared/agent-definition.js";
import type { DynamicRemoteAgentConfig } from "#shared/dynamic-agent-config.js";
import { isBlockedDestinationHost } from "#shared/network-address.js";
import { NonRetryableError } from "#shared/run-errors.js";
import { isVercelEnvironment } from "#shared/vercel-environment.js";

export type { DynamicRemoteAgentConfig } from "#shared/dynamic-agent-config.js";

export interface RemoteAgentCredentials {
  readonly auth?: OutboundAuthFn;
  readonly headers?: HeadersValue;
}

export async function normalizeDynamicRemoteAgent(input: {
  readonly name: string;
  readonly value: unknown;
}): Promise<{
  readonly config: DynamicRemoteAgentConfig;
  readonly credentials?: RemoteAgentCredentials;
}> {
  const message = `Dynamic subagent "${input.name}" must return defineAgent(...), defineRemoteAgent(...), or null.`;
  const record = expectObjectRecord(input.value, message);
  expectOnlyKnownKeys(
    record,
    ["auth", "description", "forwardPrincipal", "headers", "kind", "path", "tool", "url"],
    message,
  );

  if (record.kind !== "remote") {
    throw new Error(message);
  }

  const url = await resolveUrl(record.url, input.name, message);
  const credentials: { auth?: OutboundAuthFn; headers?: HeadersValue } = {};
  if (record.auth !== undefined) {
    credentials.auth = expectFunction<OutboundAuthFn>(
      record.auth,
      `${message} "auth" must be a function.`,
    );
  }
  if (record.headers !== undefined) {
    credentials.headers =
      typeof record.headers === "function"
        ? (record.headers as HeadersValue)
        : getOptionalStringRecordProperty(
            record,
            "headers",
            `${message} "headers" must be an object of string values or a function.`,
          );
  }
  const hasCredentials = credentials.auth !== undefined || credentials.headers !== undefined;
  const config: {
    description: string;
    forwardPrincipal?: boolean;
    path: string;
    tool?: AgentToolExposure;
    url: string;
    credentials?: true;
  } = {
    description: expectString(record.description, message),
    path: record.path === undefined ? EVE_SESSION_ROUTE_PATH : expectString(record.path, message),
    url,
  };

  if (record.forwardPrincipal !== undefined) {
    config.forwardPrincipal = expectBoolean(record.forwardPrincipal, message);
  }
  if (record.tool !== undefined) {
    config.tool = expectAgentToolExposure(record.tool, message);
  }
  if (hasCredentials) config.credentials = true;

  return hasCredentials ? { config, credentials } : { config };
}

export interface AssertRemoteAgentUrlOptions {
  readonly allowPrivateNetworks?: boolean;
}

export function remoteAgentAllowsLoopback(): boolean {
  return (
    isLocalDevelopmentServer() || (!isVercelEnvironment() && process.env.NODE_ENV !== "production")
  );
}

const PRIVATE_AUTHORED_REMOTE_STREAM_HEADERS = new WeakSet<Record<string, string>>();

export function markPrivateAuthoredRemoteStreamHeaders(headers: Record<string, string>): void {
  PRIVATE_AUTHORED_REMOTE_STREAM_HEADERS.add(headers);
}

export function isPrivateAuthoredRemoteStreamHeaders(headers: Record<string, string>): boolean {
  return PRIVATE_AUTHORED_REMOTE_STREAM_HEADERS.has(headers);
}

export function assertRemoteAgentUrl(
  urlText: string,
  agentName?: string,
  options?: AssertRemoteAgentUrlOptions,
): URL {
  const prefix = agentName === undefined ? "Remote agent" : `Remote agent "${agentName}"`;
  const parsed = URL.parse(urlText);
  if (parsed === null) {
    throw new NonRetryableError(`${prefix} has an invalid URL.`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new NonRetryableError(`${prefix} URL must use http or https.`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new NonRetryableError(`${prefix} URL must not include credentials.`);
  }
  const allowLoopback = remoteAgentAllowsLoopback();
  if (
    isBlockedDestinationHost(parsed.hostname, {
      allowLoopback,
      allowPrivateNetworks: options?.allowPrivateNetworks,
    })
  ) {
    throw new NonRetryableError(`${prefix} URL points to a blocked host ("${parsed.hostname}").`);
  }
  return parsed;
}

async function resolveUrl(value: unknown, agentName: string, message: string): Promise<string> {
  const url =
    typeof value === "function"
      ? await expectFunction<() => string | Promise<string>>(value, message)()
      : expectString(value, message);
  if (url.length === 0) {
    throw new Error(`${message} The "url" field must resolve to a non-empty string.`);
  }
  assertRemoteAgentUrl(url, agentName);
  return url;
}
