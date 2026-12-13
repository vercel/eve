import type { SessionRuntimeConfig } from "#runtime/sessions/session-config.js";
import {
  createLocalRuntime,
  type LocalRuntime,
  type LocalRuntimeOptions,
  type StepHost,
} from "#hosts/local/runtime.js";
import {
  type StepBoundary,
  workflowStepBoundary,
} from "#testing/workflow-emulator/step-boundary-codec.js";
import { batchedDeliveries } from "./deliveries.js";
import { createStepAttempts, type StepAttempts } from "./step-attempts.js";
import { acrossStepBoundary } from "./step-boundary.js";

export type DeliveryTiming = "immediate" | "batched";

export interface WorkflowEmulatorOptions extends Omit<LocalRuntimeOptions, "stepHost"> {
  readonly stepBoundary?: StepBoundary;
  readonly stepAttempts?: StepAttempts;
  readonly deliveries?: DeliveryTiming;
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
): LocalRuntime {
  const {
    stepBoundary: _boundary,
    stepAttempts: _attempts,
    deliveries: _deliveries,
    ...rest
  } = options;
  return createLocalRuntime(config, { ...rest, stepHost: workflowStepHost(options) });
}
