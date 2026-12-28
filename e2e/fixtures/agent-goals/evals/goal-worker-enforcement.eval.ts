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
    "Goal runtime lifecycle: controller creates a goal, updates budget, and stops it while remaining unfenced across turns in Eve runtime.",

  async test(t) {
    const slug = `goal-runtime-ctrl-${Date.now().toString(36)}`;
    const controller = await t.session();
    const createdTurn = await controller.send(
      `Start a long-running goal with startKey ${slug}, budget $5, timeout 3600s, following the goals__goal-swarm skill.`,
    );
    controller.succeeded();
    const created = parseOutput<GoalResult>(createdTurn.toolCalls[0]?.output);
    await t.require(created.slug, equals(slug));
    await t.require(created.state, equals("running"));

    const armed = parseOutput<{ id: string }>(createdTurn.toolCalls[1]?.output);

    const worker = await t.session();
    const bindTurn = await controller.send(`Bind worker session ${worker.id} to goal ${slug}.`);
    controller.succeeded();
    const bound = parseOutput<{ bound: boolean; slug: string }>(bindTurn.toolCalls[0]?.output);
    await t.require(bound.bound, equals(true));
    await t.require(bound.slug, equals(slug));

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

    const followUp = await controller.send("Confirm controller session is still responsive.");
    controller.succeeded();
    await t.require(
      followUp.reply,
      equals("Mock reply: Confirm controller session is still responsive."),
    );

    t.succeeded();
  },
});
