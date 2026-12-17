import {
  EntityConflictError,
  HookConflictError,
  HookNotFoundError,
  RunExpiredError,
  WorkflowRunNotFoundError,
} from "#compiled/@workflow/errors/index.js";
import { resumeSessionInbox } from "#hosts/workflow/session-inbox/resume.js";
import {
  readInProcessMatchedStubRules,
  readInProcessStubFailure,
} from "#tool-stubs/in-process-state.js";
import {
  cancelRun,
  getHookByToken,
  getRun,
  getWorld,
  resumeHook,
} from "#hosts/workflow/runtime/runtime.js";
import { toolStubPlaybackWorkflowReference } from "#hosts/workflow/runtime/workflow-references.js";
import {
  hasRunEnded,
  startWorkflowOnCurrentDeployment,
} from "#hosts/workflow/runtime/workflow-runtime.js";
import type {
  StubRequest,
  ToolStubPlaybackWorkflowInput,
} from "#hosts/workflow/tool-stubs/workflow.js";
import { walkCauseChain } from "#shared/errors.js";
import {
  STUB_FAILURE_NAMESPACE,
  STUB_MATCHES_NAMESPACE,
  stubResponseNamespace,
  type StubCall,
  type StubResult,
  type StubScope,
} from "#tool-stubs/types.js";

async function writeRunStream<T>(sessionId: string, namespace: string, value: T): Promise<void> {
  const ops: Promise<unknown>[] = [];
  const writer = getRun(sessionId).getWritable<T>({ namespace, ops }).getWriter();
  try {
    await writer.write(value);
  } finally {
    writer.releaseLock();
    await Promise.all(ops);
  }
}

export async function startStubPlaybackStep(
  input: ToolStubPlaybackWorkflowInput,
): Promise<{ readonly runId: string }> {
  "use step";
  const startOptions = {
    hook: { token: input.token, metadata: { sessionId: input.sessionId } },
  };
  try {
    const run = await startWorkflowOnCurrentDeployment(
      toolStubPlaybackWorkflowReference,
      [input],
      startOptions,
    );
    return { runId: run.runId };
  } catch (error) {
    if (!isHookConflict(error)) throw error;
    const resolution = await resolveStubPlaybackConflict(input.token, input.sessionId);
    if (resolution.kind === "reuse") return { runId: resolution.runId };
    if (resolution.kind !== "retry") throw error;
    const run = await startWorkflowOnCurrentDeployment(
      toolStubPlaybackWorkflowReference,
      [input],
      startOptions,
    );
    return { runId: run.runId };
  }
}

function isHookConflict(error: unknown): boolean {
  for (const candidate of walkCauseChain(error)) {
    if (HookConflictError.is(candidate)) return true;
  }
  return false;
}

type StubPlaybackConflictResolution =
  | { readonly kind: "reuse"; readonly runId: string }
  | { readonly kind: "retry" }
  | { readonly kind: "conflict" };

async function resolveStubPlaybackConflict(
  token: string,
  sessionId: string,
): Promise<StubPlaybackConflictResolution> {
  let existing;
  try {
    existing = await getHookByToken(token);
  } catch (error) {
    return isInactivePlaybackTarget(error) ? { kind: "retry" } : { kind: "conflict" };
  }
  let ownerSessionId: unknown;
  try {
    const metadata = await existing.metadata;
    ownerSessionId =
      typeof metadata === "object" && metadata !== null
        ? (metadata as { readonly sessionId?: unknown }).sessionId
        : undefined;
  } catch {
    return { kind: "conflict" };
  }
  if (ownerSessionId === sessionId) {
    return { kind: "reuse", runId: existing.runId };
  }
  if (typeof ownerSessionId !== "string") return { kind: "conflict" };
  if (!(await hasRunEnded(ownerSessionId))) return { kind: "conflict" };
  try {
    await cancelRun(await getWorld(), existing.runId, {
      cancelReason: "Owner tool stub session ended.",
    });
  } catch (error) {
    if (!isInactivePlaybackTarget(error)) throw error;
  }
  return { kind: "retry" };
}

export async function stopStubPlaybackStep(input: { readonly runId: string }): Promise<void> {
  "use step";
  try {
    await cancelRun(await getWorld(), input.runId, {
      cancelReason: "Tool stub session ended.",
    });
  } catch (error) {
    if (!isInactivePlaybackTarget(error)) throw error;
  }
}

function isInactivePlaybackTarget(error: unknown): boolean {
  for (const candidate of walkCauseChain(error)) {
    if (
      HookNotFoundError.is(candidate) ||
      WorkflowRunNotFoundError.is(candidate) ||
      RunExpiredError.is(candidate) ||
      EntityConflictError.is(candidate)
    ) {
      return true;
    }
  }
  return false;
}

export async function publishStubResultStep(input: {
  readonly sessionId: string;
  readonly callId: string;
  readonly result: StubResult;
  readonly matchedRuleId?: string;
}): Promise<void> {
  "use step";
  if (input.matchedRuleId !== undefined) {
    await writeRunStream(input.sessionId, STUB_MATCHES_NAMESPACE, input.matchedRuleId);
  }
  await writeRunStream(input.sessionId, stubResponseNamespace(input.callId), input.result);
}

export async function publishStubFailureStep(input: {
  readonly sessionId: string;
  readonly error: string;
}): Promise<void> {
  "use step";
  await writeRunStream(input.sessionId, STUB_FAILURE_NAMESPACE, input.error);
}

export async function callToolStubStep(scope: StubScope, call: StubCall): Promise<StubResult> {
  "use step";
  return await requestStub(scope, { kind: "call", call });
}

export async function reportStubFailureStep(
  scope: StubScope,
  callId: string,
  error: string,
): Promise<void> {
  "use step";
  try {
    await requestStub(scope, { kind: "failure", callId, error });
  } catch (cause) {
    if (scope.rootSessionId === undefined) throw cause;
    await getRun(scope.rootSessionId).cancel({
      cancelReason: "Could not record a tool stub output-processing failure.",
    });
  }
}

async function requestStub(scope: StubScope, request: StubRequest): Promise<StubResult> {
  const root = scope.rootSessionId;
  if (root === undefined)
    throw new Error("Tool stub session is missing its durable playback owner.");
  const callId = request.kind === "call" ? request.call.callId : `${request.callId}:failure`;
  await resumeHook(scope.token, request);
  const reader = getRun(root)
    .getReadable<StubResult>({ namespace: stubResponseNamespace(callId) })
    .getReader();
  try {
    const { done, value } = await reader.read();
    if (done) throw new Error("Tool stub session ended without a response.");
    return value;
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}

function isMissingWorkflowWorld(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.message.includes("@workflow/core createWorld()") ||
      error.message.includes("can only be called inside a workflow"))
  );
}

export async function readStubFailure(sessionId: string): Promise<string | undefined> {
  try {
    const run = getRun(sessionId);
    const stream = run.getReadable<string>({ namespace: STUB_FAILURE_NAMESPACE });
    if ((await stream.getTailIndex()) < 0) {
      await stream.cancel();
      const status = await run.status;
      return status === "failed" || status === "cancelled"
        ? "Tool stub session failed before verification."
        : undefined;
    }
    const reader = stream.getReader();
    try {
      return (await reader.read()).value;
    } finally {
      await reader.cancel();
      reader.releaseLock();
    }
  } catch (error) {
    if (isMissingWorkflowWorld(error)) return readInProcessStubFailure(sessionId);
    throw error;
  }
}

export async function failStubSessionStep(sessionId: string): Promise<void> {
  "use step";
  await resumeSessionInbox(
    { sessionId },
    { kind: "session-failure", error: "Tool stub playback failed." },
  );
}

export async function readMatchedStubRules(sessionId: string): Promise<readonly string[]> {
  const inProcess = readInProcessMatchedStubRules(sessionId);
  if (inProcess !== undefined) return inProcess;
  try {
    const stream = getRun(sessionId).getReadable<string>({ namespace: STUB_MATCHES_NAMESPACE });
    const tail = await stream.getTailIndex();
    const reader = stream.getReader();
    const ids = new Set<string>();
    try {
      for (let index = 0; index <= tail; index++) {
        const { done, value } = await reader.read();
        if (done) throw new Error("Tool stub match records ended unexpectedly.");
        ids.add(value);
      }
      return [...ids];
    } finally {
      await reader.cancel();
      reader.releaseLock();
    }
  } catch (error) {
    if (isMissingWorkflowWorld(error)) return [];
    throw error;
  }
}
