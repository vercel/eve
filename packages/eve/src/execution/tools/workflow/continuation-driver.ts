import { relayEvent } from "#channel/relay-event.js";
import type { SubagentInteractionHookPayload } from "#channel/types.js";
import type { WorkflowRunAddress } from "#context/core-host.js";
import { stepCatalog } from "#definitions/harness/stack.js";
import { CallbackBaseUrlKey } from "#execution/hitl/authorization-attempts.js";
import {
  callsBackFor,
  ownCallbacks,
  ResumeSignInKey,
  settleSignIns,
  signInsAnswered,
  signInsEnded,
  type SignInAnswer,
  type SignInEnding,
} from "#execution/hitl/sign-in-callbacks.js";
import { registrationOf } from "#execution/core/tool-registration.js";
import { callsEndTurn, settleTurn } from "#execution/step/after-model.js";
import { endsTurnTools } from "#execution/model-port/call/tools.js";
import {
  consumeContinuationWakes,
  findContinuation,
  peekContinuationWakes,
  replaceContinuation,
  settleContinuationCall,
  wakeTaskWaiterOrDeliverResult,
  type ContinuationDriver,
} from "#execution/core/continuation-driver.js";
import {
  hasQueuedTurnInput,
  parkSession,
  stepSourceOf,
  waitOf,
  workingTaskIdsOf,
  type SessionStore,
  type StepRuntime,
} from "#execution/core/step-session.js";
import { renderTaskReceipt, renderTaskResults } from "#execution/tasks/render.js";
import { entryPointOf, isAgentTool } from "#execution/tasks/tool-entry-point.js";
import {
  launchStartingBatch,
  programAgentExecuteInput,
  sendHeldCommands,
} from "#execution/tools/workflow/continuation-launch.js";
import {
  captureCallAuth,
  deltaUsage,
  detachedContinuationEntry,
  projectExecuteOutput,
  projectTaskResultBody,
  runRequestIds,
} from "#execution/tools/workflow/continuation-output.js";
import {
  generateTaskId,
  isActiveWorkflowTaskRun,
  isAgentModelsWorkflowId,
  packJsonRecord,
  parseWorkflowToolInboxWake,
  readWorkflowToolContinuations,
  readWorkflowToolState,
  splitTaskIdInput,
  TASK_CANCEL_REASON,
  WORKFLOW_TOOL_CONTINUATION_KIND,
  type WorkflowToolDetachedState,
  type WorkflowToolExecuteRunningState,
  type WorkflowToolStartingState,
  type WorkflowToolWakeMessage,
} from "#execution/tools/workflow/continuation-state.js";
import type {
  WorkflowToolAskRequest,
  WorkflowToolRunMessage,
  WorkflowToolRunRequestMessage,
} from "#execution/tools/workflow/messages.js";
import {
  workflowToolRunFailureMessage,
  workflowToolRunOutcomeToToolResult,
} from "#execution/tools/workflow/outcome.js";
import { createRuntimeToolResultFromValue } from "#harness/action-result-helpers.js";
import { callProgress } from "#harness/call-facts.js";
import { readHitlState } from "#harness/hitl/index.js";
import {
  endTask,
  openChild,
  recordChildSent,
  relay,
  relayedMirror,
  settleTask,
  startTask,
  type TaskCallOutcome,
} from "#harness/session-machine/host-transitions.js";
import { lateTaskSpend, taskSpend } from "#harness/session-machine/runs.js";
import {
  CANCELLED_CALL_RESULT,
  endContinuation,
  finishRun,
  saveContinuations,
} from "#harness/session-machine/transitions.js";
import type { StepResult } from "#harness/types.js";
import { earliestWakeAt, type ContinuationSummary } from "#kernel/continuation.js";
import { nextTaskHold } from "#kernel/session-state.js";
import {
  createEveSessionStreamRoutePath,
  createEveSubagentStreamRoutePath,
} from "#protocol/routes.js";
import type { InteractionRequest } from "#protocol/session-events/families/interaction.js";
import { activeTurnIdOf } from "#protocol/session-projection.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import type { StepCatalog } from "#shared/step-catalog.js";
import { resolveToolCallInputObject } from "#shared/tool-call-input.js";

function relayedSignInAnswers(
  tables: SessionView,
  payload: SubagentInteractionHookPayload,
): readonly SignInAnswer[] {
  return payload.events.flatMap((event) => {
    if (event.type !== "interaction.settled") return [];
    const { interactionId, outcome } = event.data;
    if (outcome !== "accepted" && outcome !== "declined") return [];
    const answered = relayedMirror(tables, payload, interactionId);
    const signIn = answered?.request.signIn;
    if (answered?.status !== "open" || signIn === undefined) return [];
    return [{ interactionId, outcome, signIn }];
  });
}

function relayedSignInEndings(
  tables: SessionView,
  payload: SubagentInteractionHookPayload,
): readonly SignInEnding[] {
  return payload.events.flatMap((event) => {
    if (event.type !== "interaction.settled") return [];
    const { interactionId, outcome } = event.data;
    if (outcome === "accepted" || outcome === "declined") return [];
    const ended = relayedMirror(tables, payload, interactionId);
    if (ended?.status !== "open" || ended.request.signIn === undefined) return [];
    return [{ interactionId, reason: event.data.reason ?? outcome }];
  });
}

function workflowAskHookPayload(
  message: WorkflowToolRunRequestMessage & { readonly request: WorkflowToolAskRequest },
): SubagentInteractionHookPayload {
  const { from, replyTo } = message;
  const authored = message.request.request;
  if (typeof authored.prompt !== "string" || authored.prompt.length === 0) {
    throw new TypeError("A workflow tool run request needs a non-empty `prompt`.");
  }
  const request: { -readonly [K in keyof InteractionRequest]: InteractionRequest[K] } = {
    kind: "question",
    prompt: authored.prompt,
  };
  if (authored.allowFreeform !== undefined) request.allowFreeform = authored.allowFreeform;
  if (authored.display !== undefined) request.display = authored.display;
  if (authored.title !== undefined) request.title = authored.title;
  if (authored.options !== undefined) request.options = [...authored.options];
  if (authored.initialOptionId !== undefined) request.initialOptionId = authored.initialOptionId;
  return {
    callId: from.callId,
    childSessionId: from.runId,
    events: [
      relayEvent("interaction.opened", {
        interactionId: replyTo,
        origin: {
          call: { callId: from.callId, input: from.input, name: from.toolName },
          interactionId: replyTo,
          sessionId: from.runId,
        },
        request,
        subject: { callId: from.callId },
      }),
    ],
    kind: "subagent-interaction",
    route: { childContinuationToken: replyTo },
    subagentName: from.toolName,
  };
}

async function handleAuxiliaryMessage(
  runtime: StepRuntime,
  store: SessionStore,
  message: Exclude<WorkflowToolRunMessage, WorkflowToolWakeMessage>,
): Promise<void> {
  const { runId, taskId } = message.from;
  if (taskId !== undefined && !isActiveWorkflowTaskRun(store.session().state, taskId, runId)) {
    return;
  }
  if (message.kind === "report") {
    const call = store.view().projection.view.calls[message.from.callId];
    if (call !== undefined && call.status !== "settled") {
      await store.publish(callProgress(message.from.callId, message.update));
    }
    return;
  }
  if (message.kind === "agent-started") {
    const parentSessionId = store.session().sessionId;
    const stream =
      message.session.kind === "remote"
        ? createEveSubagentStreamRoutePath({
            callId: message.from.callId,
            childSessionId: message.session.sessionId,
            parentSessionId,
          })
        : createEveSessionStreamRoutePath(message.session.sessionId);
    if (message.session.kind === "remote") {
      const binding: Record<string, import("#shared/json.js").JsonValue> = {
        callId: message.from.callId,
        childSessionId: message.session.sessionId,
        name: message.session.name,
        streamPath: stream,
        url: message.session.url,
      };
      if (message.session.resolverId !== undefined) binding.resolverId = message.session.resolverId;
      if (message.session.dynamicBinding !== undefined) {
        binding.dynamicBinding = JSON.parse(
          JSON.stringify(message.session.dynamicBinding),
        ) as import("#shared/json.js").JsonValue;
      }
      if (message.session.earlierProtocol !== undefined) {
        binding.earlierProtocol = message.session.earlierProtocol;
      }
      await runtime.hostPorts.host.workflowRuns?.recordRemoteBinding?.(parentSessionId, binding);
    }
    await store.apply(
      openChild(
        {
          name: message.session.name,
          owner: { callId: message.from.callId },
          sessionId: message.session.sessionId,
          stream,
        },
        { taskId: message.from.taskId, turnId: message.from.turnId },
      ),
    );
    return;
  }
  if (message.kind === "agent-sent") {
    await store.apply(
      recordChildSent(
        {
          callId: message.from.callId,
          childDeliveryId: message.deliveryId,
          sessionId: message.sessionId,
        },
        { taskId: message.from.taskId, turnId: message.from.turnId },
      ),
    );
    return;
  }
  if (message.kind === "withdraw") {
    const requestIds = [...readHitlState(store.session().state).relays]
      .filter(
        ([requestId, route]) =>
          requestId === message.replyTo && route.workflowAsk !== undefined && route.runId === runId,
      )
      .map(([requestId]) => requestId);
    if (requestIds.length > 0) {
      await store.apply(finishRun(store.view(), { requestIds }));
    }
    return;
  }
  const { request } = message;
  const sessionId = store.session().sessionId;
  const baseUrl = runtime.ctx?.get(CallbackBaseUrlKey);
  const resumeSignIn = runtime.ctx?.get(ResumeSignInKey);
  const own = baseUrl === undefined ? undefined : ownCallbacks(sessionId, baseUrl);
  if (request.kind === "relay") {
    if (resumeSignIn !== undefined && own !== undefined) {
      const tables = store.view().projection.view;
      const toSettle = [
        ...relayedSignInAnswers(tables, request.event).flatMap((answer) =>
          signInsAnswered(tables, answer, own),
        ),
        ...relayedSignInEndings(tables, request.event).flatMap((ending) =>
          signInsEnded(tables, ending, own),
        ),
      ];
      if (toSettle.length > 0) {
        await settleSignIns(resumeSignIn, toSettle);
      }
    }
    await store.apply(
      relay(store.view(), {
        callsBack: own === undefined ? undefined : callsBackFor(own),
        payload: request.event,
        relays: readHitlState(store.session().state).relays,
        runId,
      }),
    );
    return;
  }
  await store.apply(
    relay(store.view(), {
      payload: workflowAskHookPayload({ ...message, request }),
      relays: readHitlState(store.session().state).relays,
      runId,
      workflowAsk: { control: request.control },
    }),
  );
}

async function handleForegroundWake(
  runtime: StepRuntime,
  store: SessionStore,
  message: Extract<WorkflowToolWakeMessage, { readonly kind: "outcome" }>,
  getCatalog: () => Promise<StepCatalog>,
): Promise<boolean> {
  const entry = findContinuation(store, message.from.callId, WORKFLOW_TOOL_CONTINUATION_KIND);
  const state = entry ? readWorkflowToolState(entry) : undefined;
  if (
    state === undefined ||
    (state.phase !== "running" && state.phase !== "interrupting") ||
    state.runId !== message.from.runId
  ) {
    return false;
  }
  const requestIds = runRequestIds(store.session(), message.from.runId);
  if (requestIds.length > 0) {
    await store.apply(finishRun(store.view(), { requestIds }));
  }
  const result = workflowToolRunOutcomeToToolResult(message);
  const batch = store.view().turn.batches.find((candidate) => state.callId in candidate.work);
  const inOwnedBatch = state.programCall === true || batch?.owner !== undefined;
  const remainingUnsettled =
    batch === undefined
      ? 1
      : Object.entries(batch.work).filter(
          ([id, item]) => id !== state.callId && item.phase.kind !== "settled",
        ).length;
  const catalog = await getCatalog();
  const output = await projectExecuteOutput(
    runtime,
    store,
    result,
    catalog.get(state.toolName),
    inOwnedBatch,
  );
  const callEndsTurn =
    batch !== undefined &&
    batch.owner === undefined &&
    (await callsEndTurn(
      [
        {
          failed: result.isError === true,
          output: result.output,
          toolCallId: state.callId,
          toolName: state.toolName,
        },
      ],
      endsTurnTools(catalog, runtime.endsTurn),
    ));
  const shouldEndTurn =
    batch !== undefined &&
    batch.owner === undefined &&
    remainingUnsettled === 0 &&
    (batch.endsTurn === true || callEndsTurn);
  await settleContinuationCall(
    runtime,
    store,
    state.callId,
    state.toolName,
    output,
    message.usage,
    result,
    callEndsTurn ? { endsTurn: true } : undefined,
  );
  return shouldEndTurn;
}

async function handleDetachedWake(
  runtime: StepRuntime,
  store: SessionStore,
  message: WorkflowToolWakeMessage,
  getCatalog: () => Promise<StepCatalog>,
): Promise<void> {
  const { detached } = readWorkflowToolContinuations(store.session().state);
  const found =
    message.from.taskId !== undefined
      ? detached.find(({ state }) => state.taskId === message.from.taskId)
      : detached.find(({ state }) => state.runId === message.from.runId);
  if (found === undefined) return;
  const { continuation, state } = found;
  if (state.runId !== message.from.runId) return;
  const taskId = state.taskId;
  const address: WorkflowRunAddress = { hookToken: state.hookToken, runId: state.runId };
  const port = runtime.hostPorts.host.workflowRuns;

  if (state.cancelled === true) {
    if (message.kind === "usage" || message.kind === "outcome") {
      const spend = deltaUsage(message.usage, state.usage);
      if (spend !== undefined) await store.apply(lateTaskSpend(store.view(), spend));
      if (message.kind === "outcome") {
        await store.apply(endContinuation(store.view(), continuation.callId, "cancelled"));
      } else if (message.usage !== undefined) {
        await replaceContinuation(
          store,
          detachedContinuationEntry(
            { ...state, usage: message.usage },
            continuation.task?.authSnapshot,
          ),
        );
      }
    } else if (message.kind === "started") {
      await port?.send(address, { kind: "end", reason: TASK_CANCEL_REASON });
    }
    return;
  }

  if (store.view().projection.view.tasks[taskId]?.status === "ended") return;

  if (message.kind === "started") {
    if (state.started) return;
    const held = state.heldCommands;
    const { heldCommands: _held, ...rest } = state;
    const startedState: WorkflowToolDetachedState = { ...rest, started: true };
    await replaceContinuation(
      store,
      detachedContinuationEntry(startedState, continuation.task?.authSnapshot),
    );
    const failedCallIds = await sendHeldCommands(port, address, held);
    if (failedCallIds.length > 0) {
      const failedSet = new Set(failedCallIds);
      const failedCalls = startedState.activeCalls.filter((call) => failedSet.has(call.callId));
      const remainingCalls = startedState.activeCalls.filter((call) => !failedSet.has(call.callId));
      if (failedCalls.length > 0) {
        await store.apply(
          settleTask(store.view(), {
            calls: failedCalls,
            outcome: {
              error: `Task "${taskId}" is no longer running and could not receive the follow-up message.`,
              status: "failed",
            },
          }),
        );
      }
      await replaceContinuation(
        store,
        detachedContinuationEntry(
          { ...startedState, activeCalls: remainingCalls },
          continuation.task?.authSnapshot,
        ),
      );
    }
    return;
  }

  if (message.kind === "usage") {
    const spend = deltaUsage(message.usage, state.usage);
    await replaceContinuation(
      store,
      detachedContinuationEntry(
        { ...state, usage: message.usage },
        continuation.task?.authSnapshot,
      ),
    );
    if (spend !== undefined) {
      await store.apply(
        taskSpend(store.view(), {
          settling: [],
          sourceCallId: message.from.callId,
          spend,
          taskId,
        }),
      );
    }
    return;
  }

  if (message.kind === "reply") {
    const spend = deltaUsage(message.usage, state.usage);
    const settlingSet = new Set(message.callIds);
    const matched = state.activeCalls.filter((call) => settlingSet.has(call.callId));
    const remaining = state.activeCalls.filter((call) => !settlingSet.has(call.callId));
    const outcome: Exclude<TaskCallOutcome, { readonly status: "cancelled" }> = {
      output: message.output,
      status: "completed",
    };
    const nextState: WorkflowToolDetachedState = {
      ...state,
      activeCalls: remaining,
      ...(message.usage !== undefined && { usage: message.usage }),
    };
    await replaceContinuation(
      store,
      detachedContinuationEntry(nextState, continuation.task?.authSnapshot),
    );
    const settled = settleTask(store.view(), { calls: matched, outcome });
    if (settled.events.length > 0) await store.apply(settled);
    if (spend !== undefined) {
      await store.apply(
        taskSpend(store.view(), {
          settling: settled.events,
          sourceCallId: message.from.callId,
          spend,
          taskId,
        }),
      );
    }
    if (matched.length > 0) {
      const body = await projectTaskResultBody(runtime, store, {
        calls: matched,
        definition: (await getCatalog()).get(state.toolName),
        outcome,
        taskId,
        toolName: state.toolName,
      });
      const block = renderTaskResults([
        { body, status: "completed", taskId, tool: state.toolName },
      ]);
      await wakeTaskWaiterOrDeliverResult(store, { block, id: taskId, status: "completed" });
    }
    return;
  }

  const spend = deltaUsage(message.usage, state.usage);
  const outcome: TaskCallOutcome =
    message.result.status === "completed"
      ? { output: message.result.output, status: "completed" }
      : message.result.status === "failed"
        ? { error: workflowToolRunFailureMessage(message), status: "failed" }
        : { status: "cancelled" };
  const remaining = state.activeCalls;
  const settled = settleTask(store.view(), { calls: remaining, outcome });
  if (settled.events.length > 0) await store.apply(settled);
  if (spend !== undefined) {
    await store.apply(
      taskSpend(store.view(), {
        settling: settled.events,
        sourceCallId: message.from.callId,
        spend,
        taskId,
      }),
    );
  }
  const requestIds = runRequestIds(store.session(), message.from.runId);
  await store.apply(finishRun(store.view(), { requestIds, taskId }));
  await store.apply(endTask(store.view(), { outcome, taskId }));
  await store.apply(
    endContinuation(
      store.view(),
      continuation.callId,
      outcome.status === "cancelled" ? "cancelled" : outcome.status,
    ),
  );
  if (remaining.length > 0 && outcome.status !== "cancelled") {
    const body = await projectTaskResultBody(runtime, store, {
      calls: remaining,
      definition: (await getCatalog()).get(state.toolName),
      outcome,
      taskId,
      toolName: state.toolName,
    });
    const block = renderTaskResults([
      { body, status: outcome.status, taskId, tool: state.toolName },
    ]);
    await wakeTaskWaiterOrDeliverResult(store, { block, id: taskId, status: outcome.status });
  } else if (remaining.length > 0) {
    await wakeTaskWaiterOrDeliverResult(store);
  }
}

export const workflowToolContinuationDriver: ContinuationDriver = {
  kind: WORKFLOW_TOOL_CONTINUATION_KIND,

  start({ callId, clearedBy, ctx, definition, event, input, programCall, toolName }) {
    if (definition?.workflowId === undefined) return undefined;
    const raw = resolveToolCallInputObject(input, { callId, toolName });
    const auth = captureCallAuth(ctx);
    const isAgent = isAgentTool(definition) || isAgentModelsWorkflowId(definition.workflowId);
    const authSnapshot = auth;
    if (programCall === true) {
      const { executeInput, workflowId } = programAgentExecuteInput(definition, toolName, raw);
      const state: WorkflowToolStartingState = {
        auth,
        ...(authSnapshot !== undefined && { authSnapshot }),
        callId,
        ...(clearedBy !== undefined && { clearedBy }),
        entryPoint: "execute",
        ...(executeInput !== undefined && { executeInput }),
        input: raw,
        isAgent,
        phase: "starting",
        programCall: true,
        sequence: event.sequence,
        stepIndex: event.stepIndex,
        toolName,
        turnId: event.turnId,
        workflowId,
      };
      return {
        callId,
        kind: WORKFLOW_TOOL_CONTINUATION_KIND,
        onSteer: "cancel",
        state: packJsonRecord(state),
        version: 1,
      };
    }

    const rawEntry = entryPointOf(definition);
    let entryPoint: WorkflowToolStartingState["entryPoint"] = rawEntry;
    let callInput = raw;
    let targetTaskId: string | undefined;
    if (rawEntry === "serve") {
      const split = splitTaskIdInput(raw);
      callInput = split.input;
      if (split.taskId !== undefined) {
        entryPoint = "receive";
        targetTaskId = split.taskId;
      }
    }
    const executeInput = definition.executeInput?.(callInput);
    const reg = registrationOf(definition);
    const canBackground =
      entryPoint === "execute" && !(reg?.kind === "durable" && reg.canBackground === false);
    const state: WorkflowToolStartingState = {
      auth,
      ...(authSnapshot !== undefined && { authSnapshot }),
      callId,
      canBackground,
      ...(clearedBy !== undefined && { clearedBy }),
      entryPoint,
      ...(executeInput !== undefined && { executeInput }),
      input: callInput,
      isAgent,
      phase: "starting",
      sequence: event.sequence,
      stepIndex: event.stepIndex,
      ...(targetTaskId !== undefined && { targetTaskId }),
      toolName,
      turnId: event.turnId,
      workflowId: definition.workflowId,
    };
    return {
      callId,
      kind: WORKFLOW_TOOL_CONTINUATION_KIND,
      onSteer: entryPoint === "execute" ? "cancel" : "keep",
      state: packJsonRecord(state),
      version: 1,
    };
  },

  inspect(runtime, store) {
    const wakes = peekContinuationWakes(runtime).flatMap((wake) => {
      const parsed = parseWorkflowToolInboxWake(wake);
      return parsed === undefined ? [] : [parsed];
    });
    const { detached, foreground } = readWorkflowToolContinuations(store.session().state);
    const summaries: ContinuationSummary[] = [];

    const interactions = store.view().projection.view.interactions;
    for (const { continuation, state } of foreground) {
      const { state: _state, ...summary } = continuation;
      if (state.phase === "starting") {
        summaries.push(summary);
        continue;
      }
      const hasWake = wakes.some(
        (m) =>
          m.from.taskId === undefined &&
          m.from.callId === state.callId &&
          m.from.runId === state.runId,
      );
      if (hasWake) {
        const { canBackground: _bg, waiting: _waiting, ...runnable } = summary;
        summaries.push({ ...runnable, onSteer: "keep", woken: true });
      } else if (
        summary.canBackground === true &&
        runRequestIds(store.session(), state.runId).some(
          (id) => interactions[id]?.status === "open",
        )
      ) {
        const { canBackground: _bg, ...nonBackgroundable } = summary;
        summaries.push(nonBackgroundable);
      } else {
        summaries.push(summary);
      }
    }

    for (const { continuation, state } of detached) {
      const { state: _state, ...summary } = continuation;
      const hasWake = wakes.some(
        (m) =>
          m.from.runId === state.runId &&
          (m.from.taskId === undefined || m.from.taskId === state.taskId),
      );
      if (hasWake) {
        const { waiting: _waiting, ...runnable } = summary;
        summaries.push({ ...runnable, woken: true });
      } else {
        summaries.push(summary);
      }
    }

    return summaries;
  },

  async resume(runtime, store): Promise<StepResult> {
    let cachedCatalog: Promise<StepCatalog> | undefined;
    const getCatalog = () => (cachedCatalog ??= stepCatalog(stepSourceOf(runtime, store)));

    const wakes = consumeContinuationWakes(
      runtime,
      (wake) => parseWorkflowToolInboxWake(wake) !== undefined,
    ).flatMap((wake) => {
      const parsed = parseWorkflowToolInboxWake(wake);
      return parsed === undefined ? [] : [parsed];
    });

    let endedTurn = false;
    for (const message of wakes) {
      if (
        message.kind === "request" ||
        message.kind === "withdraw" ||
        message.kind === "report" ||
        message.kind === "agent-started" ||
        message.kind === "agent-sent"
      ) {
        await handleAuxiliaryMessage(runtime, store, message);
        continue;
      }
      if (message.from.taskId === undefined) {
        const handledForeground =
          message.kind === "outcome" &&
          (await handleForegroundWake(runtime, store, message, getCatalog));
        if (handledForeground) {
          endedTurn = true;
        } else {
          await handleDetachedWake(runtime, store, message, getCatalog);
        }
      } else {
        await handleDetachedWake(runtime, store, message, getCatalog);
      }
    }

    await launchStartingBatch(runtime, store, getCatalog);
    const activeTurnId = activeTurnIdOf(store.view().projection);
    if (endedTurn && store.view().turn.batches.length === 0 && !hasQueuedTurnInput(store.view())) {
      const workingIds = workingTaskIdsOf(runtime, store);
      if (workingIds.length === 0) {
        return await settleTurn(runtime, store, { stepOutput: "" });
      }
      if (activeTurnId !== undefined) {
        const cur = store.session();
        store.setSession({
          ...cur,
          state: nextTaskHold.write(cur.state, { taskIds: workingIds, turnId: activeTurnId }),
        });
      }
    }

    if (activeTurnId === undefined) {
      return hasQueuedTurnInput(store.view())
        ? { outcome: { kind: "continue" }, session: store.session() }
        : { outcome: { kind: "idle" }, session: store.session() };
    }
    const hold = nextTaskHold.read(store.session().state);
    if (
      hold !== undefined &&
      hold.turnId === activeTurnId &&
      hold.woke !== true &&
      store.view().turn.batches.length === 0
    ) {
      const workingIds = workingTaskIdsOf(runtime, store);
      if (workingIds.length > 0) {
        const wakeAt = earliestWakeAt(store.view().turn.detached ?? []);
        return {
          outcome: {
            hold: { kind: "tasks", taskIds: workingIds },
            kind: "waiting",
            ...(wakeAt !== undefined && { wakeAt }),
          },
          session: store.session(),
        };
      }
    }
    const wait = waitOf(runtime, store);
    if (wait.kind === "waiting") return parkSession(runtime, store, wait.wakeAt);
    return { outcome: { kind: "continue" }, session: store.session() };
  },

  async detach(runtime, store, callId): Promise<void> {
    const fg = findContinuation(store, callId, WORKFLOW_TOOL_CONTINUATION_KIND);
    if (fg === undefined || fg.detached) return;
    const state = readWorkflowToolState(fg);
    if (state === undefined) return;
    if (state.phase === "starting") {
      await workflowToolContinuationDriver.cancel(runtime, store, callId);
      return;
    }
    if (state.phase !== "running") return;
    const takenTaskIds = new Set<string>([
      ...Object.keys(store.view().projection.view.tasks),
      ...(store.view().turn.detached ?? []).map((entry) => entry.task?.taskId ?? entry.callId),
    ]);
    const taskId = generateTaskId(state.toolName, takenTaskIds);
    const taskKind = state.isAgent ? ("agent" as const) : ("tool" as const);
    const detachedState: WorkflowToolDetachedState = {
      activeCalls: [{ callId: state.callId, turnId: state.turnId }],
      hookToken: state.hookToken,
      phase: "detached",
      resumable: false,
      runId: state.runId,
      started: true,
      taskId,
      taskKind,
      toolName: state.toolName,
    };
    const authSnapshot = state.authSnapshot ?? captureCallAuth(runtime.ctx);
    const receipt = renderTaskReceipt({
      id: taskId,
      resumable: false,
      tool: state.toolName,
    });
    await store.apply(
      startTask(store.view(), {
        callId: state.callId,
        kind: taskKind,
        name: state.toolName,
        taskId,
        turnId: state.turnId,
      }),
    );
    await settleContinuationCall(
      runtime,
      store,
      state.callId,
      state.toolName,
      { type: "text", value: receipt },
      undefined,
      createRuntimeToolResultFromValue({
        callId: state.callId,
        output: receipt,
        toolName: state.toolName,
      }),
    );
    await store.apply(
      saveContinuations(store.view(), [detachedContinuationEntry(detachedState, authSnapshot)]),
    );
    await runtime.config.checkpoint?.(store.session());
  },

  async cancel(runtime, store, callId): Promise<void> {
    const port = runtime.hostPorts.host.workflowRuns;
    const fg = findContinuation(store, callId, WORKFLOW_TOOL_CONTINUATION_KIND);
    if (fg !== undefined && !fg.detached) {
      const state = readWorkflowToolState(fg);
      if (state === undefined) return;
      if (state.phase === "starting") {
        await settleContinuationCall(runtime, store, state.callId, state.toolName, {
          type: "error-text",
          value: CANCELLED_CALL_RESULT,
        });
        return;
      }
      if (state.phase === "running") {
        if (port === undefined) {
          await settleContinuationCall(runtime, store, state.callId, state.toolName, {
            type: "error-text",
            value: CANCELLED_CALL_RESULT,
          });
          return;
        }
        await port.interrupt({ hookToken: state.hookToken, runId: state.runId });
        const interrupting: WorkflowToolExecuteRunningState = {
          ...state,
          phase: "interrupting",
        };
        await replaceContinuation(store, {
          callId: state.callId,
          kind: WORKFLOW_TOOL_CONTINUATION_KIND,
          onSteer: "keep",
          state: packJsonRecord(interrupting),
          version: 1,
          waiting: { hookTokens: [state.hookToken] },
        });
      }
      return;
    }

    const { detached } = readWorkflowToolContinuations(store.session().state);
    const found = detached.find(
      ({ continuation, state }) => continuation.callId === callId || state.taskId === callId,
    );
    if (found === undefined) return;
    const { continuation, state } = found;
    if (state.cancelled === true) return;
    const address: WorkflowRunAddress = { hookToken: state.hookToken, runId: state.runId };
    const outcome: TaskCallOutcome = { reason: "task-cancel", status: "cancelled" };
    const isToolServe = state.resumable && state.taskKind !== "agent";

    if (isToolServe) {
      if (state.activeCalls.length === 0) return;
      await store.apply(settleTask(store.view(), { calls: state.activeCalls, outcome }));
      const { heldCommands: _prevHeld, ...clean } = state;
      const nextState: WorkflowToolDetachedState = state.started
        ? { ...clean, activeCalls: [] }
        : {
            ...clean,
            activeCalls: [],
            heldCommands: [{ kind: "cancel", reason: TASK_CANCEL_REASON }],
          };
      await replaceContinuation(
        store,
        detachedContinuationEntry(nextState, continuation.task?.authSnapshot),
      );
      if (state.started) {
        await port?.stop(
          [{ address, ends: false }],
          { kind: "cancel", reason: TASK_CANCEL_REASON },
          { waitForEnd: false },
        );
      }
      return;
    }

    if (state.activeCalls.length > 0) {
      await store.apply(settleTask(store.view(), { calls: state.activeCalls, outcome }));
    }
    const requestIds = runRequestIds(store.session(), state.runId);
    await store.apply(finishRun(store.view(), { requestIds, taskId: state.taskId }));
    await store.apply(endTask(store.view(), { outcome, taskId: state.taskId }));
    const { heldCommands: _held, ...clean } = state;
    await replaceContinuation(
      store,
      detachedContinuationEntry(
        { ...clean, activeCalls: [], cancelled: true },
        continuation.task?.authSnapshot,
      ),
    );
    const outright = await port?.stop(
      [{ address, ends: true }],
      { kind: "end", reason: TASK_CANCEL_REASON },
      { waitForEnd: false },
    );
    if (Array.isArray(outright) && outright.includes(state.runId)) {
      await store.apply(endContinuation(store.view(), continuation.callId, "cancelled"));
    }
  },

  async terminate(runtime, store, callId, options): Promise<boolean> {
    const port = runtime.hostPorts.host.workflowRuns;
    if (port === undefined) return false;
    const { detached } = readWorkflowToolContinuations(store.session().state);
    const found = detached.find(
      ({ continuation, state }) => continuation.callId === callId || state.taskId === callId,
    );
    if (found === undefined) return true;
    const { continuation, state } = found;
    if (options?.reason === "code-upgrade" && state.taskKind === "agent") return false;
    const address: WorkflowRunAddress = { hookToken: state.hookToken, runId: state.runId };
    const outcome: TaskCallOutcome = {
      reason: options?.reason ?? "turn-cancelled",
      status: "cancelled",
    };
    const wasWorkingOrCancelled = state.activeCalls.length > 0 || state.cancelled === true;
    const requestIds = runRequestIds(store.session(), state.runId);
    if (requestIds.length > 0) {
      await store.apply(
        finishRun(store.view(), {
          ...(options?.reason === "superseded-by-message" && {
            reason: "superseded-by-message" as const,
          }),
          requestIds,
          taskId: state.taskId,
        }),
      );
    }
    if (state.activeCalls.length > 0) {
      await store.apply(settleTask(store.view(), { calls: state.activeCalls, outcome }));
    }
    if (!state.cancelled) {
      await store.apply(endTask(store.view(), { outcome, taskId: state.taskId }));
    }
    if (options?.reason === "superseded-by-message") {
      await wakeTaskWaiterOrDeliverResult(store);
    }
    const outright = await port.stop(
      [{ address, ends: true }],
      { kind: "end", reason: TASK_CANCEL_REASON },
      { waitForEnd: false },
    );
    const confirmedGone = Array.isArray(outright) && outright.includes(state.runId);
    if (wasWorkingOrCancelled && !confirmedGone) {
      const { heldCommands: _held, ...clean } = state;
      await replaceContinuation(
        store,
        detachedContinuationEntry(
          { ...clean, activeCalls: [], cancelled: true, resumable: false },
          continuation.task?.authSnapshot,
        ),
      );
      return false;
    }
    await store.apply(endContinuation(store.view(), continuation.callId, "cancelled"));
    return true;
  },
};
