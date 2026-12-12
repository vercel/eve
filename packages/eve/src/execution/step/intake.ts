import type { AlsContext } from "#context/container.js";
import { coreAttachments } from "#context/core-host.js";
import { UploadPolicyKey } from "#context/keys.js";
import { stepCatalog } from "#definitions/harness/stack.js";
import { forgetFinishedRuns, runtimeResultCalls } from "#execution/tool-port/coordination.js";
import { endsTurnTools } from "#execution/model-port/call/tools.js";
import { callsEndTurn } from "#execution/step/after-model.js";
import {
  anchorToTurn,
  createFrameworkUserMessage,
  createImportedHistoryMessages,
  createUserMessage,
  followsToolResults,
  frameworkMessageKindForStepInput,
  type HarnessModelMessage,
  mergeUploadPolicies,
  normalizeMessage,
  userContentOf,
  TOOL_RESULT_BOUNDARY,
  type UserModelMessage,
} from "#harness/messages.js";
import { finishRun, settle } from "#harness/session-machine/transitions.js";
import { recordLateSpend as recordLateSpendFact } from "#harness/session-machine/runs.js";
import { activeTurnId, runtimeWait } from "#harness/session-machine/view.js";
import { getTurnClientContextState } from "#harness/turn-client-context.js";
import type { HarnessStepInput } from "#harness/types.js";
import { readClientContext } from "#shared/client-context.js";
import { nextTaskHold } from "#kernel/session-state.js";
import { resolveRuntimeActionResultsForCallIds } from "#shared/action-results.js";
import { stepSourceOf, type SessionStore, type StepRuntime } from "#execution/core/step-session.js";
import type { TokenUsage } from "#shared/token-usage.js";

export function consumeTaskWake(runtime: StepRuntime, store: SessionStore): boolean {
  const session = store.session();
  const hold = nextTaskHold.read(session.state);
  if (hold === undefined) return false;
  store.setSession({ ...session, state: nextTaskHold.write(session.state, undefined) });
  if (hold.turnId !== store.position().turnId) return false;
  if (hold.woke === true) return true;
  const working = runtime.hostPorts.backgroundTasks.workingTaskIds(session);
  return hold.taskIds.some((taskId) => !working.includes(taskId));
}

export async function settleRuntimeWork(
  runtime: Pick<StepRuntime, "config" | "ctx" | "endsTurn" | "finalReplyOnly">,
  store: SessionStore,
  input: HarnessStepInput | undefined,
): Promise<
  | {
      readonly endsTurn: boolean;
      readonly input: HarnessStepInput | undefined;
      readonly waited: boolean;
    }
  | undefined
> {
  const pending = runtimeWait(store.session().state);
  if (pending === undefined) {
    await recordLateSpend(store, input?.delegatedUsage, new Set());
    if (input?.delegatedUsage === undefined) return { endsTurn: false, input, waited: false };
    const { delegatedUsage: _usage, ...rest } = input;
    return { endsTurn: false, input: rest, waited: false };
  }
  const ready = resolveRuntimeActionResultsForCallIds({
    pendingCallIds: pending.callIds,
    results: input?.runtimeActionResults ?? [],
  });
  if (ready === undefined) return undefined;
  const finished = forgetFinishedRuns(store.session(), ready, pending.event.turnId);
  store.setSession(finished.session);
  await store.apply(finishRun(store.view(), { requestIds: finished.requestIds }));
  const catalog = await stepCatalog(stepSourceOf(runtime, store));
  const view = store.view();
  const rawResultCalls = new Set([
    ...view.turn.batches.flatMap((batch) =>
      batch.owner === undefined ? [] : Object.keys(batch.work),
    ),
    ...ready.flatMap((result) =>
      view.projection.view.calls[result.callId]?.taskId !== undefined ? [result.callId] : [],
    ),
  ]);
  const results = await runtimeResultCalls(ready, catalog, runtime.ctx, rawResultCalls);
  const staged = await coreAttachments().stageToolResultMedia(
    [{ role: "tool", content: results.map(({ part }) => part) }],
    runtime.ctx,
  );
  const parts = staged.flatMap((message) =>
    message.role === "tool" ? message.content.filter((part) => part.type === "tool-result") : [],
  );
  const usage = input?.delegatedUsage ?? {};
  await recordLateSpend(store, usage, new Set(results.map(({ part }) => part.toolCallId)));
  const batches = store.view().turn.batches;
  await store.apply(
    settle(
      store.view(),
      {
        results: results.map((result, index) => ({
          ...result,
          part: parts[index]!,
          usage: usage[result.part.toolCallId],
        })),
      },
      runtime.config.continuations,
    ),
  );
  const settledIds = new Set(results.map(({ part }) => part.toolCallId));
  const endsTurn =
    batches.length > 0 &&
    batches.every((batch) =>
      Object.entries(batch.work).every(
        ([callId, work]) => work.phase.kind === "settled" || settledIds.has(callId),
      ),
    ) &&
    (await callsEndTurn(
      results.map(({ part, result }) => ({
        failed: result.isError === true,
        output: result.output,
        toolCallId: part.toolCallId,
        toolName: part.toolName,
      })),
      endsTurnTools(catalog, runtime.endsTurn),
    ));
  if (input === undefined) return { endsTurn, input, waited: true };
  const { delegatedUsage: _usage, runtimeActionResults: _results, ...rest } = input;
  return { endsTurn, input: rest, waited: true };
}

async function recordLateSpend(
  store: Pick<SessionStore, "publish">,
  usage: Readonly<Record<string, TokenUsage>> | undefined,
  settled: ReadonlySet<string>,
): Promise<void> {
  const late = Object.entries(usage ?? {}).filter(([callId]) => !settled.has(callId));
  if (late.length > 0) await store.publish(recordLateSpendFact(late.map(([, spent]) => spent)));
}

export interface TurnInput {
  readonly turnId: string;
  readonly clientContext: readonly string[] | undefined;
  readonly storedClientContext: ReturnType<typeof getTurnClientContextState>;
  readonly ephemeral: readonly UserModelMessage[];
  readonly messages: readonly HarnessModelMessage[];
  readonly hasUserMessage: boolean;
  readonly message: HarnessStepInput["message"];
}

export async function prepareTurnInput(
  store: Pick<SessionStore, "position" | "session" | "view">,
  input: HarnessStepInput | undefined,
  options: { readonly consumedMessage: boolean; readonly ctx: AlsContext },
): Promise<TurnInput> {
  if (input?.uploadPolicy !== undefined) {
    options.ctx.setVirtualContext(
      UploadPolicyKey,
      mergeUploadPolicies(options.ctx.get(UploadPolicyKey), input.uploadPolicy)!,
    );
  }
  const turnId = activeTurnId(store.position());
  const session = store.session();
  const storedClientContext = getTurnClientContextState(session.state, turnId);
  const clientContext = readClientContext(input);
  const ephemeral =
    (clientContext ?? storedClientContext?.messages)?.map((content) =>
      createFrameworkUserMessage("context.instruction", content),
    ) ?? [];
  const imported = await coreAttachments().stageHistoryAttachments(
    createImportedHistoryMessages(input?.history ?? [], session.history),
    options.ctx,
  );
  const messages: HarnessModelMessage[] = [
    ...imported,
    ...(input?.context ?? []).map((entry) =>
      anchorToTurn(createFrameworkUserMessage("context.instruction", entry), turnId),
    ),
  ];
  const kind = frameworkMessageKindForStepInput(input);
  const content = normalizeMessage(input?.message);
  const staged =
    content !== undefined && !options.consumedMessage
      ? await coreAttachments().stageAttachmentsToSandbox(userContentOf(content), options.ctx)
      : undefined;
  const hasUserMessage = staged !== undefined && kind === undefined;
  if (hasUserMessage && followsToolResults(imported)) {
    messages.splice(imported.length, 0, { content: TOOL_RESULT_BOUNDARY, role: "assistant" });
  }
  if (staged !== undefined) {
    if (isContinuation(store, input)) {
      messages.push(
        anchorToTurn(createFrameworkUserMessage("context.instruction", CONTINUATION_NOTE), turnId),
      );
    }
    messages.push(
      anchorToTurn(
        kind === undefined
          ? createUserMessage("user", staged)
          : createFrameworkUserMessage(kind, staged),
        turnId,
      ),
    );
  }
  return {
    clientContext,
    ephemeral,
    hasUserMessage,
    message: staged as HarnessStepInput["message"],
    messages,
    storedClientContext,
    turnId,
  };
}

const CONTINUATION_NOTE =
  "The next message was sent automatically after the last turn, not by a person.";

function isContinuation(
  store: Pick<SessionStore, "view">,
  input: HarnessStepInput | undefined,
): boolean {
  const deliveries = input?.deliveries ?? [];
  const rows = store.view().projection.view.deliveries;
  return (
    deliveries.length > 0 &&
    deliveries.every(({ deliveryId }) => {
      const source = rows[deliveryId]?.source;
      return source !== undefined && "hook" in source && source.hook !== undefined;
    })
  );
}

export function followingToolResults(turn: TurnInput): HarnessModelMessage[] {
  return [
    ...(turn.hasUserMessage ? [{ content: TOOL_RESULT_BOUNDARY, role: "assistant" } as const] : []),
    ...turn.messages,
  ];
}
