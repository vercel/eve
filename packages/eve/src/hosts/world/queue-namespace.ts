export const EVE_WORLD_ACTOR_QUEUE_ROUTE_PATH = "/eve/v1/world-actor/queue";

export function deriveEveWorldActorQueueNamespace(agentName: string): string {
  const encodedAgentName = Array.from(new TextEncoder().encode(agentName), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

  return `eveactor${encodedAgentName}`;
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
