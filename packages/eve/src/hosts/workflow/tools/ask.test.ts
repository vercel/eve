import { workflowRunHost } from "#hosts/workflow/tools/workflow-run-host.js";
import { getEventListeners } from "node:events";
import { describe, expect, it, vi } from "vitest";

import {
  ask,
  attachWorkflowToolRunContext,
  WorkflowToolRunAsks,
} from "#hosts/workflow/tools/ask.js";
import type { AgentSessionContext } from "#execution/agent-sessions/context.js";
import type { ToolContext } from "#tools/definition.js";

describe("ask", () => {
  it("resolves as unavailable without waiting when the session cannot request input", async () => {
    const { ctx, send } = runContext({ requestInput: false });

    await expect(ask(ctx, { prompt: "Which region?" })).resolves.toEqual({
      status: "unavailable",
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("refuses a select's initialOptionId that matches no option before sending it", () => {
    const { ctx, send } = runContext({ requestInput: true });
    const question = {
      prompt: "Which team should Alice notify?",
      options: [{ id: "billing", label: "Billing" }],
      initialOptionId: "security",
    };

    expect(() => ask(ctx, { ...question, display: "select" })).toThrow(
      'ctx.ask(): `initialOptionId` "security" must match one of the question\'s `options` ids.',
    );
    expect(send).not.toHaveBeenCalled();

    void ask(ctx, { ...question, display: "confirmation" });
    expect(send).toHaveBeenCalledOnce();
  });

  it("attaches the current authenticated requester identity (without attributes) to ask requests", () => {
    const { ctx, send } = runContext({
      auth: {
        attributes: { secret: "claim" },
        authenticator: "slack",
        issuer: "team-1",
        principalId: "U_ALICE",
        principalType: "user",
      },
      requestInput: true,
    });

    void ask(ctx, { prompt: "Which region?" });

    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        kind: "request",
        request: expect.objectContaining({
          kind: "ask",
          requester: {
            authenticator: "slack",
            issuer: "team-1",
            principalId: "U_ALICE",
            principalType: "user",
          },
        }),
      }),
    );
  });

  it("removes its abort listeners once answered", async () => {
    const call = new AbortController();
    const caller = new AbortController();
    const { asks, ctx } = runContext({ abortSignal: call.signal, requestInput: true });

    const answer = ask(ctx, { prompt: "Which region?" }, { signal: caller.signal });
    asks.settle({
      kind: "answer",
      requestId: "run-ask-1",
      response: { status: "answered", text: "us-east-1" },
    });
    await expect(answer).resolves.toEqual({ status: "answered", text: "us-east-1" });

    expect(getEventListeners(call.signal, "abort")).toHaveLength(0);
    expect(getEventListeners(caller.signal, "abort")).toHaveLength(0);
  });
});

function runContext(input: {
  readonly abortSignal?: AbortSignal;
  readonly auth?: import("#shared/session-types.js").SessionAuthContext | null;
  readonly requestInput: boolean;
}) {
  const ctx = { abortSignal: input.abortSignal ?? new AbortController().signal } as ToolContext;
  const asks = new WorkflowToolRunAsks("run");
  const send = vi.fn(async (_message: { readonly kind: string }) => {});
  const current = input.auth ?? null;
  attachWorkflowToolRunContext(ctx, {
    agentContext: { capabilities: { requestInput: input.requestInput } } as AgentSessionContext,
    asks,
    auth: { current, initiator: current },
    control: "control",
    host: workflowRunHost,
    from: {
      callId: "call",
      input: {},
      runId: "run",
      sequence: 1,
      stepIndex: 0,
      toolName: "ask_question",
      turnId: "turn",
    },
    owner: { send, sent: 0 },
  });
  return { asks, ctx, send };
}
