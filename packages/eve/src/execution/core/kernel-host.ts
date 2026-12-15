import { defaultCompactionPort } from "#execution/compaction/control.js";
import { defaultBackgroundTasksPort } from "#execution/core/background-tasks.js";
import {
  clearSession,
  createBareKernel,
  type CoreStepSubsystems,
} from "#execution/core/model-call-batching.js";
import { defaultHitlPort } from "#execution/hitl/intake.js";
import type { KernelConfig, StepFn } from "#harness/types.js";

export { clearSession, createBareKernel };

export const defaultKernelSubsystems: Required<CoreStepSubsystems> = {
  backgroundTasks: defaultBackgroundTasksPort,
  compaction: defaultCompactionPort,
  hitl: defaultHitlPort,
};

export function createKernel(config: KernelConfig): StepFn {
  return createBareKernel({
    ...defaultKernelSubsystems,
    ...config,
  });
}
