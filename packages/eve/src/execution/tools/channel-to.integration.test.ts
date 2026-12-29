// @linux-only: ctx.to() fork/dedup on Workflow; in-memory Slack mocks
import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createChannelOperations } from "#channel/channel-operations.js";
import { isCompiledChannel } from "#channel/compiled-channel.js";
import { isHttpRouteDefinition } from "#channel/routes.js";
import { createDualHostedRuntime } from "#hosts/world/hosted-runtime.js";
import { captureSessionEvents, filterEventsByType } from "#testing/events.js";
import { mockAgentRouteArgs } from "#testing/mocks/mock-route-args.js";
import { sendFromStepWorkflow, sendThenSleepWorkflow } from "#testing/workflow-tool-fixtures.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { createWorkflowToolRuntime } from "#testing/workflow-fixtures/workflow-tool-run-harness.js";
import { defineChannel, isChannel, POST } from "#channels/index.js";
import { callSlackApi, openCodeChannel } from "#channels/slack/index.js";
import { type SlackChannel, slackChannel } from "#channels/slack/slackChannel.js";
import { summarizeTurnEvents } from "#client/session-utils.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { defineDynamic, defineTool } from "#public/tools/index.js";
import type { ToolContext } from "#tools/definition.js";
import type { JsonObject } from "#shared/json.js";
import type { SessionHistoryMessage } from "#shared/session-history.js";
import {
  createBundledRuntimeCompiledArtifactsSource,
  resolveSessionAgentFromSource,
} from "#execution/session/runtime-artifacts-source.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("ctx.to() in tools", () => {
  it("deduplicates a workflow step's retried send at its address, and the body replay sends nothing", async () => {
    const deliveredTo: string[] = [];
    const { modelInputs, recordModelInputs } = modelInputRecorder();
    const runtime = await createWorkflowToolRuntime({
      agentName: "workflow-tool-channel-retry",
      channels: {
        dm: defineChannel({
          routes: [POST("/dm", async () => new Response("ok"))],
          async receive({ message, target, ...send }, { from }) {
            const delivery = await from(`dm:${String(target.userId)}`).send(message, send);
            deliveredTo.push(delivery.sessionId);
            if (deliveredTo.length === 1) throw new Error("The delivery response was lost.");
            return delivery;
          },
        }),
      },
      execute: sendThenSleepWorkflow,
      toolName: "deploy_service",
      tools: { "record-model-input": recordModelInputs },
    });

    await runtime.run(async () => {
      const hosted = createDualHostedRuntime({
        compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      });
      try {
        const handle = await hosted.createSession({
          adapter: { kind: "http" },
          auth: null,
          continuationToken: "http:workflow-tool-channel-retry",
          input: { message: 'Run deploy_service with service "api"' },
        });
        const stream = captureSessionEvents(handle.events);
        try {
          const reply = String(summarizeTurnEvents(await stream.nextTurn()).message);
          const { sessionId } = JSON.parse(reply.slice(reply.indexOf("{"))) as {
            sessionId: string;
          };
          expect(deliveredTo).toEqual([sessionId, sessionId]);

          await sendToSession(hosted, sessionId, "Marker.");
          await vi.waitFor(
            () => expect(lastModelInput(modelInputs, sessionId)).toContain("Marker."),
            {
              timeout: 15_000,
            },
          );
          expect(
            userMessagesContaining(lastModelInput(modelInputs, sessionId), "Here is the summary."),
          ).toBe(1);
        } finally {
          stream.dispose();
          await hosted.dispatchSession({
            command: { deliveryId: "cleanup", kind: "reset" },
            sessionId: handle.sessionId,
          });
        }
      } finally {
        await hosted.close();
      }
    });
  }, 60_000);

  it("runs the fork-to-DM pattern against Slack, opening a new DM thread per fork", async () => {
    const signingSecret = "fork-pattern-signing-secret";
    const slackCalls: {
      readonly body: Record<string, string>;
      readonly method: string;
      readonly ts: string;
    }[] = [];
    let nextTs = 1;
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname !== "slack.com") return realFetch(input, init);
      const method = url.pathname.split("/").at(-1)!;
      const ts = `1700000000.${String(nextTs++).padStart(6, "0")}`;
      slackCalls.push({
        body: Object.fromEntries(new URLSearchParams(String(init?.body))),
        method,
        ts,
      });
      if (method === "conversations.open") {
        return Response.json({ ok: true, channel: { id: "D_ALICE" } });
      }
      return Response.json({ ok: true, channel: "D_ALICE", message: { ts }, messages: [], ts });
    });
    vi.stubEnv("SLACK_BOT_TOKEN", "xoxb-test");
    const slack = slackChannel({ credentials: { botToken: "xoxb-test", signingSecret } });
    const { modelInputs, recordModelInputs } = modelInputRecorder();
    const runtime = await createToolRuntime({
      agentName: "tool-slack-fork",
      channels: { slack },
      execute: forkToSlackDm(slack),
      toolName: "fork_to_dm",
      tools: { "record-model-input": recordModelInputs },
    });
    const threadRoots = () =>
      slackCalls
        .filter(
          ({ body, method }) =>
            body.channel === "D_ALICE" &&
            body.thread_ts === undefined &&
            method !== "conversations.open",
        )
        .map(({ ts }) => ts);

    await runtime.run(async () => {
      const hosted = createDualHostedRuntime({
        compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      });
      try {
        const source = await hosted.createSession({
          ...slackSourceRunInput("slack-fork-source", "U_ALICE"),
          input: { message: "Run fork_to_dm" },
        });
        const sourceTurns = captureSessionEvents(source.events);
        try {
          const first = forkedSessionId(await sourceTurns.nextTurn());
          await waitForCompletedTurns(hosted, first, 1);
          const [firstThread] = threadRoots();
          expect(firstThread).toBeDefined();
          expect(lastModelInput(modelInputs, first)).toContain("Run fork_to_dm");

          await sendToSession(hosted, source.sessionId, "Run fork_to_dm");
          const second = forkedSessionId(await sourceTurns.nextTurn());
          expect(second).not.toBe(first);
          await waitForCompletedTurns(hosted, second, 1);

          await deliverSlackDirectMessage(hosted, slack, signingSecret, {
            text: "Alice prefers Friday.",
            threadTs: firstThread!,
          });
          await waitForCompletedTurns(hosted, first, 2);
          expect(lastModelInput(modelInputs, first)).toContain("Alice prefers Friday.");
          expect(lastModelInput(modelInputs, second)).not.toContain("Alice prefers Friday.");
          expect(lastModelInput(modelInputs, source.sessionId)).not.toContain(
            "Alice prefers Friday.",
          );
        } finally {
          sourceTurns.dispose();
          await hosted.dispatchSession({
            command: { deliveryId: "cleanup", kind: "reset" },
            sessionId: source.sessionId,
          });
        }
      } finally {
        await hosted.close();
      }
    });
  }, 90_000);

  it("opens a Slack code channel from a thread and continues the work there", async () => {
    const signingSecret = "code-channel-signing-secret";
    let createError: string | undefined;
    const slackCalls: { readonly body: Record<string, string>; readonly method: string }[] = [];
    let nextTs = 1;
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname !== "slack.com") return realFetch(input, init);
      const method = url.pathname.split("/").at(-1)!;
      const body = Object.fromEntries(new URLSearchParams(String(init?.body)));
      slackCalls.push({ body, method });
      if (method === "conversations.info") {
        return Response.json({
          ok: true,
          channel:
            body.channel === "C_CODE"
              ? { id: "C_CODE", properties: { record_channel: { record_type: "agent_channel" } } }
              : { id: body.channel, is_private: false },
        });
      }
      if (method === "chat.getPermalink") {
        return Response.json({
          ok: true,
          permalink: `https://acme.slack.com/archives/${body.channel}/p${body.message_ts!.replace(".", "")}?thread_ts=1700000000.000001&cid=${body.channel}`,
        });
      }
      if (method === "agents.conversations.create") {
        return Response.json(
          createError === undefined
            ? { ok: true, channel_id: "C_CODE" }
            : { ok: false, error: createError },
        );
      }
      const ts = `1700000100.${String(nextTs++).padStart(6, "0")}`;
      return Response.json({ ok: true, channel: body.channel, message: { ts }, ts });
    });
    const slack = slackChannel({
      codeChannels: true,
      credentials: { botToken: "xoxb-test", signingSecret },
    });
    const { modelInputs, recordModelInputs } = modelInputRecorder();
    const runtime = await createToolRuntime<{ message: string; name: string }>({
      agentName: "tool-slack-code-channel",
      channels: { slack },
      execute: async ({ message, name }, ctx) =>
        await openCodeChannel(ctx, slack, message, { name }),
      inputSchema: {
        additionalProperties: false,
        properties: { message: { type: "string" }, name: { type: "string" } },
        required: ["message", "name"],
        type: "object",
      },
      toolName: "open_code_channel",
      tools: { "record-model-input": recordModelInputs },
    });
    const request =
      'Run open_code_channel with name "Fix the login test" and message "Start by reproducing it."';

    await runtime.run(async () => {
      const hosted = createDualHostedRuntime({
        compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      });
      try {
        const source = await hosted.createSession({
          adapter: {
            kind: "channel:slack",
            state: {
              channelId: "C_ORIGIN",
              installationTeamId: "T01",
              teamId: "T01",
              threadTs: "1700000000.000001",
              triggeringMessageTs: "1700000000.000002",
              triggeringUserId: "U_ALICE",
            },
          },
          auth: {
            attributes: { email: "alice@example.com" },
            authenticator: "acme-sso",
            principalId: "acme:alice",
            principalType: "user",
          },
          channelMetadata: {
            kind: "channel:slack",
            metadata: {
              channelId: "C_ORIGIN",
              teamId: "T01",
              threadTs: "1700000000.000001",
              triggeringMessageTs: "1700000000.000002",
              triggeringUserId: "U_ALICE",
            },
          },
          channelName: "slack",
          continuationToken: "slack:C_ORIGIN:1700000000.000001",
          input: {
            message: request,
            state: {
              channelId: "C_ORIGIN",
              installationTeamId: "T01",
              teamId: "T01",
              threadTs: "1700000000.000001",
              triggeringMessageTs: "1700000000.000002",
              triggeringUserId: "U_ALICE",
            },
          },
        });
        const sourceTurns = captureSessionEvents(source.events);
        try {
          const opened = forkResult(await sourceTurns.nextTurn());
          expect(opened).toMatchObject({ channelId: "C_CODE", status: "opened" });
          const codeSession = opened.sessionId;
          await waitForCompletedTurns(hosted, codeSession, 1);
          expect(lastModelInput(modelInputs, codeSession)).toContain("Run open_code_channel");
          expect(lastModelInput(modelInputs, codeSession)).toContain("Start by reproducing it.");

          const create = slackCalls.find(({ method }) => method === "agents.conversations.create");
          expect(create?.body).toMatchObject({
            name: "Fix the login test",
            origin_channel_id: "C_ORIGIN",
            origin_message_ts: "1700000000.000002",
          });
          expect(create?.body.session_id).toMatch(/^[0-9a-f]{32}$/u);
          const codeReplies = slackCalls.filter(
            ({ body, method }) => method === "chat.postMessage" && body.channel === "C_CODE",
          );
          expect(codeReplies.length).toBeGreaterThan(0);
          expect(codeReplies.every(({ body }) => body.thread_ts === undefined)).toBe(true);

          await deliverSlackChannelMessage(hosted, slack, signingSecret, {
            channel: "C_CODE",
            text: "Alice prefers Friday.",
          });
          await waitForCompletedTurns(hosted, codeSession, 2);
          expect(lastModelInput(modelInputs, codeSession)).toContain("Alice prefers Friday.");
          expect(lastModelInput(modelInputs, source.sessionId)).not.toContain(
            "Alice prefers Friday.",
          );
          const postsBefore = slackCalls.length;
          await deliverSlackChannelMessage(hosted, slack, signingSecret, {
            channel: "C_CODE",
            text: "Alice adds detail in a thread.",
            threadTs: "1700000100.000099",
          });
          await waitForCompletedTurns(hosted, codeSession, 3);
          expect(lastModelInput(modelInputs, codeSession)).toContain(
            "Alice adds detail in a thread.",
          );
          expect(
            slackCalls
              .slice(postsBefore)
              .filter(
                ({ body, method }) => method === "chat.postMessage" && body.channel === "C_CODE",
              )
              .map(({ body }) => body.thread_ts),
          ).toEqual(["1700000100.000099"]);

          await sendToSession(hosted, source.sessionId, request);
          expect(forkedSessionId(await sourceTurns.nextTurn())).toBe(codeSession);

          createError = "feature_disabled";
          await sendToSession(hosted, source.sessionId, request);
          const settled = filterEventsByType(await sourceTurns.nextTurn(), "call.settled");
          expect(settled.map(({ data }) => data.error?.message ?? data.output)).toContain(
            "Slack agents.conversations.create failed: feature_disabled",
          );
        } finally {
          sourceTurns.dispose();
          await hosted.dispatchSession({
            command: { deliveryId: "cleanup", kind: "reset" },
            sessionId: source.sessionId,
          });
        }
      } finally {
        await hosted.close();
      }
    });
  }, 90_000);

  it("gives two sessions whose fork calls share a call id separate forks in one Slack channel", async () => {
    let nextTs = 1;
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname !== "slack.com") return realFetch(input, init);
      const ts = `1700000000.${String(nextTs++).padStart(6, "0")}`;
      return Response.json({ ok: true, channel: "C_TEAM", message: { ts }, messages: [], ts });
    });
    vi.stubEnv("SLACK_BOT_TOKEN", "xoxb-test");
    const slack = slackChannel({ credentials: { botToken: "xoxb-test", signingSecret: "s" } });
    const runtime = await createToolRuntime({
      agentName: "tool-slack-fork-thread",
      execute: forkToSlackThread(slack),
      channels: {
        slack: slack,
      },
      toolName: "fork_thread",
    });

    await runtime.run(async () => {
      const hosted = createDualHostedRuntime({
        compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      });
      try {
        const sources = await Promise.all(
          ["U_ALICE", "U_BOB"].map((userId) =>
            hosted.createSession({
              ...slackSourceRunInput(`slack-thread-${userId}`, userId),
              input: { message: "Run fork_thread" },
            }),
          ),
        );
        try {
          const forks = await Promise.all(
            sources.map(async (source) => {
              const turns = captureSessionEvents(source.events);
              try {
                return forkedSessionId(await turns.nextTurn());
              } finally {
                turns.dispose();
              }
            }),
          );
          expect(forks[0]).not.toBe(forks[1]);
          await Promise.all(
            forks.map((fork) =>
              hosted.dispatchSession({
                command: { deliveryId: "cleanup-fork", kind: "reset" },
                sessionId: fork,
              }),
            ),
          );
        } finally {
          await Promise.all(
            sources.map((source) =>
              hosted.dispatchSession({
                command: { deliveryId: "cleanup-source", kind: "reset" },
                sessionId: source.sessionId,
              }),
            ),
          );
        }
      } finally {
        await hosted.close();
      }
    });
  }, 90_000);

  it.each(["ordinary", "workflow"] as const)(
    "refuses ctx.to() in a %s tool that a root copy calls",
    async (kind) => {
      const dm = defineChannel({ routes: [POST("/dm", async () => new Response("ok"))] });
      const channels = { dm };
      const runtime =
        kind === "ordinary"
          ? await createToolRuntime({
              agentName: "delegated-ordinary-to",
              channels,
              execute: async (_input, ctx) => {
                try {
                  ctx.to(dm, { userId: "alice" });
                  return { refused: null };
                } catch (error) {
                  return { refused: (error as Error).message };
                }
              },
              toolName: "send_note",
            })
          : await createWorkflowToolRuntime({
              agentName: "delegated-workflow-to",
              channels,
              execute: sendFromStepWorkflow,
              toolName: "send_note",
            });

      await runtime.run(async () => {
        const hosted = createDualHostedRuntime({
          compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
        });
        try {
          const handle = await hosted.createSession({
            adapter: { kind: "http" },
            auth: null,
            continuationToken: `http:delegated-${kind}-to`,
            input: { message: "Delegate to a subagent: Run send_note" },
          });
          const stream = captureSessionEvents(handle.events);
          try {
            expect(String(summarizeTurnEvents(await stream.nextTurn()).message)).toContain(
              "ctx.to() isn't available in a delegated session",
            );
          } finally {
            stream.dispose();
            await hosted.dispatchSession({
              command: { deliveryId: "cleanup", kind: "reset" },
              sessionId: handle.sessionId,
            });
          }
        } finally {
          await hosted.close();
        }
      });
    },
    60_000,
  );
});

function slackSourceRunInput(name: string, userId: string) {
  return {
    adapter: { kind: "http" },
    auth: {
      attributes: { user_id: userId },
      authenticator: "slack-webhook",
      issuer: "slack:T01",
      principalId: `slack:T01:${userId}`,
      principalType: "user" as const,
    },
    channelMetadata: {
      kind: "channel:slack",
      metadata: {
        channelId: "C_TEAM",
        teamId: "T01",
        threadTs: `1699999999.${userId}`,
        triggeringUserId: userId,
      },
    },
    continuationToken: `http:${name}`,
  };
}

async function createToolRuntime<TInput = Record<string, never>>(input: {
  readonly agentName: string;
  readonly channels?: Readonly<Record<string, unknown>>;
  readonly execute: (input: TInput, ctx: ToolContext) => Promise<unknown>;
  readonly inputSchema?: JsonObject;
  readonly toolName: string;
  readonly tools?: Readonly<Record<string, unknown>>;
}) {
  return await createTestRuntime({
    agent: { name: input.agentName },
    ...(input.channels !== undefined && { channels: input.channels }),
    tools: {
      ...input.tools,
      [input.toolName]: defineTool({
        description: `Forks the conversation (${input.toolName}).`,
        inputSchema: input.inputSchema ?? {
          additionalProperties: false,
          properties: {},
          type: "object",
        },
        execute: input.execute as (input: unknown, ctx: ToolContext) => Promise<unknown>,
      }),
    },
  });
}

function modelInputRecorder() {
  const modelInputs: { readonly sessionId: string; readonly text: string }[] = [];
  const recordModelInputs = defineDynamic(async (ctx) => {
    modelInputs.push({ sessionId: ctx.session.id, text: JSON.stringify(await ctx.messages()) });
    return null;
  });
  return { modelInputs, recordModelInputs };
}

function userMessagesContaining(modelInput: string, text: string): number {
  const messages = JSON.parse(modelInput) as { readonly content: unknown; readonly role: string }[];
  return messages.filter(
    (message) => message.role === "user" && JSON.stringify(message.content).includes(text),
  ).length;
}

function lastModelInput(
  modelInputs: readonly { readonly sessionId: string; readonly text: string }[],
  sessionId: string,
): string {
  return modelInputs.filter((input) => input.sessionId === sessionId).at(-1)?.text ?? "";
}

async function sendToSession(
  runtime: ReturnType<typeof createDualHostedRuntime>,
  sessionId: string,
  message: string,
): Promise<void> {
  await runtime.dispatchSession({
    command: {
      delivery: {
        channelKind: "http",
        channelName: "test",
        deliveryId: `delivery-${message}-${Date.now()}`,
      },
      kind: "send",
      payload: { message },
    },
    sessionId,
  });
}

function forkedSessionId(turn: readonly SessionStreamEvent[]): string {
  return forkResult(turn).sessionId;
}

function forkResult(turn: readonly SessionStreamEvent[]): {
  readonly channelId?: string;
  readonly sessionId: string;
  readonly status?: string;
} {
  const reply = String(summarizeTurnEvents(turn).message);
  return JSON.parse(reply.slice(reply.indexOf("{"))) as { sessionId: string };
}

async function waitForCompletedTurns(
  runtime: ReturnType<typeof createDualHostedRuntime>,
  sessionId: string,
  count: number,
): Promise<void> {
  let completed = 0;
  const reader = (await runtime.getEventStream(sessionId, { follow: true })).getReader();
  try {
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      if (next.value.type === "turn.settled" && ++completed === count) return;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function deliverSlackDirectMessage(
  runtime: ReturnType<typeof createDualHostedRuntime>,
  slack: ReturnType<typeof slackChannel>,
  signingSecret: string,
  message: { readonly text: string; readonly threadTs: string },
): Promise<void> {
  const ts = "1700000999.000100";
  const body = JSON.stringify({
    event: {
      channel: "D_ALICE",
      channel_type: "im",
      event_ts: ts,
      text: message.text,
      thread_ts: message.threadTs,
      ts,
      type: "message",
      user: "U_ALICE",
    },
    event_id: "Ev_fork_reply",
    team_id: "T01",
    type: "event_callback",
  });
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = `v0=${createHmac("sha256", signingSecret)
    .update(`v0:${timestamp}:${body}`)
    .digest("hex")}`;
  await postToChannelRoute(
    runtime,
    slack,
    "slack",
    new Request("https://agent.example.com/eve/v1/slack", {
      body,
      headers: {
        "content-type": "application/json",
        "x-slack-request-timestamp": String(timestamp),
        "x-slack-signature": signature,
      },
      method: "POST",
    }),
  );
}

async function postToChannelRoute(
  runtime: ReturnType<typeof createDualHostedRuntime>,
  channel: unknown,
  channelName: string,
  request: Request,
): Promise<void> {
  if (!isCompiledChannel(channel)) throw new Error(`Expected a compiled ${channelName} channel.`);
  const route = channel.routes.find((candidate) => candidate.method === "POST");
  if (route === undefined || !isHttpRouteDefinition(route)) {
    throw new Error(`Expected the ${channelName} webhook route.`);
  }
  const agent = await resolveSessionAgentFromSource({
    compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
  });
  const resolved = (agent.channels?.() ?? []).find((candidate) => candidate.name === channelName);
  if (resolved?.adapter === undefined)
    throw new Error(`Expected the resolved ${channelName} channel.`);
  const operations = createChannelOperations<unknown>({
    adapter: resolved.adapter,
    channelName,
    runtime,
  });
  const pending: Promise<unknown>[] = [];
  await route.handler(request, {
    ...mockAgentRouteArgs(),
    ...operations,
    attachSession: vi.fn() as never,
    params: {},
    requestIp: null,
    to: vi.fn() as never,
    waitUntil: (task) => void pending.push(task),
  });
  await Promise.all(pending);
}

function toHistory(messages: ToolContext["messages"]): SessionHistoryMessage[] {
  return messages.flatMap((message) => {
    if (message.role !== "user" && message.role !== "assistant") return [];
    const text =
      typeof message.content === "string"
        ? message.content
        : message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
    return text === "" ? [] : [{ role: message.role, text }];
  });
}

function forkToSlackDm(slack: SlackChannel) {
  return async (_input: Record<string, never>, ctx: ToolContext) => {
    const auth = ctx.session.auth.current;
    const userId = auth?.attributes.user_id;
    if (!isChannel(ctx.channel, slack) || typeof userId !== "string")
      return { forked: false, reason: "No Slack user to message." };

    const channelId = await openDirectMessage(userId);
    const history = toHistory(ctx.messages);
    const delivery = await ctx.to(slack, { channelId }).send("Continue this conversation here.", {
      auth,
      history,
      idempotencyKey: `${ctx.session.id}:${ctx.callId}`,
    });
    return { forked: true, sessionId: delivery.sessionId };
  };
}

function forkToSlackThread(slack: SlackChannel) {
  return async (_input: Record<string, never>, ctx: ToolContext) => {
    if (!isChannel(ctx.channel, slack) || ctx.channel.metadata.channelId === null)
      return { forked: false, reason: "This conversation is not in Slack." };
    const { channelId } = ctx.channel.metadata;
    const auth = ctx.session.auth.current;

    const history = toHistory(ctx.messages);
    const delivery = await ctx.to(slack, { channelId }).send("Continue this conversation here.", {
      auth,
      history,
      idempotencyKey: `${ctx.session.id}:${ctx.callId}`,
    });
    return { forked: true, sessionId: delivery.sessionId };
  };
}

async function openDirectMessage(userId: string) {
  const response = await callSlackApi({
    botToken: process.env.SLACK_BOT_TOKEN,
    operation: "conversations.open",
    body: { users: userId },
  });
  if (!response.ok) throw new Error(`conversations.open failed: ${String(response.error)}`);
  return (response.channel as { id: string }).id;
}

async function deliverSlackChannelMessage(
  runtime: ReturnType<typeof createDualHostedRuntime>,
  slack: ReturnType<typeof slackChannel>,
  signingSecret: string,
  message: { readonly channel: string; readonly text: string; readonly threadTs?: string },
): Promise<void> {
  const ts = message.threadTs === undefined ? "1700000999.000200" : "1700000999.000300";
  const body = JSON.stringify({
    authorizations: [{ is_bot: true, team_id: "T01", user_id: "U_EVE" }],
    event: {
      channel: message.channel,
      channel_type: "channel",
      event_ts: ts,
      text: message.text,
      ...(message.threadTs !== undefined && { thread_ts: message.threadTs }),
      ts,
      type: "message",
      user: "U_ALICE",
    },
    event_id: `Ev_code_channel_message_${ts}`,
    team_id: "T01",
    type: "event_callback",
  });
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = `v0=${createHmac("sha256", signingSecret)
    .update(`v0:${timestamp}:${body}`)
    .digest("hex")}`;
  await postToChannelRoute(
    runtime,
    slack,
    "slack",
    new Request("https://agent.example.com/eve/v1/slack", {
      body,
      headers: {
        "content-type": "application/json",
        "x-slack-request-timestamp": String(timestamp),
        "x-slack-signature": signature,
      },
      method: "POST",
    }),
  );
}
