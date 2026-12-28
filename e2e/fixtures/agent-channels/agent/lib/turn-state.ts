import type { ActiveTurnSnapshot } from "eve/channels";

export const BRIEF_TASK_LABEL = "Preparing rollout brief";

export function briefHookToken(gateKey: string): string {
  return `e2e:agent-channels:brief:${gateKey}`;
}

export interface SlackTriageRecord {
  readonly active: ActiveTurnSnapshot | null;
  readonly classifierCalled: boolean;
  readonly decision: "drop_no_session" | "drop_sidechat" | "steer_caller" | "steer_participant";
  readonly fastPath: boolean;
  readonly userId: string;
}

const triageRecords = new Map<string, SlackTriageRecord[]>();

function triageKey(channelId: string, threadTs: string): string {
  return `${channelId}:${threadTs}`;
}

export function recordTriageDecision(
  channelId: string,
  threadTs: string,
  record: SlackTriageRecord,
): void {
  const key = triageKey(channelId, threadTs);
  const existing = triageRecords.get(key) ?? [];
  existing.push(record);
  triageRecords.set(key, existing);
}

export function readTriageDecisions(
  channelId: string,
  threadTs: string,
): readonly SlackTriageRecord[] {
  return triageRecords.get(triageKey(channelId, threadTs)) ?? [];
}
