// @linux-only: Slack stop protocol
import { createHmac } from "node:crypto";
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";

import { createChannelOperations } from "#channel/channel-operations.js";
import { isCompiledChannel } from "#channel/compiled-channel.js";
import { isHttpRouteDefinition } from "#channel/routes.js";
import { defineAgent } from "#definitions/authoring/agent.js";
import { defineHook } from "#definitions/authoring/hook.js";
import { defineDynamic } from "#dynamic/definition.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import { getCompiledRuntimeAgentBundle } from "#runtime/sessions/compiled-agent-cache.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { textStreamResult } from "#testing/approval-resume.js";
import { decodeSlackApiBody } from "#testing/channel-fixtures/slack-api-body.js";
import { mockAgentRouteArgs } from "#testing/mocks/mock-route-args.js";
import { createTestInProcessRuntime } from "#testing/workflow-emulator/runtime.js";
import { slackChannel } from "#channels/slack/slackChannel.js";

const SIGNING_SECRET = "slack-stop-integration-secret";
const CHANNEL_ID = "C_STOP_INT";
const THREAD_TS = "1700000000.000001";
const TEAM_ID = "T_INT";
const BOT_ID = "U_BOT";

type StreamResult = Awaited<ReturnType<MockLanguageModelV4["doStream"]>>;

interface RecordedSlackApiCall {
  readonly body: Record<string, unknown>;
  readonly method: string;
}

function signedRequest(body: string): Request {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = `v0=${createHmac("sha256", SIGNING_SECRET)
    .update(`v0:${timestamp}:${body}`)
    .digest("hex")}`;
  return new Request("https://agent.example.com/eve/v1/slack", {
    body,
    headers: {
      "content-type": "application/json",
      "x-slack-request-timestamp": timestamp,
      "x-slack-signature": signature,
    },
    method: "POST",
  });
}

function slackEnvelope(event: Record<string, unknown>, eventId: string): string {
  return JSON.stringify({
    api_app_id: "A_INT",
    authorizations: [{ is_bot: true, team_id: TEAM_ID, user_id: BOT_ID }],
    event,
    event_id: eventId,
    event_time: 1_783_536_983,
    team_id: TEAM_ID,
    type: "event_callback",
  });
}

function hangingModelStream(
  options: LanguageModelV4CallOptions,
  onStarted: () => void,
  onAborted: () => void,
): StreamResult {
  return {
    stream: new ReadableStream({
      start(controller) {
        controller.enqueue({ type: "stream-start", warnings: [] });
        controller.enqueue({ id: "t1", type: "text-start" });
        controller.enqueue({ delta: "Working...", id: "t1", type: "text-delta" });
        onStarted();
        options.abortSignal?.addEventListener(
          "abort",
          () => {
            onAborted();
            controller.close();
          },
          { once: true },
        );
      },
    }) as StreamResult["stream"],
  };
}

async function postSlackEvent(
  channel: unknown,
  operations: ReturnType<typeof createChannelOperations>,
  body: string,
): Promise<void> {
  if (!isCompiledChannel(channel)) throw new Error("Expected compiled channel");
  const route = channel.routes.find((candidate) => candidate.method === "POST");
  if (!route || !isHttpRouteDefinition(route)) throw new Error("Expected POST route");
  const pending: Promise<unknown>[] = [];
  const response = await route.handler(signedRequest(body), {
    ...mockAgentRouteArgs(),
    ...operations,
    attachSession: vi.fn() as never,
    params: {},
    requestIp: null,
    to: vi.fn() as never,
    waitUntil: (task) => void pending.push(task),
  });
  expect(response.status).toBe(200);
  await Promise.all(pending);
}

describe("slackChannel native Stop end-to-end", () => {
  it("ignores a bystander Stop, cancels on the turn owner's Stop, resets Slack status, and serves follow-up turns", async () => {
    const firstModelStarted = Promise.withResolvers<void>();
    let aborted = false;
    let modelCalls = 0;
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async (options: LanguageModelV4CallOptions) => {
          modelCalls += 1;
          if (modelCalls === 1) {
            return hangingModelStream(
              options,
              () => firstModelStarted.resolve(),
              () => {
                aborted = true;
              },
            );
          }
          return textStreamResult("Ready for the next step.");
        },
        modelId: "slack-stop-model",
        provider: "eve-test",
      }),
    );

    const calls: RecordedSlackApiCall[] = [];
    const settledOutcomes: string[] = [];
    const slackFetch = vi.fn(async (request: string | URL | Request, init?: RequestInit) => {
      const url = new URL(request instanceof Request ? request.url : String(request));
      const method = url.pathname.split("/").at(-1)!;
      const rawBody = request instanceof Request ? await request.text() : init?.body;
      const contentType =
        request instanceof Request
          ? request.headers.get("content-type")
          : init?.headers
            ? new Headers(init.headers).get("content-type")
            : null;
      calls.push({
        body: decodeSlackApiBody(rawBody, contentType) as Record<string, unknown>,
        method,
      });
      return Response.json({ ok: true, ts: `1700000001.00000${calls.length}` });
    });
    const channel = slackChannel({
      api: { fetch: slackFetch },
      credentials: { botToken: "xoxb-int", signingSecret: SIGNING_SECRET },
    });
    const app = await createTestRuntime({
      agent: {
        definition: defineAgent({
          model: defineDynamic(() => ({ model, modelContextWindowTokens: 200_000 })),
        }),
        limits: { sessionTimeoutMs: false },
        name: "slack-stop-int",
      },
      channels: { slack: channel },
      hooks: {
        observe: defineHook({
          events: {
            "turn.settled"({ data }) {
              settledOutcomes.push(data.outcome);
            },
          },
        }),
      },
    });

    await app.run(async () => {
      const compiledArtifactsSource = createBundledRuntimeCompiledArtifactsSource();
      const runtime = createTestInProcessRuntime({ compiledArtifactsSource });
      try {
        const { graph } = await getCompiledRuntimeAgentBundle({ compiledArtifactsSource });
        const adapter = graph.root.channels.find((entry) => entry.name === "slack")?.adapter;
        if (adapter === undefined) throw new Error("Expected Slack adapter");
        const operations = createChannelOperations({ adapter, channelName: "slack", runtime });

        await postSlackEvent(
          channel,
          operations,
          slackEnvelope(
            {
              channel: CHANNEL_ID,
              channel_type: "channel",
              event_ts: THREAD_TS,
              text: `<@${BOT_ID}> run a long check`,
              ts: THREAD_TS,
              type: "app_mention",
              user: "U_ALICE",
            },
            "Ev_MENTION_1",
          ),
        );

        await firstModelStarted.promise;
        expect(
          calls
            .filter((call) => call.method === "agents.sessions.setStatus")
            .map((call) => call.body),
        ).toEqual([
          {
            channel_id: CHANNEL_ID,
            status: "processing",
            thread_ts: THREAD_TS,
          },
        ]);

        await postSlackEvent(
          channel,
          operations,
          slackEnvelope(
            {
              channel: CHANNEL_ID,
              event_ts: "1700000000.400000",
              streaming_message_ts: [],
              thread_ts: THREAD_TS,
              type: "agent_session_stopped",
              user: "U_BOB",
            },
            "Ev_STOP_BOB",
          ),
        );

        expect(aborted).toBe(false);

        await postSlackEvent(
          channel,
          operations,
          slackEnvelope(
            {
              channel: CHANNEL_ID,
              event_ts: "1700000000.500000",
              streaming_message_ts: [],
              thread_ts: THREAD_TS,
              type: "agent_session_stopped",
              user: "U_ALICE",
            },
            "Ev_STOP_ALICE",
          ),
        );

        await runtime.idle();
        expect(aborted).toBe(true);
        expect(settledOutcomes).toEqual(["cancelled"]);
        expect(calls.filter((call) => call.method === "chat.postMessage")).toHaveLength(0);
        expect(
          calls
            .filter((call) => call.method === "agents.sessions.setStatus")
            .map((call) => call.body.status),
        ).toEqual(["processing", "active"]);

        await postSlackEvent(
          channel,
          operations,
          slackEnvelope(
            {
              channel: CHANNEL_ID,
              channel_type: "channel",
              event_ts: "1700000002.000001",
              text: `<@${BOT_ID}> try again`,
              thread_ts: THREAD_TS,
              ts: "1700000002.000001",
              type: "app_mention",
              user: "U_ALICE",
            },
            "Ev_MENTION_2",
          ),
        );

        await runtime.idle();
        expect(settledOutcomes).toEqual(["cancelled", "completed"]);
        expect(
          calls
            .filter((call) => call.method === "chat.postMessage")
            .map((call) => call.body.markdown_text),
        ).toEqual(["Ready for the next step."]);
        expect(
          calls
            .filter((call) => call.method === "agents.sessions.setStatus")
            .map((call) => call.body.status),
        ).toEqual(["processing", "active", "processing", "active"]);
      } finally {
        await runtime.dispose();
      }
    });
  }, 60_000);

  it("keeps a later turn running and processing when a delayed onStop resolves after the earlier turn ends", async () => {
    const turnAStarted = Promise.withResolvers<void>();
    const releaseTurnA = Promise.withResolvers<void>();
    const turnBStarted = Promise.withResolvers<void>();
    const releaseTurnB = Promise.withResolvers<void>();
    const stopEntered = Promise.withResolvers<void>();
    const releaseStop = Promise.withResolvers<void>();
    let turnBAborted = false;
    let modelCalls = 0;
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async (options: LanguageModelV4CallOptions) => {
          modelCalls += 1;
          const started = modelCalls === 1 ? turnAStarted : turnBStarted;
          const release = modelCalls === 1 ? releaseTurnA.promise : releaseTurnB.promise;
          const text = modelCalls === 1 ? "Turn A done." : "Turn B done.";
          return {
            stream: new ReadableStream({
              start(controller) {
                controller.enqueue({ type: "stream-start", warnings: [] });
                controller.enqueue({ id: "t", type: "text-start" });
                controller.enqueue({ delta: text, id: "t", type: "text-delta" });
                started.resolve();
                let closed = false;
                const finish = () => {
                  if (closed) return;
                  closed = true;
                  controller.enqueue({ id: "t", type: "text-end" });
                  controller.enqueue({
                    finishReason: { raw: "stop", unified: "stop" },
                    type: "finish",
                    usage: {
                      inputTokens: { cacheRead: 0, cacheWrite: 0, noCache: 5, total: 5 },
                      outputTokens: { reasoning: 0, text: 5, total: 5 },
                    },
                  });
                  controller.close();
                };
                options.abortSignal?.addEventListener(
                  "abort",
                  () => {
                    if (modelCalls === 2) turnBAborted = true;
                    if (!closed) {
                      closed = true;
                      controller.close();
                    }
                  },
                  { once: true },
                );
                void release.then(finish);
              },
            }) as StreamResult["stream"],
          };
        },
        modelId: "slack-stop-delayed-model",
        provider: "eve-test",
      }),
    );

    const calls: RecordedSlackApiCall[] = [];
    const slackFetch = vi.fn(async (request: string | URL | Request, init?: RequestInit) => {
      const url = new URL(request instanceof Request ? request.url : String(request));
      const method = url.pathname.split("/").at(-1)!;
      const rawBody = request instanceof Request ? await request.text() : init?.body;
      const contentType =
        request instanceof Request
          ? request.headers.get("content-type")
          : init?.headers
            ? new Headers(init.headers).get("content-type")
            : null;
      calls.push({
        body: decodeSlackApiBody(rawBody, contentType) as Record<string, unknown>,
        method,
      });
      return Response.json({ ok: true, ts: `1700000002.00000${calls.length}` });
    });
    const channel = slackChannel({
      api: { fetch: slackFetch },
      credentials: { botToken: "xoxb-int", signingSecret: SIGNING_SECRET },
      async onStop(ctx) {
        stopEntered.resolve();
        await releaseStop.promise;
        return { auth: ctx.defaultAuth };
      },
    });
    const app = await createTestRuntime({
      agent: {
        definition: defineAgent({
          model: defineDynamic(() => ({ model, modelContextWindowTokens: 200_000 })),
        }),
        limits: { sessionTimeoutMs: false },
        name: "slack-stop-delayed",
      },
      channels: { slack: channel },
    });

    await app.run(async () => {
      const compiledArtifactsSource = createBundledRuntimeCompiledArtifactsSource();
      const runtime = createTestInProcessRuntime({ compiledArtifactsSource });
      try {
        const { graph } = await getCompiledRuntimeAgentBundle({ compiledArtifactsSource });
        const adapter = graph.root.channels.find((entry) => entry.name === "slack")?.adapter;
        if (adapter === undefined) throw new Error("Expected Slack adapter");
        const operations = createChannelOperations({ adapter, channelName: "slack", runtime });

        await postSlackEvent(
          channel,
          operations,
          slackEnvelope(
            {
              channel: CHANNEL_ID,
              channel_type: "channel",
              event_ts: THREAD_TS,
              text: `<@${BOT_ID}> first task`,
              ts: THREAD_TS,
              type: "app_mention",
              user: "U_ALICE",
            },
            "Ev_DELAYED_A",
          ),
        );
        await turnAStarted.promise;

        const delayedStop = postSlackEvent(
          channel,
          operations,
          slackEnvelope(
            {
              channel: CHANNEL_ID,
              event_ts: "1700000000.500000",
              streaming_message_ts: [],
              thread_ts: THREAD_TS,
              type: "agent_session_stopped",
              user: "U_ALICE",
            },
            "Ev_DELAYED_STOP",
          ),
        );
        await stopEntered.promise;

        releaseTurnA.resolve();
        await runtime.idle();

        await postSlackEvent(
          channel,
          operations,
          slackEnvelope(
            {
              channel: CHANNEL_ID,
              channel_type: "channel",
              event_ts: "1700000003.000001",
              text: `<@${BOT_ID}> second task`,
              thread_ts: THREAD_TS,
              ts: "1700000003.000001",
              type: "app_mention",
              user: "U_ALICE",
            },
            "Ev_DELAYED_B",
          ),
        );
        await turnBStarted.promise;

        releaseStop.resolve();
        await delayedStop;

        expect(turnBAborted).toBe(false);
        expect(
          calls
            .filter((call) => call.method === "agents.sessions.setStatus")
            .map((call) => call.body.status),
        ).toEqual(["processing", "active", "processing"]);

        releaseTurnB.resolve();
        await runtime.idle();

        expect(
          calls
            .filter((call) => call.method === "chat.postMessage")
            .map((call) => call.body.markdown_text),
        ).toEqual(["Turn A done.", "Turn B done."]);
        expect(
          calls
            .filter((call) => call.method === "agents.sessions.setStatus")
            .map((call) => call.body.status),
        ).toEqual(["processing", "active", "processing", "active"]);
      } finally {
        await runtime.dispose();
      }
    });
  }, 60_000);
});
