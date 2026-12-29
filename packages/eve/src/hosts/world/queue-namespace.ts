export const EVE_WORLD_ACTOR_QUEUE_ROUTE_PATH = "/eve/v1/world-actor/queue";

export function deriveEveWorldActorQueueNamespace(agentName: string): string {
  const encodedAgentName = Array.from(new TextEncoder().encode(agentName), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

  return `eveactor${encodedAgentName}`;
}

export function decodeEveWorldActorQueueNamespace(namespace: string): string | undefined {
  if (!namespace.startsWith("eveactor")) return undefined;
  const hex = namespace.slice("eveactor".length);
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) return undefined;
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return new TextDecoder().decode(bytes);
}

export function deriveEveWorldActorQueuePrefix(agentName: string): string {
  return `__${deriveEveWorldActorQueueNamespace(agentName)}_wkf_workflow_`;
}

export function deriveEveWorldActorQueueTopic(agentName: string): string {
  return `${deriveEveWorldActorQueuePrefix(agentName)}session`;
}

export function createEveWorldActorQueueTrigger(agentName: string) {
  return {
    type: "queue/v2beta" as const,
    topic: deriveEveWorldActorQueueTopic(agentName),
    consumer: "default",
    retryAfterSeconds: 5,
    initialDelaySeconds: 0,
  };
}
