import { HookNotFoundError } from "@workflow/errors";
import { createLogger } from "#context/logging.js";
import {
  EVE_DIRECT_REPLY_ATTRIBUTE,
  EVE_SESSION_ATTRIBUTE,
} from "#execution/eve-workflow-attributes.js";
import type { SessionInboxPayload } from "#execution/session-inbox/inbox.js";
import { getHookByToken, getWorld, resumeHook } from "#hosts/workflow/runtime/runtime.js";
import { startWorkflowOnDeployment } from "#hosts/workflow/runtime/workflow-runtime.js";
import { workflowEntryReference } from "#hosts/workflow/runtime/workflow-references.js";
import type { AgentWorkflowRetentionDefinition } from "#shared/agent-definition.js";
import { resolveServingCodeRevision } from "#shared/code-revision.js";
import { toErrorMessage } from "#shared/errors.js";
import { sessionCommandHookToken, sessionInboxHookToken } from "#shared/session-inbox-address.js";
import type { WorkflowUpgradeInput } from "#hosts/workflow/session/code-upgrade.js";

const log = /*#__PURE__*/ createLogger("workflow.code-upgrade");

function supportsCodeUpgradeTransfer(world: unknown): boolean {
  const capabilities = (
    world as {
      readonly capabilities?: {
        readonly hookForceClaim?: boolean;
        readonly hookRetention?: { readonly active?: boolean };
      };
    }
  )?.capabilities;
  return capabilities?.hookForceClaim === true && capabilities?.hookRetention?.active === true;
}

export async function startCodeUpgradeSuccessorStep(input: {
  readonly retention?: AgentWorkflowRetentionDefinition;
  readonly targetRevision: string;
  readonly upgrade: WorkflowUpgradeInput;
}): Promise<{ readonly kind: "started"; readonly runId: string } | { readonly kind: "retained" }> {
  "use step";
  const currentRevision = resolveServingCodeRevision();
  if (currentRevision === undefined || input.targetRevision === currentRevision) {
    return { kind: "retained" };
  }
  try {
    const world = await getWorld();
    if (!supportsCodeUpgradeTransfer(world)) return { kind: "retained" };
    const run = await startWorkflowOnDeployment(
      workflowEntryReference,
      [{ upgrade: input.upgrade }],
      input.targetRevision,
      {
        allowReservedAttributes: true,
        attributes: {
          [EVE_DIRECT_REPLY_ATTRIBUTE]: "1",
          [EVE_SESSION_ATTRIBUTE]: input.upgrade.sessionId,
        },
        ...(input.retention !== undefined && { experimental_retention: input.retention }),
      },
    );
    return { kind: "started", runId: run.runId };
  } catch (error) {
    log.warn("failed to start code upgrade successor", {
      error: toErrorMessage(error),
      sessionId: input.upgrade.sessionId,
      targetRevision: input.targetRevision,
    });
    return { kind: "retained" };
  }
}
startCodeUpgradeSuccessorStep.maxRetries = 0;

export async function isCodeUpgradeConfirmOpenStep(token: string): Promise<boolean> {
  "use step";
  try {
    await getHookByToken(token);
    return true;
  } catch (error) {
    if (HookNotFoundError.is(error)) return false;
    throw error;
  }
}

export async function resumeCodeUpgradeHookStep(token: string, payload: unknown): Promise<void> {
  "use step";
  try {
    await resumeHook(token, payload);
  } catch (error) {
    if (HookNotFoundError.is(error)) return;
    throw error;
  }
}

export async function forwardCodeUpgradePayloadsStep(input: {
  readonly payloads: readonly SessionInboxPayload[];
  readonly sessionId: string;
}): Promise<void> {
  "use step";
  const token = sessionInboxHookToken(sessionCommandHookToken(input.sessionId));
  for (const payload of input.payloads) {
    try {
      await resumeHook(token, payload);
    } catch (error) {
      if (HookNotFoundError.is(error)) return;
      throw error;
    }
  }
}
