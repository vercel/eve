import { createHash } from "node:crypto";
import {
  createCrossChannelToFn,
  toCrossChannelTargets,
  type CrossChannelToFn,
} from "#channel/cross-channel-receive.js";
import { CONNECTION_EVENT_CHANNEL_KIND } from "#channel/delivery-metadata.js";
import { messageDigest } from "#channel/message-digest.js";
import { createAttachSessionFn, type Session } from "#channel/session.js";
import type { Runtime, SessionTraceSeed } from "#channel/types.js";
import type { ResolvedChannelDefinition } from "#runtime/types.js";
import type { MessageContent } from "#shared/message-content.js";

export interface ConnectionEventDispatchersInput {
  readonly runtime: Runtime;
  readonly channels: readonly ResolvedChannelDefinition[];
  readonly connectionName: string;
  readonly deliveryId: string;
  readonly requestTraceContext?: SessionTraceSeed;
}

export interface ConnectionEventDispatchers {
  readonly to: CrossChannelToFn;
  readonly attachSession: (sessionId: string) => Session;
}

export function createConnectionEventDispatchers(
  input: ConnectionEventDispatchersInput,
): ConnectionEventDispatchers {
  const { runtime, channels, connectionName, deliveryId, requestTraceContext } = input;
  const acceptedDeploymentId = process.env.VERCEL_DEPLOYMENT_ID?.trim() || undefined;
  const rawTo = createCrossChannelToFn(runtime, toCrossChannelTargets(channels), {
    acceptedDeploymentId,
    requestId: deliveryId,
    requestTraceContext,
  });
  const rawAttach = createAttachSessionFn(runtime, {
    acceptedDeploymentId,
    turnPolicy: "queue",
    channelKind: CONNECTION_EVENT_CHANNEL_KIND,
    channelName: connectionName,
    requestId: deliveryId,
    requestTraceContext,
  });

  const repeats = new Map<string, number>();
  const defaultIdempotencyKey = (targetScope: string, message: MessageContent): string => {
    const digest = messageDigest(message);
    const slot = `${targetScope}:${digest}`;
    const repeat = repeats.get(slot) ?? 0;
    repeats.set(slot, repeat + 1);
    const hash = createHash("sha256")
      .update(JSON.stringify([connectionName, deliveryId, targetScope, digest, repeat]))
      .digest("hex");
    return `eve-conn-event:${hash}`;
  };

  const to: CrossChannelToFn = (channel, target) => {
    const handle = rawTo(channel, target);
    const channelName =
      channels.find((candidate) => candidate.definition === (channel as unknown))?.name ?? "";
    const targetScope = `channel:${channelName}:${canonicalJson(target)}`;
    return {
      send(message, options) {
        return handle.send(message, {
          ...options,
          idempotencyKey: options.idempotencyKey ?? defaultIdempotencyKey(targetScope, message),
        });
      },
    };
  };

  const attachSession = (sessionId: string): Session => {
    const session = rawAttach(sessionId);
    const targetScope = `session:${sessionId}`;
    return {
      ...session,
      send(message, options) {
        return session.send(message, {
          ...options,
          idempotencyKey: options.idempotencyKey ?? defaultIdempotencyKey(targetScope, message),
        });
      },
    };
  };

  return { to, attachSession };
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) =>
    entry !== null && typeof entry === "object" && !Array.isArray(entry)
      ? Object.fromEntries(Object.entries(entry).sort(([left], [right]) => (left < right ? -1 : 1)))
      : entry,
  );
}
