import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { expect, onTestFinished } from "vitest";
import { z } from "#compiled/zod/index.js";

import type { Approval } from "#approval/definition.js";
import { conversationOf } from "#client/conversation.js";
import type { EveToolPart } from "#client/message-types.js";
import { mergeCoreHost, type HostPorts } from "#context/core-host.js";
import { ContextContainer } from "#context/container.js";
import { AuthKey, SandboxKey, SessionIdKey, SessionKey } from "#context/keys.js";
import type { CoreAgentInput, CoreSubagentDefinition } from "#embed/core-agent.js";
import {
  createCoreSession,
  type CoreSessionHandle,
  type CoreSessionOptions,
} from "#embed/core-session.js";
import type { AuthorizationCallbackInput, HarnessStepInput } from "#harness/types.js";
import type { ActorDeliverResult, FencedActorRuntime } from "#hosts/fenced/fenced-actor.js";
import { parseEveConnectionCallbackRoutePath } from "#protocol/routes.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { viewOfEvents } from "#protocol/session-projection/fold-events.js";
import type { InteractionRow } from "#protocol/session-projection/tables.js";
import { createEveAuthPorts, type EveAuthPortsOptions } from "#connections/auth-ports.js";
import type { SessionAuthContext } from "#shared/session-types.js";
import { mockSandbox, type MockSandbox } from "#testing/mocks/mock-sandbox.js";
import {
  createScriptedModel,
  type ScriptedModelHandle,
  type ScriptedModelStep,
  type ScriptedTurn,
} from "#testing/scripted-model.js";
import { always } from "#tools/approval/policies.js";
import { defineTool, type ToolContext } from "#tools/definition.js";

export {
  finishChunk,
  heldReply,
  heldStream,
  scriptedEdgeModel,
  streamChunks,
  type EdgePrompt,
  type EdgeStreamResult,
  type EdgeToolCall,
} from "#testing/scripted-model.js";

export function testUser(
  principalId: string,
  extra?: Partial<SessionAuthContext>,
): SessionAuthContext {
  return {
    attributes: {},
    authenticator: "test",
    issuer: "test",
    principalId,
    principalType: "user",
    ...extra,
  };
}

export const ALICE: SessionAuthContext = testUser("alice");
export const BOB: SessionAuthContext = testUser("bob");

export function createApprovalContext(): ContextContainer {
  const responder = testUser("user-1");
  const ctx = new ContextContainer();
  ctx.set(AuthKey, responder);
  ctx.set(SessionIdKey, "generate-approval-resume-session");
  ctx.set(SessionKey, {
    auth: { current: responder, initiator: null },
    sessionId: "generate-approval-resume-session",
    turn: { id: "turn-1", sequence: 1 },
  });
  return ctx;
}

export function gate<T = void>() {
  let open!: (value: T) => void;
  const wait = new Promise<T>((resolve) => {
    open = resolve;
  });
  return { open, wait };
}

export function ofType<T extends SessionStreamEvent["type"]>(
  events: readonly SessionStreamEvent[],
  type: T,
): Extract<SessionStreamEvent, { type: T }>[] {
  return events.filter(
    (event): event is Extract<SessionStreamEvent, { type: T }> => event.type === type,
  );
}

export function settlements(events: readonly SessionStreamEvent[]): string[] {
  return ofType(events, "call.settled").map(
    (event) => `${event.data.callId}:${event.data.outcome}`,
  );
}

export function turnOutcomes(events: readonly SessionStreamEvent[]): string[] {
  return ofType(events, "turn.settled").map(
    (event) => `${event.data.turnId}:${event.data.outcome}`,
  );
}

export function settledTurns(events: readonly SessionStreamEvent[], outcome?: string) {
  return ofType(events, "turn.settled").filter(
    (event) => outcome === undefined || event.data.outcome === outcome,
  );
}

export function toolResultValue(
  call: LanguageModelV4CallOptions | undefined,
  callId?: string,
): unknown {
  const part = (call?.prompt ?? [])
    .flatMap((message) => (message.role === "tool" ? message.content : []))
    .find(
      (entry) =>
        entry.type === "tool-result" && (callId === undefined || entry.toolCallId === callId),
    );
  return part?.type === "tool-result"
    ? "value" in part.output
      ? part.output.value
      : part.output
    : undefined;
}

export function gatedTool(
  name: string,
  ran: string[],
  options?: {
    readonly approval?: Approval;
    readonly onExecute?: (input: Record<string, unknown>, ctx: ToolContext) => unknown;
  },
) {
  return defineTool({
    approval: options?.approval ?? always(),
    description: `Run ${name}.`,
    execute: async (input, ctx) => {
      const override =
        options?.onExecute === undefined ? undefined : await options.onExecute(input, ctx);
      ran.push(name);
      return override ?? { ok: true, tool: name };
    },
    inputSchema: z.object({}).passthrough(),
  });
}

export function scriptedSubagent(
  steps:
    | readonly ScriptedModelStep[]
    | ((
        options: LanguageModelV4CallOptions,
        callIndex: number,
      ) => ScriptedTurn | Promise<ScriptedTurn>),
  extra?: Omit<CoreSubagentDefinition, "description" | "model"> & {
    readonly description?: string;
  },
): CoreSubagentDefinition {
  return {
    description: extra?.description ?? "Scripted subagent.",
    modelContextWindowTokens: 128_000,
    ...extra,
    model: createScriptedModel(steps).model,
  };
}

export interface CoreTestSessionOptions extends Omit<CoreSessionOptions, "agent"> {
  readonly agent?: Omit<CoreAgentInput, "model"> & {
    readonly model?: CoreAgentInput["model"];
  };
  readonly modelOptions?: {
    readonly chunkDelayInMs?: number | null;
    readonly modelId?: string;
    readonly provider?: string;
  };
  readonly steps?:
    | readonly ScriptedModelStep[]
    | ((
        options: LanguageModelV4CallOptions,
        callIndex: number,
      ) => ScriptedTurn | Promise<ScriptedTurn>);
}

export interface CoreTestSession extends CoreSessionHandle {
  readonly calls: readonly LanguageModelV4CallOptions[];
  readonly scripted?: ScriptedModelHandle;
  deliver(
    input: HarnessStepInput,
    options?: Parameters<FencedActorRuntime["deliver"]>[2],
  ): Promise<ActorDeliverResult>;
  readEvents(reader?: Pick<CoreSessionHandle, "stream">): Promise<SessionStreamEvent[]>;
  waitForIdle(): Promise<void>;
  waitInteractions(minCount?: number): Promise<readonly InteractionRow[]>;
  waitPending(minCount?: number): Promise<void>;
}

export function withAuthPorts(options: EveAuthPortsOptions = {}, extra?: HostPorts): HostPorts {
  return mergeCoreHost(
    createEveAuthPorts({ callbackBaseUrl: "https://app.example", ...options }),
    extra ?? {},
  );
}

export function withMockSandbox(
  input?: Parameters<typeof mockSandbox>[0],
  extra?: HostPorts,
): { readonly hostPorts: HostPorts; readonly sandbox: MockSandbox } {
  const sandbox = mockSandbox(input);
  const existingSeed = extra?.host?.stepLifecycle?.seedContext;
  return {
    hostPorts: mergeCoreHost(extra ?? {}, {
      host: {
        stepLifecycle: {
          ...extra?.host?.stepLifecycle,
          seedContext: (ctx) => {
            ctx.setVirtualContext(SandboxKey, sandbox.access);
            existingSeed?.(ctx);
          },
        },
      },
    }),
    sandbox,
  };
}

export function signInCallback(
  signIn: InteractionRow,
  overrideParams?: Readonly<Record<string, string>>,
): AuthorizationCallbackInput {
  const info = signIn.request.signIn;
  const rawUrl = info?.callbackUrl ?? info?.url;
  const parsed =
    rawUrl !== undefined && URL.canParse(rawUrl)
      ? parseEveConnectionCallbackRoutePath(new URL(rawUrl).pathname)
      : undefined;
  const params =
    overrideParams ??
    (info?.url !== undefined && URL.canParse(info.url)
      ? Object.fromEntries(new URL(info.url).searchParams.entries())
      : { code: "oauth-code" });
  return {
    attemptId: parsed?.attemptId ?? signIn.interactionId,
    callback: { method: "GET", params },
    connectionName: parsed?.name ?? info?.name ?? "",
  };
}

function withDefaultContextWindow(agent: CoreAgentInput): CoreAgentInput {
  return {
    modelContextWindowTokens: 128_000,
    ...agent,
    ...(agent.subagents !== undefined && {
      subagents: Object.fromEntries(
        Object.entries(agent.subagents).map(([key, sub]) => [
          key,
          withDefaultContextWindow(sub) as CoreSubagentDefinition,
        ]),
      ),
    }),
  };
}

export function coreTestSession(options: CoreTestSessionOptions = {}): CoreTestSession {
  const { agent, modelOptions, steps, ...sessionOptions } = options;
  const scripted =
    agent?.model === undefined ? createScriptedModel(steps ?? ["ok"], modelOptions) : undefined;
  const session = createCoreSession({
    ...sessionOptions,
    agent: withDefaultContextWindow({
      ...agent,
      model: agent?.model ?? scripted!.model,
    }),
  });
  onTestFinished(() => session.close());

  return {
    ...session,
    calls: scripted?.calls ?? [],
    ...(scripted !== undefined && { scripted }),
    deliver: (input, deliverOptions) =>
      session.runtime.deliver(session.sessionId, input, deliverOptions),
    async readEvents(reader) {
      const events: SessionStreamEvent[] = [];
      for await (const event of (reader ?? session).stream({ follow: false })) {
        events.push(event);
      }
      return events;
    },
    async waitForIdle() {
      for (;;) {
        const rec = await session.runtime.getRecord(session.sessionId);
        if (rec !== undefined && rec.ownerId === undefined && rec.pendingInputs.length === 0) {
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    },
    async waitInteractions(minCount = 1) {
      for (;;) {
        const open = await session.pending();
        if (open.length >= minCount) return open;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    },
    async waitPending(minCount = 1) {
      while (
        ((await session.runtime.getRecord(session.sessionId))?.pendingInputs.length ?? 0) < minCount
      ) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    },
  };
}

export function expectReadersAgree(events: readonly SessionStreamEvent[]): void {
  const { view } = viewOfEvents(events);
  const completedTurns = new Set(
    Object.values(view.turns).flatMap((t) => (t.status === "settled" ? [t.turnId] : [])),
  );
  const turnOfRun = (id: string) => {
    const owner = view.runs[id]?.owner;
    return owner !== undefined && "turnId" in owner ? owner.turnId : undefined;
  };
  for (const r of Object.values(view.runs)) {
    const tid = turnOfRun(r.runId);
    if (tid !== undefined && completedTurns.has(tid)) {
      expect(r.status, `run ${r.runId} of settled ${tid}`).toBe("settled");
    }
  }
  for (const c of Object.values(view.calls)) {
    const tid = "runId" in c.owner ? turnOfRun(c.owner.runId) : undefined;
    if (tid !== undefined && completedTurns.has(tid)) {
      expect(c.status, `call ${c.callId} of settled ${tid}`).toBe("settled");
    }
  }
  if (view.session.status === "ended") {
    for (const i of Object.values(view.interactions)) {
      expect(i.status, `interaction ${i.interactionId}`).toBe("settled");
    }
  }
  const conv = conversationOf(events);
  expect(conversationOf(events.flatMap((e) => [e, e])).messages).toEqual(conv.messages);
  for (const msg of conv.messages) {
    if (msg.metadata?.turnId === undefined || !completedTurns.has(msg.metadata.turnId)) continue;
    for (const part of msg.parts.filter((p): p is EveToolPart => p.type === "tool")) {
      expect(
        ["completed", "failed", "rejected", "cancelled"],
        `client part ${part.callId}`,
      ).toContain(part.state);
    }
  }
}
