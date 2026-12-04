import type { RuntimeToolResultActionResult } from "#shared/action-types.js";
import type { JsonValue } from "#shared/json.js";
import {
  pendingTaskToolCalls,
  TASK_WAIT_DEFAULT_TIMEOUT_MS,
  type TaskToolCall,
} from "#protocol/task-tools.js";

export { pendingTaskToolCalls, TASK_WAIT_DEFAULT_TIMEOUT_MS, type TaskToolCall };

export type TaskWaitResult =
  | {
      readonly status: "settled";
      readonly settled: readonly {
        readonly id: string;
        readonly status: "completed" | "failed";
      }[];
      readonly working: readonly string[];
    }
  | { readonly status: "timeout" | "interrupt"; readonly working: readonly string[] };

export interface TaskCancelResult {
  readonly resumable: boolean;
  readonly status: "cancelled" | "already_finished";
  readonly tool: string;
}

export function taskToolResult(
  callId: string,
  toolName: string,
  output: JsonValue,
): RuntimeToolResultActionResult {
  return { callId, kind: "tool-result", output, toolName };
}
