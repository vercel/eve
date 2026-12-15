import { defaultKernelSubsystems } from "#execution/core/kernel-host.js";
import {
  runCoreStepWithSubsystems,
  type CoreStepInput,
  type CoreStepResult,
} from "#execution/core/model-call-batching.js";

export {
  AnswerRespondersKey,
  runBareCoreStep,
  stripResponderSteerInput,
  type CoreControl,
  type CoreSnapshot,
  type CoreStepInput,
  type CoreStepResult,
  type CoreStop,
} from "#execution/core/model-call-batching.js";

export function runCoreStep(input: CoreStepInput): Promise<CoreStepResult> {
  return runCoreStepWithSubsystems(input, defaultKernelSubsystems);
}
