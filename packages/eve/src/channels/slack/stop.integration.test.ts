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
import { createBundledRuntimeCompiledArtifactsSource } from "#compiler/resolve/compiled-artifacts-source.js";
import { getCompiledRuntimeAgentBundle } from "#execution/session/compiled-agent-cache.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { textStreamResult } from "#testing/scripted-model.js";
import { decodeSlackApiBody } from "#testing/channel-fixtures/slack-api-body.js";
import { mockAgentRouteArgs } from "#testing/mocks/mock-route-args.js";
import { createFencedTestRuntime as createLocalRuntime } from "#testing/fenced-test-runtime.js";
import { slackChannel, type SlackChannelConfig } from "#channels/slack/slackChannel.js";

const SECRET = "slack-stop-integration-secret";
const CHANNEL_ID = "C_STOP_INT";
const THREAD_TS = "1700000000.000001";
const TEAM_ID = "T_INT";
const BOT_ID = "U_BOT";

async function waitForReleaseOrAbort(
  options: LanguageModelV4CallOptions,
  input: {
    readonly onAborted?: () => void;
    readonly onStarted: () => void;
    readonly release?: Promise<void>;
    readonly text: string;
  },
) {
  input.onStarted();
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      input.onAborted?.();
      reject(options.abortSignal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    if (options.abortSignal?.aborted) return onAbort();
    options.abortSignal?.addEventListener("abort", onAbort, { once: true });
    void input.release?.then(() => {
      options.abortSignal?.removeEventListener("abort", onAbort);
      resolve();
    });
  });
  return textStreamResult(input.text);
}

function signedEventRequest(event: Record<string, unknown>, eventId: string): Request {
  const body = JSON.stringify({
    api_app_id: "A_INT",
    authorizations: [{ is_bot: true, team_id: TEAM_ID, user_id: BOT_ID }],
    event,
    event_id: eventId,
    event_time: 1_783_536_983,
    team_id: TEAM_ID,
    type: "event_callback",
  });
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = `v0=${createHmac("sha256", SECRET).update(`v0:${ts}:${body}`).digest("hex")}`;
  return new Request("https://agent.example.com/eve/v1/slack", {
    body,
    headers: {
      "content-type": "application/json",
      "x-slack-request-timestamp": ts,
      "x-slack-signature": sig,
    },
    method: "POST",
  });
}

async function runWithSlackRuntime(
  input: {
    readonly doStream: MockLanguageModelV4["doStream"];
    readonly name: string;
    readonly onStop?: SlackChannelConfig["onStop"];
  },
  body: (harness: {
    readonly mention: (text: string, eventId: string, ts?: string) => Promise<void>;
    readonly postedReplies: () => unknown[];
    readonly runtime: ReturnType<typeof createLocalRuntime>;
    readonly sessionStatuses: () => unknown[];
    readonly settledOutcomes: readonly string[];
    readonly stop: (user: string, eventId: string) => Promise<void>;
  }) => Promise<void>,
): Promise<void> {
  const calls: Array<{ readonly body: Record<string, unknown>; readonly method: string }> = [];
  const settledOutcomes: string[] = [];
  const slackFetch = vi.fn(async (request: string | URL | Request, init?: RequestInit) => {
    const req = request instanceof Request ? request : new Request(request, init);
    calls.push({
      body: decodeSlackApiBody(await req.text(), req.headers.get("content-type")) as Record<
        string,
        unknown
      >,
      method: new URL(req.url).pathname.split("/").at(-1)!,
    });
    return Response.json({ ok: true, ts: `1700000001.00000${calls.length}` });
  });
  const model = markMockModel(
    new MockLanguageModelV4({
      doStream: input.doStream,
      modelId: input.name,
      provider: "eve-test",
    }),
  );
  const channel = slackChannel({
    api: { fetch: slackFetch },
    credentials: { botToken: "xoxb-int", signingSecret: SECRET },
    ...(input.onStop !== undefined && { onStop: input.onStop }),
  });
  const app = await createTestRuntime({
    agent: {
      definition: defineAgent({
        model: defineDynamic(() => ({ model, modelContextWindowTokens: 200_000 })),
      }),
      limits: { sessionTimeoutMs: false },
      name: input.name,
    },
    channels: { slack: channel },
    hooks: {
      observe: defineHook({
        events: { "turn.settled": ({ data }) => void settledOutcomes.push(data.outcome) },
      }),
    },
  });

  await app.run(async () => {
    const compiledArtifactsSource = createBundledRuntimeCompiledArtifactsSource();
    const runtime = createLocalRuntime({ compiledArtifactsSource });
    try {
      const { graph } = await getCompiledRuntimeAgentBundle({ compiledArtifactsSource });
      const adapter = graph.root.channels.find((entry) => entry.name === "slack")?.adapter;
      if (adapter === undefined || !isCompiledChannel(channel)) {
        throw new Error("Expected compiled Slack channel");
      }
      const route = channel.routes.find((candidate) => candidate.method === "POST");
      if (!route || !isHttpRouteDefinition(route)) throw new Error("Expected POST route");
      const operations = createChannelOperations({ adapter, channelName: "slack", runtime });
      const post = async (event: Record<string, unknown>, eventId: string) => {
        const pending: Promise<unknown>[] = [];
        const response = await route.handler(signedEventRequest(event, eventId), {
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
      };
      const methods = (name: string) => calls.filter((call) => call.method === name);

      await body({
        mention: (text, eventId, ts = THREAD_TS) =>
          post(
            {
              channel: CHANNEL_ID,
              channel_type: "channel",
              event_ts: ts,
              text: `<@${BOT_ID}> ${text}`,
              ...(ts !== THREAD_TS && { thread_ts: THREAD_TS }),
              ts,
              type: "app_mention",
              user: "U_ALICE",
            },
            eventId,
          ),
        postedReplies: () => methods("chat.postMessage").map((call) => call.body.markdown_text),
        runtime,
        sessionStatuses: () => methods("agents.sessions.setStatus").map((call) => call.body.status),
        settledOutcomes,
        stop: (user, eventId) =>
          post(
            {
              channel: CHANNEL_ID,
              event_ts: "1700000000.500000",
              streaming_message_ts: [],
              thread_ts: THREAD_TS,
              type: "agent_session_stopped",
              user,
            },
            eventId,
          ),
      });
    } finally {
      await runtime.dispose();
    }
  });
}

describe("slackChannel native Stop end-to-end", () => {
  it("ignores a bystander Stop, cancels on the turn owner's Stop, resets Slack status, and serves follow-up turns", async () => {
    const firstStarted = Promise.withResolvers<void>();
    let aborted = false;
    let calls = 0;

    await runWithSlackRuntime(
      {
        doStream: async (options) =>
          ++calls === 1
            ? waitForReleaseOrAbort(options, {
                onAborted: () => {
                  aborted = true;
                },
                onStarted: () => firstStarted.resolve(),
                text: "Working...",
              })
            : textStreamResult("Ready for the next step."),
        name: "slack-stop-int",
      },
      async ({ mention, postedReplies, runtime, sessionStatuses, settledOutcomes, stop }) => {
        await mention("run a long check", "Ev_MENTION_1");
        await firstStarted.promise;
        expect(sessionStatuses()).toEqual(["processing"]);

        await stop("U_BOB", "Ev_STOP_BOB");
        expect(aborted).toBe(false);

        await stop("U_ALICE", "Ev_STOP_ALICE");
        await runtime.idle();
        expect(aborted).toBe(true);
        expect(settledOutcomes).toEqual(["cancelled"]);
        expect(postedReplies()).toEqual([]);
        expect(sessionStatuses()).toEqual(["processing", "active"]);

        await mention("try again", "Ev_MENTION_2", "1700000002.000001");
        await runtime.idle();
        expect(settledOutcomes).toEqual(["cancelled", "completed"]);
        expect(postedReplies()).toEqual(["Ready for the next step."]);
        expect(sessionStatuses()).toEqual(["processing", "active", "processing", "active"]);
      },
    );
  }, 60_000);

  it("keeps a later turn running and processing when a delayed onStop resolves after the earlier turn ends", async () => {
    const turnAStarted = Promise.withResolvers<void>();
    const releaseTurnA = Promise.withResolvers<void>();
    const turnBStarted = Promise.withResolvers<void>();
    const releaseTurnB = Promise.withResolvers<void>();
    const stopEntered = Promise.withResolvers<void>();
    const releaseStop = Promise.withResolvers<void>();
    let turnBAborted = false;
    let calls = 0;

    await runWithSlackRuntime(
      {
        doStream: async (options) => {
          const index = ++calls;
          return waitForReleaseOrAbort(options, {
            onAborted: () => {
              if (index === 2) turnBAborted = true;
            },
            onStarted: () => (index === 1 ? turnAStarted : turnBStarted).resolve(),
            release: (index === 1 ? releaseTurnA : releaseTurnB).promise,
            text: index === 1 ? "Turn A done." : "Turn B done.",
          });
        },
        name: "slack-stop-delayed",
        async onStop(ctx) {
          stopEntered.resolve();
          await releaseStop.promise;
          return { auth: ctx.defaultAuth };
        },
      },
      async ({ mention, postedReplies, runtime, sessionStatuses, stop }) => {
        await mention("first task", "Ev_DELAYED_A");
        await turnAStarted.promise;

        const delayedStop = stop("U_ALICE", "Ev_DELAYED_STOP");
        await stopEntered.promise;

        releaseTurnA.resolve();
        await runtime.idle();

        await mention("second task", "Ev_DELAYED_B", "1700000003.000001");
        await turnBStarted.promise;

        releaseStop.resolve();
        await delayedStop;

        expect(turnBAborted).toBe(false);
        expect(sessionStatuses()).toEqual(["processing", "active", "processing"]);

        releaseTurnB.resolve();
        await runtime.idle();
        expect(postedReplies()).toEqual(["Turn A done.", "Turn B done."]);
        expect(sessionStatuses()).toEqual(["processing", "active", "processing", "active"]);
      },
    );
  }, 60_000);
});
