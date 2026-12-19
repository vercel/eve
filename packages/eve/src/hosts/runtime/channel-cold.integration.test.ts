import { DEFAULT_SLEEP } from "#tools/core-default-tools.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";

import { createMemoryStorage } from "#hosts/fenced/storage.js";
import { defineInlineAgent as defineAgent } from "#hosts/runtime/blueprint.js";
import { createChannelHandler } from "#hosts/runtime/channel-route.js";
import { storage } from "#hosts/runtime/fenced-strategy.js";
import { createRuntime } from "#hosts/runtime/server-runtime.js";
import type { EveRuntime, SessionStrategy } from "#hosts/runtime/types.js";
import { vercel } from "#hosts/runtime/world-strategy.js";
import { defineChannel, GET, POST } from "#public/channels/index.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";

interface ColdChannelState {
  asyncNote?: string;
  notes: string[];
  owner: string;
  replyTo: string;
  turnCount: number;
}

interface ObservedInteraction {
  readonly authPrincipal: string | null;
  readonly interactionId: string;
  readonly state: ColdChannelState;
}

interface ObservedReply {
  readonly authPrincipal: string | null;
  readonly state: ColdChannelState;
  readonly text: string;
}

const alice = {
  attributes: {},
  authenticator: "chat",
  principalId: "alice",
  principalType: "user" as const,
};

const bob = {
  attributes: {},
  authenticator: "chat",
  principalId: "bob",
  principalType: "user" as const,
};

const principalFor = (user: "alice" | "bob") => (user === "alice" ? alice : bob);

const dirs: string[] = [];
const mktemp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true });
});

function createBackendFactory(kind: "storage" | "vercel"): () => SessionStrategy {
  if (kind === "storage") {
    const shared = createMemoryStorage();
    return () => storage(shared);
  }
  const dataDir = mktemp("eve-channel-cold-");
  return () => vercel({ dataDir });
}

function createChatChannel(
  hooks: {
    readonly onCompleted?: (ctx: {
      readonly state: ColdChannelState;
      readonly waitUntil: (promise: Promise<unknown>) => void;
    }) => void;
    readonly onInteractionOpened?: (ctx: {
      readonly state: ColdChannelState;
      readonly waitUntil: (promise: Promise<unknown>) => void;
    }) => void;
    readonly onCallRequested?: (ctx: {
      readonly state: ColdChannelState;
      readonly waitUntil: (promise: Promise<unknown>) => void;
    }) => void;
  } = {},
) {
  const callsRequested: string[] = [];
  const interactions: ObservedInteraction[] = [];
  const replies: ObservedReply[] = [];

  const channel = defineChannel<ColdChannelState, { readonly state: ColdChannelState }>({
    context: (state) => ({ state }),
    events: {
      "call.requested"(event, ctx) {
        hooks.onCallRequested?.({ state: ctx.channel.state, waitUntil: ctx.waitUntil });
        callsRequested.push(event.data.capability.name);
      },
      "content.completed"(event, ctx) {
        if (event.data.kind !== "text" || typeof event.data.value !== "string") return;
        ctx.channel.state.turnCount += 1;
        hooks.onCompleted?.({ state: ctx.channel.state, waitUntil: ctx.waitUntil });
        replies.push({
          authPrincipal: ctx.session.auth.current?.principalId ?? null,
          state: structuredClone(ctx.channel.state),
          text: event.data.value,
        });
      },
      "interaction.opened"(event, ctx) {
        hooks.onInteractionOpened?.({ state: ctx.channel.state, waitUntil: ctx.waitUntil });
        interactions.push({
          authPrincipal: ctx.session.auth.current?.principalId ?? null,
          interactionId: event.data.interactionId,
          state: structuredClone(ctx.channel.state),
        });
      },
    },
    routes: [
      POST("/create", async (req, { from }) => {
        const body = (await req.json()) as {
          readonly history?: readonly {
            readonly role: "user" | "assistant";
            readonly text: string;
          }[];
          readonly state: ColdChannelState;
          readonly thread: string;
          readonly user: "alice" | "bob";
        };
        const result = await from(body.thread).create({
          auth: principalFor(body.user),
          ...(body.history !== undefined && { history: body.history }),
          state: body.state,
        });
        return Response.json({ created: result.created, sessionId: result.session.id });
      }),
      GET("/lookup", async (req, { resolveSession }) => {
        const thread = new URL(req.url).searchParams.get("thread") ?? "";
        const session = await resolveSession(thread);
        return Response.json({ sessionId: session?.id ?? null });
      }),
      POST("/send", async (req, { from }) => {
        const body = (await req.json()) as {
          readonly principalPolicy?: "match" | "retain";
          readonly state?: Partial<ColdChannelState>;
          readonly text: string;
          readonly thread: string;
          readonly user: "alice" | "bob";
          readonly wait?: boolean;
        };
        const delivery = await from(body.thread).send(body.text, {
          auth: principalFor(body.user),
          ...(body.state !== undefined && { state: body.state }),
          turnPolicy:
            body.principalPolicy === "retain" ? { mode: "steer", principal: "retain" } : "steer",
        });
        if (body.wait !== false) await delivery.result();
        return Response.json({ deliveryId: delivery.deliveryId, sessionId: delivery.sessionId });
      }),
      POST("/respond", async (req, { from }) => {
        const body = (await req.json()) as {
          readonly interactionId: string;
          readonly optionId: string;
          readonly state?: Partial<ColdChannelState>;
          readonly thread: string;
          readonly user: "alice" | "bob";
          readonly wait?: boolean;
        };
        const delivery = await from(body.thread).respond(
          [{ interactionId: body.interactionId, optionId: body.optionId }],
          {
            auth: principalFor(body.user),
            ...(body.state !== undefined && { state: body.state }),
          },
        );
        if (body.wait !== false) await delivery.result();
        return Response.json({ deliveryId: delivery.deliveryId, sessionId: delivery.sessionId });
      }),
      POST("/reset", async (req, { from }) => {
        const body = (await req.json()) as { readonly thread: string };
        const delivery = await from(body.thread).end();
        await delivery.result();
        return Response.json({ ok: true });
      }),
    ],
    state: { notes: [], owner: "", replyTo: "", turnCount: 0 } as ColdChannelState,
  });

  return { callsRequested, channel, interactions, replies };
}

function makeAgent(responses: Parameters<typeof createScriptedModel>[0]) {
  return defineAgent({
    model: createScriptedModel(responses).model,
    modelContextWindowTokens: 128_000,
    name: "channel-cold-agent",
    tools: {
      deploy: defineTool({
        approval: () => "user-approval",
        description: "Deploy after user approval.",
        execute: async ({ target }) => ({ deployed: target }),
        inputSchema: z.object({ target: z.string() }),
      }),
      sleep: DEFAULT_SLEEP,
    },
  });
}

function spawnWorker(
  sessions: () => SessionStrategy,
  agent: ReturnType<typeof makeAgent>,
  channel: ReturnType<typeof createChatChannel>["channel"],
) {
  const runtime: EveRuntime = createRuntime({
    agent,
    channels: { chat: channel },
    sessions: sessions(),
  });
  const handler = createChannelHandler(runtime, "chat");
  const tasks: Promise<unknown>[] = [];
  const waitUntil = (promise: Promise<unknown>) => {
    tasks.push(promise);
  };

  return {
    close: () => runtime.close(),
    async drain() {
      while (tasks.length > 0) {
        const batch = tasks.splice(0);
        await Promise.allSettled(batch);
      }
    },
    async get<T>(path: string): Promise<{ readonly body: T; readonly status: number }> {
      const res = await handler(new Request(`https://eve.local${path}`, { method: "GET" }), {
        waitUntil,
      });
      return { body: (await res.json()) as T, status: res.status };
    },
    async post<T>(
      path: string,
      payload: unknown,
    ): Promise<{ readonly body: T; readonly status: number }> {
      const res = await handler(
        new Request(`https://eve.local${path}`, {
          body: JSON.stringify(payload),
          headers: { "content-type": "application/json" },
          method: "POST",
        }),
        { waitUntil },
      );
      return { body: (await res.json()) as T, status: res.status };
    },
  };
}

describe.each(["storage", "vercel"] as const)(
  "cross-worker cold channel lifecycle (%s)",
  (backendKind) => {
    it("preserves Alice as reply owner and adapter state (including waitUntil) across fresh-worker steering and respond", async () => {
      const sessions = createBackendFactory(backendKind);
      const thread = "thread-owner-cold";

      const workerAWaitUntil = Promise.withResolvers<void>();
      const chA = createChatChannel({
        onCallRequested: ({ state, waitUntil }) => {
          state.notes.push("sync-worker-a");
          waitUntil(
            Promise.resolve().then(() => {
              state.asyncNote = "waitUntil-worker-a";
              workerAWaitUntil.resolve();
            }),
          );
        },
      });
      const workerA = spawnWorker(
        sessions,
        makeAgent([{ toolCall: { id: "c-sleep", input: { seconds: 60 }, name: "sleep" } }]),
        chA.channel,
      );

      const workerBWaitUntil = Promise.withResolvers<void>();
      const chB = createChatChannel({
        onInteractionOpened: ({ state, waitUntil }) => {
          state.notes.push("sync-worker-b");
          waitUntil(
            Promise.resolve().then(() => {
              state.asyncNote = "waitUntil-worker-b";
              workerBWaitUntil.resolve();
            }),
          );
        },
      });
      const workerB = spawnWorker(
        sessions,
        makeAgent([{ toolCall: { id: "c-deploy", input: { target: "prod" }, name: "deploy" } }]),
        chB.channel,
      );

      const chC = createChatChannel();
      const workerC = spawnWorker(sessions, makeAgent(["Deployed for Alice."]), chC.channel);

      try {
        const startRes = await workerA.post("/send", {
          state: { notes: ["seed-alice"], owner: "alice", replyTo: "dm:alice", turnCount: 0 },
          text: "Start deploy",
          thread,
          user: "alice",
          wait: false,
        });
        expect(startRes.status).toBe(200);
        await expect.poll(() => chA.callsRequested.includes("sleep"), { timeout: 5000 }).toBe(true);
        await workerAWaitUntil.promise;
        await workerA.close();

        const steerRes = await workerB.post("/send", {
          principalPolicy: "retain",
          state: { notes: ["bob-hijack"], owner: "bob", replyTo: "dm:bob", turnCount: 99 },
          text: "Bob steers",
          thread,
          user: "bob",
          wait: false,
        });
        expect(steerRes.status).toBe(200);
        await expect.poll(() => chB.interactions.length, { timeout: 5000 }).toBe(1);
        await workerBWaitUntil.promise;
        await workerB.close();

        const opened = chB.interactions[0]!;
        expect(opened.authPrincipal).toBe("alice");
        expect(opened.state.owner).toBe("alice");
        expect(opened.state.replyTo).toBe("dm:alice");
        expect(opened.state.notes).toEqual(["seed-alice", "sync-worker-a", "sync-worker-b"]);
        expect(opened.state.asyncNote).toBe("waitUntil-worker-a");

        const respondRes = await workerC.post("/respond", {
          interactionId: opened.interactionId,
          optionId: "approve",
          state: { owner: "respond-override", replyTo: "dm:wrong" },
          thread,
          user: "alice",
        });
        expect(respondRes.status).toBe(200);
        await workerC.drain();

        expect(chC.replies).toHaveLength(1);
        const reply = chC.replies[0]!;
        expect(reply.text).toBe("Deployed for Alice.");
        expect(reply.authPrincipal).toBe("alice");
        expect(reply.state.owner).toBe("alice");
        expect(reply.state.replyTo).toBe("dm:alice");
        expect(reply.state.notes).toEqual(["seed-alice", "sync-worker-a", "sync-worker-b"]);
        expect(reply.state.asyncNote).toBe("waitUntil-worker-b");
      } finally {
        await workerC.close();
        await workerB.close();
        await workerA.close();
      }
    });

    it("drains turn 1 waitUntil under the fence when turn 2 overlaps from another worker and preserves eventual state on a fresh worker", async () => {
      const sessions = createBackendFactory(backendKind);
      const thread = "thread-late-waituntil";
      const waitUntilScheduled = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      let gatedOnce = false;

      const turnModel = (call: { readonly prompt: unknown }) =>
        JSON.stringify(call.prompt).includes("Second turn") ? "Turn 2 done." : "Turn 1 done.";

      const chA = createChatChannel({
        onCompleted: ({ state, waitUntil }) => {
          if (gatedOnce) return;
          gatedOnce = true;
          waitUntil(
            gate.promise.then(() => {
              state.notes.push("waitUntil-turn1");
              state.asyncNote = "turn1-waitUntil";
            }),
          );
          waitUntilScheduled.resolve();
        },
      });
      const workerA = spawnWorker(sessions, makeAgent(turnModel), chA.channel);

      const chB = createChatChannel();
      const workerB = spawnWorker(sessions, makeAgent(turnModel), chB.channel);

      const chC = createChatChannel();
      const workerC = spawnWorker(sessions, makeAgent(["Turn 3 done."]), chC.channel);

      try {
        const res1 = await workerA.post("/send", {
          state: {
            asyncNote: "turn1",
            notes: ["t1"],
            owner: "alice",
            replyTo: "dm:alice",
            turnCount: 0,
          },
          text: "First turn",
          thread,
          user: "alice",
          wait: false,
        });
        expect(res1.status).toBe(200);
        await waitUntilScheduled.promise;

        const res2 = await workerB.post("/send", {
          state: { asyncNote: "turn2-fresh", owner: "bob", replyTo: "dm:bob" },
          text: "Second turn",
          thread,
          user: "bob",
          wait: false,
        });
        expect(res2.status).toBe(200);

        gate.resolve();
        await expect
          .poll(
            () => [...chA.replies, ...chB.replies].some((reply) => reply.text === "Turn 2 done."),
            { timeout: 5000 },
          )
          .toBe(true);
        await Promise.all([workerA.drain(), workerB.drain()]);
        await workerB.close();
        await workerA.close();

        const res3 = await workerC.post("/send", {
          text: "Third turn",
          thread,
          user: "bob",
        });
        expect(res3.status).toBe(200);
        await workerC.drain();

        expect(chC.replies).toHaveLength(1);
        expect(chC.replies[0]!.state.owner).toBe("bob");
        expect(chC.replies[0]!.state.replyTo).toBe("dm:bob");
        expect(chC.replies[0]!.state.asyncNote).toBe("turn2-fresh");
        expect(chC.replies[0]!.state.notes).toEqual(["t1", "waitUntil-turn1"]);
      } finally {
        gate.resolve();
        await workerC.close();
        await workerB.close();
        await workerA.close();
      }
    });

    it("supports cold history-only lookup and reset across fresh workers", async () => {
      const sessions = createBackendFactory(backendKind);
      const thread = "thread-history-cold";
      const seenPrompts: string[] = [];

      const chA = createChatChannel();
      const workerA = spawnWorker(sessions, makeAgent(["Unused."]), chA.channel);

      const chB = createChatChannel();
      const workerB = spawnWorker(sessions, makeAgent(["Unused."]), chB.channel);

      const chC = createChatChannel();
      const workerC = spawnWorker(
        sessions,
        makeAgent((call) => {
          seenPrompts.push(JSON.stringify(call.prompt));
          return "Fresh after reset.";
        }),
        chC.channel,
      );

      try {
        const created = await workerA.post<{
          readonly created: boolean;
          readonly sessionId: string;
        }>("/create", {
          history: [{ role: "user", text: "Prior seeded context" }],
          state: { notes: ["seeded"], owner: "alice", replyTo: "dm:alice", turnCount: 0 },
          thread,
          user: "alice",
        });
        expect(created.status).toBe(200);
        expect(created.body.created).toBe(true);
        const firstSessionId = created.body.sessionId;
        await workerA.close();

        const lookupBefore = await workerB.get<{ readonly sessionId: string | null }>(
          `/lookup?thread=${encodeURIComponent(thread)}`,
        );
        expect(lookupBefore.status).toBe(200);
        expect(lookupBefore.body.sessionId).toBe(firstSessionId);

        const resetRes = await workerB.post("/reset", { thread });
        expect(resetRes.status).toBe(200);
        await workerB.drain();
        await workerB.close();

        const lookupAfter = await workerC.get<{ readonly sessionId: string | null }>(
          `/lookup?thread=${encodeURIComponent(thread)}`,
        );
        expect(lookupAfter.status).toBe(200);
        expect(lookupAfter.body.sessionId).toBeNull();

        const freshSend = await workerC.post<{ readonly sessionId: string }>("/send", {
          state: { notes: ["fresh"], owner: "bob", replyTo: "dm:bob", turnCount: 0 },
          text: "Fresh turn after reset",
          thread,
          user: "bob",
        });
        expect(freshSend.status).toBe(200);
        expect(freshSend.body.sessionId).not.toBe(firstSessionId);
        await workerC.drain();

        expect(seenPrompts).toHaveLength(1);
        expect(seenPrompts[0]).toContain("Fresh turn after reset");
        expect(seenPrompts[0]).not.toContain("Prior seeded context");
        expect(chC.replies).toHaveLength(1);
        expect(chC.replies[0]!.authPrincipal).toBe("bob");
        expect(chC.replies[0]!.state.owner).toBe("bob");
      } finally {
        await workerC.close();
        await workerB.close();
        await workerA.close();
      }
    });

    it("rejects cross-channel sends into a bound session without wedging subsequent turns", async () => {
      const sessions = createBackendFactory(backendKind);
      const repliesA: string[] = [];
      const repliesB: string[] = [];
      const channelA = defineChannel({
        events: {
          "content.completed"(event) {
            if (event.data.kind === "text" && typeof event.data.value === "string") {
              repliesA.push(event.data.value);
            }
          },
        },
        routes: [
          POST("/send", async (req, { from }) => {
            const { text, thread } = (await req.json()) as {
              readonly text: string;
              readonly thread: string;
            };
            const delivery = await from(thread).send(text, { auth: alice });
            const result = await delivery.result();
            return Response.json({ reply: result.reply, sessionId: delivery.sessionId });
          }),
        ],
        state: {},
      });
      const channelB = defineChannel({
        events: {
          "content.completed"(event) {
            if (event.data.kind === "text" && typeof event.data.value === "string") {
              repliesB.push(event.data.value);
            }
          },
        },
        routes: [
          POST("/attach", async (req, { attachSession }) => {
            const { sessionId, text } = (await req.json()) as {
              readonly sessionId: string;
              readonly text: string;
            };
            try {
              const delivery = await attachSession(sessionId).send(text, { auth: alice });
              await delivery.result();
              return Response.json({ ok: true });
            } catch (error) {
              return Response.json(
                { error: error instanceof Error ? error.message : String(error) },
                { status: 409 },
              );
            }
          }),
        ],
        state: {},
      });
      const runtime = createRuntime({
        agent: defineAgent({
          instructions: "Reply briefly.",
          model: createScriptedModel(["Reply 1.", "Reply 2."]).model,
          modelContextWindowTokens: 128_000,
        }),
        channels: { a: channelA, b: channelB },
        sessions: sessions(),
      });
      const handlerA = createChannelHandler(runtime, "a");
      const handlerB = createChannelHandler(runtime, "b");
      try {
        const firstRes = await handlerA(
          new Request("http://test.local/send", {
            body: JSON.stringify({ text: "hello from a", thread: "t1" }),
            headers: { "content-type": "application/json" },
            method: "POST",
          }),
        );
        expect(firstRes.status).toBe(200);
        const firstBody = (await firstRes.json()) as {
          readonly reply: string;
          readonly sessionId: string;
        };
        expect(firstBody.reply).toBe("Reply 1.");

        const mismatchRes = await handlerB(
          new Request("http://test.local/attach", {
            body: JSON.stringify({ sessionId: firstBody.sessionId, text: "foreign" }),
            headers: { "content-type": "application/json" },
            method: "POST",
          }),
        );
        expect(mismatchRes.status).toBe(409);
        const mismatchBody = (await mismatchRes.json()) as { readonly error: string };
        expect(mismatchBody.error).toContain("Channel binding mismatch");

        const followUpRes = await handlerA(
          new Request("http://test.local/send", {
            body: JSON.stringify({ text: "follow-up from a", thread: "t1" }),
            headers: { "content-type": "application/json" },
            method: "POST",
          }),
        );
        expect(followUpRes.status).toBe(200);
        const followUpBody = (await followUpRes.json()) as { readonly reply: string };
        expect(followUpBody.reply).toBe("Reply 2.");
        expect(repliesA).toEqual(["Reply 1.", "Reply 2."]);
        expect(repliesB).toEqual([]);
      } finally {
        await runtime.close();
      }
    });

    it("keeps previous valid channel state and advances dispatchedSeq when state exceeds 64 KB", async () => {
      const sessions = createBackendFactory(backendKind);
      const observedStates: string[] = [];
      let textCalls = 0;
      interface BloatState {
        blob: string;
        marker: string;
      }
      const channel = defineChannel<BloatState, { readonly state: BloatState }>({
        context: (state) => ({ state }),
        events: {
          "content.completed"(_event, ctx) {
            textCalls += 1;
            observedStates.push(ctx.channel.state.marker);
            if (textCalls === 1) {
              ctx.channel.state.marker = "v1";
              ctx.channel.state.blob = "x".repeat(70 * 1024);
            } else {
              ctx.channel.state.marker = "v2";
            }
          },
        },
        routes: [
          POST("/send", async (req, { from }) => {
            const { text, thread } = (await req.json()) as {
              readonly text: string;
              readonly thread: string;
            };
            const delivery = await from(thread).send(text, { auth: alice });
            const result = await delivery.result();
            return Response.json({ reply: result.reply, sessionId: delivery.sessionId });
          }),
        ],
        state: { blob: "", marker: "initial" },
      });
      const runtime = createRuntime({
        agent: defineAgent({
          instructions: "Reply briefly.",
          model: createScriptedModel(["First.", "Second."]).model,
          modelContextWindowTokens: 128_000,
        }),
        channels: { bloat: channel },
        sessions: sessions(),
      });
      const handler = createChannelHandler(runtime, "bloat");
      try {
        const first = await handler(
          new Request("http://test.local/send", {
            body: JSON.stringify({ text: "turn 1", thread: "t-bloat" }),
            headers: { "content-type": "application/json" },
            method: "POST",
          }),
        );
        expect(first.status).toBe(200);

        const second = await handler(
          new Request("http://test.local/send", {
            body: JSON.stringify({ text: "turn 2", thread: "t-bloat" }),
            headers: { "content-type": "application/json" },
            method: "POST",
          }),
        );
        expect(second.status).toBe(200);
        expect(textCalls).toBe(2);
        expect(observedStates).toEqual(["initial", "initial"]);
      } finally {
        await runtime.close();
      }
    });
  },
);
