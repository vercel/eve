import type { GoalChannels } from "./goal-progress-core.ts";
import {
  GOAL_FAILURE_TRIAGE_RULE,
  GOAL_ORCHESTRATOR_INSTRUCTIONS,
  GOAL_VERIFIER_INSTRUCTIONS,
  GOAL_WORKER_INSTRUCTIONS,
  type GoalAgentContext,
} from "./goals.ts";

const ORCHESTRATOR_ROLE_ID = "v";

export const GOAL_BUNDLE_IDS = ["goal-orchestrator", "goal-verifier", "goal-worker"] as const;
export type GoalBundleId = (typeof GOAL_BUNDLE_IDS)[number];

export type ProvisionedGoalBundleId = Exclude<GoalBundleId, "goal-worker">;

export function isGoalBundleId(value: unknown): value is GoalBundleId {
  return typeof value === "string" && (GOAL_BUNDLE_IDS as readonly string[]).includes(value);
}

export interface GoalBundle {
  readonly id: GoalBundleId;
  readonly tools: readonly string[];
  instructions(ctx: GoalAgentContext): string;
  scope(channels: GoalChannels): readonly string[];
}

export type GoalBundleSubject = {
  readonly role?: string | null;
  readonly goalBundle?: string | null;
  readonly goalSlug?: string | null;
  readonly rosterScope?: string | null;
};

export function resolveGoalBundle(
  row: GoalBundleSubject | null | undefined,
  verifiedGoalSlug: string | null | undefined,
): GoalBundleId | null {
  if (!row) return null;
  if (row.goalBundle) {
    if (!row.goalSlug || !isGoalBundleId(row.goalBundle)) return null;
    if (verifiedGoalSlug && verifiedGoalSlug !== row.goalSlug) return null;
    return row.goalBundle;
  }
  const slug = verifiedGoalSlug?.trim();
  if (!slug || row.goalSlug) return null;
  if (row.rosterScope === "team") return "goal-worker";
  if (row.role === ORCHESTRATOR_ROLE_ID) return "goal-orchestrator";
  if (row.role === "verifier") return "goal-verifier";
  return "goal-worker";
}

export function isGoalLeadOrVerifier(
  bundle: GoalBundleId | null | undefined,
): bundle is ProvisionedGoalBundleId {
  return bundle === "goal-orchestrator" || bundle === "goal-verifier";
}

function orchestratorInstructions(ctx: GoalAgentContext): string {
  const channels = [
    `- Human channel (human:true): ${ctx.mainChannel}`,
    `- Execution/journal channel (orchestrator/verifier coordination & isolated per-experiment Board Task threads): ${ctx.botChannel}`,
    ctx.progressChannel
      ? `- Human-visible structured progress record (goal_report): ${ctx.progressChannel}`
      : null,
    ctx.verifierActor ? `- Scoped verifier (goal_verify): @[${ctx.verifierActor}]` : null,
  ].filter(Boolean);
  return `${GOAL_ORCHESTRATOR_INSTRUCTIONS}\n\nGoal channels:\n${channels.join("\n")}`;
}

function renderGoalPrompt(template: string, vars: Readonly<Record<string, string>>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_, key: string) => vars[key] ?? "");
}

function verifierInstructions(ctx: GoalAgentContext): string {
  const progressLine = ctx.progressChannel
    ? ` (${ctx.progressChannel}, the human-visible structured record)`
    : " (the human-visible structured record)";
  return renderGoalPrompt(GOAL_VERIFIER_INSTRUCTIONS, {
    botChannel: ctx.botChannel,
    mainChannel: ctx.mainChannel,
    progressLine,
    failureTriage: GOAL_FAILURE_TRIAGE_RULE,
  });
}

function workerInstructions(ctx: GoalAgentContext): string {
  return renderGoalPrompt(GOAL_WORKER_INSTRUCTIONS, {
    slugLabel: ctx.goalSlug ? ` (${ctx.goalSlug})` : "",
    botChannel: ctx.botChannel,
    mainChannel: ctx.mainChannel,
    failureTriage: GOAL_FAILURE_TRIAGE_RULE,
  });
}

export const GOAL_BUNDLES: Readonly<Record<GoalBundleId, GoalBundle>> = Object.freeze({
  "goal-orchestrator": {
    id: "goal-orchestrator",
    tools: ["goal_report", "goal_status"],
    instructions: orchestratorInstructions,
    scope: (channels) => [channels.human, channels.journal],
  },
  "goal-verifier": {
    id: "goal-verifier",
    tools: ["goal_verify", "goal_status"],
    instructions: verifierInstructions,
    scope: (channels) => [channels.journal],
  },
  "goal-worker": {
    id: "goal-worker",
    tools: [],
    instructions: workerInstructions,
    scope: () => [],
  },
});

export function bundleAllowsTool(bundle: string | null | undefined, tool: string): boolean {
  if (!bundle || !isGoalBundleId(bundle)) return false;
  return GOAL_BUNDLES[bundle].tools.includes(tool);
}

export function goalBundleAllowsRuntimeTool(
  bundle: GoalBundleId | null | undefined,
  toolId: string,
): boolean {
  if (!bundle || !isGoalBundleId(bundle)) return false;
  if ((GOAL_BUNDLES[bundle].tools as readonly string[]).includes(toolId)) return true;
  return bundle === "goal-verifier" && toolId === "judge";
}

export function allowGoalBundleTool(
  agent: GoalBundleSubject,
  attributes: Readonly<Record<string, string | readonly string[]>>,
  toolId: string,
): boolean {
  const raw = attributes.goalSlug;
  const goalSlug = typeof raw === "string" ? raw : raw?.[0];
  return goalBundleAllowsRuntimeTool(resolveGoalBundle(agent, goalSlug), toolId);
}
