import { uploadStreamNamespace } from "#attachments/upload-refs.js";
import { durableRunEnded, registerDefaultSessionRuntimeFactory } from "#execution/hosts.js";
import { resolveWorkflowVmForStart } from "#hosts/workflow/runtime/vm-mode.js";
import { workflowEntryReference } from "#hosts/workflow/runtime/workflow-references.js";
import {
  installWorkflowHost,
  readReadableWorkflowRun,
  workflowHost,
} from "#hosts/workflow/host/host.js";
import { prewarmWorkflowSession } from "#hosts/workflow/runtime/session-prewarm.js";
import { readRemoteChildBinding } from "#execution/child-binding.js";
import type { PrewarmSessionResult } from "#protocol/prewarm-session.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { context, trace } from "#compiled/@opentelemetry/api/index.js";
import {
  EntityConflictError,
  HookConflictError,
  HookNotFoundError,
  RunExpiredError,
  StreamError,
  WorkflowRunNotFoundError,
} from "#compiled/@workflow/errors/index.js";

import type {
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
  EVE_VERSION_ATTRIBUTE,
  EVE_PREWARM_ATTRIBUTE,
  readParentLineage,
} from "#execution/eve-workflow-attributes.js";
import { EVE_MESSAGE_STREAM_VERSION } from "#protocol/session-http.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import { createLogger } from "#context/logging.js";
import { formatCapabilityError } from "#internal/capability-error.js";
import {
  getRun,
  getWorld,
  start,
  type Run,
  type StartOptionsWithoutDeploymentId,
  type WorkflowFunction,
  type WorkflowMetadata,
} from "#hosts/workflow/runtime/runtime.js";
import { assertStartClaims, pinRunId } from "#hosts/workflow/runtime/start-claim.js";
import type { SessionPredecessor } from "#protocol/session-events/families/session.js";
import { runtimeNodeId } from "#runtime/sessions/session-agent.js";
import { normalizeEveAttributes } from "#shared/normalize-attributes.js";
import {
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
import { isAgentTraceContext } from "#instrumentation/tracing/eve/agent-trace-context.js";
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
  StrandedSessionOwnerError,
  strandedIfDeploymentDeleted,
} from "#hosts/workflow/session-inbox/owner.js";
import { describeStrandedSession, SessionStrandedError } from "#shared/session-stranded-error.js";
const EVE_PACKAGE_INFO = resolveInstalledPackageInfo();

const log = createLogger("execution.workflow-runtime");

interface WorkflowHookRecord {
  readonly runId: string;
}

interface SessionInboxOwnerRecord extends WorkflowHookRecord {
  readonly sessionId: string;
}

const CONTINUATION_START_ATTEMPTS = 3;
const UPLOAD_CHUNK_BYTES = 1024 * 1024;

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

    storeSessionUpload: storeWorkflowSessionUpload,
  };
  return servedAgent === undefined ? runtime : scopeRuntimeContinuations(runtime, servedAgent);
}

export async function storeWorkflowSessionUpload(
  sessionId: string,
  uploadId: string,
  bytes: Uint8Array,
): Promise<void> {
  const namespace = uploadStreamNamespace(uploadId);
  const holder = await findSessionHookHolder(
    sessionInboxHookToken(sessionCommandHookToken(sessionId)),
  );
  if (holder === undefined) throw new SessionNotActiveError();
  try {
    await assertRunnableSessionOwner(holder);
  } catch (error) {
    if (error instanceof StrandedSessionOwnerError) throw sessionStrandedError(error);
    throw error;
  }
  if (isAmbientSessionEnded(sessionId)) throw new SessionNotActiveError();

  try {
    requireSessionId(await holder.metadata);
    const ops: Promise<void>[] = [];
    const writer = getRun(sessionId).getWritable<Uint8Array>({ namespace, ops }).getWriter();
    try {
      if (bytes.byteLength === 0) {
        await writer.write(new Uint8Array(0));
      } else {
        for (let offset = 0; offset < bytes.byteLength; offset += UPLOAD_CHUNK_BYTES) {
          await writer.write(bytes.subarray(offset, offset + UPLOAD_CHUNK_BYTES));
        }
      }
      await writer.close();
    } catch (error) {
      await writer.abort(error).catch(() => {});
      throw error;
    } finally {
      writer.releaseLock();
    }
    await Promise.all(ops);
  } catch (error) {
    if (error instanceof StrandedSessionOwnerError) throw sessionStrandedError(error);
    const stranded = await strandedIfDeploymentDeleted(error, holder);
    if (stranded instanceof StrandedSessionOwnerError) throw sessionStrandedError(stranded);
    if (isInactiveStreamWriteError(error)) throw new SessionNotActiveError();
    throw error;
  }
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

export async function hasRunEnded(runId: string): Promise<boolean> {
  return await durableRunEnded(workflowHost, runId);
}

export async function startWorkflowOnCurrentDeployment<TArgs extends unknown[], TResult>(
  workflow: WorkflowFunction<TArgs, TResult> | WorkflowMetadata,
  args: TArgs,
  options?: StartOptionsWithoutDeploymentId,
): Promise<Run<unknown> | Run<TResult>> {
  return await startWorkflowOnDeployment(
    workflow,
    args,
    await resolveCurrentWorkflowDeploymentId(),
    options,
  );
}

type StartClaim = (runId: string) => { readonly token: string; readonly metadata?: unknown };

export async function startWorkflowOnDeployment<TArgs extends unknown[], TResult>(
  workflow: WorkflowFunction<TArgs, TResult> | WorkflowMetadata,
  args: TArgs,
  deploymentId: string,
  options?: StartOptionsWithoutDeploymentId,
  claim?: StartClaim,
): Promise<Run<unknown> | Run<TResult>> {
  return await withWorkflowStartContext(async () => {
    if (deploymentId.length === 0 || deploymentId === "latest") {
      throw new Error("Workflow starts require an exact deployment id.");
    }
    const startOptions = {
      ...options,
      allowReservedAttributes: true,
      attributes: { ...options?.attributes, [EVE_VERSION_ATTRIBUTE]: EVE_PACKAGE_INFO.version },
      deploymentId,
    };
    if (claim === undefined) return await start(workflow, args, startOptions);
    const pinned = pinRunId(await getWorld(), startOptions);
    const run = await start(workflow, args, {
      ...startOptions,
      hook: claim(pinned.runId),
      world: pinned.world,
    });
    if (run.runId !== pinned.runId) {
      await run.cancel().catch(() => {});
      throw new Error(
        `Workflow started run "${run.runId}" instead of the pinned "${pinned.runId}", so its claimed hook names the wrong run.`,
      );
    }
    return run;
  });
}

export async function resolveCurrentWorkflowDeploymentId(): Promise<string> {
  const deploymentId =
    process.env.VERCEL_DEPLOYMENT_ID?.trim() || (await (await getWorld()).getDeploymentId()).trim();
  if (deploymentId.length === 0 || deploymentId === "latest") {
    throw new Error("Workflow runtime could not resolve an exact deployment id.");
  }
  return deploymentId;
}

async function resolveCurrentPrewarmDeploymentId(): Promise<string | undefined> {
  const hosted = process.env.VERCEL_DEPLOYMENT_ID?.trim();
  if (hosted !== undefined && hosted.length > 0) return hosted;
  const world = await getWorld();
  if (world.capabilities?.deploymentAffinity !== true) return undefined;
  return (await world.getDeploymentId?.())?.trim() || undefined;
}

async function withWorkflowStartContext<TResult>(callback: () => Promise<TResult>) {
  const activeContext = context.active();
  const workflowContext = isAgentTraceContext(activeContext)
    ? trace.deleteSpan(activeContext)
    : activeContext;
  return await context.with(workflowContext, callback);
}

registerDefaultSessionRuntimeFactory((options) =>
  options?.compiledArtifactsSource === undefined
    ? createWorkflowRuntime()
    : createWorkflowRuntime({
        compiledArtifactsSource: options.compiledArtifactsSource,
        nodeId: options.nodeId,
      }),
);
