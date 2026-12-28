import goals from "@eve/goals";
import { createLocalGoalsHost } from "@eve/goals/host";
import { createMemoryGoalStore } from "@eve/goals/stores/memory";

export default goals({
  host: createLocalGoalsHost({ store: createMemoryGoalStore() }),
});
