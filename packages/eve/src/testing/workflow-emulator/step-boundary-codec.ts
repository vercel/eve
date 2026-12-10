import {
  dehydrateStepArguments,
  hydrateStepArguments,
} from "#compiled/@workflow/core/serialization.js";

export interface Crossing {
  readonly carried: unknown;
}

export interface StepBoundary {
  send(value: unknown): Promise<Crossing>;
  receive(crossing: Crossing): Promise<unknown>;
}

const IN_PROCESS_RUN_ID = "in-process";

export const workflowStepBoundary: StepBoundary = {
  send: async (value) => ({
    carried: await dehydrateStepArguments(value, IN_PROCESS_RUN_ID, undefined),
  }),
  receive: async ({ carried }) => await hydrateStepArguments(carried, IN_PROCESS_RUN_ID, undefined),
};
