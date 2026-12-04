import { appendTaskContext, workingTaskIds } from "#execution/tasks/model-step.js";
import { renderFinalOutputWhileWorkingError } from "#execution/tasks/render.js";
import { readTaskTable, takeTaskResults, writeTaskTable } from "#execution/tasks/table.js";
import { toolModelOutputContext } from "#execution/tool-port/tool-model-output.js";
import type { TaskPort } from "#harness/ports.js";

export function createExecutionTaskPort(): TaskPort {
  return {
    clearUnreadResults(session) {
      const unread = takeTaskResults(readTaskTable(session.state)).table;
      return writeTaskTable(session, unread);
    },
    workingTaskIds,
    appendTaskContext(input) {
      return appendTaskContext({
        ...input,
        outputContext: toolModelOutputContext,
      });
    },
    renderFinalOutputWhileWorkingError,
  };
}
