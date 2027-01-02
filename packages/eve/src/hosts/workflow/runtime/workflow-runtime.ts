import { getStepMetadata, getWorkflowMetadata } from "@workflow/core";
import {
  durableRunEnded,
  installDurableHost,
  registerDefaultSessionRuntimeFactory,
  type DurableHost,
} from "#execution/hosts.js";
import { resolveWorkflowVmForStart } from "#hosts/workflow/runtime/vm-mode.js";
import { workflowEntryReference } from "#hosts/workflow/runtime/workflow-references.js";
import {
  resolveCurrentWorkflowDeploymentId,
  startWorkflowOnCurrentDeployment,
  startWorkflowOnDeployment,
} from "#hosts/workflow/runtime/workflow-start.js";
import { prewarmWorkflowSession } from "#hosts/workflow/runtime/session-prewarm.js";
import { readRemoteChildBinding } from "#hosts/workflow/runtime/child-binding.js";
import type { PrewarmSessionResult } from "#protocol/prewarm-session.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import {
  EntityConflictError,
  HookConflictError,
  HookNotFoundError,
  RunExpiredError,
  StreamError,
  WorkflowRunNotFoundError,
} from "@workflow/errors";

import type {
  DeliverHookPayload,
  DispatchContinuationInput,
  DispatchSessionInput,
  LineStreamOptions,
  SessionStreamOptions,
  RunHandle,
  RunInput,
  Runtime,
  SessionCommand,
  SessionCommandResult,
} from "#channel/types.js";
import {
  buildSessionAttributes,
  buildSubagentRootAttributes,
  EVE_DIRECT_REPLY_ATTRIBUTE,
  EVE_STREAM_VERSION_ATTRIBUTE,
  EVE_PREWARM_ATTRIBUTE,
  readParentLineage,
  resolveSessionStreamVersion,
} from "#execution/eve-workflow-attributes.js";
import { EVE_MESSAGE_STREAM_VERSION } from "#protocol/session-http.js";
import { createLogger } from "#context/logging.js";
import { formatCapabilityError } from "#internal/capability-error.js";
import {
  cancelRun,
  getRun,
  getWorld,
  resumeHook,
  type StartOptionsWithoutDeploymentId,
} from "#hosts/workflow/runtime/runtime.js";
import { assertStartClaims } from "#hosts/workflow/runtime/start-claim.js";
import type { SessionPredecessor } from "#protocol/session-events/families/session.js";
import { runtimeNodeId } from "#execution/session/session-agent.js";
import { normalizeEveAttributes } from "#shared/normalize-attributes.js";
import {
  readSessionActiveTurn,
  readSessionEventHistory,
  readSessionEventStream,
  readSessionRecordHistory,
  readSessionRecords,
  readSessionStreamTailIndex,
  readSessionStreamTailInfo,
  readSessionStreamVersion,
} from "#execution/session-event-stream.js";
import type { InitialWorkflowEntryInput } from "#execution/session/entry-input.js";
import { prepareInitialEntry, type SessionRuntimeConfig } from "#execution/initial-entry.js";
import {
  activeCommandResult,
  identifyCommand,
  inactiveCommandResult,
} from "#execution/session-commands.js";
import { walkCauseChain } from "#shared/errors.js";
import { buildInvocationAttributes } from "#execution/invocation/metadata.js";
import { scopeRuntimeContinuationsWithLegacyFallback } from "#backcompat/pre-1-28-hosted-agent/index.js";
import {
  SESSION_AGENT_ATTRIBUTE,
  scopeRuntimeContinuations,
  unscopeContinuationToken,
} from "#execution/request-agent.js";
import {
  SESSION_MEMBERS_ATTRIBUTE,
  sessionAddressAttributes,
  sessionMembersAttribute,
} from "#execution/session-members.js";
import {
  SESSION_INBOX_SESSION_ID_METADATA_KEY,
  sessionCommandHookToken,
  sessionInboxHookToken,
  type SessionInboxAddress,
} from "#shared/session-inbox-address.js";
import { SessionNotActiveError } from "#shared/session-not-active-error.js";
import {
  endStrandedSession,
  resolveStrandedSessionId,
} from "#hosts/workflow/session-inbox/end-stranded-session.js";
import { contextStorage } from "#context/container.js";
import { SessionIdKey } from "#context/keys.js";
import {
  SessionHooksReleaseTimeoutError,
  waitForSessionHooksRelease,
} from "#hosts/workflow/session-inbox/hook-release.js";
import { projectionFor } from "#harness/session-machine/current.js";
import { buildOutOfBandDataLineBytes } from "#harness/session-machine/data.js";
import { isRunExpired, isRunInactive } from "#shared/run-errors.js";
import {
  AcceptedSessionIdentityError,
  requireSessionId,
  resolveSessionInbox,
  resumeSessionInbox,
} from "#hosts/workflow/session-inbox/resume.js";
import { logicalSessionToken } from "#shared/session-inbox-address.js";
import {
  assertRunnableSessionInbox,
  assertRunnableSessionOwner,
  findSessionHookHolder,
  resumeSignInCallback,
  StrandedSessionOwnerError,
  strandedIfDeploymentDeleted,
} from "#hosts/workflow/session-inbox/owner.js";
import { describeStrandedSession, SessionStrandedError } from "#shared/session-stranded-error.js";
import type { AuthorizationCallbackPayload } from "#execution/session-inbox/inbox.js";
import type { SessionLineStore } from "#shared/session-line-store.js";
import { resolveWorkflowCallbackBaseUrl } from "#execution/workflow-callback-url.js";
import {
  deliverSubscriptionEvent,
  emitSubscriptionEvent,
  findSubscriptionOwner,
  retireSubscriptionOwner,
  startSubscriptionOwner,
} from "#hosts/workflow/subscriptions/owner.js";

export {
  resolveCurrentWorkflowDeploymentId,
  startWorkflowOnCurrentDeployment,
  startWorkflowOnDeployment,
} from "#hosts/workflow/runtime/workflow-start.js";

const log = createLogger("execution.workflow-runtime");

interface WorkflowHookRecord {
  readonly runId: string;
}

interface SessionInboxOwnerRecord extends WorkflowHookRecord {
  readonly sessionId: string;
}

const CONTINUATION_START_ATTEMPTS = 3;

function sessionHandle(
  sessionId: string,
  deliveryId: string | undefined,
  claimedContinuation?: boolean,
): RunHandle {
  let events: ReadableStream<SessionStreamEvent> | undefined;
  return {
    get events() {
      events ??= readSessionEventStream(sessionId);
      return events;
    },
    sessionId,
    ...(deliveryId !== undefined && { deliveryId }),
    ...(claimedContinuation !== undefined && { claimedContinuation }),
  };
}

export function createWorkflowRuntime(config?: SessionRuntimeConfig): Runtime {
  installWorkflowHost();
  const servedAgent = config?.compiledArtifactsSource?.agentId;
  const startSession = async (
    input: RunInput,
    predecessor?: SessionPredecessor,
    attempt = 0,
  ): Promise<RunHandle> => {
    if (config === undefined) {
      throw new Error(
        "Creating a workflow session requires a compiledArtifactsSource or agent config.",
      );
    }
    const prepared = await prepareInitialEntry(config, input, predecessor);
    input = prepared.input;
    const { agent, serializedContext } = prepared;
    const retention = prepared.entry.retention;
    const parentLineage = readParentLineage(serializedContext);
    const workflowInputBase: InitialWorkflowEntryInput = {
      ...prepared.entry,
      ownerDeploymentId: await resolveCurrentWorkflowDeploymentId(),
    };
    const sessionAttributes =
      parentLineage.sessionId === undefined
        ? buildSessionAttributes({
            serializedContext,
          })
        : buildSubagentRootAttributes({
            identity: { nodeId: runtimeNodeId(agent) },
            parentCallId: parentLineage.callId,
            parentSessionId: parentLineage.sessionId,
            parentTurnId: parentLineage.turnId,
            rootSessionId: parentLineage.rootSessionId ?? parentLineage.sessionId,
            serializedContext,
          });
    const attributes = {
      ...sessionAttributes,
      [EVE_DIRECT_REPLY_ATTRIBUTE]: "1",
      [EVE_PREWARM_ATTRIBUTE]: "1",
      [EVE_STREAM_VERSION_ATTRIBUTE]: EVE_MESSAGE_STREAM_VERSION,
      [SESSION_MEMBERS_ATTRIBUTE]: sessionMembersAttribute(input),
      ...(parentLineage.sessionId === undefined &&
        sessionAddressAttributes(
          servedAgent === undefined || input.continuationToken === undefined
            ? input.continuationToken
            : unscopeContinuationToken(input.continuationToken, servedAgent),
        )),
      ...(servedAgent !== undefined && { [SESSION_AGENT_ATTRIBUTE]: servedAgent }),
      ...(input.externalInvocation === undefined
        ? {}
        : buildInvocationAttributes(input.externalInvocation)),
    };

    const { continuationToken } = input;
    assertStartClaims(await getWorld());
    const hasContinuation = continuationToken !== undefined && continuationToken !== "";
    const workflowInput: InitialWorkflowEntryInput = {
      ...workflowInputBase,
      startClaim: hasContinuation ? "continuation" : "inbox",
    };

    let run: Awaited<ReturnType<typeof startWorkflowOnCurrentDeployment>>;
    try {
      const startOptions: StartOptionsWithoutDeploymentId = {
        allowReservedAttributes: true,
        attributes: normalizeEveAttributes(attributes),
      };
      if (retention !== undefined) startOptions.experimental_retention = retention;
      const runtime = resolveWorkflowVmForStart(agent.settings.workflowVm);
      if (runtime !== undefined) startOptions.runtime = runtime;
      run = await startWorkflowOnDeployment(
        workflowEntryReference,
        [workflowInput],
        workflowInput.ownerDeploymentId,
        startOptions,
        (runId) => ({
          token: sessionInboxHookToken(
            hasContinuation ? continuationToken : sessionCommandHookToken(runId),
          ),
          metadata: { [SESSION_INBOX_SESSION_ID_METADATA_KEY]: runId },
        }),
      );
    } catch (error) {
      if (hasContinuation && HookConflictError.is(error)) {
        return await joinContinuationOwner(input, predecessor, attempt);
      }
      log.error("failed to start workflow run", {
        error: formatCapabilityError(error, [input.continuationToken]),
      });
      throw error;
    }

    return sessionHandle(run.runId, input.delivery?.deliveryId, hasContinuation ? true : undefined);
  };

  const joinContinuationOwner = async (
    input: RunInput,
    predecessor: SessionPredecessor | undefined,
    attempt: number,
  ): Promise<RunHandle> => {
    const continuationToken = input.continuationToken!;
    const command = input.continuationConflictCommand;
    let owner: string | undefined;
    if (command === undefined) {
      owner = (await resolveContinuation(continuationToken))?.sessionId;
    } else {
      const result = await dispatchContinuation({ command, continuationToken, successor: input });
      if (result.status === "accepted") owner = result.sessionId;
    }
    if (owner !== undefined) return sessionHandle(owner, input.delivery?.deliveryId, false);
    if (attempt + 1 >= CONTINUATION_START_ATTEMPTS)
      throw new SessionNotActiveError({ retryable: true });
    return await startSession(input, predecessor, attempt + 1);
  };

  const dispatchContinuation = async <TCommand extends SessionCommand>(
    input: DispatchContinuationInput<TCommand>,
  ): Promise<SessionCommandResult<TCommand>> => {
    const { continuationToken, successor } = input;
    const command = identifyCommand(input.command);
    try {
      return await dispatchWorkflowCommand(continuationToken, command);
    } catch (error) {
      if (!(error instanceof StrandedSessionOwnerError)) throw error;
      if (command.kind !== "send" || successor === undefined) {
        return await settleStrandedCommand(continuationToken, command, error);
      }
      if ((command.payload.answers?.length ?? 0) > 0) {
        throw sessionStrandedError(
          error,
          "Its pending requests can no longer be answered; send a new message to start a fresh session.",
        );
      }
      const previousSessionId = await endStrandedSession(error, continuationToken, "message");
      const started = await startSession(
        { ...successor, delivery: command.delivery },
        { sessionId: previousSessionId },
      );
      return {
        sessionId: started.sessionId,
        deliveryId: command.delivery?.deliveryId,
        status: "accepted",
      } as SessionCommandResult<TCommand>;
    }
  };

  const runtime: Runtime = {
    async createSession(input: RunInput): Promise<RunHandle> {
      return await startSession(input);
    },

    dispatchContinuation,

    async dispatchSession<TCommand extends SessionCommand>(
      input: DispatchSessionInput<TCommand>,
    ): Promise<SessionCommandResult<TCommand>> {
      return await dispatchWorkflowSessionCommand(input);
    },

    async getEventStream(
      sessionId: string,
      options?: SessionStreamOptions,
    ): Promise<ReadableStream<SessionStreamEvent>> {
      if (options?.follow === false || (await resolveFollowMode(sessionId)) === "history")
        return readSessionEventHistory(sessionId, options?.startIndex, options?.signal);
      return readSessionEventStream(sessionId, options?.startIndex, options?.signal);
    },

    async getLineStream(
      sessionId: string,
      options?: LineStreamOptions,
    ): Promise<ReadableStream<unknown>> {
      if (options?.follow === false)
        return readSessionRecordHistory(sessionId, options.startIndex, options.tailIndex);
      const records = readSessionRecords(sessionId, options?.startIndex);
      let mode: "live" | "history";
      try {
        mode = await resolveFollowMode(sessionId);
      } catch (error) {
        await records.cancel().catch(() => {});
        throw error;
      }
      if (mode === "history") {
        await records.cancel().catch(() => {});
        return readSessionRecordHistory(sessionId, options?.startIndex, options?.tailIndex);
      }
      return records;
    },

    async getStreamTailIndex(sessionId: string): Promise<number> {
      return await readSessionStreamTailIndex(sessionId);
    },

    async getStreamTailInfo(sessionId: string) {
      return await readSessionStreamTailInfo(sessionId);
    },

    async getStreamVersion(sessionId: string): Promise<string | undefined> {
      return await readSessionStreamVersion(sessionId);
    },

    async getTurnState(sessionId: string) {
      return await readSessionActiveTurn(sessionId);
    },

    async readChildBinding(sessionId: string, childSessionId: string) {
      return await readRemoteChildBinding(sessionId, childSessionId);
    },

    async hasRunnableOwner(sessionId: string): Promise<boolean> {
      const token = sessionInboxHookToken(sessionCommandHookToken(sessionId));
      const holder = await findSessionHookHolder(token);
      if (holder === undefined) return false;
      try {
        await assertRunnableSessionOwner(holder);
        return true;
      } catch (error) {
        if (error instanceof StrandedSessionOwnerError) return false;
        throw error;
      }
    },

    async prewarmSession(sessionId: string): Promise<PrewarmSessionResult> {
      return await prewarmWorkflowSession(sessionId, await resolveCurrentPrewarmDeploymentId());
    },

    resolveContinuation,
  };
  if (servedAgent === undefined) return runtime;
  const legacyAgentNames = config?.compiledArtifactsSource?.legacyAgentNames;
  return legacyAgentNames === undefined
    ? scopeRuntimeContinuations(runtime, servedAgent)
    : scopeRuntimeContinuationsWithLegacyFallback(runtime, servedAgent, legacyAgentNames);
}

async function dispatchWorkflowCommand<TCommand extends SessionCommand>(
  token: string | SessionInboxAddress,
  command: TCommand,
): Promise<SessionCommandResult<TCommand>> {
  if (command.kind === "prewarm") {
    return (
      typeof token === "string"
        ? { status: "unsupported" }
        : await prewarmWorkflowSession(token.sessionId, command.targetDeploymentId)
    ) as SessionCommandResult<TCommand>;
  }
  if (command.kind === "emit-data") {
    const direct = await emitWorkflowDataDirect(token, command);
    if (direct !== undefined) return direct as SessionCommandResult<TCommand>;
  }
  let hook: SessionInboxOwnerRecord;
  let inbox: string | undefined;
  let startAddress: string | undefined;
  try {
    const resumed = await resumeSessionInbox(token, command);
    inbox = resumed.inbox;
    startAddress = resumed.startAddress;
    hook = { runId: resumed.ownerRunId, sessionId: await resumed.sessionId };
  } catch (error) {
    if (error instanceof StrandedSessionOwnerError) throw error;
    if (isInactiveCommandTarget(error)) return inactiveCommandResult(command);
    const logicalToken = logicalSessionToken(token);
    log.error("failed to dispatch session command", {
      command: command.kind,
      error: formatCapabilityError(error, [logicalToken, sessionInboxHookToken(logicalToken)]),
    });
    throw error;
  }

  if (command.kind === "reset") {
    await finishWorkflowReset(hook, logicalSessionToken(token), startAddress);
  }

  const result = activeCommandResult(command, hook.sessionId);
  return (
    result.status === "accepted" ? { ...result, inbox } : result
  ) as SessionCommandResult<TCommand>;
}

async function finishWorkflowReset(
  hook: SessionInboxOwnerRecord,
  addressedToken: string,
  startAddress: string | undefined,
): Promise<void> {
  const stableToken = sessionCommandHookToken(hook.sessionId);
  const tokens = [stableToken, addressedToken];
  if (startAddress !== undefined) tokens.push(startAddress);
  const session = { ownerRunId: hook.runId, sessionId: hook.sessionId };
  try {
    await waitForSessionHooksRelease(tokens, session);
    return;
  } catch (error) {
    if (!(error instanceof SessionHooksReleaseTimeoutError)) throw error;
    const holder = await findSessionHookHolder(sessionInboxHookToken(stableToken));
    if (holder !== undefined && holder.runId !== hook.runId) throw error;
  }
  log.warn("Session reset timed out; cancelling its workflow run", session);
  try {
    await workflowHost.cancelRun(
      hook.runId,
      "Session reset timed out waiting for command inbox release",
    );
  } catch (error) {
    if (!isRunInactive(error)) throw error;
  }
  await waitForSessionHooksRelease(tokens, session);
}

async function settleStrandedCommand<TCommand extends SessionCommand>(
  address: string | SessionInboxAddress,
  command: TCommand,
  stranded: StrandedSessionOwnerError,
): Promise<SessionCommandResult<TCommand>> {
  switch (command.kind) {
    case "reset": {
      const previousSessionId = await endStrandedSession(stranded, address, "reset", command);
      return { previousSessionId, status: "reset" } as SessionCommandResult<TCommand>;
    }
    case "send":
    case "clear":
      throw sessionStrandedError(stranded);
    default:
      return inactiveCommandResult(command);
  }
}

function isEndedRunStatus(status: string): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

async function resolveFollowMode(sessionId: string): Promise<"live" | "history"> {
  try {
    const [, run] = await Promise.all([
      assertRunnableSessionInbox(sessionInboxHookToken(sessionCommandHookToken(sessionId))),
      readReadableWorkflowRun(sessionId),
    ]);
    return isEndedRunStatus(run.status) ? "history" : "live";
  } catch (error) {
    if (error instanceof StrandedSessionOwnerError) throw sessionStrandedError(error);
    throw error;
  }
}

function sessionStrandedError(
  stranded: StrandedSessionOwnerError,
  nextStep?: string,
): SessionStrandedError {
  const owner = stranded.eveVersion === undefined ? {} : { eveVersion: stranded.eveVersion };
  return new SessionStrandedError(owner, describeStrandedSession(owner, nextStep));
}

export async function dispatchWorkflowSessionCommand<TCommand extends SessionCommand>(
  input: DispatchSessionInput<TCommand>,
): Promise<SessionCommandResult<TCommand>> {
  const address = { sessionId: input.sessionId, inbox: input.inbox };
  const command = identifyCommand(input.command);
  try {
    return await dispatchWorkflowCommand(address, command);
  } catch (error) {
    if (!(error instanceof StrandedSessionOwnerError)) throw error;
    return await settleStrandedCommand(address, command, error);
  }
}

type EmitDataCommand = Extract<SessionCommand, { readonly kind: "emit-data" }>;

function defaultSessionStreamName(sessionId: string): string {
  return `${sessionId.replace("wrun_", "strm_")}_user`;
}

function streamErrorStatus(error: unknown): number | undefined {
  for (const candidate of walkCauseChain(error)) {
    if (StreamError.is(candidate)) return candidate.status;
  }
  return undefined;
}

function isInactiveStreamWriteError(error: unknown): boolean {
  if (isInactiveCommandTarget(error)) return true;
  const status = streamErrorStatus(error);
  return status === 404 || status === 409 || status === 410 || isRunExpired(error);
}

function isAmbientSessionEnded(sessionId: string): boolean {
  const active = contextStorage.getStore();
  return (
    active !== undefined &&
    active.get(SessionIdKey) === sessionId &&
    projectionFor(active, undefined).view.session.status === "ended"
  );
}

async function emitWorkflowDataDirect(
  token: string | SessionInboxAddress,
  command: EmitDataCommand,
): Promise<SessionCommandResult<EmitDataCommand> | undefined> {
  if (typeof token === "string") return undefined;
  const { sessionId } = token;
  const holder = await findSessionHookHolder(sessionInboxHookToken(logicalSessionToken(token)));
  if (holder === undefined) return undefined;
  await assertRunnableSessionOwner(holder);
  if (isAmbientSessionEnded(sessionId)) return inactiveCommandResult(command);

  try {
    requireSessionId(await holder.metadata);
    const { streams } = await getWorld();
    if (typeof streams.getInfo !== "function") return undefined;
    let info: { readonly tailIndex: number; readonly done: boolean };
    try {
      info = await streams.getInfo(sessionId, defaultSessionStreamName(sessionId));
    } catch (error) {
      if (streamErrorStatus(error) === 404) return undefined;
      throw error;
    }
    if (info.done) return inactiveCommandResult(command);
    if (info.tailIndex < 0) return undefined;

    const ops: Promise<void>[] = [];
    const writer = getRun(sessionId).getWritable<Uint8Array>({ ops }).getWriter();
    try {
      await writer.write(buildOutOfBandDataLineBytes(command.data));
    } finally {
      writer.releaseLock();
    }
    await Promise.all(ops);
    return activeCommandResult(command, sessionId);
  } catch (error) {
    if (error instanceof StrandedSessionOwnerError) throw error;
    const stranded = await strandedIfDeploymentDeleted(error, holder);
    if (stranded !== error) throw stranded;
    if (isInactiveStreamWriteError(error)) return inactiveCommandResult(command);
    throw error;
  }
}

function isInactiveCommandTarget(error: unknown): boolean {
  if (error instanceof AcceptedSessionIdentityError) return false;
  if (HookNotFoundError.is(error)) return true;
  for (const candidate of walkCauseChain(error)) {
    if (
      WorkflowRunNotFoundError.is(candidate) ||
      RunExpiredError.is(candidate) ||
      EntityConflictError.is(candidate)
    ) {
      return true;
    }
  }
  return false;
}

export async function resolveContinuation(
  continuationToken: string,
  options?: { readonly runnable?: boolean },
): Promise<{ sessionId: string } | undefined> {
  let owner: { sessionId: string };
  try {
    owner = await resolveSessionInbox(continuationToken);
  } catch (error) {
    if (HookNotFoundError.is(error)) {
      return undefined;
    }
    let failure = error;
    if (error instanceof StrandedSessionOwnerError) {
      if (options?.runnable === true) throw sessionStrandedError(error);
      try {
        return { sessionId: await resolveStrandedSessionId(error) };
      } catch (cause) {
        failure = cause;
      }
    }
    log.error("failed to resolve session by continuation token", {
      error: formatCapabilityError(failure, [continuationToken]),
    });
    throw failure;
  }
  if (options?.runnable !== true) return owner;
  try {
    await assertRunnableSessionInbox(
      sessionInboxHookToken(sessionCommandHookToken(owner.sessionId)),
    );
  } catch (error) {
    if (error instanceof StrandedSessionOwnerError) throw sessionStrandedError(error);
    throw error;
  }
  return owner;
}

export async function readReadableWorkflowRun(sessionId: string) {
  const world = await getWorld();
  const run = await world.runs.get(sessionId, { resolveData: "none" });
  if (run.expiredAt !== undefined && run.expiredAt.getTime() <= Date.now()) {
    throw new RunExpiredError(
      "Session history is no longer available.",
      sessionId,
      run.status,
      run.expiredAt,
    );
  }
  return run;
}

const workflowLineStore: SessionLineStore = {
  readable: (sessionId, startIndex) => getRun(sessionId).getReadable({ startIndex }),
  async tail(sessionId) {
    return (await workflowLineStore.tailInfo!(sessionId)).tailIndex;
  },
  async tailInfo(sessionId) {
    const readable = getRun(sessionId).getReadable();
    try {
      const [streamVersion, tailIndex] = await Promise.all([
        workflowLineStore.streamVersion!(sessionId),
        readable.getTailIndex(),
      ]);
      return { streamVersion, tailIndex };
    } finally {
      await readable.cancel().catch(() => {});
    }
  },
  async assertReadable(sessionId) {
    await readReadableWorkflowRun(sessionId);
  },
  async streamVersion(sessionId) {
    return resolveSessionStreamVersion((await readReadableWorkflowRun(sessionId)).attributes);
  },
};

export const workflowHost: DurableHost = {
  name: "workflow",
  deliver: async (to, payload) => {
    if ("hook" in to) await resumeHook(to.hook, payload);
    else if ("session" in to) await resumeSessionInbox(to.session, payload as DeliverHookPayload);
    else await resumeSignInCallback(to.signIn, payload as AuthorizationCallbackPayload);
  },
  runStatus: async (runId) => await getRun(runId).status,
  cancelRun: async (runId, reason) => {
    await cancelRun(await getWorld(), runId, { cancelReason: reason });
  },
  lineStore: workflowLineStore,
  createRuntime: (input) => createWorkflowRuntime(input),
  subscriptions: {
    start: (binding, bundle, signal) => startSubscriptionOwner(binding, bundle, signal),
    find: (bindingId) => findSubscriptionOwner(bindingId),
    retire: (bindingId) => retireSubscriptionOwner(bindingId),
    emit: (channelName, keys, occurrence, source) => {
      if (source === undefined) {
        throw new Error("Workflow subscription emission requires compiledArtifactsSource.");
      }
      return emitSubscriptionEvent(channelName, keys, occurrence, source);
    },
    deliver: (bindingId, from, occurrence, source) => {
      if (source === undefined) {
        throw new Error("Workflow subscription delivery requires compiledArtifactsSource.");
      }
      return deliverSubscriptionEvent(bindingId, from, occurrence, source);
    },
  },
  callbackBaseUrl() {
    try {
      const { url } = getWorkflowMetadata();
      return typeof url === "string" ? resolveWorkflowCallbackBaseUrl(url) : undefined;
    } catch (error) {
      if (error instanceof Error && error.name === "NotInWorkflowOrStepContextError") {
        return undefined;
      }
      throw error;
    }
  },
  stepAttempt() {
    try {
      return getStepMetadata().attempt;
    } catch (error) {
      if (error instanceof Error && error.name === "NotInStepContextError") return undefined;
      throw error;
    }
  },
};

export function installWorkflowHost(): void {
  installDurableHost(workflowHost);
}

export async function hasRunEnded(runId: string): Promise<boolean> {
  return await durableRunEnded(workflowHost, runId);
}

async function resolveCurrentPrewarmDeploymentId(): Promise<string | undefined> {
  const hosted = process.env.VERCEL_DEPLOYMENT_ID?.trim();
  if (hosted !== undefined && hosted.length > 0) return hosted;
  const world = await getWorld();
  if (world.capabilities?.deploymentAffinity !== true) return undefined;
  return (await world.getDeploymentId?.())?.trim() || undefined;
}

registerDefaultSessionRuntimeFactory((options) =>
  options?.compiledArtifactsSource === undefined
    ? createWorkflowRuntime()
    : createWorkflowRuntime({
        compiledArtifactsSource: options.compiledArtifactsSource,
        nodeId: options.nodeId,
      }),
);
