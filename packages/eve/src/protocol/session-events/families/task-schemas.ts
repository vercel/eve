import { z } from "#compiled/zod/index.js";

import { conforming, envelopeOf, errorInfo, id, known } from "../common.js";
import type { TaskEndedData, TaskOutcome, TaskStartedData } from "./task.js";

export const taskSchemas = {
  "task.ended": envelopeOf(
    "task.ended",
    conforming<TaskEndedData>()(
      z.object({
        error: errorInfo.optional(),
        outcome: known<TaskOutcome>(),
        reason: z.string().optional(),
        taskId: id,
      }),
    ),
  ),
  "task.started": envelopeOf(
    "task.started",
    conforming<TaskStartedData>()(
      z.object({
        kind: z.string(),
        name: z.string(),
        startedBy: z.object({ callId: id }),
        taskId: id,
      }),
    ),
  ),
};
