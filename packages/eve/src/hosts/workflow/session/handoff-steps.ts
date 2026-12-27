import {
  HookConflictError,
  HookNotFoundError,
  START_HOOK_ADMISSION_DISABLED,
  START_HOOK_ADMISSION_REJECTED,
  WorkflowRunNotFoundError,
  WorkflowWorldError,
} from "@workflow/errors";
import type { SessionHandoverPayload } from "#execution/session-inbox/inbox.js";
import { findSessionHookHolder } from "#hosts/workflow/session-inbox/owner.js";
import { abortOrCancelPortal } from "#hosts/workflow/session-inbox/portal.js";
import { mapConcurrent } from "#shared/map-concurrent.js";
import { sessionCommandHookToken, sessionInboxHookToken } from "#shared/session-inbox-address.js";
import {
  deserializeContext,
  IncompatibleStateLayoutError,
} from "#execution/session/serialize-context.js";
import type { SessionCheckpointMigration } from "#backcompat/checkpoints/checkpoint-migrations.js";
import {
  isSessionStateIdleForHandoff,
  validateCheckpointIdleState,
  validateCheckpointTimeout,
} from "#hosts/workflow/session/handoff-state.js";
import { type SessionOwnerActivation } from "#hosts/workflow/session/handoff.js";
import {
  SESSION_CHECKPOINT_VERSION,
  type SessionCheckpoint,
} from "#execution/session/checkpoint.js";
import { createLogger } from "#context/logging.js";
import { isOwnerDeploymentDeletedError } from "#execution/session-events/owner-deployment-deleted.js";
import {
  cancelRun,
  getWorld,
  resumeHook,
  type StartOptionsWithoutDeploymentId,
} from "#hosts/workflow/runtime/runtime.js";
import { resolveCurrentDeploymentId } from "#hosts/workflow/runtime/start-claim.js";
import { isHookConflictError } from "#hosts/workflow/runtime/hook-ownership.js";
import { isRunInactive } from "#shared/run-errors.js";
import {
  hasRunEnded,
  startWorkflowOnDeployment,
} from "#hosts/workflow/runtime/workflow-runtime.js";
import { workflowEntryReference } from "#hosts/workflow/runtime/workflow-references.js";
import {
  handoffLeaseToken,
  SESSION_HANDOFF_VERSION,
  type HandoffPortalHookHandle,
  type HandoffPortalTransferMessage,
  type HandoffWorkflowEntryInput,
  type SessionHandoffStart,
} from "#execution/session/entry-input.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import {
  EVE_DIRECT_REPLY_ATTRIBUTE,
  EVE_HANDOFF_PORTAL_ATTRIBUTE,
  EVE_SESSION_ATTRIBUTE,
  EVE_VERSION_ATTRIBUTE,
  EVE_PREWARM_ATTRIBUTE,
} from "#execution/eve-workflow-attributes.js";
import { sessionAgent } from "#definitions/agent.js";
import { traceSessionHandover } from "#hosts/workflow/session/handover-tracing.js";
import { readSessionStreamTailIndex } from "#execution/session-event-stream.js";
import { stopRuns } from "#execution/stop-runs.js";
import type { WorkflowRunAddress } from "#context/core-host.js";
import { DEPLOYMENT_HANDOFF_TASK_END_REASON } from "#execution/tools/workflow/continuation-state.js";

const log = createLogger("execution.handoff");
const PORTAL_DELIVERY_RETRY_DELAYS_MS = [100, 200] as const;
const PORTAL_FRESH_WINDOW_MS = 5_000;

async function abortPortalsBestEffort(
  portals: readonly HandoffPortalHookHandle[] | undefined,
): Promise<void> {
  if (portals === undefined || portals.length === 0) return;
  try {
    const world = await getWorld();
    await Promise.allSettled(portals.map((portal) => abortOrCancelPortal(world, portal)));
  } catch {}
}

export type PortalDeliveryInput = SessionHandoffStart & {
  readonly abortPortals?: readonly HandoffPortalHookHandle[];
  readonly activationToken: string;
  readonly anchorRunId: string;
  readonly attemptKey: string;
  readonly checkpoint: SessionCheckpoint;
  readonly hookTokens: readonly string[];
  readonly portal: HandoffPortalHookHandle;
  readonly sessionWritable: WritableStream<Uint8Array>;
  readonly sourceRunId: string;
};

export type PortalDeliveryResult =
  | { readonly kind: "delivered"; readonly runId: string }
  | { readonly kind: "not-idle" }
  | { readonly kind: "portal-gone" };

export async function deliverHandoffPortalStep(
  input: PortalDeliveryInput,
): Promise<PortalDeliveryResult> {
  "use step";
  const {
    abortPortals,
    activationToken,
    anchorRunId,
    attemptKey,
    checkpoint,
    hookTokens,
    portal,
    sessionWritable,
    sourceRunId,
    ...start
  } = input;
  const extraAborts = abortPortalsBestEffort(abortPortals);
  try {
    if (!isSessionStateIdleForHandoff(checkpoint)) return { kind: "not-idle" };
    const message: HandoffPortalTransferMessage = {
      ...start,
      activationToken,
      attemptKey,
      checkpoint,
      handoffVersion: SESSION_HANDOFF_VERSION,
      hookTokens,
      kind: "transfer",
      sessionId: anchorRunId,
      sessionWritable,
      sourceEveVersion: resolveInstalledPackageInfo().version,
      sourceRunId,
    };
    const createdAtMs =
      portal.createdAt instanceof Date
        ? portal.createdAt.getTime()
        : new Date(portal.createdAt).getTime();
    for (let attempt = 0; ; attempt++) {
      try {
        await resumeHook(portal, message);
        return { kind: "delivered", runId: portal.runId };
      } catch (error) {
        const transientNotYetVisible =
          HookNotFoundError.is(error) || WorkflowRunNotFoundError.is(error);
        const retryDelayMs = PORTAL_DELIVERY_RETRY_DELAYS_MS[attempt];
        if (
          transientNotYetVisible &&
          retryDelayMs !== undefined &&
          Number.isFinite(createdAtMs) &&
          Date.now() - createdAtMs < PORTAL_FRESH_WINDOW_MS
        ) {
          await new Promise<void>((resolve) => setTimeout(resolve, retryDelayMs));
          continue;
        }
        if (HookNotFoundError.is(error) || isRunInactive(error)) return { kind: "portal-gone" };
        throw error;
      }
    }
  } finally {
    await extraAborts;
  }
}
deliverHandoffPortalStep.maxRetries = 0;

export async function abortHandoffPortalStep(input: {
  readonly portal: HandoffPortalHookHandle;
}): Promise<void> {
  "use step";
  await abortOrCancelPortal(await getWorld(), input.portal);
}

export async function abortHandoffPortalsStep(input: {
  readonly portals: readonly HandoffPortalHookHandle[];
}): Promise<void> {
  "use step";
  await abortPortalsBestEffort(input.portals);
}

export type SuccessorStartInput = SessionHandoffStart & {
  readonly abortPortal?: HandoffPortalHookHandle;
  readonly abortPortals?: readonly HandoffPortalHookHandle[];
  readonly activationToken: string;
  readonly anchorRunId: string;
  readonly attemptKey: string;
  readonly checkpoint: SessionCheckpoint;
  readonly hookTokens: readonly string[];
  readonly sessionWritable: WritableStream<Uint8Array>;
  readonly sourceRunId: string;
  readonly targetDeploymentId: string;
};

export type SuccessorStart =
  | { readonly kind: "not-idle" }
  | { readonly kind: "unsupported" }
  | { readonly kind: "started"; readonly runId: string };

function isStartHookPreAdmissionRefusal(error: unknown): boolean {
  if (!WorkflowWorldError.is(error)) return false;
  if (
    error.code === START_HOOK_ADMISSION_REJECTED ||
    error.code === START_HOOK_ADMISSION_DISABLED
  ) {
    return true;
  }
  return (
    (error.code === "WORLD_CONTRACT_ERROR" || error.code === "TIMEOUT") &&
    error.message.includes("start({ hook") &&
    error.message.includes("No run was created")
  );
}

export async function startSuccessorStep(input: SuccessorStartInput): Promise<SuccessorStart> {
  "use step";
  const {
    abortPortal,
    abortPortals,
    activationToken,
    anchorRunId,
    checkpoint,
    sessionWritable,
    targetDeploymentId,
    ...start
  } = input;
  const portalsToAbort: HandoffPortalHookHandle[] = [
    ...(abortPortal === undefined ? [] : [abortPortal]),
    ...(abortPortals ?? []),
  ];
  const portalAbort = abortPortalsBestEffort(portalsToAbort);
  try {
    const world = await getWorld();
    const { capabilities } = world;
    if (capabilities?.hookForceClaim !== true || capabilities.hookRetention?.active !== true) {
      log.warn("session handoff unavailable: the Workflow world cannot force-claim hooks", {
        sessionId: anchorRunId,
      });
      return { kind: "unsupported" };
    }
    if (!isSessionStateIdleForHandoff(checkpoint)) return { kind: "not-idle" };
    const currentDeploymentId = await resolveCurrentDeploymentId(world);
    const isSameDeployment =
      currentDeploymentId !== undefined && targetDeploymentId === currentDeploymentId;
    const sourceEveVersion = resolveInstalledPackageInfo().version;
    const baseOptions: StartOptionsWithoutDeploymentId = {
      attributes: {
        [EVE_SESSION_ATTRIBUTE]: anchorRunId,
        [EVE_DIRECT_REPLY_ATTRIBUTE]: "1",
        ...(isSameDeployment && { [EVE_HANDOFF_PORTAL_ATTRIBUTE]: "1" }),
        [EVE_PREWARM_ATTRIBUTE]: "1",
      },
      ...(checkpoint.retention !== undefined && { experimental_retention: checkpoint.retention }),
    };
    const workflowInputBase: HandoffWorkflowEntryInput = {
      ...start,
      activationToken,
      checkpoint,
      handoffVersion: SESSION_HANDOFF_VERSION,
      kind: "handoff",
      ownerDeploymentId: targetDeploymentId,
      sessionWritable,
      sessionId: anchorRunId,
      sourceEveVersion,
    };
    if (isSameDeployment && capabilities.atomicStartHook?.active === true) {
      try {
        const run = await startWorkflowOnDeployment(
          workflowEntryReference,
          [{ ...workflowInputBase, leaseClaimedAtStart: true }],
          targetDeploymentId,
          {
            ...baseOptions,
            hook: { minRetention: "7d", token: handoffLeaseToken(start.attemptKey) },
          },
        );
        return { kind: "started", runId: run.runId };
      } catch (error) {
        if (HookConflictError.is(error) || isHookConflictError(error)) {
          const conflictingRunId = error.conflictingRunId;
          if (typeof conflictingRunId === "string") {
            if (conflictingRunId === start.sourceRunId) return { kind: "not-idle" };
            return { kind: "started", runId: conflictingRunId };
          }
          throw error;
        }
        if (!isStartHookPreAdmissionRefusal(error)) throw error;
      }
    }
    const run = await startWorkflowOnDeployment(
      workflowEntryReference,
      [{ ...workflowInputBase, leaseClaimedAtStart: false }],
      targetDeploymentId,
      baseOptions,
    );
    return { kind: "started", runId: run.runId };
  } finally {
    await portalAbort;
  }
}
startSuccessorStep.maxRetries = 0;

export async function verifySourceAddressesStep(input: {
  readonly hookTokens: readonly string[];
  readonly sourceRunId: string;
}): Promise<boolean> {
  "use step";
  return await holdsEveryAddress({ hookTokens: input.hookTokens, runId: input.sourceRunId });
}

export async function hasRunEndedStep(input: { readonly runId: string }): Promise<boolean> {
  "use step";
  return await hasRunEnded(input.runId);
}

export type SessionCheckpointValidation =
  | { readonly kind: "valid" }
  | { readonly kind: "incompatible"; readonly reason: "checkpoint-version" }
  | { readonly kind: "source-gone" };

export async function prepareSuccessorStep(input: {
  readonly migration: Exclude<SessionCheckpointMigration, { readonly kind: "busy" }>;
  readonly sessionId: string;
  readonly source: { readonly runId: string; readonly hookTokens: readonly string[] };
}): Promise<SessionCheckpointValidation> {
  "use step";
  const { migration } = input;
  const unreadable = (detail: string): SessionCheckpointValidation => {
    log.warn("session handoff refused: this deployment cannot read the checkpoint", {
      detail,
      readableCheckpointVersion: SESSION_CHECKPOINT_VERSION,
      sessionId: input.sessionId,
    });
    return { kind: "incompatible", reason: "checkpoint-version" };
  };
  if (migration.kind === "incompatible") return unreadable(migration.detail);
  const refuse = (detail: string): SessionCheckpointValidation => {
    if (migration.kind === "pre-v27") return unreadable(detail);
    throw new Error(detail);
  };
  const checkpoint =
    migration.kind === "pre-v27" ? migration.imported.checkpoint : migration.checkpoint;
  const timeoutError = validateCheckpointTimeout(checkpoint);
  if (timeoutError !== undefined) return refuse(timeoutError);
  let context: Awaited<ReturnType<typeof deserializeContext>>;
  try {
    context = await deserializeContext(checkpoint.serializedContext);
  } catch (error) {
    if (error instanceof IncompatibleStateLayoutError) return unreadable(error.message);
    throw error;
  }
  sessionAgent(context);
  const idleError = validateCheckpointIdleState(checkpoint);
  if (idleError !== undefined) return refuse(idleError);
  if (!(await holdsEveryAddress(input.source))) return { kind: "source-gone" };
  await recordSessionOwner(input.sessionId);
  if (migration.kind === "pre-v27")
    log.info("session handoff accepted from an owner before v27", { sessionId: input.sessionId });
  return { kind: "valid" };
}

async function holdsEveryAddress(source: {
  readonly runId: string;
  readonly hookTokens: readonly string[];
}): Promise<boolean> {
  const holders = await mapConcurrent(
    source.hookTokens,
    (token) => findSessionHookHolder(sessionInboxHookToken(token)),
    16,
  );
  return holders.every((holder) => holder?.runId === source.runId);
}

export async function reportSessionHandoffRetainedStep(input: {
  readonly error?: string;
  readonly reason: "activation-failed" | "checkpoint-incompatible";
  readonly sessionId: string;
  readonly sourceDeploymentId: string;
  readonly targetDeploymentId: string;
}): Promise<void> {
  "use step";
  log.warn("session handoff failed; the current owner keeps the session", {
    ...input,
    checkpointVersion: SESSION_CHECKPOINT_VERSION,
  });
}

export async function recordSessionOwnerStep(input: { readonly sessionId: string }): Promise<void> {
  "use step";
  await recordSessionOwner(input.sessionId);
}

async function recordSessionOwner(sessionId: string): Promise<void> {
  const { setAttributes } = await import("@workflow/core");
  await setAttributes(
    {
      [EVE_SESSION_ATTRIBUTE]: sessionId,
      [EVE_DIRECT_REPLY_ATTRIBUTE]: "1",
      [EVE_HANDOFF_PORTAL_ATTRIBUTE]: "1",
      [EVE_PREWARM_ATTRIBUTE]: "1",
      [EVE_VERSION_ATTRIBUTE]: resolveInstalledPackageInfo().version,
    },
    { allowReservedAttributes: true },
  );
}

export async function signalSessionOwnerActivationStep(input: {
  readonly activation: SessionOwnerActivation;
  readonly detail?: string;
  readonly sessionId?: string;
  readonly token: string;
}): Promise<void> {
  "use step";
  if (input.activation.kind === "incompatible" && input.detail !== undefined) {
    log.warn("session handoff refused: this deployment cannot read the checkpoint", {
      detail: input.detail,
      readableCheckpointVersion: SESSION_CHECKPOINT_VERSION,
      sessionId: input.sessionId,
    });
  }
  try {
    await resumeHook(input.token, input.activation);
  } catch (error) {
    if (!HookNotFoundError.is(error)) throw error;
  }
}

export async function reportSessionTakenOverOutsideAttemptStep(input: {
  readonly sessionId: string;
}): Promise<void> {
  "use step";
  log.error("session taken over with no handoff attempt open; this run leaves without finalizing", {
    sessionId: input.sessionId,
  });
}

export async function reportHandoverPartStuckStep(input: {
  readonly attemptKey: string;
  readonly error: string | undefined;
  readonly failures: number;
  readonly index: number;
  readonly sessionId: string;
}): Promise<void> {
  "use step";
  log.warn("session handover part keeps failing; the previous owner keeps retrying", input);
}

export async function sendSessionHandoverPartStep(input: {
  readonly bufferedPayloadCount: number;
  readonly part: Omit<SessionHandoverPayload, "kind">;
  readonly sessionId: string;
}): Promise<"delivered" | "session-ended"> {
  "use step";
  const attributes = {
    "eve.handoff.buffered_payload_count": input.bufferedPayloadCount,
    "eve.handoff.part_index": input.part.index,
  };
  if (input.part.index === 0) {
    traceSessionHandover("forwarding_started", input.sessionId, input.part.attemptKey, attributes);
  }
  try {
    const hook = await resumeHook(sessionInboxHookToken(sessionCommandHookToken(input.sessionId)), {
      ...input.part,
      kind: "handover",
    } satisfies SessionHandoverPayload);
    traceSessionHandover(
      input.part.final === true ? "final_submitted" : "part_submitted",
      input.sessionId,
      input.part.attemptKey,
      { ...attributes, "eve.handoff.destination_run_id": hook.runId },
    );
    return "delivered";
  } catch (error) {
    if (HookNotFoundError.is(error)) return "session-ended";
    throw error;
  }
}

export async function signalSessionAnchorStep(input: {
  readonly result: { readonly output: unknown };
  readonly sessionId?: string;
  readonly token: string;
}): Promise<void> {
  "use step";
  let anchorRunId =
    input.sessionId ??
    (input.token.endsWith(":anchor") ? input.token.slice(0, -":anchor".length) : undefined);
  let deploymentDeleted = false;
  try {
    const hook = await resumeHook(input.token, input.result);
    anchorRunId ??= hook.runId;
    const world = await getWorld();
    if (world.getEncryptionKeyForRun !== undefined) {
      try {
        const deploymentId =
          hook.resumeContext?.deploymentId ??
          (await world.runs.get(hook.runId, { resolveData: "none" })).deploymentId;
        await world.getEncryptionKeyForRun(hook.runId, { deploymentId });
      } catch (error) {
        if (isOwnerDeploymentDeletedError(error)) deploymentDeleted = true;
      }
    }
  } catch (error) {
    if (HookNotFoundError.is(error)) return;
    if (!isOwnerDeploymentDeletedError(error)) throw error;
    deploymentDeleted = true;
  }
  if (!deploymentDeleted) return;
  if (anchorRunId !== undefined && anchorRunId.length > 0) {
    try {
      await cancelRun(await getWorld(), anchorRunId, {
        cancelReason: "Session ended: its deployment was retired",
      });
    } catch (cancelError) {
      if (!isRunInactive(cancelError)) throw cancelError;
    }
  }
  log.warn("cancelled session anchor whose deployment was deleted", {
    anchorRunId,
    token: input.token,
  });
}

export async function readSessionStreamTailStep(input: {
  readonly sessionId: string;
}): Promise<number> {
  "use step";
  return await readSessionStreamTailIndex(input.sessionId);
}

export async function endRetiredTaskRunsStep(input: {
  readonly runs: readonly WorkflowRunAddress[];
  readonly sessionId: string;
}): Promise<void> {
  "use step";
  log.info("ending task runs retired by a session handoff", {
    runIds: input.runs.map((run) => run.runId),
    sessionId: input.sessionId,
  });
  await stopRuns(
    input.runs.map((run) => ({ ends: true, run })),
    { kind: "end", reason: DEPLOYMENT_HANDOFF_TASK_END_REASON },
    { waitForEnd: false },
  );
}
