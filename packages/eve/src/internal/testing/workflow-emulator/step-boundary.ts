import type { Crossing, StepBoundary } from "#execution/workflow-host/step-boundary.js";

export const structuredCloneBoundary: StepBoundary = {
  send: async (value) => ({ carried: structuredClone(value) }),
  receive: async ({ carried }) => structuredClone(carried),
};

export async function received<T>(boundary: StepBoundary, crossing: Crossing): Promise<T> {
  return (await boundary.receive(crossing)) as T;
}

export async function acrossStepBoundary<T>(boundary: StepBoundary, value: T): Promise<T> {
  return await received<T>(boundary, await boundary.send(value));
}
