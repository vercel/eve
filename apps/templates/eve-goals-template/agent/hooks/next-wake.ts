import { cancel_schedule, schedule } from "@eve/board/tools";
import { call } from "eve/events";
import { defineHook } from "eve/hooks";
import { toolResultFrom } from "eve/tools";
import { goalLoop, inGoalThread } from "../lib/goal.ts";
import { afterTurn, cancelled, scheduled } from "../lib/loop.ts";

const NUDGE =
  "This goal is still active, but nothing will wake you again: no check-in is scheduled in this " +
  "thread. Schedule the next one now with `board__schedule` (one-time, `in` or `at`), with text " +
  "that says what to check and why. If the goal is finished or should wait for a person, call " +
  "`set_goal_status` instead. Then end your turn quietly.";

// Keeps the goal loop alive: every turn in an active goal thread must end with
// a check-in still ahead of it, so the agent always comes back on its own.
export default defineHook({
  events: {
    "call.settled"(event, ctx) {
      if (!inGoalThread(ctx.channel)) return;
      const observed = call(ctx.view, event.data.callId);
      const created = toolResultFrom(observed, schedule);
      if (created?.output.next) {
        const { id, next } = created.output;
        goalLoop.update((loop) => scheduled(loop, id, next));
        return;
      }
      const removed = toolResultFrom(observed, cancel_schedule);
      if (removed && observed?.input && typeof observed.input === "object") {
        const id = (observed.input as { id?: unknown }).id;
        if (typeof id === "string") goalLoop.update((loop) => cancelled(loop, id));
      }
    },
    "turn.settled"(event, ctx) {
      if (event.data.outcome !== "completed" || !inGoalThread(ctx.channel)) return;
      const result = afterTurn(goalLoop.get(), ctx.now);
      goalLoop.update(() => result.loop);
      if (result.kind === "nudge") ctx.continue(NUDGE);
      if (result.kind === "give-up") {
        console.warn("Goal thread ended without a scheduled check-in", {
          sessionId: ctx.session.id,
        });
      }
    },
  },
});
