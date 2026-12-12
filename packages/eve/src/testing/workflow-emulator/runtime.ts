import type { SessionRuntimeConfig } from "#execution/initial-entry.js";
import type { LocalRuntimeOptions } from "#hosts/local/runtime.js";
import {
  type StepBoundary,
  workflowStepBoundary,
} from "#testing/workflow-emulator/step-boundary-codec.js";
import { batchedDeliveries } from "./deliveries.js";
import {
  createWorkflowEmulatorRuntime,
  type EmulatorRuntime,
  type LocalStep,
  type StepHost,
} from "./emulator-runtime.js";
import { createStepAttempts, type StepAttempts } from "./step-attempts.js";
import { acrossStepBoundary } from "./step-boundary.js";

export type { EmulatorRuntime, LocalStep, StepHost };
export type DeliveryTiming = "immediate" | "batched";

export interface WorkflowEmulatorOptions extends LocalRuntimeOptions {
  readonly stepBoundary?: StepBoundary;
  readonly stepAttempts?: StepAttempts;
  readonly deliveries?: DeliveryTiming;
  readonly stepHost?: StepHost;
}

export function workflowStepHost(options: WorkflowEmulatorOptions = {}): StepHost {
  const boundary = options.stepBoundary ?? workflowStepBoundary;
  const attempts = options.stepAttempts ?? createStepAttempts();
  const cross = <T>(value: T) => acrossStepBoundary(boundary, value);
  return {
    cross,
    attempt: attempts.current,
    run: async (step, input, sessionWritable, body) =>
      await cross(
        await attempts.run(
          step,
          async (attempt) => ({
            input: await cross(input),
            writable: attempts.writable(attempt, sessionWritable),
          }),
          ({ input: crossed, writable }) => body(crossed, writable),
        ),
      ),
    ...(options.deliveries !== "immediate" && { deliveries: batchedDeliveries() }),
  };
}

export function createTestInProcessRuntime(
  config: SessionRuntimeConfig,
  options: WorkflowEmulatorOptions = {},
): EmulatorRuntime {
  const {
    stepBoundary: _boundary,
    stepAttempts: _attempts,
    deliveries: _deliveries,
    stepHost,
    ...rest
  } = options;
  return createWorkflowEmulatorRuntime(config, {
    ...rest,
    stepHost: stepHost ?? workflowStepHost(options),
  });
}
