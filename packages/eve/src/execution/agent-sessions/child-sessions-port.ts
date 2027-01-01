import { createHmac, randomBytes } from "node:crypto";
import type { ContextContainer } from "#context/container.js";
import { AuthKey, InitiatorAuthKey, SteeredByKey } from "#context/keys.js";
import type { SessionAuth } from "#context/session-context.js";
import { sessionAgent } from "#definitions/agent.js";
import {
  childResultHookToken,
  parseWorkflowChildResult,
  readChildResultPayload,
  readWorkflowChildSessionsState,
  withdrawChildSessionInteractions,
  WORKFLOW_CHILD_SESSIONS_SLOT,
  type WorkflowChildSessionRecord,
} from "#execution/agent-sessions/child-wake.js";
import { captureAgentSessionContextFromContainer } from "#execution/agent-sessions/context.js";
import { directSessionReplyHookToken } from "#execution/callback-hook-tokens.js";
import {
  childStreamPath,
  recordInProcessRemoteReplySecret,
  remoteChildBindingFrom,
  type RemoteChildBinding,
  type RemoteReplySecretBinding,
} from "#execution/child-binding.js";
import {
  consumeContinuationWakes,
  parkDetachedStep,
  peekContinuationWakes,
} from "#execution/core/continuation-driver.js";
import {
  assertSameSteeringPrincipal,
  type ChildSessionEvent,
  type ChildSessionsHostPort,
  type ChildSessionStatus,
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
} from "#harness/session-machine/transitions.js";
import { isObject } from "#shared/guards.js";
import type { JsonValue } from "#shared/json.js";
import { NonRetryableError } from "#shared/run-errors.js";
import { sessionCommandHookToken, sessionInboxHookToken } from "#shared/session-inbox-address.js";

export interface WorkflowChildSessionsHostOptions {
  readonly agentSessions: RunAgentSessions;
  readonly ctx: ContextContainer;
  readonly onActivity?: () => void;
  readonly recordRemoteBinding?: (
    parentSessionId: string,
    binding: RemoteChildBinding,
  ) => Promise<void>;
  readonly recordRemoteReplySecret?: (
    parentSessionId: string,
    secret: string,
    binding: Omit<RemoteReplySecretBinding, "active">,
  ) => Promise<void>;
}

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

function deriveRemoteReplySecret(
  seed: string,
  input: {
    readonly callId: string;
    readonly childSessionId?: string;
    readonly name: string;
    readonly replyId: string;
  },
): string {
  return createHmac("sha256", seed)
    .update(JSON.stringify([input.name, input.callId, input.replyId, input.childSessionId ?? ""]))
    .digest("base64url");
}

function statusFromRecord(name: string, rec: WorkflowChildSessionRecord): ChildSessionStatus {
  const childSessionId = rec.address?.sessionId ?? "";
  if (rec.closed === true) {
    return {
      childSessionId,
      ...(rec.metadata !== undefined && { metadata: rec.metadata }),
      name,
      ...(rec.resumable === true && { resumable: true }),
      state: "closed",
      target: rec.target,
      ...(rec.toolName !== undefined && { toolName: rec.toolName }),
    };
  }
  const pending =
    rec.pendingResult !== undefined ? parseWorkflowChildResult(rec, rec.pendingResult) : undefined;
  if (pending !== undefined) {
    return {
      childSessionId,
      ...(pending.error !== undefined && { error: pending.error }),
      ...(rec.metadata !== undefined && { metadata: rec.metadata }),
      name,
      ...(pending.kind === "settled" && { output: pending.output }),
      ...(rec.resumable === true && { resumable: true }),
      state: pending.state,
      target: rec.target,
      ...(rec.toolName !== undefined && { toolName: rec.toolName }),
      ...(pending.usage !== undefined && { usage: pending.usage }),
    };
  }
  const state: ChildSessionStatus["state"] =
    rec.cancelled === true ? "cancelled" : rec.state === "pending" ? "idle" : rec.state;
  return {
    childSessionId,
    ...(rec.error !== undefined && { error: rec.error }),
    ...(rec.metadata !== undefined && { metadata: rec.metadata }),
    name,
    ...(rec.output !== undefined && { output: rec.output }),
    ...(rec.resumable === true && { resumable: true }),
    state,
    target: rec.target,
    ...(rec.toolName !== undefined && { toolName: rec.toolName }),
  };
}

async function withdrawChildInteractions(
  store: SessionStore,
  childSessionId: string | undefined,
): Promise<void> {
  const transition = withdrawChildSessionInteractions(store.view(), childSessionId);
  if (transition !== undefined) await store.apply(transition);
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
  const {
    agentSessions,
    ctx: stepCtx,
    onActivity,
    recordRemoteBinding,
    recordRemoteReplySecret = recordInProcessRemoteReplySecret,
  } = options;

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
            openOptions.inherit === "parent"
              ? "agent"
              : typeof openOptions.agent === "string"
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
          const existing = readWorkflowChildSessionsState(session.state)[name];
          if (existing !== undefined && existing.closed !== true) {
            if (existing.target !== target) {
              throw new Error(
                `Child session "${name}" is already open for target "${existing.target}".`,
              );
            }
            return statusFromRecord(name, existing);
          }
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
          }
          const auth = sessionAuthFrom(ctx);
          const next = writeChildRecord(store, name, () => ({
            auth,
            ...(openOptions.displayName !== undefined && { displayName: openOptions.displayName }),
            ...(resolvedTarget.kind === "remote" && {
              isRemote: true as const,
              remoteReplySeed: randomBytes(32).toString("base64url"),
            }),
            key: `${parentSessionId}:${name}:${env.callId}`,
            ...(openOptions.metadata !== undefined && { metadata: openOptions.metadata }),
            ...(openOptions.model !== undefined && { model: openOptions.model }),
            ...(openOptions.onSettle !== undefined && { onSettle: openOptions.onSettle }),
            ...(openOptions.outputSchema !== undefined && {
              outputSchema: openOptions.outputSchema,
            }),
            ...(openOptions.reasoning !== undefined && { reasoning: openOptions.reasoning }),
            ...(openOptions.resumable === true && { resumable: true as const }),
            ...(openOptions.sandbox !== undefined && { sandbox: openOptions.sandbox }),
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
          if (isSteering && rec.auth !== undefined) {
            assertSameSteeringPrincipal(
              name,
              rec.auth.current,
              callerAuth.current,
              callerAuth.steeredBy,
            );
          }
          const session = store.session();
          const parentSessionId = session.sessionId;
          const pos = store.position();
          const turnId = pos.turnId ?? "turn_0";
          const isFirstSend = rec.address === undefined || rec.context === undefined;
          const effectiveCallId =
            !isFirstSend && isSteering ? (rec.activeCallId ?? env.callId) : env.callId;
          const seq = rec.seq + 1;
          const replyId =
            !isFirstSend && isSteering
              ? (rec.activeReplyId ?? `child:${name}:${seq}`)
              : `child:${name}:${seq}`;
          const isRemote = rec.isRemote === true || rec.address?.kind === "remote";
          let remoteReplySeed = rec.remoteReplySeed;
          let remoteReplyToken = rec.remoteReplyToken;
          let remoteSecret: string | undefined;
          if (isRemote && (isFirstSend || !isSteering || remoteReplyToken === undefined)) {
            const seed =
              remoteReplySeed ?? remoteReplyToken ?? randomBytes(32).toString("base64url");
            remoteReplySeed ??= seed;
            remoteSecret = deriveRemoteReplySecret(seed, {
              callId: effectiveCallId,
              childSessionId: rec.address?.sessionId,
              name,
              replyId,
            });
            await recordRemoteReplySecret(parentSessionId, remoteSecret, {
              callId: effectiveCallId,
              ...(rec.address !== undefined && { childSessionId: rec.address.sessionId }),
              name,
            });
            remoteReplyToken = directSessionReplyHookToken(parentSessionId, remoteSecret);
          }
          const replyTo = remoteReplyToken ?? parentReplyTo(parentSessionId);

          let address = rec.address;
          let context = rec.context;
          let deliveryId: string | undefined;

          if (isFirstSend) {
            const agentContext = captureAgentSessionContextFromContainer({
              callId: env.callId,
              ctx,
              sequence: pos.sequence,
              session,
              turnId,
            });
            const started = await agentSessions.open({
              auth: callerAuth,
              callId: effectiveCallId,
              context: agentContext,
              key: rec.key,
              message,
              ...(rec.metadata !== undefined && { metadata: rec.metadata }),
              ...(rec.model !== undefined && { model: rec.model }),
              name: rec.target,
              ...(rec.outputSchema !== undefined && { outputSchema: rec.outputSchema }),
              ...(rec.reasoning !== undefined && { reasoning: rec.reasoning }),
              replyId,
              replyTo,
              ...(rec.sandbox !== undefined && { sandbox: rec.sandbox }),
              ...(rec.toolName !== undefined && { toolName: rec.toolName }),
            });
            address = started.address;
            context = agentContext;
            deliveryId = started.deliveryId;
            if (started.address.kind === "remote" && remoteSecret !== undefined) {
              await recordRemoteReplySecret(parentSessionId, remoteSecret, {
                callId: effectiveCallId,
                childSessionId: started.address.sessionId,
                name,
              });
            }
            const stream = childStreamPath({
              callId: effectiveCallId,
              kind: started.address.kind,
              parentSessionId,
              sessionId: started.address.sessionId,
            });
            if (started.address.kind === "remote" && recordRemoteBinding !== undefined) {
              await recordRemoteBinding(
                parentSessionId,
                remoteChildBindingFrom({
                  callId: effectiveCallId,
                  dynamicBinding: started.address.dynamicBinding,
                  earlierProtocol: started.address.earlierProtocol,
                  name: started.address.name,
                  resolverId: started.address.resolverId,
                  sessionId: started.address.sessionId,
                  streamPath: stream,
                  url: started.address.url,
                }),
              );
            }
            const openedView = store.view();
            if (openedView.projection.view.children[started.address.sessionId] === undefined) {
              await store.apply(
                unchangedBy(
                  openChild(
                    {
                      name: rec.displayName ?? started.address.name,
                      owner: { callId: effectiveCallId },
                      sessionId: started.address.sessionId,
                      stream,
                      ...(rec.displayName !== undefined && { target: started.address.name }),
                    },
                    { taskId: name, turnId },
                  ),
                  openedView.turn,
                ),
              );
            }
          } else {
            const receipt = await agentSessions.send({
              address: address!,
              auth: callerAuth,
              callId: effectiveCallId,
              context: context!,
              key: rec.key,
              message,
              ...(rec.outputSchema !== undefined && { outputSchema: rec.outputSchema }),
              replyId,
              replyTo,
            });
            deliveryId = receipt.deliveryId;
          }

          onActivity?.();
          if (deliveryId !== undefined && address !== undefined) {
            await store.apply(
              unchangedBy(
                recordChildSent(
                  {
                    callId: effectiveCallId,
                    childDeliveryId: deliveryId,
                    sessionId: address.sessionId,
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
            ...(address !== undefined && { address }),
            auth: !isFirstSend && isSteering ? (cur?.auth ?? rec.auth) : callerAuth,
            cancelled: undefined,
            ...(context !== undefined && { context }),
            error: undefined,
            output: undefined,
            pendingResult: undefined,
            ...(remoteReplySeed !== undefined && { remoteReplySeed }),
            ...(remoteReplyToken !== undefined && { remoteReplyToken }),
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
          if (env.runtime !== undefined) {
            latchIncomingChildWakes(env.runtime, store);
          }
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

        async ready(names) {
          const store = requireStore();
          if (env.runtime !== undefined) {
            latchIncomingChildWakes(env.runtime, store);
          }
          const map = readWorkflowChildSessionsState(store.session().state);
          const entries =
            names !== undefined
              ? names.flatMap((n) => (map[n] !== undefined ? [[n, map[n]!] as const] : []))
              : Object.entries(map);
          const events: ChildSessionEvent[] = [];
          for (const [name, rec] of entries) {
            if (rec.closed === true || rec.pendingResult === undefined) continue;
            const settled = parseWorkflowChildResult(rec, rec.pendingResult);
            if (settled === undefined) continue;
            events.push({
              childSessionId: rec.address?.sessionId ?? "",
              ...(settled.error !== undefined && { error: settled.error }),
              kind: settled.kind,
              name,
              ...(settled.kind === "settled" && { output: settled.output }),
              target: rec.target,
              ...(settled.usage !== undefined && { usage: settled.usage }),
            });
          }
          return events;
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
      for (const wake of peekContinuationWakes(runtime)) {
        if (wake.hookToken !== undefined) ready.add(wake.hookToken);
      }
      if (ready.size === 0) return summaries;
      return summaries.map((summary) => {
        if (summary.waiting?.hookTokens?.some((token) => ready.has(token)) !== true) return summary;
        const { waiting: _waiting, ...runnable } = summary;
        return runnable;
      });
    },

    async waitChild(env, wait) {
      const { callId, detached, persist, runtime, store } = env;
      latchIncomingChildWakes(runtime, store);
      const map = readWorkflowChildSessionsState(store.session().state);
      const hookTokens = new Set<string>();
      const readyPayloads: {
        readonly name: string;
        readonly payload: JsonValue;
        readonly rec: WorkflowChildSessionRecord;
      }[] = [];
      for (const name of wait.child) {
        const rec = map[name];
        if (rec === undefined || rec.closed === true || rec.activeCallId === undefined) continue;
        hookTokens.add(childResultHookToken(rec.activeCallId));
        if (rec.pendingResult !== undefined) {
          readyPayloads.push({ name, payload: rec.pendingResult, rec });
        }
      }
      if (hookTokens.size === 0) {
        return { event: { childEvents: [], kind: "child" }, kind: "event" };
      }

      if (readyPayloads.length > 0) {
        const childEvents: ChildSessionEvent[] = [];
        for (const { name, payload, rec } of readyPayloads) {
          const settled = parseWorkflowChildResult(rec, payload);
          if (settled === undefined) continue;
          if (settled.usage !== undefined) {
            await store.apply(recordDelegatedUsage(store.view(), callId, settled.usage));
          }
          await withdrawChildInteractions(store, rec.address?.sessionId);
          const childSessionId = rec.address?.sessionId ?? "";
          writeChildRecord(store, name, (cur) => ({
            ...(cur ?? rec),
            ...(settled.cancelled === true && { cancelled: true }),
            error: settled.error,
            output: settled.output,
            pendingResult: undefined,
            state: settled.state,
          }));
          childEvents.push({
            childSessionId,
            ...(settled.error !== undefined && { error: settled.error }),
            kind: settled.kind,
            name,
            ...(settled.kind === "settled" && { output: settled.output }),
            target: rec.target,
            ...(settled.usage !== undefined && { usage: settled.usage }),
          });
        }
        return { event: { childEvents, kind: "child" }, kind: "event" };
      }

      const nowMs = runtime.config.now?.() ?? Date.now();
      if (wait.wakeAt !== undefined && nowMs >= wait.wakeAt) {
        return { event: { childEvents: [], kind: "child", timedOut: true }, kind: "event" };
      }

      const [firstHook, ...restHooks] = [...hookTokens] as [string, ...string[]];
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
