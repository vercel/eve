import type { Block, TaskKind } from "./block-types.js";
import { agentTaskLabel, isSelfModificationAgent } from "./tool-presentation.js";

export type { TaskKind } from "./block-types.js";

export interface TaskEntry {
  readonly callId: string;
  readonly kind: TaskKind;
  readonly name: string;
  readonly toolName: string;
  readonly input: unknown;
  readonly label: string | undefined;
  readonly startedAtMs: number;
  readonly purpose?: string;
  readonly children?: readonly TaskEntry[];
  readonly omittedTasks?: number;
  readonly omittedAttention?: boolean;
  step?: string;
  finishing?: boolean;
  readonly childTools: Map<string, Block>;
}

export function waitingLabel(
  entries: readonly Pick<TaskEntry, "kind" | "name" | "toolName">[],
): string {
  if (entries.length === 0) return "Waiting for tasks";
  if (entries.length === 1 && isSelfModificationAgent(entries[0]!.toolName)) {
    return "Modifying your agent";
  }
  const names = entries.map(taskLabel);
  if (names.length === 1) return `Waiting for ${names[0]!}`;
  if (names.length === 2) return `Waiting for ${names[0]!} and ${names[1]!}`;
  return `Waiting for ${String(names.length)} tasks`;
}

export function signInLabel(names: readonly string[]): string {
  const unique = [...new Set(names)];
  if (unique.length === 1) return `Waiting for sign-in to ${unique[0]!}`;
  if (unique.length === 2) return `Waiting for sign-in to ${unique[0]!} and ${unique[1]!}`;
  return `Waiting for ${String(unique.length)} sign-ins`;
}

function taskLabel(entry: Pick<TaskEntry, "kind" | "name">): string {
  if (entry.kind !== "agent") return entry.name;
  return agentTaskLabel(entry.name);
}
