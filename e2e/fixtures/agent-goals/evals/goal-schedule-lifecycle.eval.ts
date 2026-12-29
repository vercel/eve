import { defineEval } from "eve/evals";
import { equals, satisfies } from "eve/evals/expect";

interface ScheduleArmResult {
  id: string;
  every: string;
  note: string;
  active: boolean;
}

interface ScheduleCancelResult {
  id: string;
  canceled: boolean;
  active: boolean;
}

interface GoalResult {
  slug: string;
  state: string;
}

function parseOutput<T>(raw: unknown): T {
  return (typeof raw === "string" ? JSON.parse(raw) : raw) as T;
}

export default defineEval({
  description:
    "Goal schedule lifecycle: starting a long-running goal arms a board__schedule check-in and goal_complete / goal_stop cancel it, while unknown schedule IDs fail.",

  async test(t) {
    const runId = Date.now().toString(36);
    const completeSlug = `goal-sched-complete-${runId}`;
    const stopSlug = `goal-sched-stop-${runId}`;
    const completeSession = await t.session();
    const startComplete = await completeSession.send(
      `Start a long-running goal with startKey ${completeSlug}, budget $5, timeout 3600s, following the goals__goal-swarm skill.`,
    );
    completeSession.succeeded();
    await t.require(
      startComplete.toolCalls.map((call) => call.name),
      equals(["goals__goal_create", "board__schedule"]),
    );
    const createdComplete = parseOutput<GoalResult>(startComplete.toolCalls[0]?.output);
    const armedComplete = parseOutput<ScheduleArmResult>(startComplete.toolCalls[1]?.output);
    await t.require(createdComplete.slug, equals(completeSlug));
    await t.require(createdComplete.state, equals("running"));
    await t.require(armedComplete.active, equals(true));
    await t.require(armedComplete.every, equals("15m"));
    await t.require(
      armedComplete.id,
      satisfies((id: string) => /^sched-\d+$/u.test(id), "valid schedule id"),
    );

    const completeController = await t.session();
    const doneComplete = await completeController.send(
      `Complete goal ${completeSlug} and cancel its check-in schedule ${armedComplete.id}.`,
    );
    completeController.succeeded();
    await t.require(
      doneComplete.toolCalls.map((call) => call.name),
      equals(["goals__goal_complete", "board__cancel_schedule"]),
    );
    const completedGoal = parseOutput<GoalResult>(doneComplete.toolCalls[0]?.output);
    const canceledComplete = parseOutput<ScheduleCancelResult>(doneComplete.toolCalls[1]?.output);
    await t.require(completedGoal.state, equals("completed"));
    await t.require(canceledComplete.id, equals(armedComplete.id));
    await t.require(canceledComplete.canceled, equals(true));
    await t.require(canceledComplete.active, equals(false));

    const stopSession = await t.session();
    const startStop = await stopSession.send(
      `Start a long-running goal with startKey ${stopSlug}, budget $5, timeout 3600s, following the goals__goal-swarm skill.`,
    );
    stopSession.succeeded();
    await t.require(
      startStop.toolCalls.map((call) => call.name),
      equals(["goals__goal_create", "board__schedule"]),
    );
    const createdStop = parseOutput<GoalResult>(startStop.toolCalls[0]?.output);
    const armedStop = parseOutput<ScheduleArmResult>(startStop.toolCalls[1]?.output);
    await t.require(createdStop.slug, equals(stopSlug));
    await t.require(createdStop.state, equals("running"));
    await t.require(armedStop.active, equals(true));
    await t.require(armedStop.every, equals("15m"));

    const stopController = await t.session();
    const doneStop = await stopController.send(
      `Stop goal ${stopSlug} and cancel its check-in schedule ${armedStop.id}.`,
    );
    stopController.succeeded();
    await t.require(
      doneStop.toolCalls.map((call) => call.name),
      equals(["goals__goal_stop", "board__cancel_schedule"]),
    );
    const stoppedGoal = parseOutput<GoalResult>(doneStop.toolCalls[0]?.output);
    const canceledStop = parseOutput<ScheduleCancelResult>(doneStop.toolCalls[1]?.output);
    await t.require(stoppedGoal.state, equals("canceled"));
    await t.require(canceledStop.id, equals(armedStop.id));
    await t.require(canceledStop.canceled, equals(true));
    await t.require(canceledStop.active, equals(false));

    const negativeSession = await t.session();
    const negativeTurn = await negativeSession.send(
      "Cancel nonexistent schedule sched-does-not-exist.",
    );
    await t.require(
      negativeTurn.toolCalls.map((call) => call.name),
      equals(["board__cancel_schedule"]),
    );
    await t.require(negativeTurn.toolCalls[0]?.status, equals("failed"));

    t.succeeded();
  },
});
