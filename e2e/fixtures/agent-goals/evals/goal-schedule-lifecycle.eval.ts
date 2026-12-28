import { defineEval } from "eve/evals";
import { satisfies } from "eve/evals/expect";

export default defineEval({
  description:
    "Goal schedule lifecycle: starting a long-running goal arms a board__schedule check-in and goal_complete / goal_stop cancel it.",

  async test(t) {
    const completeSession = await t.session();
    const startComplete = await completeSession.send(
      "Start a long-running goal with startKey goal-sched-complete, budget $5, timeout 3600s, and arm a 15m board__schedule check-in.",
    );
    completeSession.succeeded();
    completeSession.calledTool("goals__goal_create");
    completeSession.calledTool("board__schedule");

    const scheduleId1 = /sched-\d+/u.exec(startComplete.reply ?? "")?.[0] ?? "sched-1";
    const doneComplete = await completeSession.send(
      `Complete goal goal-sched-complete and cancel its check-in schedule ${scheduleId1}.`,
    );
    completeSession.succeeded();
    completeSession.calledTool("goals__goal_complete");
    completeSession.calledTool("board__cancel_schedule");
    await t.require(
      doneComplete.reply ?? "",
      satisfies((text: string) => text.includes("goal-sched-complete"), "mentions completed goal"),
    );

    const stopSession = await t.session();
    const startStop = await stopSession.send(
      "Start a long-running goal with startKey goal-sched-stop, budget $5, timeout 3600s, and arm a 15m board__schedule check-in.",
    );
    stopSession.succeeded();
    stopSession.calledTool("goals__goal_create");
    stopSession.calledTool("board__schedule");

    const scheduleId2 = /sched-\d+/u.exec(startStop.reply ?? "")?.[0] ?? "sched-2";
    const doneStop = await stopSession.send(
      `Stop goal goal-sched-stop and cancel its check-in schedule ${scheduleId2}.`,
    );
    stopSession.succeeded();
    stopSession.calledTool("goals__goal_stop");
    stopSession.calledTool("board__cancel_schedule");
    await t.require(
      doneStop.reply ?? "",
      satisfies((text: string) => text.includes("goal-sched-stop"), "mentions stopped goal"),
    );

    t.succeeded();
  },
});
