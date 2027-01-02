import { AnswerRespondersKey } from "#context/keys.js";
import type { WorkflowRunAddress } from "#context/core-host.js";
import { stepCatalog } from "#definitions/harness/stack.js";
import { registrationOf } from "#execution/core/tool-registration.js";
import { callsEndTurn } from "#execution/model-port/call/ends-turn.js";
import { settleTurn } from "#execution/step/after-model.js";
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
import { workflowAskPayload } from "#execution/tools/workflow/ask-payload.js";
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
  isAgentModelsWorkflowId,
  packJsonRecord,
  parseWorkflowToolWake,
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
import {
  workflowToolRunFailureMessage,
  workflowToolRunOutcomeToToolResult,
} from "#execution/tools/workflow/outcome.js";
import { createRuntimeToolResultFromValue } from "#harness/action-result-helpers.js";
import { readHitlState, writeHitlState, type Relay } from "#harness/hitl/index.js";
import {
  endTask,
  relay,
  settleTask,
  startTask,
  type TaskCallOutcome,
} from "#harness/session-machine/host-transitions.js";
import { lateTaskSpend, taskSpend } from "#harness/session-machine/runs.js";
import { unchangedBy } from "#harness/session-machine/commit.js";
import {
  acceptAnswers,
  CANCELLED_CALL_RESULT,
  endContinuation,
  finishRun,
  openChild,
  recordChildSent,
  saveContinuations,
  withdrawInteractions,
} from "#harness/session-machine/transitions.js";
import type { StepResult } from "#harness/types.js";
import { earliestWakeAt, type ContinuationSummary } from "#kernel/continuation.js";
import { nextTaskHold } from "#kernel/session-state.js";
import { V26_INPUT_REMOTE_AGENT_PROTOCOL } from "#protocol/remote-agent-protocol.js";
import {
  createEveSessionStreamRoutePath,
  createEveSubagentStreamRoutePath,
} from "#protocol/routes.js";
import { activeTurnIdOf } from "#protocol/session-projection.js";
import type { ResponseRow } from "#protocol/session-projection/tables.js";
import type { StepCatalog } from "#shared/step-catalog.js";
import { resolveToolCallInputObject } from "#shared/tool-call-input.js";

function standingAdmittedAnswer(
  store: SessionStore,
  interactionId: string,
  route?: Relay,
  canSendRemote?: boolean,
): ResponseRow | undefined {
  if (route?.remote !== undefined && canSendRemote !== true) return undefined;
  const forwardedDeliveries =
    route?.remote !== undefined && route.receipts !== undefined
      ? new Set(Object.values(route.receipts))
      : undefined;
  return Object.values(store.view().projection.view.responses)
    .filter(
      (row) =>
        row.interactionId === interactionId &&
        row.status === "admitted" &&
        (forwardedDeliveries === undefined || !forwardedDeliveries.has(row.deliveryId)),
    )
    .sort((a, b) => a.introducedAt - b.introducedAt)
    .at(-1);
}

async function syncWorkflowAskWaitIds(store: SessionStore): Promise<void> {
  const interactions = store.view().projection.view.interactions;
  const { detached, foreground } = readWorkflowToolContinuations(store.session().state);
  for (const { continuation, state } of [...foreground, ...detached]) {
    if (state.phase === "starting") continue;
    const openAskIds = runRequestIds(store.session(), state.runId).filter(
      (id) => interactions[id]?.status === "open",
    );
    const currentAskIds = continuation.waiting?.askIds ?? [];
    if (
      openAskIds.length === currentAskIds.length &&
      openAskIds.every((id, index) => currentAskIds[index] === id)
    ) {
      continue;
    }
    const nextWaiting =
      openAskIds.length > 0
        ? ({ askIds: [openAskIds[0]!, ...openAskIds.slice(1)] } as const)
        : ({ hookTokens: [state.hookToken] } as const);
    const { waiting: _existingWaiting, ...baseContinuation } = continuation;
    await replaceContinuation(store, {
      ...baseContinuation,
      waiting: nextWaiting,
    });
  }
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
      const parsed = parseWorkflowToolWake(wake);
      return parsed === undefined ? [] : [parsed];
    });
    const { detached, foreground } = readWorkflowToolContinuations(store.session().state);
    const summaries: ContinuationSummary[] = [];

    const interactions = store.view().projection.view.interactions;
    const relays = readHitlState(store.session().state).relays;
    const canSendRemote = runtime.hostPorts.host.workflowRuns?.sendRemoteAnswer !== undefined;
    for (const { continuation, state } of foreground) {
      const { state: _state, ...summary } = continuation;
      if (state.phase === "starting") {
        summaries.push(summary);
        continue;
      }
      const openAskIds = runRequestIds(store.session(), state.runId).filter(
        (id) => interactions[id]?.status === "open",
      );
      const hasAnsweredAsk = openAskIds.some(
        (id) => standingAdmittedAnswer(store, id, relays.get(id), canSendRemote) !== undefined,
      );
      const hasOutcome = wakes.some(
        (m) =>
          m.from.taskId === undefined &&
          m.kind === "outcome" &&
          m.from.callId === state.callId &&
          m.from.runId === state.runId,
      );
      const hasAskWake = wakes.some(
        (m) =>
          (m.kind === "request" ||
            m.kind === "withdraw" ||
            m.kind === "agent-started" ||
            m.kind === "agent-sent") &&
          m.from.runId === state.runId,
      );
      if (hasOutcome || hasAskWake || hasAnsweredAsk) {
        const { canBackground: _bg, waiting: _waiting, ...runnable } = summary;
        summaries.push({
          ...runnable,
          ...(hasOutcome && { onSteer: "keep" as const }),
          woken: true,
        });
      } else if (openAskIds.length > 0) {
        const { canBackground: _bg, ...nonBackgroundable } = summary;
        summaries.push({
          ...nonBackgroundable,
          waiting: { askIds: [openAskIds[0]!, ...openAskIds.slice(1)] },
        });
      } else {
        summaries.push(summary);
      }
    }

    for (const { continuation, state } of detached) {
      const { state: _state, ...summary } = continuation;
      const openAskIds = runRequestIds(store.session(), state.runId).filter(
        (id) => interactions[id]?.status === "open",
      );
      const hasAnsweredAsk = openAskIds.some(
        (id) => standingAdmittedAnswer(store, id, relays.get(id), canSendRemote) !== undefined,
      );
      const hasWake = wakes.some(
        (m) =>
          m.from.runId === state.runId &&
          (m.from.taskId === undefined || m.from.taskId === state.taskId),
      );
      if (hasWake || hasAnsweredAsk) {
        const { waiting: _waiting, ...runnable } = summary;
        summaries.push({ ...runnable, woken: true });
      } else if (openAskIds.length > 0) {
        summaries.push({
          ...summary,
          waiting: { askIds: [openAskIds[0]!, ...openAskIds.slice(1)] },
        });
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
      (wake) => parseWorkflowToolWake(wake) !== undefined,
    ).flatMap((wake) => {
      const parsed = parseWorkflowToolWake(wake);
      return parsed === undefined ? [] : [parsed];
    });

    let endedTurn = false;
    for (const message of wakes) {
      if (message.kind === "agent-started") {
        const turnId = message.from.turnId ?? activeTurnIdOf(store.view().projection);
        if (
          turnId !== undefined &&
          store.view().projection.view.children[message.session.sessionId] === undefined
        ) {
          const commit = openChild(
            {
              name: message.session.name,
              owner: { callId: message.from.callId },
              sessionId: message.session.sessionId,
              stream:
                message.session.kind === "remote"
                  ? createEveSubagentStreamRoutePath({
                      callId: message.from.callId,
                      childSessionId: message.session.sessionId,
                      parentSessionId: store.session().sessionId,
                    })
                  : createEveSessionStreamRoutePath(message.session.sessionId),
            },
            { taskId: message.from.taskId, turnId },
          );
          await store.apply(unchangedBy(commit, store.view().turn));
        }
        continue;
      }
      if (message.kind === "agent-sent") {
        const turnId = message.from.turnId ?? activeTurnIdOf(store.view().projection);
        if (turnId !== undefined) {
          const commit = recordChildSent(
            {
              callId: message.from.callId,
              childDeliveryId: message.deliveryId,
              sessionId: message.sessionId,
            },
            { taskId: message.from.taskId, turnId },
          );
          await store.apply(unchangedBy(commit, store.view().turn));
        }
        continue;
      }
      if (message.kind === "request") {
        if (message.request.kind === "ask") {
          await store.apply(
            relay(store.view(), {
              payload: workflowAskPayload({ ...message, request: message.request }),
              runId: message.from.runId,
              workflowAsk: { control: message.request.control },
            }),
          );
        } else if (message.request.kind === "relay") {
          const control = message.request.event.route?.childSessionInbox?.inbox;
          const payload =
            control !== undefined
              ? {
                  ...message.request.event,
                  route: {
                    childContinuationToken:
                      message.request.event.route?.childContinuationToken ??
                      `wf:${message.from.runId}`,
                  },
                }
              : message.request.event;
          await store.apply(
            relay(store.view(), {
              payload,
              runId: message.from.runId,
              ...(control !== undefined && { workflowAsk: { control } }),
            }),
          );
        }
        continue;
      }
      if (message.kind === "withdraw") {
        await runtime.hostPorts.host.workflowRuns?.send(
          { hookToken: message.control, runId: message.from.runId },
          { kind: "withdrawn", requestId: message.replyTo },
        );
        await store.apply(withdrawInteractions(store.view(), [message.replyTo], "withdrawn"));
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

    const workflowRuns = runtime.hostPorts.host.workflowRuns;
    if (workflowRuns !== undefined) {
      const responders = runtime.ctx.get(AnswerRespondersKey) ?? {};
      const interactions = store.view().projection.view.interactions;
      const relays = readHitlState(store.session().state).relays;
      const canSendRemote = workflowRuns.sendRemoteAnswer !== undefined;
      for (const [askId, route] of relays) {
        if (route.runId === undefined) continue;
        if (interactions[askId]?.status !== "open") continue;
        const ans = standingAdmittedAnswer(store, askId, route, canSendRemote);
        if (ans === undefined) continue;
        const responderAuth = responders[ans.responseId] ?? undefined;
        const responder = store.view().projection.view.deliveries[ans.deliveryId]?.principal;
        if (route.workflowAsk !== undefined) {
          await workflowRuns.send(
            { hookToken: route.workflowAsk.control, runId: route.runId },
            packJsonRecord({
              kind: "answer",
              requestId: askId,
              ...(responderAuth !== undefined && { responderAuth }),
              response: {
                ...(ans.value?.optionId !== undefined && { optionId: ans.value.optionId }),
                ...(responder !== undefined && { responder }),
                status: "answered",
                ...(ans.value?.text !== undefined && { text: ans.value.text }),
              },
            }),
          );
          await store.apply(acceptAnswers(store.view(), [ans]));
        } else if (route.remote !== undefined && workflowRuns.sendRemoteAnswer !== undefined) {
          const originInteractionId = interactions[askId]?.origin?.interactionId ?? askId;
          const result = await workflowRuns.sendRemoteAnswer(
            { hookToken: `remote-answer:${route.runId}`, runId: route.runId },
            {
              idempotencyKey: ans.responseId,
              remote: route.remote,
              ...(responderAuth !== undefined && { responderAuth }),
              response: {
                interactionId: originInteractionId,
                ...(ans.value?.optionId !== undefined && { optionId: ans.value.optionId }),
                ...(ans.value?.text !== undefined && { text: ans.value.text }),
              },
            },
          );
          if (result.kind === "gone") {
            await store.apply(withdrawInteractions(store.view(), [askId], "withdrawn"));
          } else if (
            route.remote.earlierProtocol === V26_INPUT_REMOTE_AGENT_PROTOCOL &&
            interactions[askId]?.request.kind !== "approval"
          ) {
            await store.apply(acceptAnswers(store.view(), [ans]));
          } else {
            const receiptKey = result.receipt ?? `forwarded:${ans.responseId}`;
            store.setSession(
              writeHitlState(store.session(), {
                relays: {
                  [askId]: {
                    ...route,
                    receipts: { ...route.receipts, [receiptKey]: ans.deliveryId },
                  },
                },
              }),
            );
          }
        }
      }
    }

    await syncWorkflowAskWaitIds(store);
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

  async terminate(runtime, store, callId): Promise<boolean> {
    const port = runtime.hostPorts.host.workflowRuns;
    if (port === undefined) return false;
    const { detached } = readWorkflowToolContinuations(store.session().state);
    const found = detached.find(
      ({ continuation, state }) => continuation.callId === callId || state.taskId === callId,
    );
    if (found === undefined) return true;
    const { continuation, state } = found;
    const address: WorkflowRunAddress = { hookToken: state.hookToken, runId: state.runId };
    const outcome: TaskCallOutcome = { reason: "turn-cancelled", status: "cancelled" };
    const wasWorkingOrCancelled = state.activeCalls.length > 0 || state.cancelled === true;
    if (state.activeCalls.length > 0) {
      await store.apply(settleTask(store.view(), { calls: state.activeCalls, outcome }));
    }
    if (!state.cancelled) {
      await store.apply(endTask(store.view(), { outcome, taskId: state.taskId }));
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
