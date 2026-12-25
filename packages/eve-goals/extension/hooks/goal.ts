import { resolveGoalsHost } from "../lib/default-host.ts";
import { createGoalHook } from "../lib/goal-hook.ts";

export default createGoalHook(() => resolveGoalsHost().enforcement);
