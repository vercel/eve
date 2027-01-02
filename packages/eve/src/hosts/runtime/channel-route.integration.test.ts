import { sessionTables } from "#protocol/session-projection/session-view.js";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { slackChannel } from "#channels/slack/slackChannel.js";
import { contextStorage } from "#context/container.js";
import { SessionKey } from "#context/keys.js";
import { createMemoryStorage } from "#hosts/fenced/storage.js";
import type { RuntimeAgentDefinition } from "#hosts/runtime/blueprint.js";
import { createChannelHandler, createEmbeddedRuntime } from "#hosts/runtime/channel-route.js";
import { memory, storage } from "#hosts/runtime/fenced-strategy.js";
import { createAgent } from "#hosts/runtime/server-runtime.js";
import { vercel } from "#hosts/runtime/world-strategy.js";
import { defineChannel, GET, POST } from "#public/channels/index.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { steered } from "#tools/approval/policies.js";
import { defineTool } from "#tools/definition.js";

const dirs: string[] = [];
const mktemp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true });
});

interface ChatWebhookState {
  readonly channelId: string;
  readonly threadId: string;
  postedCount: number;
}

function createChatChannelFixture(secret: string) {
  const deltas: string[] = [];
  const previewsAtCompletion: string[] = [];
  const replies: {
    readonly channelId: string;
    readonly text: string;
    readonly threadId: string;
  }[] = [];
  const cards: {
    readonly interactionId: string;
    readonly prompt: string;
    readonly threadId: string;
  }[] = [];
  const committedLines: number[] = [];

  const channel = defineChannel<ChatWebhookState, { readonly state: ChatWebhookState }>({
    context: (state) => ({ state }),
    cors: {
      origin: "https://console.example.test",
    },
    events: {
      committed(line) {
        committedLines.push(line.position);
      },
      "content.completed"(event, ctx) {
        if (event.data.kind !== "text" || typeof event.data.value !== "string") return;
        previewsAtCompletion.push(deltas.join(""));
        ctx.channel.state.postedCount += 1;
        replies.push({
          channelId: ctx.channel.state.channelId,
          text: event.data.value,
          threadId: ctx.channel.state.threadId,
        });
      },
      async "content.delta"(event) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (event.data.kind === "text") deltas.push(event.data.delta);
      },
      "interaction.opened"(event, ctx) {
        cards.push({
          interactionId: event.data.interactionId,
          prompt: event.data.request.prompt,
          threadId: ctx.channel.state.threadId,
        });
      },
    },
    routes: [
      GET("/webhook", async (req) => {
        const challenge = new URL(req.url).searchParams.get("challenge");
        if (!challenge) return Response.json({ error: "Missing challenge" }, { status: 400 });
        return new Response(challenge, { status: 200 });
      }),
      POST("/webhook", async (req, { from }) => {
        if (req.headers.get("x-webhook-secret") !== secret) {
          return Response.json({ error: "Invalid signature" }, { status: 401 });
        }
        const body = (await req.json()) as
          | {
              readonly channelId: string;
              readonly text: string;
              readonly threadId: string;
              readonly type: "message";
              readonly userId: string;
            }
          | {
              readonly interactionId: string;
              readonly optionId: string;
              readonly threadId: string;
              readonly type: "action";
              readonly userId: string;
            };

        const auth = {
          attributes: {},
          authenticator: "webhook",
          principalId: body.userId,
          principalType: "user" as const,
          subject: body.userId,
        };

        if (body.type === "action") {
          await from(body.threadId).respond(
            [{ interactionId: body.interactionId, optionId: body.optionId }],
            { auth },
          );
          return Response.json({ ok: true, routed: "action" }, { status: 200 });
        }

        await from(body.threadId).send(body.text, {
          auth,
          state: {
            channelId: body.channelId,
            postedCount: 0,
            threadId: body.threadId,
          },
        });
        return Response.json({ ok: true, routed: "message" }, { status: 200 });
      }),
    ],
    state: { channelId: "", postedCount: 0, threadId: "" } as ChatWebhookState,
  });

  return { cards, channel, committedLines, previewsAtCompletion, replies };
}

describe("createChannelRoute for Web Fetch & Next.js", () => {
  it("verifies webhooks, handles CORS, streams replies, routes interaction answers, and hands off waitUntil on memory()", async () => {
    let step = 0;
    const scripted = createScriptedModel(
      () => {
        step += 1;
        if (step === 1) {
          return {
            toolCall: {
              id: "dep-1",
              input: { env: "prod" },
              name: "deploy",
            },
          };
        }
        return "Deployed to prod cleanly.";
      },
      { chunkDelayInMs: null },
    );

    const fixture = createChatChannelFixture("shh-secret");
    const rt = createAgent(
      {
        instructions: "Confirm deploys.",
        model: scripted.model,
        modelContextWindowTokens: 128_000,
        tools: {
          deploy: defineTool({
            approval: () => "user-approval",
            description: "Deploy release.",
            execute: async ({ env }) => ({ deployed: env }),
            inputSchema: z.object({ env: z.string() }),
          }),
        },
      },
      { channels: { chat: fixture.channel }, storage: memory() },
    );

    const route = createChannelHandler(rt, "chat");

    const preflight = await route(
      new Request("https://app.test/api/chat", {
        headers: { origin: "https://console.example.test" },
        method: "OPTIONS",
      }),
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe(
      "https://console.example.test",
    );

    const verifyRes = await route(
      new Request("https://app.test/api/chat?challenge=ok-123", { method: "GET" }),
    );
    expect(verifyRes.status).toBe(200);
    expect(await verifyRes.text()).toBe("ok-123");

    const badSigRes = await route(
      new Request("https://app.test/api/chat", {
        body: JSON.stringify({
          channelId: "C1",
          text: "Deploy prod",
          threadId: "T-42",
          type: "message",
          userId: "U1",
        }),
        headers: { "content-type": "application/json", "x-webhook-secret": "wrong" },
        method: "POST",
      }),
    );
    expect(badSigRes.status).toBe(401);

    const turn1Tasks: Promise<unknown>[] = [];
    const msgRes = await route(
      new Request("https://app.test/api/chat", {
        body: JSON.stringify({
          channelId: "C1",
          text: "Deploy prod",
          threadId: "T-42",
          type: "message",
          userId: "U1",
        }),
        headers: { "content-type": "application/json", "x-webhook-secret": "shh-secret" },
        method: "POST",
      }),
      { waitUntil: (task) => turn1Tasks.push(task) },
    );
    expect(msgRes.status).toBe(200);
    expect(turn1Tasks.length).toBeGreaterThan(0);
    await Promise.all(turn1Tasks);

    expect(fixture.cards).toHaveLength(1);
    expect(fixture.cards[0]!.threadId).toBe("T-42");

    const turn2Tasks: Promise<unknown>[] = [];
    const actionRes = await route(
      new Request("https://app.test/api/chat", {
        body: JSON.stringify({
          interactionId: fixture.cards[0]!.interactionId,
          optionId: "approve",
          threadId: "T-42",
          type: "action",
          userId: "U1",
        }),
        headers: { "content-type": "application/json", "x-webhook-secret": "shh-secret" },
        method: "POST",
      }),
      { waitUntil: (task) => turn2Tasks.push(task) },
    );
    expect(actionRes.status).toBe(200);
    expect(turn2Tasks.length).toBeGreaterThan(0);
    await Promise.all(turn2Tasks);

    expect(fixture.previewsAtCompletion).toEqual(["Deployed to prod cleanly."]);
    expect(fixture.replies).toEqual([
      { channelId: "C1", text: "Deployed to prod cleanly.", threadId: "T-42" },
    ]);
    expect(fixture.committedLines.length).toBeGreaterThan(0);

    await rt.close();
  });

  it("mounts single-route channels on Next.js createChannelRoute and runs on vercel({ dataDir })", async () => {
    const dataDir = mktemp("eve-p3-world-ch-");
    const delivered: string[] = [];

    const singleRouteChannel = defineChannel<
      { readonly room: string },
      { readonly state: { readonly room: string } }
    >({
      context: (state) => ({ state }),
      events: {
        "content.completed"(event, ctx) {
          if (event.data.kind === "text" && typeof event.data.value === "string") {
            delivered.push(`${ctx.channel.state.room}:${event.data.value}`);
          }
        },
      },
      routes: [
        POST("/slack/events", async (req, { from }) => {
          const payload = (await req.json()) as { readonly room: string; readonly text: string };
          await from(payload.room).send(payload.text, {
            auth: null,
            state: { room: payload.room },
          });
          return Response.json({ accepted: true }, { status: 200 });
        }),
      ],
      state: { room: "" } as { readonly room: string },
    });

    const tasks: Promise<unknown>[] = [];
    const rt = createAgent(
      {
        instructions: "Reply warmly.",
        model: createScriptedModel(["Hello from World channel!"]).model,
        modelContextWindowTokens: 128_000,
      },
      { channels: { slack: singleRouteChannel }, storage: vercel({ dataDir }) },
    );

    const POSTHandler = createChannelHandler(rt, "slack", {
      waitUntil: (p) => tasks.push(p),
    });

    const res = await POSTHandler(
      new Request("https://next-app.test/api/slack", {
        body: JSON.stringify({ room: "C-general", text: "Hi eve!" }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    );
    expect(res.status).toBe(200);
    expect(tasks.length).toBeGreaterThan(0);
    await Promise.all(tasks);

    expect(delivered).toEqual(["C-general:Hello from World channel!"]);
    await rt.close();
  });

  it("preserves ignored deliveries when a custom channel deliver hook returns {} for messages and approval answers", async () => {
    let modelCalls = 0;
    let toolRuns = 0;
    let allowDeliver = false;

    const filteredChannel = defineChannel({
      deliver: () => (allowDeliver ? undefined : {}),
      routes: [
        POST("/hook", async (req, { from }) => {
          const body = (await req.json()) as {
            readonly answerId?: string;
            readonly text?: string;
            readonly thread: string;
          };
          if (body.answerId !== undefined) {
            const d = await from(body.thread).respond(
              [{ interactionId: body.answerId, optionId: "approve" }],
              { auth: null },
            );
            const result = await d.result();
            return Response.json({ outcome: result.outcome });
          }
          const d = await from(body.thread).send(body.text ?? "", { auth: null });
          const result = await d.result();
          return Response.json({ outcome: result.outcome });
        }),
      ],
    });

    const rt = createAgent(
      {
        instructions: "Confirm before running.",
        model: createScriptedModel(() => {
          modelCalls += 1;
          if (modelCalls === 1) {
            return { toolCall: { id: "c-1", input: {}, name: "guarded" } };
          }
          return "Approved and completed.";
        }).model,
        modelContextWindowTokens: 128_000,
        tools: {
          guarded: defineTool({
            approval: () => "user-approval",
            description: "Guarded action.",
            execute: async () => {
              toolRuns += 1;
              return { ok: true };
            },
            inputSchema: z.object({}),
          }),
        },
      },
      { channels: { filtered: filteredChannel }, storage: memory() },
    );

    const handler = createChannelHandler(rt, "filtered");

    const rejectedMsg = await handler(
      new Request("https://app.test/hook", {
        body: JSON.stringify({ text: "unauthorized prompt", thread: "t-1" }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    );
    expect(rejectedMsg.status).toBe(200);
    expect(await rejectedMsg.json()).toEqual({ outcome: "ignored" });
    expect(modelCalls).toBe(0);

    allowDeliver = true;
    const allowedMsg = await handler(
      new Request("https://app.test/hook", {
        body: JSON.stringify({ text: "run guarded", thread: "t-2" }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    );
    expect(allowedMsg.status).toBe(200);
    expect(modelCalls).toBe(1);
    expect(toolRuns).toBe(0);

    allowDeliver = false;
    const rejectedAnswer = await handler(
      new Request("https://app.test/hook", {
        body: JSON.stringify({ answerId: "int-1", thread: "t-2" }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    );
    expect(rejectedAnswer.status).toBe(200);
    expect(await rejectedAnswer.json()).toEqual({ outcome: "ignored" });
    expect(toolRuns).toBe(0);
    expect(modelCalls).toBe(1);

    await rt.close();
  });

  it("forwards StepInput.context from channel deliver hooks including context-only deliveries without fabricating an empty message", async () => {
    const prompts: string[] = [];
    const replies: string[] = [];
    const contextChannel = defineChannel<
      { readonly threadId: string },
      { readonly state: { readonly threadId: string } }
    >({
      context: (state) => ({ state }),
      deliver: (payload) => {
        if (payload.message === "ONLY_CTX") {
          return { context: ["Ticket #99 is P1 priority."] };
        }
        return {
          context: ["VIP account tier."],
          message: payload.message,
        };
      },
      routes: [
        POST("/hook", async (request, { from }) => {
          const body = (await request.json()) as {
            readonly text: string;
            readonly thread: string;
          };
          const delivery = await from(body.thread).send(body.text, {
            auth: null,
            state: { threadId: body.thread },
          });
          const settled = await delivery.result();
          if (settled.reply) replies.push(`${body.thread}:${settled.reply}`);
          return Response.json({ ok: true });
        }),
      ],
    });

    const rt = createAgent(
      {
        instructions: "Acknowledge context.",
        model: createScriptedModel((options) => {
          prompts.push(JSON.stringify(options.prompt));
          return `Saw prompt #${prompts.length}`;
        }).model,
        modelContextWindowTokens: 128_000,
      },
      { channels: { context: contextChannel }, storage: memory() },
    );

    const handler = createChannelHandler(rt, "context");
    const res1 = await handler(
      new Request("https://app.test/hook", {
        body: JSON.stringify({ text: "ONLY_CTX", thread: "ctx-1" }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    );
    expect(res1.status).toBe(200);
    expect(prompts[0]).toContain("Ticket #99 is P1 priority.");
    expect(prompts[0]).not.toContain('"text":""');

    const res2 = await handler(
      new Request("https://app.test/hook", {
        body: JSON.stringify({ text: "Need help", thread: "ctx-2" }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    );
    expect(res2.status).toBe(200);
    expect(prompts[1]).toContain("VIP account tier.");
    expect(prompts[1]).toContain("Need help");
    expect(replies).toEqual(["ctx-1:Saw prompt #1", "ctx-2:Saw prompt #2"]);
    await rt.close();
  });

  it.each(["memory", "vercel"] as const)(
    "persists supplied history on from(thread).create({ history }) so follow-up turns see imported thread context on %s()",
    async (backendKind) => {
      const prompts: string[] = [];
      const dataDir = backendKind === "vercel" ? mktemp("eve-ch-hist-") : undefined;

      const historyChannel = defineChannel<
        { readonly threadId: string },
        { readonly state: { readonly threadId: string } }
      >({
        context: (state) => ({ state }),
        routes: [
          POST("/hook", async (request, { from }) => {
            const body = (await request.json()) as {
              readonly action: "create" | "send";
              readonly text?: string;
              readonly thread: string;
            };
            if (body.action === "create") {
              const created = await from(body.thread).create({
                auth: null,
                history: [
                  { role: "user", text: "My favorite color is teal." },
                  { role: "assistant", text: "Noted!" },
                ],
                state: { threadId: body.thread },
              });
              return Response.json({ created: created.created });
            }
            const delivery = await from(body.thread).send(body.text ?? "", { auth: null });
            const settled = await delivery.result();
            return Response.json({ reply: settled.reply });
          }),
        ],
      });

      const rt = createAgent(
        {
          instructions: "Remember imported history.",
          model: createScriptedModel((options) => {
            prompts.push(JSON.stringify(options.prompt));
            return "Your favorite color is teal.";
          }).model,
          modelContextWindowTokens: 128_000,
        },
        {
          channels: { history: historyChannel },
          storage: backendKind === "memory" ? memory() : vercel({ dataDir: dataDir! }),
        },
      );

      const handler = createChannelHandler(rt, "history");
      const createdRes = await handler(
        new Request("https://app.test/hook", {
          body: JSON.stringify({ action: "create", thread: "hist-1" }),
          headers: { "content-type": "application/json" },
          method: "POST",
        }),
      );
      expect(createdRes.status).toBe(200);
      expect(await createdRes.json()).toEqual({ created: true });
      expect(prompts).toHaveLength(0);

      const followRes = await handler(
        new Request("https://app.test/hook", {
          body: JSON.stringify({
            action: "send",
            text: "What is my favorite color?",
            thread: "hist-1",
          }),
          headers: { "content-type": "application/json" },
          method: "POST",
        }),
      );
      expect(followRes.status).toBe(200);
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain("My favorite color is teal.");
      expect(prompts[0]).toContain("Noted!");
      expect(prompts[0]).toContain("What is my favorite color?");
      await rt.close();
    },
  );

  it("rejects mounting a channel name that is not registered on the runtime and isolates sessions across distinct registered names", async () => {
    const makeTestChannel = () =>
      defineChannel({
        routes: [
          POST("/hook", async (req, { from }) => {
            const body = (await req.json()) as { readonly thread: string; readonly text: string };
            const sent = await from(body.thread).send(body.text, { auth: null });
            return Response.json({ sessionId: sent.sessionId });
          }),
        ],
      });
    const chA = makeTestChannel();
    const chB = makeTestChannel();
    const rt = createAgent(
      {
        instructions: "Echo.",
        model: createScriptedModel(["Reply A", "Reply B"]).model,
        modelContextWindowTokens: 128_000,
      },
      { channels: { sales: chB, support: chA }, storage: memory() },
    );

    expect(() => createChannelHandler(rt, "unregistered")).toThrow(/unregistered/);

    const routeA = createChannelHandler(rt, "support");
    const routeB = createChannelHandler(rt, "sales");

    const resA = await routeA(
      new Request("https://app.test/hook", {
        body: JSON.stringify({ text: "Hi A", thread: "shared-thread" }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    );
    const resB = await routeB(
      new Request("https://app.test/hook", {
        body: JSON.stringify({ text: "Hi B", thread: "shared-thread" }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    );
    const bodyA = (await resA.json()) as { readonly sessionId: string };
    const bodyB = (await resB.json()) as { readonly sessionId: string };
    expect(bodyA.sessionId).not.toBe(bodyB.sessionId);
    await rt.close();
  });

  it("propagates principalPolicy (match queues, retain context-only marks steeredBy)", async () => {
    const alice = {
      attributes: {},
      authenticator: "channel",
      principalId: "user_alice",
      principalType: "user" as const,
      subject: "user_alice",
    };
    const bob = {
      attributes: {},
      authenticator: "channel",
      principalId: "user_bob",
      principalType: "user" as const,
      subject: "user_bob",
    };

    const enteredMatch = Promise.withResolvers<void>();
    const gateMatch = Promise.withResolvers<void>();
    const matchPrincipals: (string | null)[] = [];
    const bobMatchAccepted = Promise.withResolvers<void>();
    const matchChannel = defineChannel({
      routes: [
        POST("/msg", async (req, { from }) => {
          const body = (await req.json()) as {
            readonly text: string;
            readonly who: "alice" | "bob";
          };
          const auth = body.who === "alice" ? alice : bob;
          const delivery = await from("t-match").send(body.text, { auth });
          if (body.who === "bob") bobMatchAccepted.resolve();
          const res = await delivery.result();
          return Response.json({ reply: res.reply });
        }),
      ],
    });
    const matchRt = createAgent(
      {
        instructions: "Run tools.",
        model: createScriptedModel([
          { toolCall: { id: "m-1", input: {}, name: "slow_step" } },
          "Alice done.",
          { toolCall: { id: "m-2", input: {}, name: "record_auth" } },
          "Bob done.",
        ]).model,
        modelContextWindowTokens: 128_000,
        tools: {
          record_auth: defineTool({
            description: "Record caller.",
            execute: async (_in, ctx) => {
              matchPrincipals.push(ctx.session.auth.current?.principalId ?? null);
              return { ok: true };
            },
            inputSchema: z.object({}),
          }),
          slow_step: defineTool({
            description: "Slow step.",
            execute: async (_in, ctx) => {
              matchPrincipals.push(ctx.session.auth.current?.principalId ?? null);
              enteredMatch.resolve();
              await gateMatch.promise;
              return { ok: true };
            },
            inputSchema: z.object({}),
          }),
        },
      },
      { channels: { "match-ch": matchChannel }, storage: memory() },
    );
    const matchRoute = createChannelHandler(matchRt, "match-ch");
    const reqAlice = matchRoute(
      new Request("https://app.test/msg", {
        body: JSON.stringify({ text: "Alice starts", who: "alice" }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    );
    await enteredMatch.promise;
    const reqBob = matchRoute(
      new Request("https://app.test/msg", {
        body: JSON.stringify({ text: "Bob chimes in", who: "bob" }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    );
    await bobMatchAccepted.promise;
    gateMatch.resolve();
    const [resAlice, resBob] = await Promise.all([reqAlice, reqBob]);
    expect(((await resAlice.json()) as { reply: string }).reply).toBe("Alice done.");
    expect(((await resBob.json()) as { reply: string }).reply).toBe("Bob done.");
    expect(matchPrincipals).toEqual(["user_alice", "user_bob"]);
    await matchRt.close();

    const enteredRetain = Promise.withResolvers<void>();
    const gateRetain = Promise.withResolvers<void>();
    let privilegedRuns = 0;
    const bobRetainAccepted = Promise.withResolvers<void>();
    const retainChannel = defineChannel({
      deliver: async (payload) => {
        if (payload.message === "bob-ctx") {
          return { context: ["Bob injected context"] };
        }
        return { message: payload.message };
      },
      routes: [
        POST("/msg", async (req, { from }) => {
          const body = (await req.json()) as {
            readonly text: string;
            readonly who: "alice" | "bob";
          };
          const auth = body.who === "alice" ? alice : bob;
          const delivery = await from("t-retain").send(body.text, {
            auth,
            ...(body.who === "bob" && {
              turnPolicy: { mode: "steer", principal: "retain" },
            }),
          });
          if (body.who === "bob") bobRetainAccepted.resolve();
          const res = await delivery.result();
          return Response.json({ status: res.status });
        }),
      ],
    });
    const retainRt = createAgent(
      {
        instructions: "Run tools.",
        model: createScriptedModel([
          { toolCall: { id: "r-1", input: {}, name: "slow_step" } },
          { toolCall: { id: "r-2", input: {}, name: "privileged_op" } },
          "Done.",
        ]).model,
        modelContextWindowTokens: 128_000,
        tools: {
          privileged_op: defineTool({
            approval: steered(),
            description: "Privileged op.",
            execute: async () => {
              privilegedRuns += 1;
              return { ok: true };
            },
            inputSchema: z.object({}),
          }),
          slow_step: defineTool({
            description: "Slow step.",
            execute: async () => {
              enteredRetain.resolve();
              await gateRetain.promise;
              return { ok: true };
            },
            inputSchema: z.object({}),
          }),
        },
      },
      { channels: { "retain-ch": retainChannel }, storage: memory() },
    );
    const retainRoute = createChannelHandler(retainRt, "retain-ch");
    const reqRetainAlice = retainRoute(
      new Request("https://app.test/msg", {
        body: JSON.stringify({ text: "Alice starts", who: "alice" }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    );
    await enteredRetain.promise;
    const reqRetainBob = retainRoute(
      new Request("https://app.test/msg", {
        body: JSON.stringify({ text: "bob-ctx", who: "bob" }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    );
    await bobRetainAccepted.promise;
    gateRetain.resolve();
    const [rAlice, rBob] = await Promise.all([reqRetainAlice, reqRetainBob]);
    expect(((await rAlice.json()) as { status: string }).status).toBe("awaiting-input");
    expect(((await rBob.json()) as { status: string }).status).toBe("awaiting-input");
    expect(privilegedRuns).toBe(0);
    await retainRt.close();
  });

  it("carries only preserveAuthAttributes mid-turn and drops omitted claims on new turns", async () => {
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const steerAccepted = Promise.withResolvers<void>();
    const seenAttributes: (Readonly<Record<string, string | readonly string[]>> | undefined)[] = [];

    const channel = defineChannel({
      preserveAuthAttributes: ["action_token"],
      routes: [
        POST("/msg", async (req, { from }) => {
          const body = (await req.json()) as {
            readonly attributes: Record<string, string>;
            readonly signalSteer?: boolean;
            readonly text: string;
          };
          const delivery = await from("t-preserve").send(body.text, {
            auth: {
              attributes: body.attributes,
              authenticator: "channel",
              principalId: "user_alice",
              principalType: "user",
              subject: "user_alice",
            },
          });
          if (body.signalSteer) steerAccepted.resolve();
          const res = await delivery.result();
          return Response.json({ reply: res.reply });
        }),
      ],
    });

    const rt = createAgent(
      {
        instructions: "Run tools.",
        model: createScriptedModel([
          { toolCall: { id: "p-1", input: {}, name: "slow_step" } },
          { toolCall: { id: "p-2", input: {}, name: "read_auth" } },
          "Turn 1 done.",
          { toolCall: { id: "p-3", input: {}, name: "read_auth" } },
          "Turn 2 done.",
        ]).model,
        modelContextWindowTokens: 128_000,
        tools: {
          read_auth: defineTool({
            description: "Read current auth attributes.",
            execute: async (_in, ctx) => {
              seenAttributes.push(ctx.session.auth.current?.attributes);
              return { ok: true };
            },
            inputSchema: z.object({}),
          }),
          slow_step: defineTool({
            description: "Wait for steering message.",
            execute: async () => {
              entered.resolve();
              await gate.promise;
              return { ok: true };
            },
            inputSchema: z.object({}),
          }),
        },
      },
      { channels: { "preserve-ch": channel }, storage: memory() },
    );
    const route = createChannelHandler(rt, "preserve-ch");
    const post = (body: Record<string, unknown>) =>
      route(
        new Request("https://app.test/msg", {
          body: JSON.stringify(body),
          headers: { "content-type": "application/json" },
          method: "POST",
        }),
      );

    const turn1 = post({
      attributes: { action_token: "tok-1", role: "admin", user_id: "U1" },
      text: "Mention with token",
    });
    await entered.promise;
    const steer = post({
      attributes: { user_id: "U1" },
      signalSteer: true,
      text: "Unmentioned follow-up",
    });
    await steerAccepted.promise;
    gate.resolve();
    await Promise.all([turn1, steer]);

    await post({ attributes: { user_id: "U1" }, text: "New turn without token" });

    expect(seenAttributes).toEqual([{ action_token: "tok-1", user_id: "U1" }, { user_id: "U1" }]);
    await rt.close();
  });

  it("enforces channel uploadPolicy (disabled, maxBytes, verified mediaType) on message and history files", async () => {
    const runCase = async (
      uploadPolicy:
        | "disabled"
        | { readonly allowedMediaTypes?: readonly string[]; readonly maxBytes?: number },
      fileBytes: Buffer,
      declaredMediaType: string,
      filename: string,
    ) => {
      const scripted = createScriptedModel(["Noted."]);
      const ch = defineChannel({
        routes: [
          POST("/upload", async (_req, { from }) => {
            const delivery = await from("t-upload").send(
              [
                { text: "Check attachment", type: "text" },
                {
                  data: fileBytes,
                  filename,
                  mediaType: declaredMediaType,
                  type: "file",
                },
              ],
              { auth: null },
            );
            await delivery.result();
            return Response.json({ ok: true });
          }),
        ],
        uploadPolicy,
      });
      const rt = createAgent(
        {
          instructions: "Inspect user input.",
          model: scripted.model,
          modelContextWindowTokens: 128_000,
          sandbox: JustBashSandbox.environment(),
        },
        { channels: { [`up-${filename}`]: ch }, storage: memory() },
      );
      const route = createChannelHandler(rt, `up-${filename}`);
      const res = await route(new Request("https://app.test/upload", { method: "POST" }));
      expect(res.status).toBe(200);
      const serializedPrompt = JSON.stringify(scripted.calls[0]?.prompt ?? []);
      await rt.close();
      return serializedPrompt;
    };

    const disabledPrompt = await runCase("disabled", Buffer.from("hello"), "text/plain", "a.txt");
    expect(disabledPrompt).toContain("file uploads are disabled");
    expect(disabledPrompt).not.toContain("sandbox-ref");

    const oversizePrompt = await runCase(
      { maxBytes: 8 },
      Buffer.alloc(64, 65),
      "text/plain",
      "big.txt",
    );
    expect(oversizePrompt).toContain("over this channel's 8-byte upload limit");

    const spoofedPrompt = await runCase(
      { allowedMediaTypes: ["image/png"] },
      Buffer.from("plain text masquerading as png"),
      "image/png",
      "fake.png",
    );
    expect(spoofedPrompt).toContain("doesn't accept");

    const noSandboxModel = createScriptedModel(["No sandbox noted."]);
    const noSandboxCh = defineChannel({
      routes: [
        POST("/upload", async (_req, { from }) => {
          const delivery = await from("t-nosb").send(
            [
              { text: "Check", type: "text" },
              {
                data: Buffer.from("secret-bytes"),
                filename: "secret.txt",
                mediaType: "text/plain",
                type: "file",
              },
            ],
            { auth: null },
          );
          await delivery.result();
          return Response.json({ ok: true });
        }),
      ],
      uploadPolicy: "disabled",
    });
    const noSandboxRt = createAgent(
      {
        instructions: "Inspect user input.",
        model: noSandboxModel.model,
        modelContextWindowTokens: 128_000,
      },
      { channels: { "up-nosb": noSandboxCh }, storage: memory() },
    );
    const noSandboxHandler = createChannelHandler(noSandboxRt, "up-nosb");
    expect(
      (await noSandboxHandler(new Request("https://app.test/upload", { method: "POST" }))).status,
    ).toBe(200);
    const noSandboxPrompt = JSON.stringify(noSandboxModel.calls[0]?.prompt ?? []);
    expect(noSandboxPrompt).toContain("file uploads are disabled");
    expect(noSandboxPrompt).not.toContain("secret-bytes");
    await noSandboxRt.close();
  });

  it("keeps active-turn auth and state isolated when another user queues a message, exposes OPTIONS for CORS, and preserves answerText", async () => {
    const alice = {
      attributes: {},
      authenticator: "slack",
      principalId: "U_ALICE",
      principalType: "user" as const,
      subject: "U_ALICE",
    };
    const bob = {
      attributes: {},
      authenticator: "slack",
      principalId: "U_BOB",
      principalType: "user" as const,
      subject: "U_BOB",
    };

    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const bobQueued = Promise.withResolvers<void>();
    const openedApprovals: Array<{
      readonly principal: string | null;
      readonly triggeringUserId: unknown;
    }> = [];
    let gatedToolRuns = 0;

    const ch = defineChannel<
      { triggeringUserId?: string },
      { readonly state: { triggeringUserId?: string } }
    >({
      context: (state) => ({ state }),
      cors: { origin: "https://web.example.com" },
      events: {
        "interaction.opened"(_event, ctx) {
          openedApprovals.push({
            principal: ctx.session.auth.current?.principalId ?? null,
            triggeringUserId: ctx.channel.state.triggeringUserId,
          });
        },
      },
      routes: [
        POST("/msg", async (req, { from }) => {
          const body = (await req.json()) as {
            readonly answerText?: string;
            readonly text: string;
            readonly who: "alice" | "bob";
          };
          const auth = body.who === "alice" ? alice : bob;
          const delivery = await from("t-private-card").send(body.text, {
            ...(body.answerText !== undefined && { answerText: body.answerText }),
            auth,
            state: { triggeringUserId: auth.principalId },
          });
          if (body.who === "bob") bobQueued.resolve();
          const res = await delivery.result();
          return Response.json({ reply: res.reply, status: res.status });
        }),
      ],
    });

    const rt = createAgent(
      {
        instructions: "Run slow_step then gated_op.",
        model: createScriptedModel([
          { toolCall: { id: "s-1", input: {}, name: "slow_step" } },
          { toolCall: { id: "g-1", input: {}, name: "gated_op" } },
          "Alice approved!",
          "Bob turn done!",
        ]).model,
        modelContextWindowTokens: 128_000,
        tools: {
          gated_op: defineTool({
            approval: () => "user-approval",
            description: "Requires approval.",
            execute: async () => {
              gatedToolRuns += 1;
              return { ok: true };
            },
            inputSchema: z.object({}),
          }),
          slow_step: defineTool({
            description: "Holds Alice's turn open.",
            execute: async () => {
              entered.resolve();
              await gate.promise;
              return { ok: true };
            },
            inputSchema: z.object({}),
          }),
        },
      },
      { channels: { "slack-priv": ch }, storage: memory() },
    );

    const pumpTasks: Promise<unknown>[] = [];
    const nextPost = createChannelHandler(rt, "slack-priv", {
      waitUntil: (p) => pumpTasks.push(p),
    });
    const preflight = await nextPost(
      new Request("https://app.test/msg", {
        headers: {
          "access-control-request-method": "POST",
          origin: "https://web.example.com",
        },
        method: "OPTIONS",
      }),
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("https://web.example.com");

    const reqAlice = nextPost(
      new Request("https://app.test/msg", {
        body: JSON.stringify({ text: "Alice starts", who: "alice" }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    );
    await entered.promise;
    const reqBob = nextPost(
      new Request("https://app.test/msg", {
        body: JSON.stringify({ text: "Bob queued behind Alice", who: "bob" }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    );
    await bobQueued.promise;
    gate.resolve();

    const resAlice = await reqAlice;
    expect(((await resAlice.json()) as { status: string }).status).toBe("awaiting-input");
    await vi.waitFor(() => expect(openedApprovals).toHaveLength(1), { timeout: 10_000 });
    expect(openedApprovals).toEqual([{ principal: "U_ALICE", triggeringUserId: "U_ALICE" }]);

    const resAnswer = await nextPost(
      new Request("https://app.test/msg", {
        body: JSON.stringify({
          answerText: "approve",
          text: "[Alice]: approve",
          who: "alice",
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    );
    expect(((await resAnswer.json()) as { reply: string }).reply).toBe("Alice approved!");
    expect(gatedToolRuns).toBe(1);

    const resBob = await reqBob;
    expect(((await resBob.json()) as { reply: string }).reply).toBe("Bob turn done!");
    await rt.close();
  });

  it("isolates identical client idempotency keys across sessions, deduplicates webhook retries, and resolves adapter.fetchFile", async () => {
    const replies: {
      readonly dest: string;
      readonly principal: string | null;
      readonly text: string;
    }[] = [];
    const fetchedUrls: string[] = [];
    const seenPrompts: string[] = [];

    const ch = defineChannel<{ dest: string }, { readonly state: { dest: string } }>({
      context: (state) => ({ state }),
      events: {
        "content.completed"(event, ctx) {
          if (event.data.kind !== "text" || typeof event.data.value !== "string") return;
          replies.push({
            dest: ctx.channel.state.dest,
            principal: ctx.session.auth.current?.principalId ?? null,
            text: event.data.value,
          });
        },
      },
      fetchFile: async (url) => {
        fetchedUrls.push(url);
        return {
          bytes: Buffer.from("private attachment body"),
          filename: "secret.txt",
          mediaType: "text/plain",
        };
      },
      routes: [
        POST("/hook", async (req, { from }) => {
          const body = (await req.json()) as {
            readonly dest: string;
            readonly fileUrl?: string;
            readonly idempotencyKey: string;
            readonly principalId: string;
            readonly text: string;
            readonly thread: string;
          };
          const message =
            body.fileUrl !== undefined
              ? [
                  { text: body.text, type: "text" as const },
                  {
                    data: new URL(body.fileUrl),
                    filename: "secret.txt",
                    mediaType: "text/plain",
                    type: "file" as const,
                  },
                ]
              : body.text;
          const delivery = await from(body.thread).send(message, {
            auth: {
              attributes: {},
              authenticator: "web",
              principalId: body.principalId,
              principalType: "user",
            },
            idempotencyKey: body.idempotencyKey,
            state: { dest: body.dest },
          });
          await delivery.result();
          return Response.json({ ok: true });
        }),
      ],
      uploadPolicy: { allowedMediaTypes: ["text/plain"], maxBytes: 1024 },
    });

    const rt = createAgent(
      {
        model: createScriptedModel((step) => {
          seenPrompts.push(JSON.stringify(step.prompt));
          return `reply-${seenPrompts.length}`;
        }).model,
        modelContextWindowTokens: 128_000,
      },
      { channels: { "multi-tenant-hook": ch }, storage: memory() },
    );

    const pumpTasks: Promise<unknown>[] = [];
    const handler = createChannelHandler(rt, "multi-tenant-hook");
    const send = (payload: Record<string, unknown>) =>
      handler(
        new Request("https://eve.local/hook", {
          body: JSON.stringify(payload),
          headers: { "content-type": "application/json" },
          method: "POST",
        }),
        { waitUntil: (p) => pumpTasks.push(p) },
      );

    try {
      const rVictim1 = await send({
        dest: "victim-room",
        fileUrl: "https://files.private.example/doc-1.txt",
        idempotencyKey: "shared-key-1",
        principalId: "victim",
        text: "Victim turn 1",
        thread: "thread-victim",
      });
      expect(rVictim1.status).toBe(200);
      await Promise.all(pumpTasks.splice(0));

      const rAttacker = await send({
        dest: "attacker-room",
        idempotencyKey: "shared-key-1",
        principalId: "attacker",
        text: "Attacker colliding key",
        thread: "thread-attacker",
      });
      expect(rAttacker.status).toBe(200);
      await Promise.all(pumpTasks.splice(0));

      const rVictim2 = await send({
        dest: "victim-room-2",
        idempotencyKey: "victim-key-2",
        principalId: "victim",
        text: "Victim turn 2",
        thread: "thread-victim",
      });
      expect(rVictim2.status).toBe(200);
      await Promise.all(pumpTasks.splice(0));

      const rVictimRetry = await send({
        dest: "victim-room-2",
        idempotencyKey: "victim-key-2",
        principalId: "victim",
        text: "Victim turn 2",
        thread: "thread-victim",
      });
      expect(rVictimRetry.status).toBe(200);
      await Promise.all(pumpTasks.splice(0));

      expect(fetchedUrls).toEqual(["https://files.private.example/doc-1.txt"]);
      expect(replies).toEqual([
        { dest: "victim-room", principal: "victim", text: "reply-1" },
        { dest: "attacker-room", principal: "attacker", text: "reply-2" },
        { dest: "victim-room-2", principal: "victim", text: "reply-3" },
      ]);
    } finally {
      await rt.close();
    }
  });

  it("preserves accumulated object-valued channel state and dispatches overlapping concurrent sends once", async () => {
    let releaseTurn1!: () => void;
    const turn1Gate = new Promise<void>((resolve) => {
      releaseTurn1 = resolve;
    });
    let turn1Started!: () => void;
    const sawTurn1 = new Promise<void>((resolve) => {
      turn1Started = resolve;
    });
    let secondDeliveryAdmitted!: () => void;
    const sawSecondDelivery = new Promise<void>((resolve) => {
      secondDeliveryAdmitted = resolve;
    });
    const completedTexts: string[] = [];
    const committedPositions: number[] = [];
    const seenTags: string[][] = [];

    let modelTurn = 0;
    interface ObjState {
      dest: string;
      meta: { readonly tags: string[] };
    }
    const ch = defineChannel<ObjState, { readonly state: ObjState }>({
      context: (state) => ({ state }),
      events: {
        committed(line) {
          committedPositions.push(line.position);
        },
        "content.completed"(event, ctx) {
          if (event.data.kind !== "text" || typeof event.data.value !== "string") return;
          ctx.channel.state.meta.tags.push(event.data.value);
          seenTags.push([...ctx.channel.state.meta.tags]);
          completedTexts.push(event.data.value);
        },
      },
      routes: [
        POST("/overlap", async (req, { from }) => {
          const body = (await req.json()) as {
            readonly dest?: string;
            readonly text: string;
          };
          const delivery = await from("thread-overlap").send(body.text, {
            auth: null,
            ...(body.dest !== undefined && {
              state: { dest: body.dest, meta: { tags: [] } },
            }),
            turnPolicy: "queue",
          });
          if (body.text === "Second overlapping msg") secondDeliveryAdmitted();
          await delivery.result();
          return Response.json({ ok: true });
        }),
      ],
      state: { dest: "default", meta: { tags: [] } },
    });
    const rt = createAgent(
      {
        model: createScriptedModel(async () => {
          modelTurn += 1;
          if (modelTurn === 1) {
            turn1Started();
            await turn1Gate;
            return "Reply 1";
          }
          return "Reply 2";
        }).model,
        modelContextWindowTokens: 128_000,
      },
      { channels: { "overlap-obj-state": ch }, storage: memory() },
    );

    const pumpTasks: Promise<unknown>[] = [];
    const handler = createChannelHandler(rt, "overlap-obj-state");
    const post = (body: Record<string, unknown>) =>
      handler(
        new Request("https://eve.local/overlap", {
          body: JSON.stringify(body),
          headers: { "content-type": "application/json" },
          method: "POST",
        }),
        { waitUntil: (p) => pumpTasks.push(p) },
      );

    try {
      const req1 = post({ dest: "room-a", text: "First slow msg" });
      await sawTurn1;
      const req2 = post({ text: "Second overlapping msg" });
      await sawSecondDelivery;
      releaseTurn1();
      const [r1, r2] = await Promise.all([req1, req2]);
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      await Promise.all(pumpTasks.splice(0));

      expect(completedTexts).toEqual(["Reply 1", "Reply 2"]);
      expect(new Set(committedPositions).size).toBe(committedPositions.length);
      expect(seenTags).toEqual([["Reply 1"], ["Reply 1", "Reply 2"]]);
    } finally {
      await rt.close();
    }
  });

  it("fills intervening session facts in order when a slow adapter callback overlaps a second delivery and captures deliver-hook state mutations", async () => {
    let sawFirstTurnStarted!: () => void;
    const firstTurnStarted = new Promise<void>((r) => {
      sawFirstTurnStarted = r;
    });
    let releaseFirstTurnStarted!: () => void;
    const gateFirstTurnStarted = new Promise<void>((r) => {
      releaseFirstTurnStarted = r;
    });
    let gatedOnce = false;
    let secondDeliveryAdmitted!: () => void;
    const sawSecondDelivery = new Promise<void>((resolve) => {
      secondDeliveryAdmitted = resolve;
    });
    const completedOrder: Array<{ readonly dest: string; readonly text: string }> = [];
    const committedPositions: number[] = [];

    interface HookState {
      dest: string;
      meta: { tag: string };
    }
    const ch = defineChannel<HookState, { readonly state: HookState }>({
      context: (state) => ({ state }),
      deliver(payload, ctx) {
        const text = typeof payload.message === "string" ? payload.message : "";
        ctx.state.dest = text.includes("second") ? "hook-room-2" : "hook-room-1";
        ctx.state.meta.tag = `tag:${ctx.state.dest}`;
        return { message: payload.message };
      },
      events: {
        committed(line) {
          committedPositions.push(line.position);
        },
        "content.completed"(event, ctx) {
          if (event.data.kind !== "text" || typeof event.data.value !== "string") return;
          completedOrder.push({
            dest: `${ctx.channel.state.dest}|${ctx.channel.state.meta.tag}`,
            text: event.data.value,
          });
        },
        async "turn.started"() {
          if (!gatedOnce) {
            gatedOnce = true;
            sawFirstTurnStarted();
            await gateFirstTurnStarted;
          }
        },
      },
      routes: [
        POST("/ordered", async (req, { from }) => {
          const body = (await req.json()) as { readonly text: string };
          const delivery = await from("thread-ordered").send(body.text, {
            auth: null,
            turnPolicy: "queue",
          });
          if (body.text === "second msg") secondDeliveryAdmitted();
          await delivery.result();
          return Response.json({ ok: true });
        }),
      ],
      state: { dest: "initial", meta: { tag: "initial" } },
    });
    const rt = createAgent(
      {
        model: createScriptedModel(["First reply", "Second reply"]).model,
      },
      { channels: { "ordered-gapfill": ch }, storage: memory() },
    );

    const pumpTasks: Promise<unknown>[] = [];
    const handler = createChannelHandler(rt, "ordered-gapfill");
    const post = (text: string) =>
      handler(
        new Request("https://eve.local/ordered", {
          body: JSON.stringify({ text }),
          headers: { "content-type": "application/json" },
          method: "POST",
        }),
        { waitUntil: (p) => pumpTasks.push(p) },
      );

    try {
      const req1 = post("first msg");
      await firstTurnStarted;
      const req2 = post("second msg");
      await sawSecondDelivery;
      releaseFirstTurnStarted();
      const [r1, r2] = await Promise.all([req1, req2]);
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      await Promise.all(pumpTasks.splice(0));

      expect(completedOrder).toEqual([
        { dest: "hook-room-1|tag:hook-room-1", text: "First reply" },
        { dest: "hook-room-2|tag:hook-room-2", text: "Second reply" },
      ]);
      expect(new Set(committedPositions).size).toBe(committedPositions.length);
      for (let i = 1; i < committedPositions.length; i += 1) {
        expect(committedPositions[i]!).toBeGreaterThan(committedPositions[i - 1]!);
      }
    } finally {
      await rt.close();
    }
  });

  it("forwards turnPolicy on fresh-worker createSession sends (honoring queue instead of steering)", async () => {
    const sharedStorage = createMemoryStorage();
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const seenPrompts: string[] = [];

    const makeAgent = (blockFirst: boolean) =>
      ({
        model: createScriptedModel(
          blockFirst
            ? [
                { toolCall: { id: "c-wait", input: {}, name: "wait_step" } },
                "Turn 1 done",
                "Turn 2 done",
              ]
            : ["Turn 2 done"],
        ).model,
        modelContextWindowTokens: 128_000,
        tools: {
          wait_step: defineTool({
            description: "Blocks until released.",
            execute: async () => {
              entered.resolve();
              await gate.promise;
              return "released";
            },
            inputSchema: z.object({}),
          }),
        },
      }) satisfies RuntimeAgentDefinition;

    const channel = defineChannel({
      events: {
        "turn.started"(ev) {
          seenPrompts.push(ev.data.turnId);
        },
      },
      routes: [
        POST("/msg", async (req, { from }) => {
          const body = (await req.json()) as {
            readonly text: string;
            readonly turnPolicy?: "queue" | "steer";
            readonly wait?: boolean;
          };
          const delivery = await from("policy-thread").send(body.text, {
            auth: null,
            ...(body.turnPolicy !== undefined && { turnPolicy: body.turnPolicy }),
          });
          if (body.wait === false) {
            return Response.json({ deliveryId: delivery.deliveryId });
          }
          const res = await delivery.result();
          return Response.json({ reply: res.reply, status: res.status });
        }),
      ],
    });

    const rtA = createAgent(makeAgent(true), {
      channels: { "policy-ch": channel },
      storage: storage(sharedStorage),
    });
    const rtB = createAgent(makeAgent(false), {
      channels: { "policy-ch": channel },
      storage: storage(sharedStorage),
    });
    const handlerA = createChannelHandler(rtA, "policy-ch");
    const handlerB = createChannelHandler(rtB, "policy-ch");

    try {
      const req1 = handlerA(
        new Request("https://eve.local/msg", {
          body: JSON.stringify({ text: "first", turnPolicy: "queue" }),
          headers: { "content-type": "application/json" },
          method: "POST",
        }),
      );
      await entered.promise;

      const req2 = await handlerB(
        new Request("https://eve.local/msg", {
          body: JSON.stringify({ text: "second", turnPolicy: "queue", wait: false }),
          headers: { "content-type": "application/json" },
          method: "POST",
        }),
      );
      expect(req2.status).toBe(200);
      await expect
        .poll(async () => {
          const keys = await sharedStorage.list("session:");
          if (keys.length === 0) return undefined;
          const record = JSON.parse((await sharedStorage.get(keys[0]!))!.value) as {
            readonly pendingInputs?: readonly { readonly turnPolicy?: string }[];
          };
          return record.pendingInputs?.find((p) => p.turnPolicy === "queue")?.turnPolicy;
        })
        .toBe("queue");

      gate.resolve();
      const res1 = (await (await req1).json()) as { readonly reply?: string };
      expect(res1.reply).toBe("Turn 1 done");
      await rtA.wakeDueSessions();
      const keys = await sharedStorage.list("session:");
      const sessionId = keys[0]!.slice("session:".length);
      await expect
        .poll(
          async () =>
            Object.keys(sessionTables((await rtA.session(sessionId).snapshot()).view).turns).length,
        )
        .toBe(2);
    } finally {
      await rtB.close();
      await rtA.close();
    }
  });

  it("reports created: true for only the single atomic winner when concurrent from(token).create() calls race", async () => {
    const sharedStorage = createMemoryStorage();
    const seenPrompts: string[] = [];
    const ch = defineChannel({
      routes: [
        POST("/create", async (req, { from }) => {
          const body = (await req.json()) as { readonly label: string };
          const result = await from("shared-race-thread").create({
            auth: {
              attributes: {},
              authenticator: "test",
              principalId: `user:${body.label}`,
              principalType: "user",
            },
            history: [{ role: "user", text: `Seeded by ${body.label}` }],
          });
          return Response.json({ created: result.created, sessionId: result.session.id });
        }),
        POST("/send", async (_req, { from }) => {
          const delivery = await from("shared-race-thread").send("Who won?", {
            auth: {
              attributes: {},
              authenticator: "test",
              principalId: "user:alice",
              principalType: "user",
            },
          });
          await delivery.result();
          return Response.json({ ok: true });
        }),
      ],
    });
    const makeRt = () =>
      createAgent(
        {
          model: createScriptedModel((call) => {
            seenPrompts.push(JSON.stringify(call.prompt));
            return "Ready.";
          }).model,
        },
        { channels: { "create-race": ch }, storage: storage(sharedStorage) },
      );
    const rtA = makeRt();
    const rtB = makeRt();
    const handlerA = createChannelHandler(rtA, "create-race");
    const handlerB = createChannelHandler(rtB, "create-race");

    try {
      const [resA, resB] = await Promise.all([
        handlerA(
          new Request("https://eve.local/create", {
            body: JSON.stringify({ label: "alice" }),
            headers: { "content-type": "application/json" },
            method: "POST",
          }),
        ),
        handlerB(
          new Request("https://eve.local/create", {
            body: JSON.stringify({ label: "bob" }),
            headers: { "content-type": "application/json" },
            method: "POST",
          }),
        ),
      ]);
      const bodyA = (await resA.json()) as {
        readonly created: boolean;
        readonly sessionId: string;
      };
      const bodyB = (await resB.json()) as {
        readonly created: boolean;
        readonly sessionId: string;
      };
      expect(bodyA.sessionId).toBe(bodyB.sessionId);
      expect([bodyA.created, bodyB.created].filter(Boolean)).toHaveLength(1);
      const winnerLabel = bodyA.created ? "alice" : "bob";
      const loserLabel = bodyA.created ? "bob" : "alice";

      const sendRes = await handlerA(new Request("https://eve.local/send", { method: "POST" }));
      expect(sendRes.status).toBe(200);
      expect(seenPrompts).toHaveLength(1);
      expect(seenPrompts[0]).toContain(`Seeded by ${winnerLabel}`);
      expect(seenPrompts[0]).not.toContain(`Seeded by ${loserLabel}`);
    } finally {
      await rtB.close();
      await rtA.close();
    }
  });

  it("updates channel binding auth and state when a stale answer starts a new turn", async () => {
    const requestRecipients: {
      readonly interactionId: string;
      readonly principalId: string | null;
      readonly triggeringUserId: string | undefined;
    }[] = [];
    const multiUserChannel = defineChannel<
      { readonly threadId: string; readonly triggeringUserId?: string },
      { readonly state: { readonly threadId: string; readonly triggeringUserId?: string } }
    >({
      context: (state) => ({ state }),
      deliver: (payload) => {
        if (typeof payload.message === "string" && payload.message.startsWith("APPROVE:")) {
          return {
            answers: [
              { interactionId: payload.message.slice("APPROVE:".length), optionId: "approve" },
            ],
          };
        }
        if (typeof payload.message === "string" && payload.message.startsWith("STALE:")) {
          return {
            answers: [
              {
                interactionId: payload.message.slice("STALE:".length),
                text: "late follow-up from Bob",
              },
            ],
          };
        }
        return { message: payload.message };
      },
      events: {
        "interaction.opened"(event, ctx) {
          requestRecipients.push({
            interactionId: event.data.interactionId,
            principalId: ctx.session.auth.current?.principalId ?? null,
            triggeringUserId: ctx.channel.state.triggeringUserId,
          });
        },
      },
      routes: [
        POST("/hook", async (request, { from }) => {
          const body = (await request.json()) as {
            readonly text: string;
            readonly thread: string;
            readonly user: string;
          };
          const delivery = await from(body.thread).send(body.text, {
            auth: {
              attributes: {},
              authenticator: "slack",
              principalId: body.user,
              principalType: "user",
            },
            state: { threadId: body.thread, triggeringUserId: body.user },
          });
          await delivery.result();
          return Response.json({ ok: true });
        }),
      ],
    });

    const gatedTool = defineTool({
      approval: { request: () => "user-approval" },
      description: "Sensitive action.",
      execute: () => "done",
      inputSchema: z.object({}),
    });

    const rt = createAgent(
      {
        instructions: "Run sensitive action when asked.",
        model: createScriptedModel([
          { toolCall: { id: "c-alice", input: {}, name: "sensitive" } },
          "Alice turn done.",
          { toolCall: { id: "c-bob", input: {}, name: "sensitive" } },
        ]).model,
        modelContextWindowTokens: 128_000,
        tools: { sensitive: gatedTool },
      },
      {
        channels: { multi: multiUserChannel },
        storage: memory(),
      },
    );
    const handler = createChannelHandler(rt, "multi");
    try {
      const aliceRes = await handler(
        new Request("https://eve.local/hook", {
          body: JSON.stringify({ text: "Hi from Alice", thread: "t-stale", user: "U_ALICE" }),
          headers: { "content-type": "application/json" },
          method: "POST",
        }),
      );
      expect(aliceRes.status).toBe(200);
      expect(requestRecipients).toHaveLength(1);
      const settledId = requestRecipients[0]!.interactionId;
      expect(requestRecipients[0]).toMatchObject({
        principalId: "U_ALICE",
        triggeringUserId: "U_ALICE",
      });

      const approveRes = await handler(
        new Request("https://eve.local/hook", {
          body: JSON.stringify({
            text: `APPROVE:${settledId}`,
            thread: "t-stale",
            user: "U_ALICE",
          }),
          headers: { "content-type": "application/json" },
          method: "POST",
        }),
      );
      expect(approveRes.status).toBe(200);

      const bobRes = await handler(
        new Request("https://eve.local/hook", {
          body: JSON.stringify({
            text: `STALE:${settledId}`,
            thread: "t-stale",
            user: "U_BOB",
          }),
          headers: { "content-type": "application/json" },
          method: "POST",
        }),
      );
      expect(bobRes.status).toBe(200);
      expect(requestRecipients).toHaveLength(2);
      expect(requestRecipients[1]).toMatchObject({
        principalId: "U_BOB",
        triggeringUserId: "U_BOB",
      });
    } finally {
      await rt.close();
    }
  });

  it("clears oversized deferred Slack pendingThreadContext before metadata size validation", async () => {
    const signingSecret = "test-signing-secret";
    const threadTs = "1700000000.000001";
    const bigA = "a".repeat(35_000);
    const bigB = "b".repeat(35_000);
    let threadReplies: Array<Record<string, unknown>> = [];
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (request: string | URL | Request) => {
        const url = String(request);
        if (url.includes("conversations.replies")) {
          return Response.json({ messages: threadReplies, ok: true });
        }
        if (url.includes("conversations.info")) {
          return Response.json({ channel: { is_private: false }, ok: true });
        }
        return Response.json({ ok: true, ts: "1700000099.000001" });
      });

    const scripted = createScriptedModel(["First reply.", "Second reply."]);
    const slack = slackChannel({
      credentials: { botToken: "xoxb-test", signingSecret },
      onAppMention: () => ({ auth: null }),
      onMessage: () => ({ auth: null }),
      threadContext: { since: "last-agent-reply" },
    });
    const rt = await createAgent(
      {
        instructions: "Reply briefly.",
        model: scripted.model,
        modelContextWindowTokens: 128_000,
      },
      {
        channels: { slack },
        storage: memory(),
      },
    );
    const tasks: Promise<unknown>[] = [];
    const handler = createChannelHandler(rt, "slack", {
      waitUntil: (promise) => tasks.push(promise),
    });
    const signSlackRequest = (body: string) => {
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = `v0=${createHmac("sha256", signingSecret)
        .update(`v0:${timestamp}:${body}`)
        .digest("hex")}`;
      return new Request("https://eve.local/eve/v1/slack", {
        body,
        headers: {
          "content-type": "application/json",
          "x-slack-request-timestamp": timestamp,
          "x-slack-signature": signature,
        },
        method: "POST",
      });
    };

    try {
      const m1 = { text: "<@U_BOT> start", thread_ts: threadTs, ts: threadTs, user: "U_ALICE" };
      threadReplies = [m1];
      const firstRes = await handler(
        signSlackRequest(
          JSON.stringify({
            api_app_id: "A01",
            authorizations: [{ is_bot: true, user_id: "U_BOT" }],
            event: { ...m1, channel: "C01", type: "app_mention" },
            event_id: "EvBig1",
            team_id: "T01",
            type: "event_callback",
          }),
        ),
      );
      expect(firstRes.status).toBe(200);
      await Promise.all(tasks.splice(0));

      const m2 = { text: bigA, thread_ts: threadTs, ts: "1700000000.000002", user: "U_BOB" };
      const m3 = { text: bigB, thread_ts: threadTs, ts: "1700000000.000003", user: "U_BOB" };
      const m4 = {
        text: "<@U_BOT> follow up",
        thread_ts: threadTs,
        ts: "1700000000.000004",
        user: "U_ALICE",
      };
      threadReplies = [m1, m2, m3, m4];
      const secondRes = await handler(
        signSlackRequest(
          JSON.stringify({
            api_app_id: "A01",
            authorizations: [{ is_bot: true, user_id: "U_BOT" }],
            event: { ...m4, channel: "C01", type: "app_mention" },
            event_id: "EvBig2",
            team_id: "T01",
            type: "event_callback",
          }),
        ),
      );
      expect(secondRes.status).toBe(200);
      await Promise.all(tasks.splice(0));

      expect(scripted.calls).toHaveLength(2);
      const secondRequestText = JSON.stringify(scripted.calls[1]);
      expect(secondRequestText).toContain("<slack_thread_context>");
      expect(secondRequestText).toContain("follow up");
    } finally {
      fetchSpy.mockRestore();
      await rt.close();
    }
  });

  it("preserves channel-seeded pendingHistory on direct agent.session(id).send() calls", async () => {
    const prompts: string[] = [];
    const seededChannel = defineChannel({
      routes: [
        POST("/seed", async (_request, { from }) => {
          const created = await from("seed-direct-1").create({
            auth: null,
            history: [
              { id: "h1", role: "user", text: "Alice set the launch codename to kestrel." },
              { id: "h2", role: "assistant", text: "Noted, codename is kestrel." },
            ],
          });
          return Response.json({ sessionId: created.session.id });
        }),
      ],
    });
    const rt = createAgent(
      {
        instructions: "Answer concisely.",
        model: createScriptedModel((options) => {
          prompts.push(JSON.stringify(options.prompt));
          return `reply-${prompts.length}`;
        }).model,
        modelContextWindowTokens: 128_000,
      },
      { channels: { seeded: seededChannel }, storage: memory() },
    );
    try {
      const handler = createChannelHandler(rt, "seeded");
      const res = await handler(new Request("https://app.test/seed", { method: "POST" }));
      const { sessionId } = (await res.json()) as { readonly sessionId: string };
      const first = await (await rt.session(sessionId).send("What is the codename?")).result();
      expect(first.status).toBe("completed");
      expect(prompts[0]).toContain("kestrel");
      const second = await (await rt.session(sessionId).send("Confirm again.")).result();
      expect(second.status).toBe("completed");
      expect(prompts[1]).toContain("kestrel");
      expect(prompts[1]?.match(/Alice set the launch codename to kestrel\./g)).toHaveLength(1);
    } finally {
      await rt.close();
    }
  });

  it("forwards turn-local clientContext through embedded channel runtime deliveries", async () => {
    const prompts: string[] = [];
    const rt = createAgent(
      {
        instructions: "Answer concisely.",
        model: createScriptedModel((options) => {
          prompts.push(JSON.stringify(options.prompt));
          return `reply-${prompts.length}`;
        }).model,
        modelContextWindowTokens: 128_000,
      },
      { storage: memory() },
    );
    try {
      const embedded = createEmbeddedRuntime(rt);
      const { attachClientContext } = await import("#shared/client-context.js");
      const created = await embedded.createSession({
        adapter: { kind: "test-client-context" },
        auth: null,
        input: attachClientContext({ message: "First turn" }, ["ctx-token-first"]),
      });
      for await (const event of created.events) {
        if (event.type === "turn.settled") break;
      }
      expect(prompts[0]).toContain("ctx-token-first");
      const second = await embedded.dispatchSession({
        command: {
          auth: null,
          kind: "send",
          payload: attachClientContext({ message: "Second turn" }, ["ctx-token-second"]),
        },
        sessionId: created.sessionId,
      });
      expect(second.status).toBe("accepted");
      await (await rt.session(created.sessionId).send("Third turn")).result();
      expect(prompts[1]).toContain("ctx-token-second");
      expect(prompts[1]).not.toContain("ctx-token-first");
    } finally {
      await rt.close();
    }
  });

  it("expires zero-retention sessions only after final slice commit and drain on async storage", async () => {
    const inner = createMemoryStorage();
    const delay = () => new Promise<void>((resolve) => setTimeout(resolve, 10));
    const asyncStorage: typeof inner = {
      cas: async (...args) => {
        await delay();
        return inner.cas(...args);
      },
      delete: async (...args) => {
        await delay();
        return inner.delete(...args);
      },
      get: async (...args) => {
        await delay();
        return inner.get(...args);
      },
      list: async (...args) => {
        await delay();
        return inner.list(...args);
      },
    };
    const rt = createAgent(
      {
        experimental: { workflow: { retention: 0 } },
        instructions: "Answer briefly.",
        model: createScriptedModel(["Done."]).model,
        modelContextWindowTokens: 128_000,
      },
      { storage: storage(asyncStorage) },
    );
    try {
      const embedded = createEmbeddedRuntime(rt);
      const created = await embedded.createSession({
        adapter: { kind: "test-retention" },
        auth: null,
        input: { message: "Hello" },
      });
      const events: string[] = [];
      for await (const event of created.events) {
        events.push(event.type);
        if (event.type === "turn.settled") break;
      }
      expect(events).toContain("turn.settled");

      const endResult = await embedded.dispatchSession({
        command: { deliveryId: "reset-1", kind: "reset", reason: "done" },
        sessionId: created.sessionId,
      });
      expect(endResult.status).toBe("reset");

      await expect
        .poll(
          async () => {
            try {
              await embedded.getLineStream(created.sessionId, { follow: false, startIndex: 0 });
              return "readable";
            } catch (error) {
              return error instanceof Error ? error.name : String(error);
            }
          },
          { timeout: 3000 },
        )
        .toBe("StreamExpiredError");

      await expect
        .poll(() => inner.list(`lines:${created.sessionId}/`), { timeout: 3000 })
        .toEqual([]);
      expect(await inner.list(`chunk:${created.sessionId}/`)).toEqual([]);
    } finally {
      await rt.close();
    }
  });

  it("clears previous-turn steering context before between-turn adapter delivery", async () => {
    const alice = {
      attributes: {},
      authenticator: "chat",
      principalId: "alice",
      principalType: "user" as const,
      subject: "alice",
    };
    const bob = {
      attributes: {},
      authenticator: "chat",
      principalId: "bob",
      principalType: "user" as const,
      subject: "bob",
    };
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<string>();
    const observedSteeredBy: Array<readonly string[]> = [];
    const channel = defineChannel({
      deliver: (payload) => {
        observedSteeredBy.push(
          (contextStorage.getStore()?.get(SessionKey)?.auth.steeredBy ?? []).map(
            (p) => p.principalId,
          ),
        );
        return { message: payload.message };
      },
      routes: [POST("/hook", async () => new Response("ok"))],
    });
    const rt = createAgent(
      {
        instructions: "Answer briefly.",
        model: createScriptedModel([
          { toolCall: { id: "hold-1", input: {}, name: "hold" } },
          "Steered turn finished.",
          "Fresh turn finished.",
        ]).model,
        modelContextWindowTokens: 128_000,
        tools: {
          hold: defineTool({
            description: "Hold until released.",
            execute: async () => {
              started.resolve();
              return { value: await release.promise };
            },
            inputSchema: z.object({}),
          }),
        },
      },
      { channels: { chat: channel }, storage: memory() },
    );
    const embedded = createEmbeddedRuntime(rt, { channelName: "chat" });
    try {
      const created = await embedded.createSession({
        adapter: { kind: "chat" },
        auth: alice,
        input: { message: "Turn 1 from Alice" },
      });
      await started.promise;

      await embedded.dispatchSession({
        command: {
          auth: bob,
          kind: "send",
          payload: { message: "Steer from Bob" },
          principalPolicy: "retain",
          turnPolicy: "steer",
        },
        sessionId: created.sessionId,
      });
      release.resolve("First step done");
      for await (const event of created.events) {
        if (event.type === "turn.settled") break;
      }

      const second = await embedded.dispatchSession({
        command: {
          auth: alice,
          kind: "send",
          payload: { message: "Turn 2 from Alice" },
        },
        sessionId: created.sessionId,
      });
      expect(second.status).toBe("accepted");
      expect(observedSteeredBy).toEqual([[], ["bob"], []]);
    } finally {
      release.resolve("cleanup");
      await rt.close();
    }
  });

  it("fetches admitted steering attachments with the sender's auth rather than the retained caller", async () => {
    const alice = {
      attributes: {},
      authenticator: "channel",
      issuer: "test",
      principalId: "alice",
      principalType: "user" as const,
    };
    const bob = {
      attributes: {},
      authenticator: "channel",
      issuer: "test",
      principalId: "bob",
      principalType: "user" as const,
    };
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<string>();
    const seenFetchAuth: Array<{ readonly url: string; readonly principalId: string | null }> = [];
    const seenDeliverAuth: Array<string | null> = [];

    const chat = defineChannel({
      deliver(payload, ctx) {
        seenDeliverAuth.push(ctx.session.auth.current?.principalId ?? null);
        return { message: payload.message };
      },
      async fetchFile(url, ctx) {
        const principalId = ctx?.session.auth.current?.principalId ?? null;
        seenFetchAuth.push({ principalId, url });
        if (principalId !== "alice") return null;
        return Buffer.from("alice-secret");
      },
      routes: [],
      uploadPolicy: { allowedMediaTypes: ["text/plain"], maxBytes: 1024 },
    });

    const rt = await createAgent(
      {
        instructions: "Reply briefly.",
        model: createScriptedModel([
          { toolCall: { id: "hold-1", input: {}, name: "hold" } },
          "Steered turn finished.",
        ]).model,
        modelContextWindowTokens: 128_000,
        tools: {
          hold: defineTool({
            description: "Hold until released.",
            execute: async () => {
              started.resolve();
              return { value: await release.promise };
            },
            inputSchema: z.object({}),
          }),
        },
      },
      {
        channels: { chat },
        storage: memory(),
      },
    );
    const embedded = createEmbeddedRuntime(rt, { channelName: "chat" });
    try {
      const created = await embedded.createSession({
        adapter: { kind: "chat" },
        auth: alice,
        input: { message: "Turn 1 from Alice" },
      });
      await started.promise;

      await embedded.dispatchSession({
        command: {
          auth: bob,
          kind: "send",
          payload: {
            message: [
              { text: "Read this", type: "text" },
              {
                data: new URL("https://files.example/alice-private.txt"),
                mediaType: "text/plain",
                type: "file",
              },
            ],
          },
          principalPolicy: "retain",
          turnPolicy: "steer",
        },
        sessionId: created.sessionId,
      });
      release.resolve("First step done");
      for await (const event of created.events) {
        if (event.type === "turn.settled") break;
      }

      expect(seenDeliverAuth).toEqual(["alice", "alice"]);
      expect(seenFetchAuth).toEqual([
        { principalId: "bob", url: "https://files.example/alice-private.txt" },
      ]);
    } finally {
      release.resolve("cleanup");
      await rt.close();
    }
  });
});
