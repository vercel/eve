export const EVE_HOST_ENV = "EVE_HOST";

export type EveHostMode = "workflow" | "world";

export const EVE_WORLD_QUEUE_ROUTE_PATH = "/.well-known/eve/v1/world-queue";

export function resolveEveHostMode(
  explicit?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): EveHostMode {
  const raw = (explicit ?? env[EVE_HOST_ENV])?.trim();
  if (raw === undefined || raw === "" || raw === "workflow") {
    return "workflow";
  }
  if (raw === "world") {
    return "world";
  }
  throw new Error(`Unsupported eve host ${JSON.stringify(raw)}. Expected "workflow" or "world".`);
}

export function deriveEveWorldQueueNamespace(agentName: string): string {
  const encodedAgentName = Array.from(new TextEncoder().encode(agentName), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `eveactor${encodedAgentName}`;
}

export function deriveEveWorldQueueTopic(agentName: string): string {
  return `__${deriveEveWorldQueueNamespace(agentName)}_wkf_workflow_*`;
}

export function createEveWorldQueueTrigger(agentName: string) {
  return {
    type: "queue/v2beta" as const,
    topic: deriveEveWorldQueueTopic(agentName),
    consumer: "default",
    retryAfterSeconds: 5,
    initialDelaySeconds: 0,
  };
}
