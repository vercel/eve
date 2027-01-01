import { workflowToolChannel } from "#hosts/workflow/tools/body.js";
import {
  createHook as workflowCreateHook,
  getWorkflowMetadata as workflowGetMetadata,
} from "@workflow/core";
import { activeInProcessWorkflowShim } from "#hosts/in-process-workflow-shim.js";
import type { AuthorizationChallenge } from "#harness/authorization.js";
import type { AuthorizationCallback } from "#shared/connection-types.js";
import type { ToolContext } from "#tools/definition.js";
import {
  findWorkflowToolRunContext,
  type WorkflowToolRunContext,
} from "#hosts/workflow/tools/ask.js";
import { ownerFieldsOf } from "#execution/agent-sessions/owner.js";
import { signInHookToken } from "#execution/callback-hook-tokens.js";
import { disposeHook } from "#hosts/workflow/runtime/hook-ownership.js";
import { signInInteractionId, signInRequest } from "#harness/interaction-facts.js";
import { relayEvent } from "#channel/relay-event.js";
import type { RelayedInteractionEvent } from "#channel/types.js";
import type {
  WorkflowStepAuthorizationResult,
  WorkflowStepContext,
  WorkflowStepInvocation,
  WorkflowStepResult,
} from "#hosts/workflow/tools/step-context.js";

type IdentifiedAuthorizationChallenge = AuthorizationChallenge & { readonly attemptId: string };

interface WorkflowContextArgument {
  readonly ctx: ToolContext;
  readonly run: WorkflowToolRunContext;
}

function createStepHook<T = unknown>(options?: { readonly token?: string }) {
  const shim = activeInProcessWorkflowShim();
  return shim !== undefined
    ? (shim.createHook(options) as ReturnType<typeof workflowCreateHook<T>>)
    : workflowCreateHook<T>(options);
}

function stepWorkflowMetadata() {
  const shim = activeInProcessWorkflowShim();
  return shim !== undefined ? shim.getWorkflowMetadata() : workflowGetMetadata();
}

export function workflowToolStep(
  original: (...args: unknown[]) => Promise<unknown>,
  execute: (invocation: WorkflowStepInvocation) => Promise<unknown>,
) {
  return new Proxy(original, {
    apply(target, receiver, args: unknown[]) {
      const contextArgument = findWorkflowContextArgument(args);
      if (contextArgument === undefined) {
        return Reflect.apply(target, receiver, args);
      }
      return executeAuthorizedStep(execute, receiver, args, contextArgument);
    },
  });
}

function findWorkflowContextArgument(
  args: readonly unknown[],
): WorkflowContextArgument | undefined {
  for (const arg of args) {
    const run = findWorkflowToolRunContext(arg);
    if (run !== undefined) {
      return { ctx: arg as ToolContext, run };
    }
  }
  return undefined;
}

async function executeAuthorizedStep(
  execute: (invocation: WorkflowStepInvocation) => Promise<unknown>,
  receiver: unknown,
  args: unknown[],
  contextArgument: WorkflowContextArgument,
): Promise<unknown> {
  const { ctx, run } = contextArgument;
  const authorizationResults: WorkflowStepAuthorizationResult[] = [];
  const pending = new Map<string, IdentifiedAuthorizationChallenge>();

  for (;;) {
    const callback = createStepHook<unknown>({ token: signInHookToken(crypto.randomUUID()) });
    try {
      let result: WorkflowStepResult;
      try {
        result = await invokeAuthorizedStep({
          args,
          authorizationResults,
          callbackToken: callback.token,
          ctx,
          execute,
          receiver,
          run,
        });
      } catch (error) {
        if (!ctx.abortSignal.aborted) {
          await reportPendingAsFailed(run, ctx.abortSignal, pending);
        }
        throw error;
      }

      await reconcileCompletedAuthorizations(
        run,
        ctx.abortSignal,
        pending,
        authorizationResults,
        result.authorized,
      );

      if (result.kind === "result") {
        await reportPendingAsFailed(run, ctx.abortSignal, pending);
        return result.output;
      }

      await collectAuthorizationCallbacks({
        authorizationResults,
        callback,
        challenges: result.challenges,
        ctx,
        pending,
        run,
      });
    } finally {
      await disposeHook(callback);
    }
  }
}

async function invokeAuthorizedStep(input: {
  readonly args: unknown[];
  readonly authorizationResults: readonly WorkflowStepAuthorizationResult[];
  readonly callbackToken: string;
  readonly ctx: ToolContext;
  readonly execute: (invocation: WorkflowStepInvocation) => Promise<unknown>;
  readonly receiver: unknown;
  readonly run: WorkflowToolRunContext;
}): Promise<WorkflowStepResult> {
  const { args, authorizationResults, callbackToken, ctx, execute, receiver, run } = input;
  const context: WorkflowStepContext = {
    callId: ctx.callId,
    toolName: ctx.toolName,
    session: ctx.session,
    abortSignal: ctx.abortSignal,
    baseUrl: stepWorkflowMetadata().url,
    token: callbackToken,
    authorizationResults,
    delegated: run.agentContext.delegated === true,
    channel: workflowToolChannel(run.agentContext),
    sandbox: {
      ...ownerFieldsOf(run.agentContext),
      sessionId: run.agentContext.sandbox.sessionId,
      state: run.agentContext.sandbox.state,
    },
  };
  const invocation: WorkflowStepInvocation = {
    args: args.map((arg) => (arg === ctx ? null : arg)),
    context,
    contextIndexes: args.flatMap((arg, index) => (arg === ctx ? [index] : [])),
  };
  return (await execute.call(receiver, invocation)) as WorkflowStepResult;
}

async function reconcileCompletedAuthorizations(
  run: WorkflowToolRunContext,
  signal: AbortSignal,
  pending: Map<string, IdentifiedAuthorizationChallenge>,
  authorizationResults: WorkflowStepAuthorizationResult[],
  authorizedAttemptIds: readonly string[],
): Promise<void> {
  const authorized = new Set(authorizedAttemptIds);
  for (const attemptId of authorized) {
    const challenge = pending.get(attemptId);
    if (challenge !== undefined) {
      await reportAuthorization(run, signal, challenge, "accepted");
    }
    pending.delete(attemptId);
  }

  for (let index = authorizationResults.length - 1; index >= 0; index--) {
    const result = authorizationResults[index];
    if (result !== undefined && authorized.has(result.attemptId)) {
      authorizationResults.splice(index, 1);
    }
  }
}

async function collectAuthorizationCallbacks(input: {
  readonly authorizationResults: WorkflowStepAuthorizationResult[];
  readonly callback: AsyncIterable<unknown>;
  readonly challenges: readonly AuthorizationChallenge[];
  readonly ctx: ToolContext;
  readonly pending: Map<string, IdentifiedAuthorizationChallenge>;
  readonly run: WorkflowToolRunContext;
}): Promise<void> {
  const { authorizationResults, callback, challenges, ctx, pending, run } = input;
  for (const challenge of challenges) {
    const identified = requireAttemptId(challenge);
    pending.set(identified.attemptId, identified);
    await reportAuthorization(run, ctx.abortSignal, identified);

    try {
      const response = await waitForCallback(callback, identified, ctx.abortSignal);
      authorizationResults.push({
        name: identified.name,
        instanceId: identified.instanceId,
        attemptId: identified.attemptId,
        hookUrl: identified.hookUrl,
        principal: identified.principal,
        resume: identified.resume,
        callback: response.callback,
        ...(response.source !== undefined && { source: response.source }),
      });
    } catch (error) {
      if (!ctx.abortSignal.aborted) {
        await reportAuthorization(run, ctx.abortSignal, identified, "failed");
      }
      throw error;
    }
  }
}

function requireAttemptId(challenge: AuthorizationChallenge): IdentifiedAuthorizationChallenge {
  if (challenge.attemptId === undefined) {
    throw new Error(`Workflow authorization challenge "${challenge.name}" has no attempt id.`);
  }
  return challenge as IdentifiedAuthorizationChallenge;
}

async function reportPendingAsFailed(
  run: WorkflowToolRunContext,
  signal: AbortSignal,
  pending: ReadonlyMap<string, IdentifiedAuthorizationChallenge>,
): Promise<void> {
  for (const challenge of pending.values()) {
    await reportAuthorization(run, signal, challenge, "failed");
  }
}

async function reportAuthorization(
  run: WorkflowToolRunContext,
  signal: AbortSignal,
  challenge: IdentifiedAuthorizationChallenge,
  outcome?: "accepted" | "failed",
): Promise<void> {
  const event = runSignIn(run.from, challenge, outcome);
  const acknowledged = createStepHook<void>();
  try {
    await acknowledged.getConflict();
    await withAbort(
      run.owner.send({
        kind: "request",
        from: run.from,
        replyTo: acknowledged.token,
        request: {
          kind: "relay",
          event: {
            kind: "subagent-interaction",
            callId: run.from.callId,
            childSessionId: run.from.runId,
            subagentName: run.from.toolName,
            events: [event],
          },
        },
      }),
      signal,
    );
    await withAbort(acknowledged, signal);
  } finally {
    await disposeHook(acknowledged);
  }
}

interface ReadStepCallback {
  readonly callback: AuthorizationCallback;
  readonly source?: "external" | "internal";
}

async function waitForCallback(
  hook: AsyncIterable<unknown>,
  challenge: IdentifiedAuthorizationChallenge,
  signal: AbortSignal,
): Promise<ReadStepCallback> {
  const iterator = hook[Symbol.asyncIterator]();
  for (;;) {
    const next = await withAbort(iterator.next(), signal);
    if (next.done) {
      throw new Error("Authorization callback closed before sign-in completed.");
    }
    const callback = readCallback(next.value, challenge);
    if (callback !== undefined) {
      return callback;
    }
  }
}

async function withAbort<T>(pending: PromiseLike<T>, signal: AbortSignal): Promise<T> {
  let abort!: () => void;
  const cancelled = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason ?? new Error("Workflow authorization cancelled."));
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) {
      abort();
    }
  });
  try {
    return await Promise.race([pending, cancelled]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

function readCallback(
  value: unknown,
  challenge: IdentifiedAuthorizationChallenge,
): ReadStepCallback | undefined {
  if (
    typeof value !== "object" ||
    value === null ||
    !("payloads" in value) ||
    !Array.isArray(value.payloads)
  ) {
    return undefined;
  }

  for (const payload of value.payloads) {
    const received = payload?.authorizationCallback;
    if (
      received?.attemptId !== challenge.attemptId ||
      received?.connectionName !== challenge.name
    ) {
      continue;
    }
    const callback = received.callback;
    if (
      typeof callback?.method !== "string" ||
      typeof callback.params !== "object" ||
      callback.params === null ||
      Array.isArray(callback.params)
    ) {
      continue;
    }
    if (!Object.values(callback.params).every((param) => typeof param === "string")) {
      continue;
    }
    if (callback.body !== undefined && typeof callback.body !== "string") {
      continue;
    }
    const source =
      received.source === "external" || received.source === "internal"
        ? (received.source as "external" | "internal")
        : undefined;
    return source === undefined ? { callback } : { callback, source };
  }
  return undefined;
}

function runSignIn(
  from: { readonly taskId?: string; readonly turnId: string },
  challenge: AuthorizationChallenge,
  outcome?: "accepted" | "failed",
): RelayedInteractionEvent {
  if (outcome === undefined) {
    return relayEvent(
      "interaction.opened",
      signInRequest(challenge, {
        prompt: `Sign in to ${challenge.name} to continue.`,
        subject: from.taskId === undefined ? { turnId: from.turnId } : { taskId: from.taskId },
      }),
    );
  }
  return relayEvent("interaction.settled", {
    interactionId: signInInteractionId(challenge),
    outcome,
  });
}
