import { getWritable } from "@workflow/core";
import { HookNotFoundError } from "@workflow/errors";
import { adoptLegacyV30SessionIntoWorldActorStep } from "#backcompat/v30-handoff/adopt-world-actor.js";
import {
  isLegacyV30HandoffEntry,
  type LegacyV30HandoffInput,
} from "#backcompat/v30-handoff/index.js";
import type { WorkflowEntryInput, WorkflowEntryResult } from "#execution/session/entry-input.js";
import type { InitialOwnerPorts } from "#execution/session/owner-boot.js";
import { settleContinuationConflictStep } from "#hosts/workflow/runtime/continuation-conflict-step.js";
import { resumeHook } from "#hosts/workflow/runtime/runtime.js";
import { createSessionTimeoutControl } from "#hosts/workflow/session/timeout-control.js";
import {
  workflowInboxTransport,
  type SessionHook,
} from "#hosts/workflow/session-inbox/workflow-transport.js";

export type WorkflowSessionEntryInput =
  | WorkflowEntryInput
  | { readonly upgrade: unknown }
  | LegacyV30HandoffInput;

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

export function workflowOwnerPorts(sessionId: string): InitialOwnerPorts<SessionHook> {
  return {
    sessionWritable: getWritable<Uint8Array>(),
    inboxTransport: workflowInboxTransport(sessionId),
    timeouts: createSessionTimeoutControl,
    settleContinuationConflict: (conflict) => settleContinuationConflictStep(conflict),
  };
}
