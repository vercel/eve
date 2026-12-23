import { normalizeAgentMessage } from "#execution/agent-sessions/message.js";
import { principalOf } from "#execution/session/principal.js";
import type { MessageContent } from "#shared/message-content.js";
import type { RunHook } from "#execution/run-host.js";

import type { RuntimeActionResultHookPayload } from "#channel/types.js";
import {
  forwardAgentSessionRequest,
  type AgentSessionRequest,
} from "#execution/agent-sessions/requests.js";
import { SESSION_EXPIRED_REPLY_ID } from "#execution/agent-sessions/reply-ids.js";
import type {
  AgentSessionMessage,
  AgentSessionReceipt,
  OpenedAgentSession,
} from "#execution/agent-sessions/start.js";
import type { RunUsageTally } from "#execution/agent-sessions/usage.js";
import type { WorkflowToolRunContext } from "#execution/tools/workflow/run-context.js";
import type { RuntimeSubagentResult } from "#shared/action-types.js";
import { toErrorMessage } from "#shared/errors.js";
import { parseJsonValue } from "#shared/json.js";
import { normalizeRequestedOutputSchema } from "#subagents/invocation.js";
import { serializeOutputSchema } from "#shared/schema-emission.js";
import { IDLE_ACTIVE_TURN, type ActiveTurnSnapshot } from "#shared/active-turn.js";
import type {
  AgentMessageResult,
  AgentResponse,
  AgentSendOptions,
  AgentSession,
  AgentSessionCancelOptions,
  AgentSessionOptions,
} from "#tools/workflow-definition.js";

type AgentTurnReply = AgentSessionRequest | RuntimeActionResultHookPayload;

type AgentTurnEnd =
  | { readonly kind: "ended"; readonly result: AgentMessageResult<unknown> }
  | { readonly kind: "failed"; readonly error: unknown };

export function createAgentSessions(
  run: WorkflowToolRunContext,
  usage: RunUsageTally,
): {
  readonly close: () => Promise<void>;
  readonly open: (name: string, options?: AgentSessionOptions) => AgentSession;
} {
  const sessions: OpenedAgentSession[] = [];
  const instances: RunAgentSession[] = [];
  let handles = 0;
  return {
    open: (name, options = {}) => {
      if (typeof name !== "string" || name.trim() === "") {
        throw new TypeError("ctx.agent() requires a non-empty agent name.");
      }
      const key = `${run.from.runId}:${String(handles)}:${name}`;
      handles += 1;
      const instance = new RunAgentSession({ key, name, options, run, sessions, usage });
      instances.push(instance);
      return instance;
    },
    close: async () => {
      await Promise.all(instances.map((instance) => instance.disposeHooks()));
      if (sessions.length === 0) return;
      await run.host.agentSessions.end({ sessions });
    },
  };
}

interface AwaitedReply {
  readonly ended: Promise<AgentTurnEnd>;
  readonly hook: RunHook<AgentTurnReply>;
  readonly reusable: boolean;
  readonly expectsData: boolean;
  readonly principal: string;
  readonly settle: (end: AgentTurnEnd) => void;
  turnCallId: string;
}

class RunAgentSession implements AgentSession {
  readonly #key: string;
  readonly #name: string;
  readonly #options: AgentSessionOptions;
  readonly #run: WorkflowToolRunContext;
  readonly #sessions: OpenedAgentSession[];
  readonly #usage: RunUsageTally;
  #opened: Promise<OpenedAgentSession> | undefined;
  #opener: WorkflowToolRunContext["from"] | undefined;
  #sessionId: string | undefined;
  readonly #awaited: AwaitedReply[] = [];
  #delivered: Promise<void> = Promise.resolve();
  #remote = false;
  #remoteReplyHooks: Promise<unknown> = Promise.resolve();
  #localHook: RunHook<AgentTurnReply> | undefined;
  #localPump: Promise<void> | undefined;
  #localReply:
    | {
        readonly expectsData: boolean;
        readonly reply: AwaitedReply;
        readonly replyId: string;
      }
    | undefined;
  #sessionEnded = false;
  readonly #ended: Promise<void>;
  #resolveSessionEnded: (() => void) | undefined;
  #replySeq = 0;
  #idleHook: RunHook<AgentTurnReply> | undefined;
  readonly #disposableHooks = new Set<RunHook<AgentTurnReply>>();

  constructor(input: {
    readonly key: string;
    readonly name: string;
    readonly options: AgentSessionOptions;
    readonly run: WorkflowToolRunContext;
    readonly sessions: OpenedAgentSession[];
    readonly usage: RunUsageTally;
  }) {
    this.#key = input.key;
    this.#name = input.name;
    this.#options = input.options;
    this.#run = input.run;
    this.#sessions = input.sessions;
    this.#usage = input.usage;
    this.#ended = new Promise<void>((resolve) => {
      this.#resolveSessionEnded = resolve;
    });
  }

  get ended(): Promise<void> {
    return this.#ended;
  }

  get sessionId(): string | undefined {
    return this.#sessionId;
  }

  async status(): Promise<ActiveTurnSnapshot> {
    if (this.#opened === undefined) return IDLE_ACTIVE_TURN;
    const opened = await this.#opened;
    if (this.#run.host.agentSessions.status === undefined) return IDLE_ACTIVE_TURN;
    return await this.#run.host.agentSessions.status({
      ...opened,
      ...(this.#run.auth.steeredBy !== undefined && { steeredBy: this.#run.auth.steeredBy }),
    });
  }

  async cancel(options?: AgentSessionCancelOptions): Promise<void> {
    if (this.#opened === undefined) return;
    const opened = await this.#opened;
    await this.#run.host.agentSessions.cancelTurn({
      ...opened,
      ...(this.#run.auth.steeredBy !== undefined && { steeredBy: this.#run.auth.steeredBy }),
      ...(options?.turnId !== undefined && { turnId: options.turnId }),
    });
  }

  async send<TOutput = unknown>(
    message: MessageContent<string | URL>,
    options: AgentSendOptions<TOutput> = {},
  ): Promise<AgentResponse<TOutput>> {
    message = normalizeAgentMessage(message);
    const outputSchema = normalizeRequestedOutputSchema(
      serializeOutputSchema(options.outputSchema),
    );
    const sender: AgentSessionSender = { context: this.#run.agentContext, from: this.#run.from };
    const auth = this.#run.auth;
    this.#remote ||= sender.context.remoteAgents?.includes(this.#name) ?? true;
    const reuseLocal = !this.#remote && this.#awaited.length === 0;
    const replyId = reuseLocal ? String(this.#replySeq++) : undefined;
    const hook = this.#remote
      ? await this.#openRemoteReplyHook()
      : reuseLocal
        ? (this.#localHook ??= this.#run.host.createHook<AgentTurnReply>())
        : this.#run.host.createHook<AgentTurnReply>();
    const reply = this.#awaitReply(hook, outputSchema !== undefined, replyId, {
      callId: sender.from.callId,
      principal: principalOf(auth.current),
    });
    const sending: AgentSessionMessage = {
      auth,
      callId: sender.from.callId,
      message,
      outputSchema,
      ...(replyId !== undefined && { replyId }),
      replyTo: hook.token,
    };
    const delivery = this.#delivered.then(() => this.#deliver(sending, sender, reply));
    this.#delivered = delivery.catch(() => undefined);
    try {
      await delivery;
    } catch (error) {
      const index = this.#awaited.indexOf(reply);
      if (index >= 0) this.#awaited.splice(index, 1);
      if (reply.reusable) {
        if (this.#localReply?.reply === reply) this.#localReply = undefined;
        if (this.#localHook === reply.hook) {
          this.#localHook = undefined;
          this.#localPump = undefined;
        }
        await releaseHook(reply.hook);
      } else if (this.#disposableHooks.delete(reply.hook)) {
        await releaseHook(reply.hook);
      }
      throw error;
    }
    if (options.signal !== undefined) this.#cancelTurnOnAbort(reply, options.signal);
    const response: AgentResponse<unknown> = { result: () => reply.ended.then(unwrapTurnEnd) };
    return response as AgentResponse<TOutput>;
  }

  async disposeHooks(): Promise<void> {
    const hooks: RunHook<AgentTurnReply>[] = [...this.#disposableHooks];
    this.#disposableHooks.clear();
    if (this.#idleHook !== undefined) {
      hooks.push(this.#idleHook);
      this.#idleHook = undefined;
    }
    if (this.#localHook !== undefined) {
      hooks.push(this.#localHook);
      this.#localHook = undefined;
      this.#localPump = undefined;
      this.#localReply = undefined;
    }
    await Promise.all(hooks.map(releaseHook));
  }

  #markSessionEnded(): void {
    if (this.#sessionEnded) return;
    this.#sessionEnded = true;
    this.#resolveSessionEnded?.();
    this.#clearIdleHook();
  }

  #setIdleHook(hook: RunHook<AgentTurnReply>): void {
    const previous = this.#idleHook;
    if (previous === hook) return;
    this.#idleHook = hook;
    if (previous !== undefined) void releaseHook(previous);
  }

  #clearIdleHook(hook?: RunHook<AgentTurnReply>): void {
    if (this.#idleHook === undefined) return;
    if (hook !== undefined && this.#idleHook !== hook) return;
    const active = this.#idleHook;
    this.#idleHook = undefined;
    void releaseHook(active);
  }

  #openRemoteReplyHook(): Promise<RunHook<AgentTurnReply>> {
    const opening = this.#remoteReplyHooks.then(() =>
      this.#run.host.createRemoteReplyHook<AgentTurnReply>(),
    );
    this.#remoteReplyHooks = opening.catch(() => undefined);
    return opening;
  }

  #awaitReply(
    hook: RunHook<AgentTurnReply>,
    expectsData: boolean,
    replyId: string | undefined,
    owner: { readonly callId: string; readonly principal: string },
  ): AwaitedReply {
    let settle: (end: AgentTurnEnd) => void = () => {};
    const ended = new Promise<AgentTurnEnd>((resolve) => {
      settle = resolve;
    });
    const reusable = replyId !== undefined;
    const reply: AwaitedReply = {
      ended,
      expectsData,
      hook,
      principal: owner.principal,
      reusable,
      settle,
      turnCallId: owner.callId,
    };
    this.#awaited.push(reply);
    if (replyId !== undefined) {
      this.#localReply = { expectsData, reply, replyId };
      this.#ensureLocalPump(hook);
    } else {
      this.#disposableHooks.add(hook);
      this.#pumpDisposableHook(reply, hook, expectsData);
    }
    return reply;
  }

  #resetLocalHook(hook: RunHook<AgentTurnReply>): void {
    if (this.#localHook === hook) {
      this.#localHook = undefined;
      this.#localPump = undefined;
    }
    void releaseHook(hook);
  }

  #ensureLocalPump(hook: RunHook<AgentTurnReply>): void {
    if (this.#localPump !== undefined) return;
    const iterator = hook[Symbol.asyncIterator]();
    this.#localPump = (async () => {
      try {
        for (;;) {
          const next = await iterator.next();
          if (this.#localHook !== hook) return;
          if (next.done) {
            this.#resetLocalHook(hook);
            const active = this.#localReply?.reply.hook === hook ? this.#localReply : undefined;
            if (active !== undefined) {
              this.#localReply = undefined;
              this.#settleThrough(active.reply, {
                error: new Error(`Agent "${this.#name}" stopped reporting before its turn ended.`),
                kind: "failed",
              });
            }
            return;
          }
          const reply = next.value;
          if (reply.kind !== "runtime-action-result") {
            await this.#forwardRequest(hook.token, reply);
            continue;
          }
          const result = reply.results.find(
            (candidate): candidate is RuntimeSubagentResult => candidate.kind === "subagent-result",
          );
          if (result === undefined) continue;
          if (result.origin === "child" && result.replyId === SESSION_EXPIRED_REPLY_ID) {
            this.#markSessionEnded();
            const active = this.#localReply?.reply.hook === hook ? this.#localReply : undefined;
            if (active !== undefined) {
              this.#localReply = undefined;
              this.#settleThrough(active.reply, {
                kind: "ended",
                result: toAgentMessageResult(result, active.expectsData),
              });
            }
            this.#resetLocalHook(hook);
            return;
          }
          const active = this.#localReply;
          if (active === undefined || active.reply.hook !== hook) continue;
          if (result.origin === "child" && result.replyId !== active.replyId) {
            continue;
          }
          this.#localReply = undefined;
          if (result.origin === "child") {
            this.#usage.record(result.outcome.usageDelta);
            if (result.outcome.kind === "terminal") this.#markSessionEnded();
          }
          this.#settleThrough(active.reply, {
            kind: "ended",
            result: toAgentMessageResult(result, active.expectsData),
          });
        }
      } catch (error) {
        if (this.#localHook !== hook) return;
        this.#resetLocalHook(hook);
        const active = this.#localReply?.reply.hook === hook ? this.#localReply : undefined;
        if (active !== undefined) {
          this.#localReply = undefined;
          this.#settleThrough(active.reply, { error, kind: "failed" });
        }
      }
    })();
  }

  async #forwardRequest(replyTo: string, request: AgentSessionRequest): Promise<void> {
    await forwardAgentSessionRequest({
      from: this.#run.from,
      owner: this.#run.owner,
      replyTo,
      request,
      sessionKey: this.#key,
      remote:
        this.#opened === undefined
          ? undefined
          : await this.#opened.then(({ address }) =>
              address.kind === "remote"
                ? {
                    forwardPrincipal: address.forwardPrincipal,
                    name: address.name,
                    resolverId: address.resolverId,
                    url: address.url,
                    sessionId: address.sessionId,
                    ...(address.earlierProtocol !== undefined && {
                      earlierProtocol: address.earlierProtocol,
                    }),
                    ...(address.dynamicBinding !== undefined && {
                      dynamicBinding: parseJsonValue(
                        JSON.parse(JSON.stringify(address.dynamicBinding)),
                      ),
                    }),
                  }
                : undefined,
            ),
    });
  }

  #pumpDisposableHook(
    reply: AwaitedReply,
    hook: RunHook<AgentTurnReply>,
    expectsData: boolean,
  ): void {
    const iterator = hook[Symbol.asyncIterator]();
    void (async () => {
      try {
        for (;;) {
          const next = await iterator.next();
          if (next.done) {
            this.#settleThrough(reply, {
              error: new Error(`Agent "${this.#name}" stopped reporting before its turn ended.`),
              kind: "failed",
            });
            return;
          }
          const message = next.value;
          if (message.kind !== "runtime-action-result") {
            await this.#forwardRequest(hook.token, message);
            continue;
          }
          const result = message.results.find(
            (candidate): candidate is RuntimeSubagentResult => candidate.kind === "subagent-result",
          );
          if (result === undefined) continue;
          if (!this.#awaited.includes(reply)) return;
          if (result.origin === "child" && result.replyId === SESSION_EXPIRED_REPLY_ID) {
            this.#markSessionEnded();
            this.#settleThrough(reply, {
              kind: "ended",
              result: toAgentMessageResult(result, expectsData),
            });
            return;
          }
          let keepForIdleExpiry = false;
          if (result.origin === "child") {
            this.#usage.record(result.outcome.usageDelta);
            if (result.outcome.kind === "terminal") {
              this.#markSessionEnded();
            } else {
              keepForIdleExpiry = !this.#sessionEnded;
            }
          }
          this.#settleThrough(
            reply,
            { kind: "ended", result: toAgentMessageResult(result, expectsData) },
            keepForIdleExpiry,
          );
          if (!keepForIdleExpiry || this.#idleHook !== hook) return;
          await this.#awaitIdleExpiry(hook, iterator);
          return;
        }
      } catch (error) {
        if (this.#idleHook === hook) {
          this.#clearIdleHook(hook);
          return;
        }
        this.#settleThrough(reply, { error, kind: "failed" });
      }
    })();
  }

  async #awaitIdleExpiry(
    hook: RunHook<AgentTurnReply>,
    iterator: AsyncIterator<AgentTurnReply>,
  ): Promise<void> {
    try {
      for (;;) {
        const next = await iterator.next();
        if (next.done) return;
        const message = next.value;
        if (message.kind !== "runtime-action-result") continue;
        const result = message.results.find(
          (candidate): candidate is RuntimeSubagentResult => candidate.kind === "subagent-result",
        );
        if (result === undefined) continue;
        if (
          result.origin === "child" &&
          (result.replyId === SESSION_EXPIRED_REPLY_ID || result.outcome.kind === "terminal")
        ) {
          this.#markSessionEnded();
          return;
        }
      }
    } catch {
      return;
    } finally {
      this.#clearIdleHook(hook);
    }
  }

  #settleThrough(reply: AwaitedReply, end: AgentTurnEnd, keepForIdleExpiry = false): void {
    const index = this.#awaited.indexOf(reply);
    if (index < 0) return;
    for (const settled of this.#awaited.splice(0, index + 1)) {
      settled.settle(end);
      if (settled.reusable) {
        if (settled !== reply) {
          if (this.#localReply?.reply === settled) this.#localReply = undefined;
          this.#resetLocalHook(settled.hook);
        } else {
          this.#clearIdleHook();
        }
      } else if (this.#disposableHooks.delete(settled.hook)) {
        if (settled === reply && keepForIdleExpiry && !this.#sessionEnded) {
          this.#setIdleHook(settled.hook);
        } else {
          void releaseHook(settled.hook);
        }
      }
    }
  }

  async #deliver(
    message: AgentSessionMessage,
    sender: AgentSessionSender,
    reply: AwaitedReply,
  ): Promise<void> {
    const { from } = sender;
    const index = this.#awaited.indexOf(reply);
    const prior = index > 0 ? this.#awaited[index - 1] : undefined;
    reply.turnCallId =
      prior !== undefined && prior.principal === reply.principal ? prior.turnCallId : from.callId;
    let receipt: AgentSessionReceipt;
    if (this.#opened === undefined) {
      const opening = this.#open(message, sender);
      this.#opened = opening.then(({ opened }) => opened);
      this.#opened.catch(() => undefined);
      ({ receipt } = await opening);
    } else {
      const opened = await this.#opened;
      receipt = await this.#run.host.agentSessions.send({
        ...message,
        ...opened,
        context: { ...opened.context, schedule: sender.context.schedule },
        callId: reply.turnCallId,
      });
      if (receipt.sessionId !== opened.address.sessionId) {
        this.#sessionId = receipt.sessionId;
        const redirected = {
          ...opened,
          address: { ...opened.address, sessionId: receipt.sessionId },
        };
        this.#sessions.push(redirected);
        this.#opened = Promise.resolve(redirected);
        await this.#run.owner.send({
          context: opened.context,
          from: this.#opener!,
          kind: "agent-started",
          session: redirected.address,
        });
      }
    }
    if (receipt.deliveryId === undefined) return;
    await this.#run.owner.send({
      deliveryId: receipt.deliveryId,
      from,
      kind: "agent-sent",
      sessionId: receipt.sessionId,
    });
  }

  async #open(
    message: AgentSessionMessage,
    { context, from }: AgentSessionSender,
  ): Promise<{ readonly opened: OpenedAgentSession; readonly receipt: AgentSessionReceipt }> {
    this.#opener = from;
    let opened: OpenedAgentSession | undefined;
    try {
      const { address, deliveryId } = await this.#run.host.agentSessions.open({
        ...message,
        context,
        key: this.#key,
        model: this.#options.model,
        name: this.#name,
        ...(this.#options.reasoning !== undefined && { reasoning: this.#options.reasoning }),
        toolName: from.toolName,
      });
      opened = { address, context, key: this.#key };
      this.#sessionId = address.sessionId;
      this.#sessions.push(opened);
      await this.#run.owner.send({ context, from, kind: "agent-started", session: address });
      return { opened, receipt: { deliveryId, sessionId: address.sessionId } };
    } catch (error) {
      this.#opened = undefined;
      this.#opener = undefined;
      if (opened !== undefined)
        await this.#run.host.agentSessions.stopLate(opened).catch(() => undefined);
      throw error;
    }
  }

  #cancelTurnOnAbort(reply: AwaitedReply, signal: AbortSignal): void {
    const cancel = (): void => {
      if (!this.#awaited.includes(reply) || this.#opened === undefined) return;
      void this.#opened
        .then((opened) => this.#run.host.agentSessions.cancelTurn(opened))
        .catch(() => {});
    };
    if (signal.aborted) {
      cancel();
      return;
    }
    signal.addEventListener("abort", cancel, { once: true });
  }
}

interface AgentSessionSender {
  readonly context: WorkflowToolRunContext["agentContext"];
  readonly from: WorkflowToolRunContext["from"];
}

async function releaseHook(hook: RunHook<AgentTurnReply>): Promise<void> {
  try {
    await hook.dispose();
  } catch {}
}

function unwrapTurnEnd(end: AgentTurnEnd): AgentMessageResult<unknown> {
  if (end.kind === "failed") throw end.error;
  return end.result;
}

const NO_REPLY = { data: undefined, reply: undefined } as const;

function failedTurn(error: unknown, sessionEnded = false): AgentMessageResult<unknown> {
  return { ...NO_REPLY, sessionEnded, error: { message: toErrorMessage(error) }, status: "failed" };
}

function toAgentMessageResult(
  result: RuntimeSubagentResult,
  expectsData: boolean,
): AgentMessageResult<unknown> {
  if (result.origin !== "child") return failedTurn(result.output);
  const { outcome } = result;
  switch (outcome.result.kind) {
    case "failed":
      return failedTurn(outcome.result.error, outcome.kind === "terminal");
    case "cancelled":
      return { ...NO_REPLY, sessionEnded: outcome.kind === "terminal", status: "cancelled" };
    case "succeeded": {
      const { output } = outcome.result;
      const common = { status: "completed" as const, sessionEnded: outcome.kind === "terminal" };
      if (expectsData) return { data: output, reply: undefined, ...common };
      return { data: undefined, reply: typeof output === "string" ? output : undefined, ...common };
    }
  }
}
