import {
  workflowInboxTransport,
  type SessionHook,
} from "#hosts/workflow/session-inbox/workflow-transport.js";
import { runPreparedSession } from "#execution/session/program.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { workflowSessionHost } from "#hosts/workflow/session/workflow-host.js";
import { createHook, getWorkflowMetadata, getWritable, sleep, type Hook } from "@workflow/core";
import {
  bootInitialOwner,
  stampSessionIdentity,
  type BootOutcome,
  type InitialOwnerPorts,
} from "#execution/session/owner-boot.js";
import { normalizeSerializableError } from "#execution/workflow-errors.js";
import { disposeHook, isHookConflictError } from "#hosts/workflow/runtime/hook-ownership.js";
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
  recordSessionOwnerStep,
  signalSessionAnchorStep,
  signalSessionOwnerActivationStep,
  endRetiredTaskRunsStep,
  verifySourceAddressesStep,
} from "#hosts/workflow/session/handoff-steps.js";
import { migrateSessionCheckpoint } from "#backcompat/checkpoints/checkpoint-migrations.js";
import { preV27Projection, withProjection } from "#backcompat/v26/pre-v27-checkpoint.js";
import type { WorkflowRunAddress } from "#context/core-host.js";
import { DynamicSubagentAgentConfigKey } from "#context/keys.js";
import { STATE_LAYOUT_KEY, STATE_LAYOUT_VERSION } from "#context/serialize.js";
import { readAgentReference } from "#execution/session/session-agent-key.js";
import { createTurnControl, type TurnControl } from "#execution/session/turn-control.js";
import {
  validateCheckpointIdleState,
  validateCheckpointTimeout,
} from "#hosts/workflow/session/handoff-state.js";
import {
  claimHandoffHooks,
  claimHandoffLease,
  sendSessionHandover,
  sessionAnchorToken,
} from "#hosts/workflow/session/handoff.js";
import { type SessionCheckpoint } from "#execution/session/checkpoint.js";
import { abandonHandoverIfRunEnds, watchRunEnd } from "#hosts/workflow/session/run-watch.js";
import type {
  HandoffPortalMessage,
  HandoffPortalWorkflowEntryInput,
  HandoffWorkflowEntryInput,
  WorkflowEntryInput,
  WorkflowEntryResult,
} from "#execution/session/entry-input.js";

const PORTAL_IDLE_TIMEOUT = "30m";

export async function workflowEntry(input: WorkflowEntryInput): Promise<WorkflowEntryResult> {
  "use workflow";

  const boot =
    input.kind === "initial"
      ? await bootInitialOwner(
          input,
          getWorkflowMetadata().workflowRunId,
          workflowOwnerPorts(getWorkflowMetadata().workflowRunId),
        )
      : input.kind === "handoff-portal"
        ? await bootPortalHandoffOwner(input)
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
  readonly fastValidated: boolean;
  readonly serializedContext: Record<string, unknown>;
  readonly importedTurnCount?: number;
  readonly retiredTaskRuns?: readonly WorkflowRunAddress[];
}

interface ActivateSuccessorOptions {
  readonly initialTurnControl?: TurnControl;
  readonly leaseClaimedAtStart?: boolean;
  readonly portalHook?: Hook<HandoffPortalMessage>;
  readonly sessionIdStamped?: boolean;
}

function isRootAgentReference(serializedContext: Readonly<Record<string, unknown>>): boolean {
  if (serializedContext[DynamicSubagentAgentConfigKey.name] !== undefined) return false;
  const reference = readAgentReference(serializedContext);
  if (reference === undefined) return false;
  if (reference.kind === "bundle") {
    if (reference.nodeId !== undefined) return false;
    const source = reference.source as { readonly agentId?: unknown } | undefined;
    if (source !== undefined && source.agentId !== undefined) return false;
  }
  return true;
}

async function prepareSuccessor(
  input: HandoffWorkflowEntryInput,
  source: { readonly runId: string; readonly hookTokens: readonly string[] },
  options: { readonly sessionIdStamped: boolean },
): Promise<PreparedSuccessor | undefined> {
  const { sessionId } = input;
  const migration = migrateSessionCheckpoint(input.checkpoint);
  if (migration.kind === "busy") {
    await signalFailedActivation(input, new Error(migration.detail), { payloads: [] });
    return undefined;
  }
  if (migration.kind === "incompatible") {
    await signalSessionOwnerActivationStep({
      activation: {
        kind: "incompatible",
        payloads: [],
        reason: "checkpoint-version",
        runId: getWorkflowMetadata().workflowRunId,
      },
      detail: migration.detail,
      sessionId,
      token: input.activationToken,
    });
    return undefined;
  }
  if (
    migration.kind === "current" &&
    migration.checkpoint.serializedContext[STATE_LAYOUT_KEY] === STATE_LAYOUT_VERSION &&
    isRootAgentReference(migration.checkpoint.serializedContext)
  ) {
    const { checkpoint } = migration;
    const timeoutError = validateCheckpointTimeout(checkpoint);
    if (timeoutError !== undefined) throw new Error(timeoutError);
    const idleError = validateCheckpointIdleState(checkpoint);
    if (idleError !== undefined) throw new Error(idleError);
    const verified = await verifySourceAddressesStep({
      hookTokens: source.hookTokens,
      sourceRunId: source.runId,
    });
    if (!verified) {
      const error = new Error("The session's previous owner no longer holds all of its addresses.");
      await signalFailedActivation(input, error, { payloads: [] });
      return undefined;
    }
    if (input.delivery === undefined && (!options.sessionIdStamped || input.reason === "prewarm")) {
      await recordSessionOwnerStep({ sessionId });
    }
    return {
      checkpoint,
      fastValidated: true,
      serializedContext: stampSessionIdentity(checkpoint.serializedContext, sessionId),
    };
  }
  const validation = await prepareSuccessorStep({
    migration,
    sessionId,
    source,
  });
  if (validation.kind === "incompatible") {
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
      fastValidated: false,
      serializedContext: stampSessionIdentity(checkpoint.serializedContext, sessionId),
    };
  }
  const { checkpoint, retiredRuns, turnCount } = migration.imported;
  return {
    checkpoint,
    fastValidated: false,
    importedTurnCount: turnCount,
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

async function bootPortalHandoffOwner(
  input: HandoffPortalWorkflowEntryInput,
): Promise<BootOutcome | undefined> {
  const portalHook = createHook<HandoffPortalMessage>({ token: input.portalToken });
  const turnControl = createTurnControl();
  const outcome = await Promise.race<
    | { readonly kind: "message"; readonly message: HandoffPortalMessage }
    | { readonly kind: "timeout" }
  >([
    portalHook.then((message) => ({ kind: "message" as const, message })),
    sleep(PORTAL_IDLE_TIMEOUT).then(() => ({ kind: "timeout" as const })),
  ]);
  if (outcome.kind === "timeout" || outcome.message.kind === "abort") {
    await disposeHook(portalHook);
    return undefined;
  }
  const { kind: _kind, ...transfer } = outcome.message;
  const boot = await activateSuccessor(
    {
      ...transfer,
      kind: "handoff",
      ownerDeploymentId: input.ownerDeploymentId,
    },
    {
      initialTurnControl: turnControl,
      leaseClaimedAtStart: true,
      portalHook,
      sessionIdStamped: input.sessionId !== undefined,
    },
  );
  if (boot === undefined) await disposeHook(portalHook);
  return boot;
}

async function bootHandoffOwner(
  input: HandoffWorkflowEntryInput,
): Promise<BootOutcome | undefined> {
  return await activateSuccessor(input, {
    leaseClaimedAtStart: input.leaseClaimedAtStart === true,
    sessionIdStamped: input.sourceEveVersion !== undefined,
  });
}

async function activateSuccessor(
  input: HandoffWorkflowEntryInput,
  options: ActivateSuccessorOptions,
): Promise<BootOutcome | undefined> {
  const { attemptKey, hookTokens, sessionId, sourceRunId } = input;
  if (attemptKey === undefined || hookTokens === undefined || sourceRunId === undefined) {
    const error = new Error(
      "Session handoff input is missing attemptKey, hookTokens, or sourceRunId; sources before handoff version 3 are no longer supported.",
    );
    await signalFailedActivation(input, error, { payloads: [] });
    return undefined;
  }
  if (options.leaseClaimedAtStart !== true) {
    try {
      await claimHandoffLease(attemptKey);
    } catch (error) {
      if (isHookConflictError(error)) return undefined;
      await signalFailedActivation(input, error, { payloads: [] });
      return undefined;
    }
  }
  let prepared: PreparedSuccessor | undefined;
  try {
    prepared = await prepareSuccessor(
      input,
      { hookTokens, runId: sourceRunId },
      { sessionIdStamped: options.sessionIdStamped === true },
    );
  } catch (error) {
    await signalFailedActivation(input, error, { payloads: [] });
    return undefined;
  }
  if (prepared === undefined) return undefined;
  const inbox = createSessionInbox(workflowInboxTransport(sessionId));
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
  return await startSuccessor(input, inbox, prepared, {
    disposePortalHook:
      options.portalHook === undefined ? undefined : () => disposeHook(options.portalHook!),
    initialTurnControl:
      options.initialTurnControl ??
      (input.delivery !== undefined ? createTurnControl() : undefined),
    sessionIdStamped: options.sessionIdStamped === true,
  });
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
    settled.abort();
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
  options: {
    readonly disposePortalHook?: () => Promise<void>;
    readonly initialTurnControl?: TurnControl;
    readonly sessionIdStamped: boolean;
  },
): Promise<BootOutcome> {
  const { sessionId } = input;
  const { checkpoint, serializedContext } = prepared;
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
      ...(options.disposePortalHook !== undefined && {
        disposePortalHook: options.disposePortalHook,
      }),
      ...(prepared.fastValidated &&
        input.delivery !== undefined && {
          ensureSessionOwnerAttributes: {
            sessionId,
            sessionIdStamped: options.sessionIdStamped,
            ...(input.sourceEveVersion !== undefined && {
              sourceEveVersion: input.sourceEveVersion,
            }),
          },
        }),
      history: checkpoint.history,
      ...(options.initialTurnControl !== undefined && {
        initialTurnControl: options.initialTurnControl,
      }),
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
