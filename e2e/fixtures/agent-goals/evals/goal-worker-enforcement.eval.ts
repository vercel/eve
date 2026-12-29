import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
    "Goal runtime lifecycle: creator creates a goal, a bound worker is blocked after external stop, and both creator and controller sessions remain responsive.",

  async test(t) {
    const slug = `goal-runtime-ctrl-${Date.now().toString(36)}`;
    const creator = await t.session();
    const createdTurn = await creator.send(
      `Start a long-running goal with startKey ${slug}, budget $5, timeout 3600s, following the goals__goal-swarm skill.`,
    );
    creator.succeeded();
    const created = parseOutput<GoalResult>(createdTurn.toolCalls[0]?.output);
    await t.require(created.slug, equals(slug));
    await t.require(created.state, equals("running"));

    const armed = parseOutput<{ id: string }>(createdTurn.toolCalls[1]?.output);

    const worker = await t.session();
    const boundTurn = await worker.send(`Bind worker session self to goal ${slug}.`);
    worker.succeeded();
    await t.require(
      boundTurn.toolCalls.map((call) => call.name),
      equals(["bind_goal_worker"]),
    );

    const controller = await t.session();
    const stoppedTurn = await controller.send(
      `Stop goal ${slug} and cancel its check-in schedule ${armed.id}.`,
    );
    controller.succeeded();
    const stopped = parseOutput<GoalResult>(stoppedTurn.toolCalls[0]?.output);
    await t.require(stopped.state, equals("canceled"));

    const blockedWorkerTurn = await worker.send(`Run worker step after stop for ${slug}.`);
    const workerCallsLog = join(
      tmpdir(),
      "eve-e2e-agent-goals",
      `worker-provider-calls-${slug}.log`,
    );
    const workerProviderCalls = existsSync(workerCallsLog)
      ? readFileSync(workerCallsLog, "utf8").trim().split("\n").filter(Boolean).length
      : 0;
    await t.require(workerProviderCalls, equals(0));
    await t.require(blockedWorkerTurn.reply, equals(undefined));

    const creatorFollowUp = await creator.send(
      "Confirm creator session is still responsive after external stop.",
    );
    creator.succeeded();
    await t.require(
      creatorFollowUp.reply,
      equals("Mock reply: Confirm creator session is still responsive after external stop."),
    );

    const followUp = await controller.send("Confirm controller session is still responsive.");
    controller.succeeded();
    await t.require(
      followUp.reply,
      equals("Mock reply: Confirm controller session is still responsive."),
    );

    t.succeeded();
  },
});
