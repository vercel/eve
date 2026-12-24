import type { ContextContainer } from "#context/container.js";
import { AuthKey, InitiatorAuthKey, SteeredByKey } from "#context/keys.js";
import type { SessionAuth } from "#context/session-context.js";
import { sessionAgent } from "#definitions/agent.js";
import {
  childResultHookToken,
  readChildResultPayload,
  readWorkflowChildSessionsState,
  WORKFLOW_CHILD_SESSIONS_SLOT,
  type WorkflowChildSessionRecord,
} from "#execution/agent-sessions/child-wake.js";
import { captureAgentSessionContextFromContainer } from "#execution/agent-sessions/context.js";
import { remoteReplyHookToken } from "#execution/callback-hook-tokens.js";
import { recordRemoteReplySecret, type RemoteChildBinding } from "#execution/child-binding.js";
import {
  consumeContinuationWakes,
  parkDetachedStep,
  peekContinuationWakes,
} from "#execution/core/continuation-driver.js";
import type {
  ChildSessionEvent,
  ChildSessionsHostPort,
  ChildSessionStatus,
} from "#execution/core/sessions-port.js";
import { parkSession, type SessionStore, type StepRuntime } from "#execution/core/step-session.js";
import type { RunAgentSessions } from "#execution/run-host.js";
import { readDynamicSubagentSelections } from "#execution/subagents/layer.js";
import { unchangedBy } from "#harness/session-machine/commit.js";
import {
  endChildTask,
  openChild,
  recordChildSent,
  recordDelegatedUsage,
  withdrawInteractions,
} from "#harness/session-machine/transitions.js";
import { principalOf } from "#kernel/principal.js";
import {
  createEveSessionStreamRoutePath,
  createEveSubagentStreamRoutePath,
} from "#protocol/routes.js";
import { isObject } from "#shared/guards.js";
import { parseJsonValue, type JsonValue } from "#shared/json.js";
import { NonRetryableError } from "#shared/run-errors.js";
import { sessionCommandHookToken, sessionInboxHookToken } from "#shared/session-inbox-address.js";
import type { TokenUsage } from "#shared/token-usage.js";
import { createUlid } from "#shared/ulid.js";

export interface WorkflowChildSessionsHostOptions {
  readonly agentSessions: RunAgentSessions;
  readonly ctx: ContextContainer;
  readonly onActivity?: () => void;
  readonly recordRemoteBinding?: (
    parentSessionId: string,
    binding: RemoteChildBinding,
  ) => Promise<void>;
}

const isPositiveUsage = (usage: TokenUsage | undefined): usage is TokenUsage =>
  usage !== undefined && Object.values(usage).some((n) => typeof n === "number" && n > 0);

function sessionAuthFrom(ctx: ContextContainer): SessionAuth {
  const current = ctx.get(AuthKey) ?? null;
  const initiator = ctx.has(InitiatorAuthKey) ? (ctx.get(InitiatorAuthKey) ?? null) : current;
  const steeredBy = ctx.get(SteeredByKey);
  return {
    current,
    initiator,
    ...(steeredBy !== undefined && steeredBy.length > 0 && { steeredBy }),
  };
}

function errorMessageOf(value: unknown, fallback: string): string {
  if (typeof value === "string" && value.length > 0) return value;
  if (isObject(value) && typeof value.message === "string" && value.message.length > 0) {
    return value.message;
  }
  return fallback;
}

function statusFromRecord(name: string, rec: WorkflowChildSessionRecord): ChildSessionStatus {
  const childSessionId = rec.address?.sessionId ?? "";
  const state: ChildSessionStatus["state"] =
    rec.closed === true
      ? "closed"
      : rec.cancelled === true
        ? "cancelled"
        : rec.state === "pending"
          ? "idle"
          : rec.state;
  return {
    childSessionId,
    ...(rec.error !== undefined && { error: rec.error }),
    ...(rec.metadata !== undefined && { metadata: rec.metadata }),
    name,
    state,
    target: rec.target,
  };
}

async function withdrawChildInteractions(
  store: SessionStore,
  childSessionId: string | undefined,
): Promise<void> {
  if (childSessionId === undefined) return;
  const ids = Object.values(store.view().projection.view.interactions)
    .filter((row) => row.status === "open" && row.origin?.sessionId === childSessionId)
    .map((row) => row.interactionId);
  if (ids.length === 0) return;
  await store.apply(withdrawInteractions(store.view(), ids, "asker-ended"));
}

function latchIncomingChildWakes(runtime: StepRuntime, store: SessionStore): ReadonlySet<string> {
  const cur = store.session();
  const map = readWorkflowChildSessionsState(cur.state);
  const tokenToName = new Map<string, string>();
  const ready = new Set<string>();
  for (const [name, rec] of Object.entries(map)) {
    if (rec === undefined || rec.closed === true || rec.activeCallId === undefined) continue;
    const token = childResultHookToken(rec.activeCallId);
    tokenToName.set(token, name);
    if (rec.pendingResult !== undefined) ready.add(token);
  }
  if (tokenToName.size === 0) return ready;
  const matched = consumeContinuationWakes(
    runtime,
    (wake) => wake.hookToken !== undefined && tokenToName.has(wake.hookToken),
  );
  if (matched.length === 0) return ready;
  let updatedMap: Record<string, WorkflowChildSessionRecord> | undefined;
  for (const wake of matched) {
    if (wake.hookToken === undefined) continue;
    const name = tokenToName.get(wake.hookToken);
    if (name === undefined || !isObject(wake.payload)) continue;
    const rec = (updatedMap ?? map)[name];
    if (rec === undefined) continue;
    const parsed = readChildResultPayload(wake.payload);
    if (
      parsed !== undefined &&
      parsed.replyId !== undefined &&
      rec.activeReplyId !== undefined &&
      parsed.replyId !== rec.activeReplyId
    ) {
      continue;
    }
    updatedMap ??= { ...map };
    updatedMap[name] = { ...rec, pendingResult: wake.payload };
    ready.add(wake.hookToken);
  }
  if (updatedMap !== undefined) {
    const nextState = WORKFLOW_CHILD_SESSIONS_SLOT.write(cur.state, updatedMap);
    store.setSession({ ...cur, ...(nextState !== undefined && { state: nextState }) });
  }
  return ready;
}

function writeChildRecord(
  store: SessionStore,
  name: string,
  update: (current: WorkflowChildSessionRecord | undefined) => WorkflowChildSessionRecord,
): WorkflowChildSessionRecord {
  const cur = store.session();
  const map = readWorkflowChildSessionsState(cur.state);
  const next = update(map[name]);
  const state = WORKFLOW_CHILD_SESSIONS_SLOT.write(cur.state, { ...map, [name]: next });
  store.setSession({ ...cur, ...(state !== undefined && { state }) });
  return next;
}

export function createWorkflowChildSessionsHostPort(
  options: WorkflowChildSessionsHostOptions,
): ChildSessionsHostPort {
  const { agentSessions, ctx: stepCtx, onActivity, recordRemoteBinding } = options;

  return {
    createPort(env) {
      const requireStore = (): SessionStore => {
        if (env.store === undefined) {
          throw new Error(
            "Cannot access ctx.sessions on Workflow host without a live SessionStore.",
          );
        }
        return env.store;
      };
      const activeCtx = (): ContextContainer =>
        (env.ctx as ContextContainer | undefined) ?? stepCtx;
      const parentReplyTo = (sessionId: string): string =>
        sessionInboxHookToken(sessionCommandHookToken(sessionId));

      return {
        async open(name, openOptions) {
          const store = requireStore();
          const ctx = activeCtx();
          const session = store.session();
          const parentSessionId = session.sessionId;
          const isRootSession = (session.rootSessionId ?? parentSessionId) === parentSessionId;
          const target =
            typeof openOptions.agent === "string"
              ? openOptions.agent
              : (openOptions.target ?? openOptions.agent.id ?? openOptions.agent.name ?? name);
          const owner = sessionAgent(ctx);
          const roster = owner.roster(readDynamicSubagentSelections(ctx));
          const action = roster.resolveAction(env.callId, {
            message: ".",
            outputSchema: openOptions.outputSchema,
            target,
          });
          const resolvedTarget = roster.startTarget(action, isRootSession);
          let remoteReplyToken: string | undefined;
          if (resolvedTarget.kind === "remote") {
            if (openOptions.model !== undefined) {
              throw new NonRetryableError(
                `ctx.agent("${target}", { model }) cannot override a remote agent's model. Configure the model on the receiving agent.`,
              );
            }
            if (openOptions.reasoning !== undefined) {
              throw new NonRetryableError(
                `ctx.agent("${target}", { reasoning }) cannot override a remote agent's reasoning effort. Configure reasoning on the receiving agent.`,
              );
            }
            const secret = crypto.randomUUID();
            await recordRemoteReplySecret(parentSessionId, secret);
            remoteReplyToken = remoteReplyHookToken(`session:${parentSessionId}:${secret}`);
          }
          const existing = readWorkflowChildSessionsState(session.state)[name];
          if (existing !== undefined && existing.closed !== true) {
            if (existing.target !== target) {
              throw new Error(
                `Child session "${name}" is already open for target "${existing.target}".`,
              );
            }
            return statusFromRecord(name, existing);
          }
          const auth = sessionAuthFrom(ctx);
          const next = writeChildRecord(store, name, () => ({
            auth,
            key: `${parentSessionId}:${name}:${createUlid()}`,
            ...(openOptions.metadata !== undefined && { metadata: openOptions.metadata }),
            ...(openOptions.model !== undefined && { model: openOptions.model }),
            ...(openOptions.outputSchema !== undefined && {
              outputSchema: openOptions.outputSchema,
            }),
            ...(openOptions.reasoning !== undefined && { reasoning: openOptions.reasoning }),
            ...(remoteReplyToken !== undefined && { remoteReplyToken }),
            ...(openOptions.resumable === true && { resumable: true as const }),
            seq: 0,
            state: "pending",
            target,
            ...(openOptions.toolName !== undefined && { toolName: openOptions.toolName }),
          }));
          return statusFromRecord(name, next);
        },

        async send(name, message) {
          const store = requireStore();
          const ctx = activeCtx();
          const rec = readWorkflowChildSessionsState(store.session().state)[name];
          if (rec === undefined || rec.closed === true) {
            throw new Error(`Unknown or closed child session "${name}".`);
          }
          const callerAuth = sessionAuthFrom(ctx);
          const isSteering = rec.state === "working";
          const ownerPrincipal = principalOf(rec.auth?.current);
          const mismatchedCaller =
            isSteering &&
            rec.auth !== undefined &&
            (principalOf(callerAuth.current) !== ownerPrincipal ||
              (callerAuth.steeredBy?.some((entry) => principalOf(entry) !== ownerPrincipal) ??
                false));
          if (mismatchedCaller) {
            throw new Error(
              `Cannot steer running task "${name}" from a different principal. Wait for the task to finish or start a new task.`,
            );
          }
          const session = store.session();
          const parentSessionId = session.sessionId;
          const pos = store.position();
          const turnId = pos.turnId ?? "turn_0";
          const replyTo = rec.remoteReplyToken ?? parentReplyTo(parentSessionId);

          if (rec.address === undefined || rec.context === undefined) {
            const agentContext = captureAgentSessionContextFromContainer({
              callId: env.callId,
              ctx,
              sequence: pos.sequence,
              session,
              turnId,
            });
            const seq = rec.seq + 1;
            const replyId = `child:${name}:${seq}`;
            const started = await agentSessions.open({
              auth: callerAuth,
              callId: env.callId,
              context: agentContext,
              key: rec.key,
              message,
              ...(rec.model !== undefined && { model: rec.model }),
              name: rec.target,
              ...(rec.outputSchema !== undefined && { outputSchema: rec.outputSchema }),
              ...(rec.reasoning !== undefined && { reasoning: rec.reasoning }),
              replyId,
              replyTo,
              ...(rec.toolName !== undefined && { toolName: rec.toolName }),
            });
            onActivity?.();
            const stream =
              started.address.kind === "remote"
                ? createEveSubagentStreamRoutePath({
                    callId: env.callId,
                    childSessionId: started.address.sessionId,
                    parentSessionId,
                  })
                : createEveSessionStreamRoutePath(started.address.sessionId);
            if (started.address.kind === "remote" && recordRemoteBinding !== undefined) {
              const binding: { -readonly [K in keyof RemoteChildBinding]: RemoteChildBinding[K] } =
                {
                  callId: env.callId,
                  childSessionId: started.address.sessionId,
                  name: started.address.name,
                  streamPath: stream,
                  url: started.address.url,
                };
              if (started.address.resolverId !== undefined) {
                binding.resolverId = started.address.resolverId;
              }
              if (started.address.dynamicBinding !== undefined) {
                binding.dynamicBinding = parseJsonValue(started.address.dynamicBinding);
              }
              if (started.address.earlierProtocol !== undefined) {
                binding.earlierProtocol = started.address.earlierProtocol;
              }
              await recordRemoteBinding(parentSessionId, binding);
            }
            const openedView = store.view();
            if (openedView.projection.view.children[started.address.sessionId] === undefined) {
              await store.apply(
                unchangedBy(
                  openChild(
                    {
                      name: started.address.name,
                      owner: { callId: env.callId },
                      sessionId: started.address.sessionId,
                      stream,
                    },
                    { taskId: name, turnId },
                  ),
                  openedView.turn,
                ),
              );
            }
            if (started.deliveryId !== undefined) {
              await store.apply(
                unchangedBy(
                  recordChildSent(
                    {
                      callId: env.callId,
                      childDeliveryId: started.deliveryId,
                      sessionId: started.address.sessionId,
                    },
                    { taskId: name, turnId },
                  ),
                  store.view().turn,
                ),
              );
            }
            const updated = writeChildRecord(store, name, (cur) => ({
              ...(cur ?? rec),
              activeCallId: env.callId,
              activeReplyId: replyId,
              address: started.address,
              auth: callerAuth,
              cancelled: undefined,
              context: agentContext,
              error: undefined,
              pendingResult: undefined,
              seq,
              state: "working",
            }));
            return statusFromRecord(name, updated);
          }

          const effectiveCallId = isSteering ? (rec.activeCallId ?? env.callId) : env.callId;
          const seq = rec.seq + 1;
          const replyId = isSteering
            ? (rec.activeReplyId ?? `child:${name}:${seq}`)
            : `child:${name}:${seq}`;
          const receipt = await agentSessions.send({
            address: rec.address,
            auth: callerAuth,
            callId: effectiveCallId,
            context: rec.context,
            key: rec.key,
            message,
            ...(rec.outputSchema !== undefined && { outputSchema: rec.outputSchema }),
            replyId,
            replyTo,
          });
          onActivity?.();
          if (receipt.deliveryId !== undefined) {
            await store.apply(
              unchangedBy(
                recordChildSent(
                  {
                    callId: env.callId,
                    childDeliveryId: receipt.deliveryId,
                    sessionId: rec.address.sessionId,
                  },
                  { taskId: name, turnId },
                ),
                store.view().turn,
              ),
            );
          }
          const updated = writeChildRecord(store, name, (cur) => ({
            ...(cur ?? rec),
            activeCallId: effectiveCallId,
            activeReplyId: replyId,
            auth: isSteering ? (cur?.auth ?? rec.auth) : callerAuth,
            cancelled: undefined,
            error: undefined,
            pendingResult: undefined,
            seq,
            state: "working",
          }));
          return statusFromRecord(name, updated);
        },

        async cancel(name) {
          const store = requireStore();
          const rec = readWorkflowChildSessionsState(store.session().state)[name];
          if (rec === undefined) return;
          if (rec.address !== undefined && rec.context !== undefined) {
            await agentSessions.cancelTurn({
              address: rec.address,
              context: rec.context,
              key: rec.key,
            });
            await withdrawChildInteractions(store, rec.address.sessionId);
          }
          writeChildRecord(store, name, (cur) => ({
            ...(cur ?? rec),
            cancelled: true,
            state: "cancelled",
          }));
        },

        async close(name) {
          const store = requireStore();
          const rec = readWorkflowChildSessionsState(store.session().state)[name];
          if (rec === undefined || rec.closed === true) return;
          if (rec.address !== undefined && rec.context !== undefined) {
            await agentSessions.end({
              sessions: [{ address: rec.address, context: rec.context, key: rec.key }],
            });
            await withdrawChildInteractions(store, rec.address.sessionId);
          }
          writeChildRecord(store, name, (cur) => ({
            ...(cur ?? rec),
            closed: true,
            state: "closed",
          }));
          const hasDetachedOwner = (store.view().turn.detached ?? []).some(
            (entry) => (entry.task?.taskId ?? entry.callId) === name,
          );
          if (!hasDetachedOwner && store.view().projection.view.tasks[name]?.status === "running") {
            await store.apply(
              unchangedBy(
                endChildTask(
                  { outcome: "completed", reason: "closed", taskId: name },
                  store.position().turnId,
                ),
                store.view().turn,
              ),
            );
          }
        },

        async status(name) {
          const store = requireStore();
          const map = readWorkflowChildSessionsState(store.session().state);
          if (name !== undefined) {
            const rec = map[name];
            return rec === undefined ? [] : [statusFromRecord(name, rec)];
          }
          return Object.entries(map).map(([k, v]) => statusFromRecord(k, v));
        },

        async targets() {
          const ctx = activeCtx();
          const delegates = sessionAgent(ctx).delegates(ctx);
          const out: Record<string, { readonly description: string }> = {};
          for (const [name, meta] of Object.entries(delegates)) {
            out[name] = { description: meta.description };
          }
          return out;
        },

        async ready() {
          return [];
        },

        async approve() {
          throw new Error(
            "Direct parent approval of child sessions is not supported on the Workflow host; interactions are relayed to the human.",
          );
        },

        async deny() {
          throw new Error(
            "Direct parent denial of child sessions is not supported on the Workflow host; interactions are relayed to the human.",
          );
        },
      };
    },

    inspectChildWaits(runtime, store, summaries) {
      const ready = new Set(latchIncomingChildWakes(runtime, store));
      const wakes = peekContinuationWakes(runtime);
      for (const wake of wakes) {
        if (wake.hookToken !== undefined) ready.add(wake.hookToken);
      }
      const nowMs = Date.now();
      return summaries.map((summary) => {
        const hitHook =
          ready.size > 0 && summary.waiting?.hookTokens?.some((token) => ready.has(token)) === true;
        const timedOut = summary.waiting?.wakeAt !== undefined && nowMs >= summary.waiting.wakeAt;
        if (!hitHook && !timedOut) return summary;
        const { waiting: _waiting, ...runnable } = summary;
        return runnable;
      });
    },

    async waitChild(env, wait) {
      const { callId, detached, persist, runtime, store } = env;
      latchIncomingChildWakes(runtime, store);
      const map = readWorkflowChildSessionsState(store.session().state);
      const tokenToChild = new Map<
        string,
        { readonly name: string; readonly rec: WorkflowChildSessionRecord }
      >();
      const readyPayloads: {
        readonly name: string;
        readonly payload: JsonValue;
        readonly rec: WorkflowChildSessionRecord;
      }[] = [];
      for (const name of wait.child) {
        const rec = map[name];
        if (rec === undefined || rec.closed === true || rec.activeCallId === undefined) continue;
        tokenToChild.set(childResultHookToken(rec.activeCallId), { name, rec });
        if (rec.pendingResult !== undefined) {
          readyPayloads.push({ name, payload: rec.pendingResult, rec });
        }
      }
      if (tokenToChild.size === 0) {
        return { event: { childEvents: [], kind: "child" }, kind: "event" };
      }

      if (readyPayloads.length > 0) {
        const childEvents: ChildSessionEvent[] = [];
        for (const { name, payload, rec } of readyPayloads) {
          const result = readChildResultPayload(payload);
          if (result === undefined) continue;
          const usage = result.usage ?? result.outcome?.usageDelta;
          if (isPositiveUsage(usage)) {
            await store.apply(recordDelegatedUsage(store.view(), callId, usage));
          }
          await withdrawChildInteractions(store, rec.address?.sessionId);
          const childSessionId = rec.address?.sessionId ?? "";
          const outcomeResult = result.outcome?.result;
          if (outcomeResult?.kind === "cancelled") {
            const error = errorMessageOf(result.output, "The agent invocation was cancelled.");
            writeChildRecord(store, name, (cur) => ({
              ...(cur ?? rec),
              cancelled: true,
              error,
              pendingResult: undefined,
              state: "cancelled",
            }));
            childEvents.push({
              childSessionId,
              error,
              kind: "cancelled",
              name,
              target: rec.target,
              ...(isPositiveUsage(usage) && { usage }),
            });
          } else if (outcomeResult?.kind === "failed" || result.isError === true) {
            const error = errorMessageOf(
              outcomeResult?.kind === "failed" ? outcomeResult.error : result.output,
              "Subagent failed.",
            );
            writeChildRecord(store, name, (cur) => ({
              ...(cur ?? rec),
              error,
              pendingResult: undefined,
              state: "failed",
            }));
            childEvents.push({
              childSessionId,
              error,
              kind: "failed",
              name,
              target: rec.target,
              ...(isPositiveUsage(usage) && { usage }),
            });
          } else {
            const output = (
              outcomeResult?.kind === "succeeded" ? outcomeResult.output : result.output
            ) as JsonValue;
            writeChildRecord(store, name, (cur) => ({
              ...(cur ?? rec),
              error: undefined,
              pendingResult: undefined,
              state: rec.resumable === true ? "idle" : "completed",
            }));
            childEvents.push({
              childSessionId,
              kind: "settled",
              name,
              output: output ?? "",
              target: rec.target,
              ...(isPositiveUsage(usage) && { usage }),
            });
          }
        }
        return { event: { childEvents, kind: "child" }, kind: "event" };
      }

      if (wait.wakeAt !== undefined && Date.now() >= wait.wakeAt) {
        return { event: { childEvents: [], kind: "child", timedOut: true }, kind: "event" };
      }

      const [firstHook, ...restHooks] = [...tokenToChild.keys()];
      if (firstHook === undefined) {
        return { event: { childEvents: [], kind: "child" }, kind: "event" };
      }
      await persist({
        hookTokens: [firstHook, ...restHooks],
        ...(wait.wakeAt !== undefined && { wakeAt: wait.wakeAt }),
      });
      return {
        kind: "parked",
        stepResult:
          detached === true
            ? parkDetachedStep(runtime, store, wait.wakeAt)
            : parkSession(runtime, store, wait.wakeAt),
      };
    },
  };
}
