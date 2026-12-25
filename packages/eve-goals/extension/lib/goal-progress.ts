import { GOAL_PROGRESS_SCHEMAS } from "./goal-progress-core.ts";

export * from "./goal-progress-core.ts";
export * from "./goal-progress-emitter.ts";

export async function missingGoalProgressSchemas(boardHandle: {
  schemas?: () => Promise<readonly { name: string; version: number }[]>;
}): Promise<string[]> {
  if (typeof boardHandle.schemas !== "function") return [];
  const installed = new Set((await boardHandle.schemas()).map((s) => `${s.name}@${s.version}`));
  return Object.entries(GOAL_PROGRESS_SCHEMAS)
    .map(([name, entry]) => `${name}@${entry.version}`)
    .filter((id) => !installed.has(id));
}
