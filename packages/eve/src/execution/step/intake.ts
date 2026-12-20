import type { AlsContext } from "#context/container.js";
import { NOOP_ATTACHMENTS, type AttachmentStager } from "#context/core-host.js";
import { UploadPolicyKey } from "#context/keys.js";
import { stepCatalog } from "#definitions/harness/stack.js";
import { runtimeResultCalls } from "#execution/tool-port/coordination.js";
import {
  projectAndFinalizeToolOutput,
  toolOutputScope,
} from "#execution/tool-port/project-tool-output.js";
import { endsTurnTools } from "#execution/model-port/call/tools.js";
import { callsEndTurn } from "#execution/step/after-model.js";
import {
  anchorToTurn,
  createFrameworkUserMessage,
  createImportedHistoryMessages,
  createUserMessage,
  frameworkMessageKindForStepInput,
  type HarnessModelMessage,
  mergeUploadPolicies,
  normalizeMessage,
  userContentOf,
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
import {
  stepSourceOf,
  workingTaskIdsOf,
  type SessionStore,
  type StepRuntime,
} from "#execution/core/step-session.js";
import type { TokenUsage } from "#shared/token-usage.js";

export function hasPendingTaskWake(
  runtime: Pick<StepRuntime, "hostPorts">,
  store: SessionStore,
): boolean {
  const session = store.session();
  const hold = nextTaskHold.read(session.state);
  if (hold === undefined || hold.turnId !== store.position().turnId) return false;
  if (hold.woke === true) return true;
  const working = workingTaskIdsOf(runtime, store);
  return hold.taskIds.some((taskId) => !working.includes(taskId));
}

export function consumeTaskWake(
  runtime: Pick<StepRuntime, "hostPorts">,
  store: SessionStore,
): boolean {
  const session = store.session();
  const hold = nextTaskHold.read(session.state);
  if (hold === undefined) return false;
  store.setSession({ ...session, state: nextTaskHold.write(session.state, undefined) });
  if (hold.turnId !== store.position().turnId) return false;
  if (hold.woke === true) return true;
  const working = workingTaskIdsOf(runtime, store);
  return hold.taskIds.some((taskId) => !working.includes(taskId));
}

export async function settleRuntimeWork(
  runtime: Pick<StepRuntime, "config" | "ctx" | "endsTurn" | "finalReplyOnly" | "hostPorts">,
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
  const { config, ctx, hostPorts } = runtime;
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
  const finished = hostPorts.host.backgroundTasks?.forgetFinishedRuns(
    store.session(),
    ready,
    pending.event.turnId,
  );
  if (finished !== undefined) store.setSession(finished.session);
  await store.apply(finishRun(store.view(), { requestIds: finished?.requestIds ?? [] }));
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
  const results = await runtimeResultCalls(ready, catalog, ctx, rawResultCalls);
  const projectionScope = toolOutputScope(runtime, store);
  const parts = await Promise.all(
    results.map(async ({ part }) => {
      if (rawResultCalls.has(part.toolCallId)) return part;
      const output = await projectAndFinalizeToolOutput(projectionScope, {
        callId: part.toolCallId,
        definition: catalog.get(part.toolName),
        output: part.output,
        toolName: part.toolName,
      });
      return output === part.output ? part : { ...part, output };
    }),
  );
  const usage = input?.delegatedUsage ?? {};
  const settledIds = new Set(results.map(({ part }) => part.toolCallId));
  await recordLateSpend(store, usage, settledIds);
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
      config.continuations,
    ),
  );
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
  options: {
    readonly attachments?: AttachmentStager;
    readonly consumedMessage: boolean;
    readonly ctx: AlsContext;
  },
): Promise<TurnInput> {
  const { consumedMessage, ctx } = options;
  if (input?.uploadPolicy !== undefined) {
    ctx.setVirtualContext(
      UploadPolicyKey,
      mergeUploadPolicies(ctx.get(UploadPolicyKey), input.uploadPolicy)!,
    );
  }
  const turnId = activeTurnId(store.position());
  const session = store.session();
  const storedClientContext = getTurnClientContextState(session.state, turnId);
  const clientContext = readClientContext(input);
  const note = (text: string) => createFrameworkUserMessage("context.instruction", text);
  const attachments = options.attachments ?? NOOP_ATTACHMENTS;
  const ephemeral = (clientContext ?? storedClientContext?.messages)?.map(note) ?? [];
  const imported = await attachments.stageHistoryAttachments(
    createImportedHistoryMessages(input?.history ?? [], session.history),
    ctx,
  );
  const messages: HarnessModelMessage[] = [
    ...imported,
    ...(input?.context ?? []).map((entry) => anchorToTurn(note(entry), turnId)),
  ];
  const kind = frameworkMessageKindForStepInput(input);
  const content = normalizeMessage(input?.message);
  const staged =
    content !== undefined && !consumedMessage
      ? await attachments.stageAttachmentsToSandbox(userContentOf(content), ctx)
      : undefined;
  const hasUserMessage = staged !== undefined && kind === undefined;
  if (staged !== undefined) {
    if (isContinuation(store, input)) {
      messages.push(anchorToTurn(note(CONTINUATION_NOTE), turnId));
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
