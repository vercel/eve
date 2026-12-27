import { getWorkflowMetadata, setAttributes } from "@workflow/core";
import {
  EVE_DIRECT_REPLY_ATTRIBUTE,
  EVE_HANDOFF_PORTAL_ATTRIBUTE,
  EVE_PREWARM_ATTRIBUTE,
  EVE_SESSION_ATTRIBUTE,
  EVE_VERSION_ATTRIBUTE,
} from "#execution/eve-workflow-attributes.js";
import { traceSessionHandover } from "#hosts/workflow/session/handover-tracing.js";
import { turnStepOn, type SessionStepHost } from "#execution/session/turn-step.js";
import type {
  SessionOwnerAttributeSeed,
  TurnStepInput,
  TurnStepResult,
} from "#execution/session/turn-step-types.js";
import { workflowHost } from "#hosts/workflow/host/host.js";
import { startWorkflowToolRun } from "#hosts/workflow/host/start-run.js";
import { resolveWorkflowCallbackBaseUrl } from "#execution/workflow-callback-url.js";
import { getWorld } from "#hosts/workflow/runtime/runtime.js";
import { createWorkflowRuntime } from "#hosts/workflow/runtime/workflow-runtime.js";
import { workflowToolStubs } from "#hosts/workflow/host/tool-stubs.js";
import { setEveAttributes } from "#hosts/workflow/runtime/emit-attributes.js";
import { abortOrCancelPortal } from "#hosts/workflow/session-inbox/portal.js";
import { installedEveVersion } from "#hosts/workflow/session-inbox/runnable-owner.js";
import type { AgentWorkflowRetentionDefinition } from "#shared/agent-definition.js";
import { normalizeEveAttributes, type EveAttributeValue } from "#shared/normalize-attributes.js";

function workflowStepHost(retention?: AgentWorkflowRetentionDefinition): SessionStepHost {
  let callbackBaseUrl: string | undefined;
  try {
    const metadata = getWorkflowMetadata();
    if (typeof metadata.url === "string")
      callbackBaseUrl = resolveWorkflowCallbackBaseUrl(metadata.url);
  } catch {}
  return {
    callbackBaseUrl,
    createRuntime: createWorkflowRuntime,
    setAttributes: setEveAttributes,
    startWorkflowRun:
      retention === undefined
        ? startWorkflowToolRun
        : (runInput) => startWorkflowToolRun(runInput, { retention }),
    toolStubs: workflowToolStubs,
    deliver: (to, payload) => workflowHost.deliver(to, payload),
  };
}

function missingSessionOwnerAttributes(
  seed: SessionOwnerAttributeSeed,
): Record<string, EveAttributeValue> | undefined {
  const currentVersion = installedEveVersion();
  if (seed.sessionIdStamped !== true) {
    return {
      [EVE_SESSION_ATTRIBUTE]: seed.sessionId,
      [EVE_DIRECT_REPLY_ATTRIBUTE]: "1",
      [EVE_HANDOFF_PORTAL_ATTRIBUTE]: "1",
      [EVE_PREWARM_ATTRIBUTE]: "1",
      [EVE_VERSION_ATTRIBUTE]: currentVersion,
    };
  }
  if (seed.sourceEveVersion !== currentVersion) {
    return { [EVE_VERSION_ATTRIBUTE]: currentVersion };
  }
  return undefined;
}

async function writeOwnerAttributes(attrs: Record<string, EveAttributeValue>): Promise<boolean> {
  const normalized = normalizeEveAttributes(attrs);
  if (Object.keys(normalized).length === 0) return true;
  try {
    await setAttributes(normalized, { allowReservedAttributes: true });
    return true;
  } catch {
    return false;
  }
}

export async function turnStep(input: TurnStepInput): Promise<TurnStepResult> {
  "use step";
  const ownerAttrs =
    input.ensureSessionOwnerAttributes === undefined
      ? undefined
      : missingSessionOwnerAttributes(input.ensureSessionOwnerAttributes);
  const ownerWrite = ownerAttrs === undefined ? undefined : writeOwnerAttributes(ownerAttrs);
  const portalAborts =
    input.abortPortals !== undefined && input.abortPortals.length > 0
      ? getWorld()
          .then((world) =>
            Promise.allSettled(
              input.abortPortals!.map((portal) => abortOrCancelPortal(world, portal)),
            ),
          )
          .catch(() => {})
      : undefined;
  if (input.handover !== undefined) {
    traceSessionHandover(
      "inbox_unblocked",
      input.sessionState.sessionId,
      input.handover.attemptKey,
      {
        "eve.handoff.buffered_payload_count": input.handover.payloadCount,
        "eve.handoff.applied_at_ms": input.handover.appliedAtMs,
        "eve.handoff.applied_at_clock": "workflow",
      },
    );
  }
  try {
    const result = await turnStepOn(workflowStepHost(input.retention))(input);
    const synced =
      ownerWrite !== undefined
        ? await ownerWrite
        : input.ensureSessionOwnerAttributes !== undefined;
    return synced ? { ...result, ownerAttributesSynced: true as const } : result;
  } finally {
    await Promise.allSettled([ownerWrite, portalAborts]);
  }
}
