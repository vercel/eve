import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";

import { createChannelRoute as createNextChannelRoute } from "#framework/adapters/next/runtime.js";
import { createMemoryStorage } from "#hosts/fenced/storage.js";
import { defineInlineAgent as defineAgent } from "#hosts/runtime/blueprint.js";
import { createChannelHandler } from "#hosts/runtime/channel-route.js";
import { memory, storage } from "#hosts/runtime/fenced-strategy.js";
import { createRuntime } from "#hosts/runtime/server-runtime.js";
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
        ctx.channel.state.postedCount += 1;
        replies.push({
          channelId: ctx.channel.state.channelId,
          text: event.data.value,
          threadId: ctx.channel.state.threadId,
        });
      },
      "content.delta"(event) {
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

  return { cards, channel, committedLines, deltas, replies };
}

describe("createChannelRoute for Web Fetch & Next.js", () => {
  it("verifies webhooks, handles CORS, streams replies, routes interaction answers, and hands off waitUntil on memory()", async () => {
    let step = 0;
    const scripted = createScriptedModel(() => {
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
    });

    const rt = createRuntime({
      agent: defineAgent({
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
      }),
      sessions: memory(),
    });

    const fixture = createChatChannelFixture("shh-secret");
    const route = createChannelHandler(rt, fixture.channel, { name: "chat" });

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

    expect(fixture.deltas.join("")).toContain("Deployed to prod cleanly.");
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

    const rt = createRuntime({
      agent: defineAgent({
        instructions: "Reply warmly.",
        model: createScriptedModel(["Hello from World channel!"]).model,
        modelContextWindowTokens: 128_000,
      }),
      sessions: vercel({ dataDir }),
    });

    const tasks: Promise<unknown>[] = [];
    const { POST: POSTHandler } = createNextChannelRoute(rt, singleRouteChannel, {
      name: "slack",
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

    const rt = createRuntime({
      agent: defineAgent({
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
      }),
      sessions: memory(),
    });

    const handler = createChannelHandler(rt, filteredChannel, { name: "filtered" });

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

    const rt = createRuntime({
      agent: defineAgent({
        instructions: "Acknowledge context.",
        model: createScriptedModel((options) => {
          prompts.push(JSON.stringify(options.prompt));
          return `Saw prompt #${prompts.length}`;
        }).model,
        modelContextWindowTokens: 128_000,
      }),
      sessions: memory(),
    });

    const handler = createChannelHandler(rt, contextChannel);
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

      const rt = createRuntime({
        agent: defineAgent({
          instructions: "Remember imported history.",
          model: createScriptedModel((options) => {
            prompts.push(JSON.stringify(options.prompt));
            return "Your favorite color is teal.";
          }).model,
          modelContextWindowTokens: 128_000,
        }),
        sessions: backendKind === "memory" ? memory() : vercel({ dataDir: dataDir! }),
      });

      const handler = createChannelHandler(rt, historyChannel);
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

  it("rejects colliding channel mounts on the same runtime and isolates sessions across distinct channel names", async () => {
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
    const rt = createRuntime({
      agent: defineAgent({
        instructions: "Echo.",
        model: createScriptedModel(["Reply A", "Reply B"]).model,
        modelContextWindowTokens: 128_000,
      }),
      sessions: memory(),
    });
    const chA = makeTestChannel();
    const chB = makeTestChannel();

    const routeDefault = createChannelHandler(rt, chA);
    expect(() => createChannelHandler(rt, chB)).toThrow(/already registered on this EveRuntime/);

    const routeA = createChannelHandler(rt, chA, { name: "support" });
    const routeB = createChannelHandler(rt, chB, { name: "sales" });
    expect(routeDefault).toBeDefined();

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
    const matchRt = createRuntime({
      agent: defineAgent({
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
      }),
      sessions: memory(),
    });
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
    const matchRoute = createChannelHandler(matchRt, matchChannel, { name: "match-ch" });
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
    const retainRt = createRuntime({
      agent: defineAgent({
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
      }),
      sessions: memory(),
    });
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
    const retainRoute = createChannelHandler(retainRt, retainChannel, { name: "retain-ch" });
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
      const rt = createRuntime({
        agent: defineAgent({
          instructions: "Inspect user input.",
          model: scripted.model,
          modelContextWindowTokens: 128_000,
          sandbox: JustBashSandbox.environment(),
        }),
        sessions: memory(),
      });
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
      const route = createChannelHandler(rt, ch, { name: `up-${filename}` });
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
    const noSandboxRt = createRuntime({
      agent: defineAgent({
        instructions: "Inspect user input.",
        model: noSandboxModel.model,
        modelContextWindowTokens: 128_000,
      }),
      sessions: memory(),
    });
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
    const noSandboxHandler = createChannelHandler(noSandboxRt, noSandboxCh, { name: "up-nosb" });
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

    const rt = createRuntime({
      agent: defineAgent({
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
      }),
      sessions: memory(),
    });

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

    const pumpTasks: Promise<unknown>[] = [];
    const { OPTIONS, POST: nextPost } = createNextChannelRoute(rt, ch, {
      name: "slack-priv",
      waitUntil: (p) => pumpTasks.push(p),
    });
    const preflight = await OPTIONS(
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
    for (let i = 0; i < 40 && openedApprovals.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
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

    const rt = createRuntime({
      agent: defineAgent({
        model: createScriptedModel((step) => {
          seenPrompts.push(JSON.stringify(step.prompt));
          return `reply-${seenPrompts.length}`;
        }).model,
        modelContextWindowTokens: 128_000,
      }),
      sessions: memory(),
    });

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

    const pumpTasks: Promise<unknown>[] = [];
    const handler = createChannelHandler(rt, ch, { name: "multi-tenant-hook" });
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
    const completedTexts: string[] = [];
    const committedPositions: number[] = [];
    const seenTags: string[][] = [];

    let modelTurn = 0;
    const rt = createRuntime({
      agent: defineAgent({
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
      }),
      sessions: memory(),
    });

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
          await delivery.result();
          return Response.json({ ok: true });
        }),
      ],
      state: { dest: "default", meta: { tags: [] } },
    });

    const pumpTasks: Promise<unknown>[] = [];
    const handler = createChannelHandler(rt, ch, { name: "overlap-obj-state" });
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
      await new Promise((r) => setTimeout(r, 30));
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
    const completedOrder: Array<{ readonly dest: string; readonly text: string }> = [];
    const committedPositions: number[] = [];

    const rt = createRuntime({
      agent: defineAgent({
        model: createScriptedModel(["First reply", "Second reply"]).model,
        name: "channel-ordered-gapfill-agent",
      }),
      sessions: memory(),
    });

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
          await delivery.result();
          return Response.json({ ok: true });
        }),
      ],
      state: { dest: "initial", meta: { tag: "initial" } },
    });

    const pumpTasks: Promise<unknown>[] = [];
    const handler = createChannelHandler(rt, ch, { name: "ordered-gapfill" });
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
      await new Promise((r) => setTimeout(r, 40));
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

  it("does not bind an existing active turn to a steering sender on a fresh worker (fail-closed private approvals)", async () => {
    const sharedStorage = createMemoryStorage();
    const alice = {
      attributes: {},
      authenticator: "slack",
      principalId: "alice",
      principalType: "user" as const,
    };
    const bob = {
      attributes: {},
      authenticator: "slack",
      principalId: "bob",
      principalType: "user" as const,
    };

    const workerBApprovalContexts: Array<{
      readonly authPrincipal: string | null;
      readonly triggeringUserId: string | undefined;
    }> = [];

    const makeAgent = (responses: Parameters<typeof createScriptedModel>[0]) =>
      defineAgent({
        model: createScriptedModel(responses).model,
        modelContextWindowTokens: 128_000,
        name: "two-worker-retain-steer",
        tools: {
          secret_op: defineTool({
            approval: () => "user-approval",
            description: "Requires private approval.",
            execute: async () => "ok",
            inputSchema: z.object({ secret: z.string() }),
          }),
        },
      });

    const makeChannel = (
      onApproval?: (authPrincipal: string | null, triggeringUserId: string | undefined) => void,
    ) =>
      defineChannel<
        { triggeringUserId?: string },
        { readonly state: { triggeringUserId?: string } }
      >({
        context: (state) => ({ state }),
        events: {
          "interaction.opened"(_event, ctx) {
            onApproval?.(
              ctx.session.auth.current?.principalId ?? null,
              ctx.channel.state.triggeringUserId,
            );
          },
        },
        routes: [
          POST("/msg", async (req, { from }) => {
            const body = (await req.json()) as {
              readonly principalPolicy?: "match" | "retain";
              readonly text: string;
              readonly user: "alice" | "bob";
              readonly wait?: boolean;
            };
            const auth = body.user === "alice" ? alice : bob;
            const delivery = await from("shared-thread").send(body.text, {
              auth,
              state: { triggeringUserId: body.user },
              turnPolicy:
                body.principalPolicy === "retain"
                  ? { mode: "steer", principal: "retain" }
                  : "steer",
            });
            if (body.wait !== false) await delivery.result();
            return Response.json({ ok: true });
          }),
        ],
        state: {},
      });

    const rtA = createRuntime({
      agent: makeAgent([{ toolCall: { id: "c-sleep", input: { seconds: 60 }, name: "sleep" } }]),
      sessions: storage(sharedStorage),
    });
    const rtB = createRuntime({
      agent: makeAgent([
        { toolCall: { id: "c-secret", input: { secret: "alice-only" }, name: "secret_op" } },
      ]),
      sessions: storage(sharedStorage),
    });

    const pumpsA: Promise<unknown>[] = [];
    const pumpsB: Promise<unknown>[] = [];
    const handlerA = createChannelHandler(rtA, makeChannel(), { name: "two-worker-ch" });
    const handlerB = createChannelHandler(
      rtB,
      makeChannel((authPrincipal, triggeringUserId) => {
        workerBApprovalContexts.push({ authPrincipal, triggeringUserId });
      }),
      { name: "two-worker-ch" },
    );

    try {
      const resAlice = await handlerA(
        new Request("https://eve.local/msg", {
          body: JSON.stringify({ text: "Alice starts turn", user: "alice", wait: false }),
          headers: { "content-type": "application/json" },
          method: "POST",
        }),
        { waitUntil: (p) => pumpsA.push(p) },
      );
      expect(resAlice.status).toBe(200);
      await expect
        .poll(
          async () => {
            const keys = await sharedStorage.list("session:");
            if (keys.length === 0) return "none";
            const raw = (await sharedStorage.get(keys[0]!))?.value;
            const parsed = raw
              ? (JSON.parse(raw) as { wakeAt?: number; ownerId?: string })
              : undefined;
            return parsed?.wakeAt !== undefined && parsed.ownerId === undefined
              ? "parked"
              : JSON.stringify({ ownerId: parsed?.ownerId, wakeAt: parsed?.wakeAt });
          },
          { timeout: 2000 },
        )
        .toBe("parked");

      const resBobSteer = await handlerB(
        new Request("https://eve.local/msg", {
          body: JSON.stringify({
            principalPolicy: "retain",
            text: "Bob steers with retain",
            user: "bob",
            wait: false,
          }),
          headers: { "content-type": "application/json" },
          method: "POST",
        }),
        { waitUntil: (p) => pumpsB.push(p) },
      );
      expect(resBobSteer.status).toBe(200);

      await expect
        .poll(() => workerBApprovalContexts.length, { timeout: 2000 })
        .toBeGreaterThanOrEqual(1);
      for (const seen of workerBApprovalContexts) {
        expect(seen.authPrincipal).not.toBe("bob");
        expect(seen.triggeringUserId).not.toBe("bob");
        expect(seen.authPrincipal).toBe("alice");
        expect(seen.triggeringUserId).toBe("alice");
      }
    } finally {
      await rtB.close();
      await rtA.close();
    }
  });

  it("persists active-turn auth, adapter state (including waitUntil mutations), and prunes settled turns across workers", async () => {
    const sharedStorage = createMemoryStorage();
    const alice = {
      attributes: { org: "acme", roles: ["deployer"] },
      authenticator: "slack",
      principalId: "alice",
      principalType: "user" as const,
      subject: "U_ALICE",
    };

    interface DurableTurnState {
      cardTs?: string;
      channelId: string;
      postedCount: number;
      threadId: string;
    }

    const openedCards: Array<{ readonly interactionId: string; readonly threadId: string }> = [];
    const workerBSeen: {
      committedAuth: string | null;
      committedState?: DurableTurnState;
      deliverState?: DurableTurnState;
      replyAuthAttributes?: Readonly<Record<string, string | readonly string[]>>;
      replyAuthPrincipal: string | null;
      replyState?: DurableTurnState;
      replyText?: string;
      settledAuthPrincipal: string | null;
    } = {
      committedAuth: null,
      replyAuthPrincipal: null,
      settledAuthPrincipal: null,
    };

    const makeAgent = (stepResult: Parameters<typeof createScriptedModel>[0]) =>
      defineAgent({
        instructions: "Confirm before deploying.",
        model: createScriptedModel(stepResult).model,
        modelContextWindowTokens: 128_000,
        name: "mw-turn-resume-agent",
        tools: {
          deploy: defineTool({
            approval: () => "user-approval",
            description: "Deploy a release.",
            execute: async ({ env }) => ({ deployed: env }),
            inputSchema: z.object({ env: z.string() }),
          }),
        },
      });

    const makeChannel = (role: "A" | "B") =>
      defineChannel<DurableTurnState, { readonly state: DurableTurnState }>({
        context: (state) => ({ state }),
        deliver(payload, ctx) {
          if (role === "B") {
            workerBSeen.deliverState = structuredClone(ctx.state);
          }
          if (payload.answers !== undefined && payload.answers.length > 0) {
            return { answers: payload.answers };
          }
          return { message: payload.message };
        },
        events: {
          committed(_line, ctx) {
            if (role === "B") {
              workerBSeen.committedAuth = ctx.session.auth.current?.principalId ?? null;
              workerBSeen.committedState = structuredClone(ctx.channel.state);
            }
          },
          "content.completed"(event, ctx) {
            if (event.data.kind !== "text" || typeof event.data.value !== "string") return;
            ctx.channel.state.postedCount += 1;
            if (role === "B") {
              workerBSeen.replyAuthPrincipal = ctx.session.auth.current?.principalId ?? null;
              workerBSeen.replyAuthAttributes = ctx.session.auth.current?.attributes;
              workerBSeen.replyState = structuredClone(ctx.channel.state);
              workerBSeen.replyText = event.data.value;
            }
          },
          "interaction.opened"(event, ctx) {
            openedCards.push({
              interactionId: event.data.interactionId,
              threadId: ctx.channel.state.threadId,
            });
            if (role === "A") {
              ctx.waitUntil?.(
                Promise.resolve().then(() => {
                  ctx.channel.state.cardTs = "1700.001";
                }),
              );
            }
          },
          "turn.settled"(_event, ctx) {
            if (role === "B") {
              workerBSeen.settledAuthPrincipal = ctx.session.auth.current?.principalId ?? null;
            }
          },
        },
        routes: [
          POST("/webhook", async (req, { from }) => {
            const body = (await req.json()) as
              | {
                  readonly channelId: string;
                  readonly text: string;
                  readonly threadId: string;
                  readonly type: "message";
                }
              | {
                  readonly interactionId: string;
                  readonly optionId: string;
                  readonly threadId: string;
                  readonly type: "action";
                };
            if (body.type === "action") {
              const delivery = await from(body.threadId).respond(
                [{ interactionId: body.interactionId, optionId: body.optionId }],
                { auth: alice },
              );
              await delivery.result();
              return Response.json({ ok: true });
            }
            const delivery = await from(body.threadId).send(body.text, {
              auth: alice,
              state: {
                channelId: body.channelId,
                postedCount: 0,
                threadId: body.threadId,
              },
            });
            await delivery.result();
            return Response.json({ ok: true });
          }),
        ],
        state: { channelId: "", postedCount: 0, threadId: "" },
      });

    const rtA = createRuntime({
      agent: makeAgent([{ toolCall: { id: "dep-mw-1", input: { env: "prod" }, name: "deploy" } }]),
      sessions: storage(sharedStorage),
    });
    const pumpsA: Promise<unknown>[] = [];
    const handlerA = createChannelHandler(rtA, makeChannel("A"), { name: "mw-chat" });

    const res1 = await handlerA(
      new Request("https://eve.local/webhook", {
        body: JSON.stringify({
          channelId: "C_OPS",
          text: "Deploy prod",
          threadId: "T-MW-1",
          type: "message",
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
      { waitUntil: (p) => pumpsA.push(p) },
    );
    expect(res1.status).toBe(200);
    await Promise.all(pumpsA);
    await rtA.close();

    expect(openedCards).toHaveLength(1);
    expect(openedCards[0]!.threadId).toBe("T-MW-1");

    const rtB = createRuntime({
      agent: makeAgent(["Deployed to prod from Worker B."]),
      sessions: storage(sharedStorage),
    });
    const pumpsB: Promise<unknown>[] = [];
    const handlerB = createChannelHandler(rtB, makeChannel("B"), { name: "mw-chat" });

    try {
      const res2 = await handlerB(
        new Request("https://eve.local/webhook", {
          body: JSON.stringify({
            interactionId: openedCards[0]!.interactionId,
            optionId: "approve",
            threadId: "T-MW-1",
            type: "action",
          }),
          headers: { "content-type": "application/json" },
          method: "POST",
        }),
        { waitUntil: (p) => pumpsB.push(p) },
      );
      expect(res2.status).toBe(200);
      await Promise.all(pumpsB);

      expect(workerBSeen.deliverState).toEqual({
        cardTs: "1700.001",
        channelId: "C_OPS",
        postedCount: 0,
        threadId: "T-MW-1",
      });
      expect(workerBSeen.replyAuthPrincipal).toBe("alice");
      expect(workerBSeen.replyAuthAttributes).toEqual({ org: "acme", roles: ["deployer"] });
      expect(workerBSeen.replyState).toEqual({
        cardTs: "1700.001",
        channelId: "C_OPS",
        postedCount: 1,
        threadId: "T-MW-1",
      });
      expect(workerBSeen.replyText).toBe("Deployed to prod from Worker B.");
      expect(workerBSeen.settledAuthPrincipal).toBe("alice");
      expect(workerBSeen.committedAuth).toBe("alice");
      expect(workerBSeen.committedState).toEqual({
        cardTs: "1700.001",
        channelId: "C_OPS",
        postedCount: 1,
        threadId: "T-MW-1",
      });

      const channelKeys = await sharedStorage.list("channel:");
      expect(channelKeys).toHaveLength(1);
      const persisted = JSON.parse((await sharedStorage.get(channelKeys[0]!))!.value) as {
        readonly deliveries: Record<string, unknown>;
        readonly sessionAuth: { readonly principalId: string };
        readonly sessionState: DurableTurnState;
        readonly turns: Record<string, unknown>;
      };
      expect(Object.keys(persisted.turns)).toEqual([]);
      expect(Object.keys(persisted.deliveries)).toEqual([]);
      expect(persisted.sessionAuth.principalId).toBe("alice");
      expect(persisted.sessionState).toEqual({
        cardTs: "1700.001",
        channelId: "C_OPS",
        postedCount: 1,
        threadId: "T-MW-1",
      });
    } finally {
      await rtB.close();
    }
  });

  it("persists cross-turn session state across workers A -> B -> A without stale caches and deletes on reset", async () => {
    const sharedStorage = createMemoryStorage();
    const alice = {
      attributes: {},
      authenticator: "web",
      principalId: "alice",
      principalType: "user" as const,
    };

    interface CrossTurnState {
      channelId: string;
      postedCount: number;
      tags: string[];
    }

    const observations: Array<{
      readonly count: number;
      readonly room: string;
      readonly tags: readonly string[];
      readonly worker: string;
    }> = [];

    const makeWorker = (workerName: string, replyText: string) => {
      const rt = createRuntime({
        agent: defineAgent({
          model: createScriptedModel([replyText, `${replyText}-2`]).model,
          modelContextWindowTokens: 128_000,
          name: `mw-cross-turn-${workerName}`,
        }),
        sessions: storage(sharedStorage),
      });
      const ch = defineChannel<CrossTurnState, { readonly state: CrossTurnState }>({
        context: (state) => ({ state }),
        events: {
          "content.completed"(event, ctx) {
            if (event.data.kind !== "text" || typeof event.data.value !== "string") return;
            ctx.channel.state.postedCount += 1;
            ctx.channel.state.tags.push(event.data.value);
            observations.push({
              count: ctx.channel.state.postedCount,
              room: ctx.channel.state.channelId,
              tags: [...ctx.channel.state.tags],
              worker: workerName,
            });
          },
        },
        routes: [
          POST("/msg", async (req, { from }) => {
            const body = (await req.json()) as
              | { readonly action: "reset"; readonly thread: string }
              | {
                  readonly action: "send";
                  readonly channelId?: string;
                  readonly text: string;
                  readonly thread: string;
                };
            if (body.action === "reset") {
              await from(body.thread).end();
              return Response.json({ reset: true });
            }
            const delivery = await from(body.thread).send(body.text, {
              auth: alice,
              ...(body.channelId !== undefined && {
                state: { channelId: body.channelId, postedCount: 0, tags: [] },
              }),
            });
            await delivery.result();
            return Response.json({ ok: true });
          }),
        ],
        state: { channelId: "default", postedCount: 0, tags: [] },
      });
      const pumps: Promise<unknown>[] = [];
      const handler = createChannelHandler(rt, ch, { name: "cross-turn-ch" });
      const post = (body: Record<string, unknown>) =>
        handler(
          new Request("https://eve.local/msg", {
            body: JSON.stringify(body),
            headers: { "content-type": "application/json" },
            method: "POST",
          }),
          { waitUntil: (p) => pumps.push(p) },
        );
      return { post, pumps, rt };
    };

    const workerA = makeWorker("A", "reply-from-A");
    const workerB = makeWorker("B", "reply-from-B");
    try {
      expect(
        (await workerA.post({ action: "send", channelId: "C_MULTI", text: "t1", thread: "T-X" }))
          .status,
      ).toBe(200);
      await Promise.all(workerA.pumps.splice(0));

      expect((await workerB.post({ action: "send", text: "t2", thread: "T-X" })).status).toBe(200);
      await Promise.all(workerB.pumps.splice(0));

      expect((await workerA.post({ action: "send", text: "t3", thread: "T-X" })).status).toBe(200);
      await Promise.all(workerA.pumps.splice(0));

      expect(observations).toEqual([
        { count: 1, room: "C_MULTI", tags: ["reply-from-A"], worker: "A" },
        { count: 2, room: "C_MULTI", tags: ["reply-from-A", "reply-from-B"], worker: "B" },
        {
          count: 3,
          room: "C_MULTI",
          tags: ["reply-from-A", "reply-from-B", "reply-from-A-2"],
          worker: "A",
        },
      ]);

      expect(await sharedStorage.list("channel:")).toHaveLength(1);
      expect((await workerB.post({ action: "reset", thread: "T-X" })).status).toBe(200);
      await Promise.all(workerB.pumps.splice(0));
      expect(await sharedStorage.list("channel:")).toEqual([]);
    } finally {
      await workerB.rt.close();
      await workerA.rt.close();
    }
  });

  it("encrypts persisted channel-route state at rest and fails closed when ciphertext is tampered", async () => {
    const rawStorage = createMemoryStorage();
    const encryptionKey = new Uint8Array(32).fill(7);
    const alice = {
      attributes: { secretScope: "CONFIDENTIAL-SCOPE-99" },
      authenticator: "slack",
      principalId: "SECRET-PRINCIPAL-ALICE",
      principalType: "user" as const,
    };

    const openedByThread = new Map<string, string>();
    const workerBResults: Array<{
      readonly principal: string | null;
      readonly secretTag: string;
      readonly thread: string;
    }> = [];

    const makeRuntimeAndHandler = (
      role: "A" | "B",
      modelResponses: Parameters<typeof createScriptedModel>[0],
    ) => {
      const rt = createRuntime({
        agent: defineAgent({
          model: createScriptedModel(modelResponses).model,
          modelContextWindowTokens: 128_000,
          name: `enc-mw-${role}`,
          tools: {
            confirm_op: defineTool({
              approval: () => "user-approval",
              description: "Protected action.",
              execute: async () => ({ done: true }),
              inputSchema: z.object({}),
            }),
          },
        }),
        sessions: storage(rawStorage, { encryption: { key: encryptionKey } }),
      });
      const ch = defineChannel<
        { secretTag: string; thread: string },
        { readonly state: { secretTag: string; thread: string } }
      >({
        context: (state) => ({ state }),
        events: {
          "content.completed"(event, ctx) {
            if (event.data.kind !== "text" || typeof event.data.value !== "string") return;
            if (role === "B") {
              workerBResults.push({
                principal: ctx.session.auth.current?.principalId ?? null,
                secretTag: ctx.channel.state.secretTag,
                thread: ctx.channel.state.thread,
              });
            }
          },
          "interaction.opened"(event, ctx) {
            openedByThread.set(ctx.channel.state.thread, event.data.interactionId);
          },
        },
        routes: [
          POST("/hook", async (req, { from }) => {
            const body = (await req.json()) as
              | { readonly secretTag: string; readonly thread: string; readonly type: "start" }
              | {
                  readonly interactionId: string;
                  readonly thread: string;
                  readonly type: "approve";
                };
            if (body.type === "approve") {
              const delivery = await from(body.thread).respond(
                [{ interactionId: body.interactionId, optionId: "approve" }],
                { auth: alice },
              );
              await delivery.result();
              return Response.json({ ok: true });
            }
            const delivery = await from(body.thread).send("Run protected", {
              auth: alice,
              state: { secretTag: body.secretTag, thread: body.thread },
            });
            await delivery.result();
            return Response.json({ ok: true });
          }),
        ],
        state: { secretTag: "SEEDED-DEFAULT", thread: "" },
      });
      const pumps: Promise<unknown>[] = [];
      const handler = createChannelHandler(rt, ch, { name: "enc-ch" });
      const post = (body: Record<string, unknown>) =>
        handler(
          new Request("https://eve.local/hook", {
            body: JSON.stringify(body),
            headers: { "content-type": "application/json" },
            method: "POST",
          }),
          { waitUntil: (p) => pumps.push(p) },
        );
      return { post, pumps, rt };
    };

    const workerA = makeRuntimeAndHandler("A", [
      { toolCall: { id: "enc-1", input: {}, name: "confirm_op" } },
      { toolCall: { id: "enc-2", input: {}, name: "confirm_op" } },
    ]);
    const workerB = makeRuntimeAndHandler("B", ["Encrypted resume OK", "Tampered resume done"]);

    try {
      expect(
        (
          await workerA.post({
            secretTag: "SECRET-CHANNEL-TAG-1",
            thread: "T-ENC-OK",
            type: "start",
          })
        ).status,
      ).toBe(200);
      await Promise.all(workerA.pumps.splice(0));

      const keysAfterFirst = await rawStorage.list("channel:");
      expect(keysAfterFirst).toHaveLength(1);
      const rawValue = (await rawStorage.get(keysAfterFirst[0]!))!.value;
      expect(rawValue.startsWith("enc1:")).toBe(true);
      expect(rawValue).not.toContain("SECRET-PRINCIPAL-ALICE");
      expect(rawValue).not.toContain("CONFIDENTIAL-SCOPE-99");
      expect(rawValue).not.toContain("SECRET-CHANNEL-TAG-1");

      expect(
        (
          await workerB.post({
            interactionId: openedByThread.get("T-ENC-OK")!,
            thread: "T-ENC-OK",
            type: "approve",
          })
        ).status,
      ).toBe(200);
      await Promise.all(workerB.pumps.splice(0));

      expect(
        (
          await workerA.post({
            secretTag: "SECRET-CHANNEL-TAG-2",
            thread: "T-ENC-TAMPER",
            type: "start",
          })
        ).status,
      ).toBe(200);
      await Promise.all(workerA.pumps.splice(0));

      const keysAfterSecond = await rawStorage.list("channel:");
      const tamperKey = keysAfterSecond.find((k) => k !== keysAfterFirst[0])!;
      const tamperEntry = (await rawStorage.get(tamperKey))!;
      const flipped = `${tamperEntry.value.slice(0, -2)}${tamperEntry.value.at(-2) === "A" ? "B" : "A"}${tamperEntry.value.at(-1)}`;
      expect((await rawStorage.cas(tamperKey, tamperEntry.version, flipped)).ok).toBe(true);

      expect(
        (
          await workerB.post({
            interactionId: openedByThread.get("T-ENC-TAMPER")!,
            thread: "T-ENC-TAMPER",
            type: "approve",
          })
        ).status,
      ).toBe(200);
      await Promise.all(workerB.pumps.splice(0));

      expect(workerBResults).toEqual([
        {
          principal: "SECRET-PRINCIPAL-ALICE",
          secretTag: "SECRET-CHANNEL-TAG-1",
          thread: "T-ENC-OK",
        },
        {
          principal: null,
          secretTag: "SEEDED-DEFAULT",
          thread: "",
        },
      ]);
    } finally {
      await workerB.rt.close();
      await workerA.rt.close();
    }
  });

  it("fails closed on unowned turns, mismatched persisted records, and spoofed external delivery IDs across workers", async () => {
    const sharedStorage = createMemoryStorage();
    const alice = {
      attributes: {},
      authenticator: "slack",
      principalId: "alice",
      principalType: "user" as const,
    };
    const bob = {
      attributes: {},
      authenticator: "slack",
      principalId: "bob",
      principalType: "user" as const,
    };

    const makeAgent = (responses: Parameters<typeof createScriptedModel>[0]) =>
      defineAgent({
        model: createScriptedModel(responses).model,
        modelContextWindowTokens: 128_000,
        name: "mw-fail-closed-agent",
        tools: {
          secret_op: defineTool({
            approval: () => "user-approval",
            description: "Requires private approval.",
            execute: async () => "ok",
            inputSchema: z.object({}),
          }),
        },
      });

    const observedApprovals: Array<{
      readonly authPrincipal: string | null;
      readonly triggeringUserId: string | undefined;
    }> = [];

    const ch = defineChannel<
      { triggeringUserId?: string },
      { readonly state: { triggeringUserId?: string } }
    >({
      context: (state) => ({ state }),
      events: {
        "interaction.opened"(_event, ctx) {
          observedApprovals.push({
            authPrincipal: ctx.session.auth.current?.principalId ?? null,
            triggeringUserId: ctx.channel.state.triggeringUserId,
          });
        },
      },
      routes: [
        POST("/msg", async (req, { from }) => {
          const body = (await req.json()) as {
            readonly idempotencyKey?: string;
            readonly principalPolicy?: "match" | "retain";
            readonly text: string;
            readonly thread: string;
            readonly user: "alice" | "bob";
            readonly wait?: boolean;
          };
          const auth = body.user === "alice" ? alice : bob;
          const delivery = await from(body.thread).send(body.text, {
            auth,
            ...(body.idempotencyKey !== undefined && { idempotencyKey: body.idempotencyKey }),
            state: { triggeringUserId: body.user },
            turnPolicy:
              body.principalPolicy === "retain" ? { mode: "steer", principal: "retain" } : "steer",
          });
          if (body.wait !== false) await delivery.result();
          return Response.json({ ok: true });
        }),
      ],
      state: {},
    });

    const rtA = createRuntime({
      agent: makeAgent([{ toolCall: { id: "c-sleep-1", input: { seconds: 60 }, name: "sleep" } }]),
      sessions: storage(sharedStorage),
    });
    const rtB = createRuntime({
      agent: makeAgent([{ toolCall: { id: "c-secret-1", input: {}, name: "secret_op" } }]),
      sessions: storage(sharedStorage),
    });
    const pumpsA: Promise<unknown>[] = [];
    const pumpsB: Promise<unknown>[] = [];
    const handlerA = createChannelHandler(rtA, ch, { name: "fc-ch" });
    const handlerB = createChannelHandler(rtB, ch, { name: "fc-ch" });

    try {
      const resSeed = await handlerA(
        new Request("https://eve.local/msg", {
          body: JSON.stringify({
            idempotencyKey: "legit-d-1",
            text: "Alice starts",
            thread: "thread-corrupt",
            user: "alice",
            wait: false,
          }),
          headers: { "content-type": "application/json" },
          method: "POST",
        }),
        { waitUntil: (p) => pumpsA.push(p) },
      );
      expect(resSeed.status).toBe(200);

      await expect
        .poll(
          async () => {
            const keys = await sharedStorage.list("session:");
            if (keys.length === 0) return "none";
            const raw = (await sharedStorage.get(keys[0]!))?.value;
            const parsed = raw
              ? (JSON.parse(raw) as { ownerId?: string; wakeAt?: number })
              : undefined;
            return parsed?.wakeAt !== undefined && parsed.ownerId === undefined ? "parked" : "busy";
          },
          { timeout: 2000 },
        )
        .toBe("parked");

      const chKeys = await sharedStorage.list("channel:");
      expect(chKeys).toHaveLength(1);
      const existing = (await sharedStorage.get(chKeys[0]!))!;
      const tampered = JSON.stringify({
        ...JSON.parse(existing.value),
        sessionId: "wrong-session-id",
      });
      expect((await sharedStorage.cas(chKeys[0]!, existing.version, tampered)).ok).toBe(true);

      const resSpoofReplay = await handlerB(
        new Request("https://eve.local/msg", {
          body: JSON.stringify({
            idempotencyKey: "legit-d-1",
            text: "Bob spoofs replay idempotencyKey",
            thread: "thread-corrupt",
            user: "bob",
            wait: false,
          }),
          headers: { "content-type": "application/json" },
          method: "POST",
        }),
        { waitUntil: (p) => pumpsB.push(p) },
      );
      expect(resSpoofReplay.status).toBe(200);

      const resSteer = await handlerB(
        new Request("https://eve.local/msg", {
          body: JSON.stringify({
            principalPolicy: "retain",
            text: "Bob steers tampered session",
            thread: "thread-corrupt",
            user: "bob",
            wait: false,
          }),
          headers: { "content-type": "application/json" },
          method: "POST",
        }),
        { waitUntil: (p) => pumpsB.push(p) },
      );
      expect(resSteer.status).toBe(200);

      await expect
        .poll(() => observedApprovals.length, { timeout: 2000 })
        .toBeGreaterThanOrEqual(1);
      for (const seen of observedApprovals) {
        expect(seen).toEqual({ authPrincipal: null, triggeringUserId: undefined });
      }
    } finally {
      await rtB.close();
      await rtA.close();
    }
  });

  it("forwards turnPolicy on fresh-worker createSession sends (honoring queue instead of steering)", async () => {
    const sharedStorage = createMemoryStorage();
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const seenPrompts: string[] = [];

    const makeAgent = (blockFirst: boolean) =>
      defineAgent({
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
        name: "create-session-policy",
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
      });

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

    const rtA = createRuntime({ agent: makeAgent(true), sessions: storage(sharedStorage) });
    const rtB = createRuntime({ agent: makeAgent(false), sessions: storage(sharedStorage) });
    const handlerA = createChannelHandler(rtA, channel, { name: "policy-ch" });
    const handlerB = createChannelHandler(rtB, channel, { name: "policy-ch" });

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
        .poll(async () => Object.keys((await rtA.session(sessionId).snapshot()).view.turns).length)
        .toBe(2);
    } finally {
      await rtB.close();
      await rtA.close();
    }
  });

  it("reports created: true for only the single atomic winner when concurrent from(token).create() calls race", async () => {
    const sharedStorage = createMemoryStorage();
    const seenPrompts: string[] = [];
    const makeRt = () =>
      createRuntime({
        agent: defineAgent({
          model: createScriptedModel((call) => {
            seenPrompts.push(JSON.stringify(call.prompt));
            return "Ready.";
          }).model,
          name: "channel-create-race",
        }),
        sessions: storage(sharedStorage),
      });
    const rtA = makeRt();
    const rtB = makeRt();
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
    const handlerA = createChannelHandler(rtA, ch);
    const handlerB = createChannelHandler(rtB, ch);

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

  it("resolves and ends a history-seeded session on a cold worker before the first message", async () => {
    const sharedStorage = createMemoryStorage();
    const makeChannel = () =>
      defineChannel({
        routes: [
          POST("/create", async (_req, { from }) => {
            const res = await from("seeded-thread").create({
              auth: {
                attributes: {},
                authenticator: "test",
                principalId: "user-alice",
                principalType: "user",
              },
              history: [{ role: "user", text: "Prior thread message" }],
            });
            return Response.json({ created: res.created, sessionId: res.session.id });
          }),
          POST("/resolve", async (_req, { resolveSession }) => {
            const resolved = await resolveSession("seeded-thread");
            return Response.json({ sessionId: resolved?.id ?? null });
          }),
          POST("/end", async (_req, { from }) => {
            const ended = await from("seeded-thread").end();
            await ended.result();
            return Response.json({ ended: true });
          }),
        ],
      });
    const makeAgent = () =>
      defineAgent({
        model: createScriptedModel(["ok"]).model,
        modelContextWindowTokens: 128_000,
        name: "seeded-restart-agent",
      });

    const rtA = createRuntime({
      agent: makeAgent(),
      sessions: storage(sharedStorage),
    });
    const handlerA = createChannelHandler(rtA, makeChannel());
    const rtB = createRuntime({
      agent: makeAgent(),
      sessions: storage(sharedStorage),
    });
    const handlerB = createChannelHandler(rtB, makeChannel());

    try {
      const createdRes = await handlerA(
        new Request("https://eve.local/create", { method: "POST" }),
      );
      const created = (await createdRes.json()) as {
        readonly created: boolean;
        readonly sessionId: string;
      };
      expect(created.created).toBe(true);

      const resolvedRes = await handlerB(
        new Request("https://eve.local/resolve", { method: "POST" }),
      );
      expect(await resolvedRes.json()).toEqual({ sessionId: created.sessionId });

      const endedRes = await handlerB(new Request("https://eve.local/end", { method: "POST" }));
      expect(await endedRes.json()).toEqual({ ended: true });

      const afterEndRes = await handlerB(
        new Request("https://eve.local/resolve", { method: "POST" }),
      );
      expect(await afterEndRes.json()).toEqual({ sessionId: null });
    } finally {
      await rtB.close();
      await rtA.close();
    }
  });
});
