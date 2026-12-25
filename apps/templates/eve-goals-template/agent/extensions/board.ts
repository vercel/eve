import board from "@eve/board";
import { GOALS_CHANNEL } from "../lib/config.ts";

// Each thread in the goals channel is one goal. A watch on the channel wakes
// the agent in a thread when a person replies or a check-in it scheduled posts.
export default board({
  profile: "goals",
  can: { [GOALS_CHANNEL]: ["read", "post", "react", "label"] },
});
