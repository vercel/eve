import { HookNotFoundError } from "#compiled/@workflow/errors/index.js";
import type { SessionHandoverPayload } from "#execution/session-inbox/inbox.js";
import { findSessionHookHolder } from "#hosts/workflow/session-inbox/owner.js";
import { mapConcurrent } from "#shared/map-concurrent.js";
import { sessionCommandHookToken, sessionInboxHookToken } from "#shared/session-inbox-address.js";
import { deserializeContext, IncompatibleStateLayoutError } from "#context/serialize.js";
import type { SessionCheckpointMigration } from "#backcompat/checkpoints/checkpoint-migrations.js";
import { readDurableSession } from "#execution/durable-session-read.js";
import {
  unpackSerializedContext,
  unpackSessionState,
} from "#execution/session/compact-state-leaves.js";
import { isSessionStateIdleForHandoff } from "#hosts/workflow/session/handoff-state.js";
import { type SessionOwnerActivation } from "#hosts/workflow/session/handoff.js";
import {
  SESSION_CHECKPOINT_VERSION,
  type SessionCheckpoint,
} from "#execution/session/checkpoint.js";
import { createLogger } from "#context/logging.js";
import { isOwnerDeploymentDeletedError } from "#hosts/workflow/runtime/owner-deployment-deleted.js";
import { cancelRun, getWorld, resumeHook } from "#hosts/workflow/runtime/runtime.js";
import { isRunInactive } from "#shared/run-errors.js";
import {
  hasRunEnded,
  startWorkflowOnDeployment,
} from "#hosts/workflow/runtime/workflow-runtime.js";
import { workflowEntryReference } from "#hosts/workflow/runtime/workflow-references.js";
import {
  SESSION_HANDOFF_VERSION,
  type HandoffWorkflowEntryInput,
  type SessionHandoffStart,
} from "#execution/session/entry-input.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import {
  EVE_DIRECT_REPLY_ATTRIBUTE,
  EVE_SESSION_ATTRIBUTE,
  EVE_VERSION_ATTRIBUTE,
  EVE_PREWARM_ATTRIBUTE,
} from "#execution/eve-workflow-attributes.js";
import { owningSandboxDefinition } from "#runtime/sandbox/registry.js";
import {
  isRetiredSandboxSessionState,
  resolvePersistedSandboxSessionState,
} from "#sandbox/state.js";
import { sessionAgent } from "#definitions/agent.js";
import { getSandboxEnvironmentRuntime } from "#context/sandbox-environment.js";
import { traceSessionHandover } from "#hosts/workflow/session/handover-tracing.js";
import { readSessionStreamTailIndex } from "#execution/session-event-stream.js";
import { stopRuns } from "#execution/stop-runs.js";
import type { TaskRunAddress } from "#execution/tasks/table.js";
import { DEPLOYMENT_HANDOFF_TASK_END_REASON } from "#hosts/workflow/tasks/steps.js";

const log = createLogger("execution.handoff");

export type SuccessorStartInput = SessionHandoffStart & {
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

export async function startSuccessorStep(input: SuccessorStartInput): Promise<SuccessorStart> {
  "use step";
  const {
    activationToken,
    anchorRunId,
    checkpoint,
    sessionWritable,
    targetDeploymentId,
    ...start
  } = input;
  const { capabilities } = await getWorld();
  if (capabilities?.hookForceClaim !== true || capabilities.hookRetention?.active !== true) {
    log.warn("session handoff unavailable: the Workflow world cannot force-claim hooks", {
      sessionId: anchorRunId,
    });
    return { kind: "unsupported" };
  }
  if (!isSessionStateIdleForHandoff(checkpoint)) return { kind: "not-idle" };
  const unpackedSerializedContext = unpackSerializedContext(checkpoint.serializedContext);
  const unpackedSessionState = unpackSessionState(checkpoint.sessionState);
  const unpackedCheckpoint =
    unpackedSerializedContext === checkpoint.serializedContext &&
    unpackedSessionState === checkpoint.sessionState
      ? checkpoint
      : {
          ...checkpoint,
          serializedContext: unpackedSerializedContext,
          sessionState: unpackedSessionState,
        };
  const workflowInput: HandoffWorkflowEntryInput = {
    ...start,
    activationToken,
    checkpoint: unpackedCheckpoint,
    handoffVersion: SESSION_HANDOFF_VERSION,
    kind: "handoff",
    ownerDeploymentId: targetDeploymentId,
    sessionWritable,
    sessionId: anchorRunId,
  };
  const run = await startWorkflowOnDeployment(
    workflowEntryReference,
    [workflowInput],
    targetDeploymentId,
    checkpoint.retention === undefined
      ? undefined
      : { experimental_retention: checkpoint.retention },
  );
  return { kind: "started", runId: run.runId };
}
startSuccessorStep.maxRetries = 0;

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
  const timeout = checkpoint.sessionTimeoutMs;
  if (
    timeout !== false &&
    (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout < 0)
  )
    return refuse("Session checkpoint contains an invalid timeout duration.");
  let context: Awaited<ReturnType<typeof deserializeContext>>;
  try {
    context = await deserializeContext(unpackSerializedContext(checkpoint.serializedContext));
  } catch (error) {
    if (error instanceof IncompatibleStateLayoutError) return unreadable(error.message);
    throw error;
  }
  const agent = sessionAgent(context);
  const session = readDurableSession(unpackSessionState(checkpoint.sessionState));
  const sandboxState = session.sandboxState?.session;
  if (
    sandboxState !== null &&
    sandboxState !== undefined &&
    !isRetiredSandboxSessionState(sandboxState)
  ) {
    const registered = (await agent.sandbox())?.registry.sandbox;
    if (registered === undefined) {
      return refuse("Session checkpoint sandbox has no agent sandbox to resolve its provider.");
    }
    const definition = owningSandboxDefinition(registered);
    if (definition.kind !== "independent") {
      return refuse("Session checkpoint sandbox has no resolved provider.");
    }
    const provider = getSandboxEnvironmentRuntime(definition.environment);
    const resolved = resolvePersistedSandboxSessionState(sandboxState, provider);
    if (
      resolved?.providerName !== provider.providerName ||
      resolved.stateProtocolVersion !== provider.stateProtocolVersion
    ) {
      return refuse("Session checkpoint sandbox provider state is incompatible.");
    }
  }
  if (!isSessionStateIdleForHandoff(checkpoint)) {
    return refuse("Session checkpoint contains pending work and cannot be handed off.");
  }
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
  const { setAttributes } = await import("#compiled/@workflow/core/index.js");
  await setAttributes(
    {
      [EVE_SESSION_ATTRIBUTE]: sessionId,
      [EVE_DIRECT_REPLY_ATTRIBUTE]: "1",
      [EVE_PREWARM_ATTRIBUTE]: "1",
      [EVE_VERSION_ATTRIBUTE]: resolveInstalledPackageInfo().version,
    },
    { allowReservedAttributes: true },
  );
}

export async function signalSessionOwnerActivationStep(input: {
  readonly activation: SessionOwnerActivation;
  readonly token: string;
}): Promise<void> {
  "use step";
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
  readonly runs: readonly TaskRunAddress[];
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
