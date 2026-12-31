import type { AlsContext } from "#context/container.js";
import type { ContextReader } from "#context/key.js";
import { NOOP_ATTACHMENTS, type AttachmentStager } from "#context/core-host.js";
import { ParentSessionKey, SessionCallbackKey, UploadPolicyKey } from "#context/keys.js";
import { stepCatalog } from "#definitions/harness/stack.js";
import { runtimeResultCalls } from "#execution/tool-port/coordination.js";
import { toolOutputScope } from "#execution/tool-port/project-tool-output.js";
import { callsEndTurn } from "#execution/model-port/call/ends-turn.js";
import { endsTurnTools } from "#execution/model-port/call/tools.js";
import {
  anchorToTurn,
  createFrameworkUserMessage,
  createImportedHistoryMessages,
  createUserMessage,
  frameworkMessageKindForStepInput,
  type HarnessModelMessage,
  mergeUploadPolicies,
  MESSAGE_ORIGIN_KEY,
  normalizeMessage,
  userContentOf,
  type UserModelMessage,
} from "#harness/messages.js";
import { finishRun, settle } from "#harness/session-machine/transitions.js";
import { recordLateSpend as recordLateSpendFact } from "#harness/session-machine/runs.js";
import { activeTurnId, runtimeWait } from "#harness/session-machine/view.js";
import { getTurnClientContextState } from "#harness/turn-client-context.js";
import type { HarnessSessionBase, HarnessStepInput } from "#harness/types.js";
import { readClientContext } from "#shared/client-context.js";
import { holdingDetachedTaskIds } from "#kernel/continuation.js";
import { nextTaskHold } from "#kernel/session-state.js";
import { resolveRuntimeActionResultsForCallIds } from "#shared/action-results.js";
import { stepSourceOf, type SessionStore, type StepRuntime } from "#execution/core/step-session.js";
import type { TokenUsage } from "#shared/token-usage.js";
import { URL_GRANTS_METADATA_KEY, type UrlGrant } from "#shared/url-grant.js";

export function consumeTaskWake(
  _runtime: Pick<StepRuntime, "hostPorts">,
  store: SessionStore,
): boolean {
  const session = store.session();
  const hold = nextTaskHold.read(session.state);
  if (hold === undefined) return false;
  store.setSession({ ...session, state: nextTaskHold.write(session.state, undefined) });
  if (hold.turnId !== store.position().turnId) return false;
  if (hold.woke === true) return true;
  const working = holdingDetachedTaskIds(store.view().turn.detached);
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
  const { config, ctx } = runtime;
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
  await store.apply(finishRun(store.view(), { requestIds: [] }));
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
  const results = await runtimeResultCalls(
    ready,
    catalog,
    ctx,
    rawResultCalls,
    toolOutputScope(runtime, store),
  );
  const usage = input?.delegatedUsage ?? {};
  const settledIds = new Set(results.map(({ part }) => part.toolCallId));
  await recordLateSpend(store, usage, settledIds);
  const batches = store.view().turn.batches;
  await store.apply(
    settle(
      store.view(),
      {
        results: results.map((result) => ({
          ...result,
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

export function delegatedUserMetadata(
  ctx: Pick<ContextReader, "get">,
  session: Pick<HarnessSessionBase, "rootSessionId" | "sessionId">,
  urlGrants?: readonly UrlGrant[],
): Record<string, unknown> | undefined {
  const isLocalChild =
    ctx.get(ParentSessionKey) !== undefined ||
    (session.rootSessionId !== undefined && session.rootSessionId !== session.sessionId);
  const isRemoteChild = ctx.get(SessionCallbackKey) !== undefined;
  if (!isLocalChild && !isRemoteChild) return undefined;
  const grants =
    isLocalChild && !isRemoteChild && (urlGrants?.length ?? 0) > 0 ? urlGrants : undefined;
  return {
    [MESSAGE_ORIGIN_KEY]: "delegated",
    ...(grants !== undefined && { [URL_GRANTS_METADATA_KEY]: grants }),
  };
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
  const kind = frameworkMessageKindForStepInput(input);
  const content = normalizeMessage(input?.message);
  const [imported, staged] = await Promise.all([
    attachments.stageHistoryAttachments(
      createImportedHistoryMessages(input?.history ?? [], session.history),
      ctx,
    ),
    content !== undefined && !consumedMessage
      ? attachments.stageAttachmentsToSandbox(userContentOf(content), ctx)
      : undefined,
  ]);
  const messages: HarnessModelMessage[] = [
    ...imported,
    ...(input?.context ?? []).map((entry) => anchorToTurn(note(entry), turnId)),
  ];
  const hasUserMessage = staged !== undefined && kind === undefined;
  if (staged !== undefined) {
    if (isContinuation(store, input)) {
      messages.push(anchorToTurn(note(CONTINUATION_NOTE), turnId));
    }
    const userMetadata = delegatedUserMetadata(ctx, session, input?.urlGrants);
    messages.push(
      anchorToTurn(
        kind === undefined
          ? createUserMessage("user", staged, userMetadata)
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
