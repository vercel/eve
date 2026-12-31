import {
  workflowInboxTransport,
  type SessionHook,
} from "#hosts/workflow/session-inbox/workflow-transport.js";
import { runPreparedSession } from "#execution/session/program.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { workflowSessionHost } from "#hosts/workflow/session/workflow-host.js";
import { getWorkflowMetadata, getWritable } from "@workflow/core";
import {
  bootInitialOwner,
  stampSessionIdentity,
  type BootOutcome,
  type InitialOwnerPorts,
} from "#execution/session/owner-boot.js";
import { normalizeSerializableError } from "#execution/workflow-errors.js";
import { isHookConflictError } from "#hosts/workflow/runtime/hook-ownership.js";
import {
  createLocalCancelController,
  createSessionInbox,
  type SessionInboxHandle,
  type SessionInboxPayload,
} from "#execution/session-inbox/inbox.js";
import { createSessionTimeoutControl } from "#hosts/workflow/session/timeout-control.js";
import { settleContinuationConflictStep } from "#hosts/workflow/runtime/continuation-conflict-step.js";
import {
  prepareSuccessorStep,
  readSessionStreamTailStep,
  signalSessionAnchorStep,
  signalSessionOwnerActivationStep,
  endRetiredTaskRunsStep,
  type PreparedCheckpointMigration,
} from "#hosts/workflow/session/handoff-steps.js";
import {
  migrateSessionCheckpoint,
  type SessionCheckpointMigration,
} from "#backcompat/checkpoints/checkpoint-migrations.js";
import { preV27Projection, withProjection } from "#backcompat/v26/pre-v27-checkpoint.js";
import type { WorkflowRunAddress } from "#context/core-host.js";
import {
  claimHandoffHooks,
  claimHandoffLease,
  sendSessionHandover,
  sessionAnchorToken,
} from "#hosts/workflow/session/handoff.js";
import { type SessionCheckpoint } from "#execution/session/checkpoint.js";
import { createTurnControl, type TurnControl } from "#execution/session/turn-control.js";
import { abandonHandoverIfRunEnds, watchRunEnd } from "#hosts/workflow/session/run-watch.js";
import type {
  HandoffWorkflowEntryInput,
  WorkflowEntryInput,
  WorkflowEntryResult,
} from "#execution/session/entry-input.js";

export async function workflowEntry(input: WorkflowEntryInput): Promise<WorkflowEntryResult> {
  "use workflow";

  const boot =
    input.kind === "initial"
      ? await bootInitialOwner(
          input,
          getWorkflowMetadata().workflowRunId,
          workflowOwnerPorts(getWorkflowMetadata().workflowRunId),
        )
      : await bootHandoffOwner(input);
  if (boot === undefined) return { output: "" };
  const result = await runPreparedSession(
    boot.session,
    boot.inbox,
    workflowSessionHost(boot.session, boot.inbox),
  );
  return { output: result.output };
}

export function workflowOwnerPorts(sessionId: string): InitialOwnerPorts<SessionHook> {
  return {
    sessionWritable: getWritable<Uint8Array>(),
    inboxTransport: workflowInboxTransport(sessionId),
    timeouts: createSessionTimeoutControl,
    settleContinuationConflict: (conflict) => settleContinuationConflictStep(conflict),
  };
}

interface PreparedSuccessor {
  readonly checkpoint: SessionCheckpoint;
  readonly offersSupported?: boolean;
  readonly serializedContext: Record<string, unknown>;
  readonly importedTurnCount?: number;
  readonly retiredTaskRuns?: readonly WorkflowRunAddress[];
}

function withoutCheckpointHistory(
  migration: Exclude<SessionCheckpointMigration, { readonly kind: "busy" }>,
): PreparedCheckpointMigration {
  if (migration.kind === "incompatible") return migration;
  if (migration.kind === "current") {
    const { history: _history, ...checkpoint } = migration.checkpoint;
    return { checkpoint, kind: "current" };
  }
  const { history: _history, ...checkpoint } = migration.imported.checkpoint;
  return { imported: { checkpoint }, kind: "pre-v27" };
}

async function prepareSuccessor(
  input: HandoffWorkflowEntryInput,
  source: { readonly runId: string; readonly hookTokens: readonly string[] },
): Promise<PreparedSuccessor | undefined> {
  const { sessionId } = input;
  const migration = migrateSessionCheckpoint(input.checkpoint);
  if (migration.kind === "busy") {
    await signalFailedActivation(input, new Error(migration.detail), { payloads: [] });
    return undefined;
  }
  const validation = await prepareSuccessorStep({
    migration: withoutCheckpointHistory(migration),
    sessionId,
    source,
  });
  if (migration.kind === "incompatible" || validation.kind === "incompatible") {
    await signalSessionOwnerActivationStep({
      activation: {
        kind: "incompatible",
        payloads: [],
        reason: "checkpoint-version",
        runId: getWorkflowMetadata().workflowRunId,
      },
      token: input.activationToken,
    });
    return undefined;
  }
  if (validation.kind === "source-gone") {
    const error = new Error("The session's previous owner no longer holds all of its addresses.");
    await signalFailedActivation(input, error, { payloads: [] });
    return undefined;
  }
  if (migration.kind === "current") {
    const { checkpoint } = migration;
    return {
      checkpoint,
      ...(validation.offersSupported === true && { offersSupported: true }),
      serializedContext: stampSessionIdentity(checkpoint.serializedContext, sessionId),
    };
  }
  const { checkpoint, retiredRuns, turnCount } = migration.imported;
  return {
    checkpoint,
    importedTurnCount: turnCount,
    ...(validation.offersSupported === true && { offersSupported: true }),
    retiredTaskRuns: retiredRuns,
    serializedContext: stampSessionIdentity(checkpoint.serializedContext, sessionId),
  };
}

async function placeImportedSession(
  sessionId: string,
  prepared: PreparedSuccessor,
): Promise<PreparedSuccessor> {
  if (prepared.importedTurnCount === undefined) return prepared;
  const tailIndex = await readSessionStreamTailStep({ sessionId });
  const projection = preV27Projection(tailIndex, prepared.importedTurnCount);
  return { ...prepared, checkpoint: withProjection(prepared.checkpoint, projection) };
}

async function signalFailedActivation(
  input: HandoffWorkflowEntryInput,
  error: unknown,
  failure: { readonly claimedHooks?: boolean; readonly payloads: readonly SessionInboxPayload[] },
): Promise<void> {
  await signalSessionOwnerActivationStep({
    activation: {
      error: normalizeSerializableError(error),
      kind: "failed",
      runId: getWorkflowMetadata().workflowRunId,
      ...failure,
    },
    token: input.activationToken,
  });
}

async function bootHandoffOwner(
  input: HandoffWorkflowEntryInput,
): Promise<BootOutcome | undefined> {
  const { attemptKey, hookTokens, sessionId, sourceRunId } = input;
  if (attemptKey === undefined || hookTokens === undefined || sourceRunId === undefined) {
    const error = new Error(
      "Session handoff input is missing attemptKey, hookTokens, or sourceRunId; sources before handoff version 3 are no longer supported.",
    );
    await signalFailedActivation(input, error, { payloads: [] });
    return undefined;
  }
  if (input.leaseClaimedAtStart !== true) {
    try {
      await claimHandoffLease(attemptKey);
    } catch (error) {
      if (isHookConflictError(error)) return undefined;
      await signalFailedActivation(input, error, { payloads: [] });
      return undefined;
    }
  }
  let prepared: PreparedSuccessor | undefined;
  if (input.prevalidated === true) {
    prepared = {
      checkpoint: input.checkpoint,
      serializedContext: stampSessionIdentity(input.checkpoint.serializedContext, sessionId),
    };
  } else {
    try {
      prepared = await prepareSuccessor(input, { hookTokens, runId: sourceRunId });
    } catch (error) {
      await signalFailedActivation(input, error, { payloads: [] });
      return undefined;
    }
    if (prepared === undefined) return undefined;
  }
  const inbox = createSessionInbox(workflowInboxTransport(sessionId));
  const initialTurnControl = input.delivery !== undefined ? createTurnControl() : undefined;
  try {
    await claimHandoffHooks(inbox, { attemptKey, hookTokens, sessionId });
    prepared = await placeImportedSession(sessionId, prepared);
  } catch (error) {
    const claimedHooks = inbox.claimedTokens.length > 0;
    await signalFailedActivation(input, error, { claimedHooks, payloads: [] });
    if (claimedHooks) await handBack(inbox, { attemptKey, sessionId, sourceRunId });
    await inbox.dispose();
    return undefined;
  }
  abandonHandoverIfRunEnds(inbox, { attemptKey, sourceRunId });
  if (prepared.retiredTaskRuns !== undefined && prepared.retiredTaskRuns.length > 0)
    await endRetiredTaskRunsStep({ runs: prepared.retiredTaskRuns, sessionId });
  return await startSuccessor(input, inbox, prepared, initialTurnControl);
}

async function handBack(
  inbox: SessionInboxHandle,
  input: { readonly attemptKey: string; readonly sessionId: string; readonly sourceRunId: string },
): Promise<void> {
  const watch = watchRunEnd(input.sourceRunId);
  const settled = createLocalCancelController();
  try {
    const outcome = await Promise.race([
      inbox.whenTakenOver(settled.signal).then(() => "taken-back" as const),
      watch.ended.then(() => "source-ended" as const),
    ]);
    if (outcome === "source-ended") return;
  } finally {
    watch.stop();
    settled.cancel();
  }
  await sendSessionHandover({
    attemptKey: input.attemptKey,
    payloads: inbox.drain(),
    sessionId: input.sessionId,
  });
}

async function startSuccessor(
  input: HandoffWorkflowEntryInput,
  inbox: SessionInboxHandle,
  prepared: PreparedSuccessor,
  initialTurnControl?: TurnControl,
): Promise<BootOutcome> {
  const { sessionId } = input;
  const { checkpoint, serializedContext } = prepared;
  const offersSupported = input.offersSupported ?? prepared.offersSupported;
  return {
    inbox,
    session: {
      anchor: {
        kind: "successor",
        notify: (result) =>
          signalSessionAnchorStep({ result, sessionId, token: sessionAnchorToken(sessionId) }),
      },
      admittedDeliveryKeys: checkpoint.admittedDeliveryKeys,
      caller: input.delivery?.caller,
      capabilities: checkpoint.capabilities,
      compactFirst: prepared.importedTurnCount !== undefined && checkpoint.history.length > 0,
      deploymentId: input.ownerDeploymentId,
      history: checkpoint.history,
      ...(initialTurnControl !== undefined && { initialTurnControl }),
      ...(offersSupported === true && { offersSupported: true }),
      retireIdleTasks: prepared.importedTurnCount === undefined && input.reason !== "compaction",
      start:
        input.delivery !== undefined
          ? { input: input.delivery, kind: "turn" }
          : storedProjection(checkpoint.sessionState.snapshot.session.state).view.session.status ===
              "new"
            ? { kind: "first-message" }
            : { kind: "parked" },
      retention: checkpoint.retention,
      serializedContext,
      sessionId,
      sessionState: checkpoint.sessionState,
      sessionTimeoutControl: createSessionTimeoutControl({
        deadline: input.reason === "prewarm" ? input.sessionTimeoutDeadline : undefined,
        ...(checkpoint.retention !== undefined && { retention: checkpoint.retention }),
        sessionId,
        timeoutMs: checkpoint.sessionTimeoutMs,
      }),
      sessionTimeoutMs: checkpoint.sessionTimeoutMs,
      sessionWritable: input.sessionWritable,
    },
  };
}
