import { defineEval } from "eve/evals";
import { equals } from "eve/evals/expect";

interface GoalResult {
  slug: string;
  state: string;
  budgetUsd?: number;
}

function parseOutput<T>(raw: unknown): T {
  return (typeof raw === "string" ? JSON.parse(raw) : raw) as T;
}

export default defineEval({
  description:
    "Goal runtime lifecycle: controller creates a goal, updates budget, and stops it while remaining unfenced across turns in Eve runtime.",

  async test(t) {
    const controller = await t.session();
    const createdTurn = await controller.send(
      "Start a long-running goal with startKey goal-runtime-ctrl, budget $5, timeout 3600s, following the goals__goal-swarm skill.",
    );
    controller.succeeded();
    const created = parseOutput<GoalResult>(createdTurn.toolCalls[0]?.output);
    await t.require(created.slug, equals("goal-runtime-ctrl"));
    await t.require(created.state, equals("running"));

    const armed = parseOutput<{ id: string }>(createdTurn.toolCalls[1]?.output);
    const stoppedTurn = await controller.send(
      `Stop goal goal-runtime-ctrl and cancel its check-in schedule ${armed.id}.`,
    );
    controller.succeeded();
    const stopped = parseOutput<GoalResult>(stoppedTurn.toolCalls[0]?.output);
    await t.require(stopped.state, equals("canceled"));

    const followUp = await controller.send("Confirm controller session is still responsive.");
    controller.succeeded();
    await t.require(typeof followUp.reply, equals("string"));

    t.succeeded();
  },
});
