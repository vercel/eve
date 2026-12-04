import type { ModelPort } from "#harness/ports.js";
import { runModelStep } from "#execution/model-port/call/run.js";
import { repairToolHistory } from "#execution/model-port/tool-history-repair.js";

export function createExecutionModelPort(): ModelPort {
  return {
    runModelStep,
    repairToolHistory,
  };
}
