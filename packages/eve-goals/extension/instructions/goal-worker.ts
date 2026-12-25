import { defineDynamic, defineInstructions } from "eve/instructions";
import { resolveGoalsHost } from "../lib/default-host.ts";
import { GOAL_BUNDLES, resolveGoalBundle } from "../lib/goal-bundles.ts";
import { resolveGoalStreams } from "../lib/host.ts";

type Attributes = Readonly<Record<string, string | readonly string[] | undefined>> | undefined;
const one = (value: string | readonly string[] | undefined) =>
  typeof value === "string" ? value : value?.[0];

export default defineDynamic(async (ctx) => {
  const attributes = ctx.session.auth.current?.attributes as Attributes;
  const agentId = one(attributes?.agentId);
  const goalSlug = one(attributes?.goalSlug);
  if (!agentId || !goalSlug) return null;
  const content = await ctx.memo(["goal-worker-instructions", agentId, goalSlug], async () => {
    const host = resolveGoalsHost();
    const row = await host.findAgent(agentId);
    if (!row) return null;
    if (row.goalBundle === "goal-orchestrator" || row.goalBundle === "goal-verifier") {
      return null;
    }
    const bundle = resolveGoalBundle(row, goalSlug);
    if (!bundle) return null;
    const goal = await host.runtime()?.getGoal(goalSlug);
    const channels = resolveGoalStreams(
      row.ownerHandle,
      goalSlug,
      goal?.clientOptions?.channels,
      host.resolveStreams,
    );
    const verifierActor =
      bundle === "goal-orchestrator"
        ? await host.verifierActor(agentId, channels.journal)
        : undefined;
    const instructions: {
      goalSlug: string;
      mainChannel: string;
      botChannel: string;
      progressChannel: string;
      verifierActor?: string;
    } = {
      goalSlug,
      mainChannel: channels.human,
      botChannel: channels.journal,
      progressChannel: channels.events,
    };
    if (verifierActor) {
      instructions.verifierActor = verifierActor;
    }
    return GOAL_BUNDLES[bundle].instructions(instructions);
  });
  return content === null ? null : defineInstructions({ content });
});
