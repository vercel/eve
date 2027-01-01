import type { InstrumentationChannel } from "eve/channels";
import { defineState } from "eve/context";
import { GOALS_CHANNEL } from "./config.ts";
import { initialLoop, type GoalLoop } from "./loop.ts";

/** The goal thread's loop state, kept in its watch session. */
export const goalLoop = defineState<GoalLoop>("goal-loop", () => initialLoop);

/** Whether the session runs in a thread of the goals board channel. */
export function inGoalThread(channel: InstrumentationChannel): boolean {
  // Only the board channel reports `boardChannel`: the channel its thread is in.
  return channel.metadata.boardChannel === GOALS_CHANNEL;
}
