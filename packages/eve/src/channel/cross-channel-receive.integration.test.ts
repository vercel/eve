import type { SessionStreamEvent } from "#protocol/session-event.js";
import { describe, expect, it } from "vitest";

import { buildAgentGraph } from "#compiler/build-agent-graph.js";
import type { ChannelAdapter } from "#channel/adapter.js";
import { createCrossChannelToFn, toCrossChannelTargets } from "#channel/cross-channel-receive.js";
import type { Runtime, SessionCommand, SessionCommandResult } from "#channel/types.js";
import { mockChannelContext } from "#internal/testing/mocks/mock-channel-operations.js";
import { mockAgentRouteArgs } from "#internal/testing/mocks/mock-route-args.js";

interface CapturedRun {
  readonly adapter: ChannelAdapter;
  readonly auth: unknown;
  readonly continuationToken: string | undefined;
}

function createCapturingRuntime(captured: CapturedRun[]): Runtime {
  return {
    async createSession(input) {
      captured.push({
        adapter: input.adapter,
        auth: input.auth,
        continuationToken: input.continuationToken,
      });
      return {
        events: new ReadableStream<SessionStreamEvent>(),
        sessionId: "sess_scenario",
      };
    },
    async dispatchContinuation<TCommand extends SessionCommand>(): Promise<
      SessionCommandResult<TCommand>
    > {
      return { status: "no_active_session" } as SessionCommandResult<TCommand>;
    },
    async dispatchSession<TCommand extends SessionCommand>(): Promise<
      SessionCommandResult<TCommand>
    > {
      throw new Error("dispatchSession should not be called in this scenario");
    },
    async getLineStream() {
      return new ReadableStream();
    },
    async getEventStream() {
      return new ReadableStream<SessionStreamEvent>();
    },
    async getStreamTailIndex() {
      return -1;
    },
    async resolveContinuation() {
      throw new Error("resolveContinuation should not be called in this scenario");
    },
  };
}

const TARGET_CHANNEL = {
  __kind: "eve:channel",
  adapter: { kind: "http" },
  routes: [{ method: "POST", path: "/target", handler: async () => new Response("ok") }],
  async receive(
    input: {
      readonly auth?: unknown;
      readonly message: string;
      readonly target: { readonly sessionId?: string };
    },
    {
      from,
    }: {
      readonly from: (token: string) => {
        readonly send: (
          message: string,
          opts: { readonly auth?: unknown },
        ) => Promise<{ readonly sessionId: string }>;
      };
    },
  ) {
    return from(`target:${input.target.sessionId ?? "default"}`).send(input.message, {
      auth: input.auth,
    });
  },
} as const;

const WEBHOOK_CHANNEL = {
  __kind: "eve:channel",
  adapter: { kind: "http" },
  routes: [
    {
      method: "POST",
      path: "/webhook",
      handler: async (
        request: Request,
        args: { readonly to: ReturnType<typeof createCrossChannelToFn> },
      ) => {
        const body = (await request.json()) as {
          readonly auth: unknown;
          readonly message: string;
          readonly sessionId: string;
        };
        const sent = await args
          .to(TARGET_CHANNEL as never, { sessionId: body.sessionId } as never)
          .send(body.message, { auth: body.auth as never });
        return Response.json({ ok: true, sessionId: sent.sessionId });
      },
    },
  ],
} as const;

describe("cross-channel receive end-to-end", () => {
  it("dispatches to the target via the resolved graph and namespaces the continuation token to the target channel", async () => {
    const graph = await buildAgentGraph({
      root: {
        channels: { target: TARGET_CHANNEL, webhook: WEBHOOK_CHANNEL },
        instructions: "test agent\n",
        model: "openai/gpt-5.4",
      },
    });

    const target = graph.root.channels.find((ch) => ch.name === "target");
    const webhook = graph.root.channels.find((ch) => ch.name === "webhook");
    expect(target).toBeDefined();
    expect(webhook).toBeDefined();
    expect(target?.definition).toBeDefined();
    expect(target?.receive).toBeDefined();

    const captured: CapturedRun[] = [];
    const to = createCrossChannelToFn(
      createCapturingRuntime(captured),
      toCrossChannelTargets(graph.root.channels),
    );

    const auth = {
      attributes: { incidentReference: "INC-99" },
      authenticator: "incidentio",
      principalId: "actor",
      principalType: "service",
    } as const;

    const session = await to(target!.definition!, { sessionId: "scenario-123" }).send(
      "incident triggered",
      { auth },
    );

    expect(session.sessionId).toBe("sess_scenario");
    expect(captured).toHaveLength(1);
    expect(captured[0]!.continuationToken).toBe("target:target:scenario-123");
    expect(captured[0]!.auth).toEqual(auth);
    expect(captured[0]!.adapter).toEqual(expect.objectContaining({ kind: "http" }));

    const webhookResponse = await webhook!.handler!(
      new Request("http://localhost/webhook", {
        method: "POST",
        body: JSON.stringify({
          message: "incident follow-up",
          sessionId: "scenario-456",
          auth,
        }),
      }),
      {
        ...mockAgentRouteArgs(),
        ...mockChannelContext(() => {
          throw new Error("webhook should not send directly");
        }),
        attachSession: () => {
          throw new Error("webhook should not attach sessions directly");
        },
        to,
        params: {},
        requestIp: null,
        waitUntil: () => undefined,
      },
    );
    await expect(webhookResponse.json()).resolves.toEqual({
      ok: true,
      sessionId: "sess_scenario",
    });
    expect(captured[1]!.continuationToken).toBe("target:target:scenario-456");
  });

  it("throws when the passed channel reference is not registered in this agent", async () => {
    const graph = await buildAgentGraph({
      root: {
        channels: { target: TARGET_CHANNEL },
        instructions: "test agent\n",
        model: "openai/gpt-5.4",
      },
    });

    const to = createCrossChannelToFn(
      createCapturingRuntime([]),
      toCrossChannelTargets(graph.root.channels),
    );
    const stranger = { __kind: "eve:channel", routes: [], adapter: { kind: "x" } } as const;

    expect(() => to(stranger, {})).toThrow(/not registered in this agent/);
  });
});
