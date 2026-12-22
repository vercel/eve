import type { SessionStreamEvent } from "#protocol/session-event.js";
import { expect } from "vitest";
import { captureTurnEvents, filterEventsByType } from "#testing/events.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#execution/session/runtime-artifacts-source.js";
import { ConversationContextKey } from "#context/conversation-context.js";

export function buildSerializedContext(overrides: {
  acceptedDeploymentId?: string;
  audience?: "public" | "private" | "unknown";
  auth?: Record<string, unknown>;
  channelKind: string;
  channelState?: Record<string, unknown>;
  continuationToken?: string;
  parent?: {
    readonly callId: string;
    readonly rootSessionId: string;
    readonly sessionId: string;
    readonly turn: {
      readonly id: string;
      readonly sequence: number;
    };
  };
}): Record<string, unknown> {
  const channel: { kind: unknown; state: unknown } = {
    kind: overrides.channelKind,
    state: overrides.channelState ?? {},
  };
  const context: Record<string, unknown> = {
    "eve.auth": overrides.auth ?? null,
    "eve.bundle": { source: createBundledRuntimeCompiledArtifactsSource() },
    "eve.stateLayout": 1,
    "eve.channel": channel,
  };
  if (overrides.audience !== undefined) {
    context[ConversationContextKey.name] = {
      audience: overrides.audience,
      channel: { kind: overrides.channelKind },
      environment: "production",
      principalType: "anonymous",
    };
  }
  context["eve.channelDelivery"] = {
    acceptedDeploymentId: overrides.acceptedDeploymentId,
    channelKind: overrides.channelKind,
    channelName: "test",
    deliveryId: "delivery-initial",
  };
  if (overrides.continuationToken !== undefined) {
    context["eve.continuationToken"] = overrides.continuationToken;
  }
  if (overrides.parent !== undefined) {
    context["eve.parentSession"] = overrides.parent;
  }
  return context;
}

export function expectSingleTurn(events: readonly SessionStreamEvent[], turnId: string): void {
  expect(filterEventsByType(events, "turn.started")).toHaveLength(1);
  const eventTurnIds = events.flatMap((event) => {
    if (!("data" in event) || typeof event.data !== "object" || event.data === null) return [];
    if (!("turnId" in event.data) || typeof event.data.turnId !== "string") return [];
    return [event.data.turnId];
  });
  expect(eventTurnIds.length).toBeGreaterThan(0);
  expect(new Set(eventTurnIds)).toEqual(new Set([turnId]));
}

export interface CapturedEventStream {
  dispose(): void;
  nextUntil(
    label: string,
    predicate: (event: SessionStreamEvent) => boolean,
  ): Promise<SessionStreamEvent[]>;
}

export function captureEvents(run: Parameters<typeof captureTurnEvents>[0]): CapturedEventStream {
  const stream = captureTurnEvents(run);
  return {
    dispose: () => stream.dispose(),
    nextUntil: (label, predicate) => withTimeout(stream.nextUntil(predicate), label),
  };
}

export async function withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => {
          reject(new Error(`Timed out waiting for ${label}.`));
        }, 30_000);
      }),
    ]);
  } finally {
    if (timeout !== undefined) {
      clearTimeout(timeout);
    }
  }
}

export function handoffFollowUp(acceptedDeploymentId: string, message: string, deliveryId: string) {
  return {
    turnPolicy: "queue" as const,
    auth: null,
    delivery: {
      acceptedDeploymentId,
      channelKind: "http",
      channelName: "test",
      deliveryId,
    },
    kind: "send" as const,
    payload: { message },
  };
}
