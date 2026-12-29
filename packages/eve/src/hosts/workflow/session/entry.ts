import { HookNotFoundError } from "@workflow/errors";
import { adoptLegacyV30SessionIntoWorldActorStep } from "#backcompat/v30-handoff/adopt-world-actor.js";
import {
  isLegacyV30HandoffEntry,
  type LegacyV30HandoffInput,
} from "#backcompat/v30-handoff/index.js";
import type { WorkflowEntryResult } from "#execution/session/entry-input.js";
import { resumeHook } from "#hosts/workflow/runtime/runtime.js";

export type WorkflowSessionEntryInput = LegacyV30HandoffInput;

export async function workflowEntry(
  input: WorkflowSessionEntryInput,
): Promise<WorkflowEntryResult> {
  "use workflow";

  if (isLegacyV30HandoffEntry(input)) {
    await runAdoptLegacyV30SessionStep(input);
  }
  return { output: "" };
}

async function runAdoptLegacyV30SessionStep(input: LegacyV30HandoffInput): Promise<void> {
  "use step";

  await adoptLegacyV30SessionIntoWorldActorStep(input, {
    resumeHook: async (token, payload) => {
      try {
        await resumeHook(token, payload);
      } catch (error) {
        if (HookNotFoundError.is(error)) return;
        throw error;
      }
    },
  });
}
