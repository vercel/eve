import { GOAL_PROMPTS } from "./prompts.generated.ts";

export interface TargetLoopState {
  budget: number;
  iter: number;
  hypothesis?: string;
  metric?: string;
}

export const TARGET_LABEL_KEYS = {
  budget: "target.budget",
  iter: "target.iter",
  hypothesis: "target.hypothesis",
  metric: "target.metric",
} as const;

export function parseTargetState(
  labels: Readonly<Record<string, string | undefined>>,
): TargetLoopState | null {
  const rawBudget = labels[TARGET_LABEL_KEYS.budget];
  if (!rawBudget) return null;
  const budget = Number(rawBudget);
  if (!Number.isInteger(budget) || budget <= 0) return null;

  const rawIter = labels[TARGET_LABEL_KEYS.iter];
  const parsedIter = rawIter !== undefined ? Number(rawIter) : 0;
  const iter = Number.isInteger(parsedIter) && parsedIter >= 0 ? parsedIter : 0;

  const hypothesis = labels[TARGET_LABEL_KEYS.hypothesis]?.trim() || undefined;
  const metric = labels[TARGET_LABEL_KEYS.metric]?.trim() || undefined;
  const state: TargetLoopState = { budget, iter };
  if (hypothesis) state.hypothesis = hypothesis;
  if (metric) state.metric = metric;
  return state;
}

export function isTargetBudgetExhausted(state: TargetLoopState): boolean {
  return state.iter >= state.budget;
}

export function nextTargetIteration(
  state: TargetLoopState,
  update: { hypothesis?: string; metric?: string } = {},
): { state: TargetLoopState; labels: Record<string, string> } {
  if (isTargetBudgetExhausted(state)) {
    throw new Error(`Target budget exhausted (${state.iter}/${state.budget}).`);
  }
  const nextIter = state.iter + 1;
  const hypothesis = update.hypothesis?.trim() || state.hypothesis;
  const metric = update.metric?.trim() || state.metric;
  const nextState: TargetLoopState = {
    budget: state.budget,
    iter: nextIter,
  };
  if (hypothesis) nextState.hypothesis = hypothesis;
  if (metric) nextState.metric = metric;
  const labels: Record<string, string> = {
    [TARGET_LABEL_KEYS.budget]: String(nextState.budget),
    [TARGET_LABEL_KEYS.iter]: String(nextState.iter),
  };
  if (nextState.hypothesis) labels[TARGET_LABEL_KEYS.hypothesis] = nextState.hypothesis;
  if (nextState.metric) labels[TARGET_LABEL_KEYS.metric] = nextState.metric;
  return { state: nextState, labels };
}

export function goalSlug(goal: string, id: string): string {
  const words = goal
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 28)
    .replace(/-+$/g, "");
  const suffix = id.replace(/-/g, "").slice(0, 6);
  return `${words || "goal"}-${suffix}`;
}

export interface GoalAgentContext {
  goalSlug?: string;
  mainChannel: string;
  botChannel: string;
  progressChannel?: string;
  verifierActor?: string;
}

export const GOAL_FAILURE_TRIAGE_RULE = GOAL_PROMPTS["failure-triage"];

export const GOAL_SHARED_PROTOCOL = GOAL_PROMPTS["shared-protocol"];

export const GOAL_SKILL_DESCRIPTION = GOAL_PROMPTS["skill-description"];

export const GOAL_ORCHESTRATOR_INSTRUCTIONS = GOAL_PROMPTS.orchestrator;
export const GOAL_VERIFIER_INSTRUCTIONS = GOAL_PROMPTS.verifier;
export const GOAL_WORKER_INSTRUCTIONS = GOAL_PROMPTS.worker;

export function renderGoalKickoffText(vars: {
  orchestratorMention: string;
  goal: string;
  journalChannel: string;
  verifierActor: string;
}): string {
  return GOAL_PROMPTS.kickoff.replace(/\{\{(\w+)\}\}/g, (match, key: keyof typeof vars) =>
    Object.prototype.hasOwnProperty.call(vars, key) ? vars[key] : match,
  );
}

export function goalSkillContent(): string {
  return [
    "# Autonomous Outcome Goals",
    "",
    "## 1. Classify every failure before acting",
    "",
    GOAL_FAILURE_TRIAGE_RULE,
    "",
    "## 2. Shared goal protocol",
    "",
    GOAL_SHARED_PROTOCOL,
  ].join("\n");
}
