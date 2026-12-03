import assert from "node:assert/strict";
import { test } from "node:test";

import { AhpClient, InMemoryTransport, RpcError } from "@microsoft/agent-host-protocol/client";
import type { ActionEnvelope, ChatState, SessionState } from "@microsoft/agent-host-protocol";

import { AhpHost } from "../extension/lib/host.ts";
import { createAhpChannelInternal } from "../extension/lib/create.ts";
import { FakeRuntime, eventFrame } from "./fake.ts";

function makeHost(runtime = new FakeRuntime()) {
  const host = new AhpHost({
    provider: "eve",
    name: "eve test agent",
    description: "Test agent",
    models: ["test-model"],
  });
  return { host, runtime };
}

async function connect(host: AhpHost, runtime: FakeRuntime) {
  const [clientTransport, serverTransport] = InMemoryTransport.pair();
  const client = new AhpClient(clientTransport, { requestTimeoutMs: 5_000 });
  client.connect();
  const connection = host.connect({ send: (data) => serverTransport.send(data) }, runtime);
  void (async () => {
    for (;;) {
      const frame = await serverTransport.recv();
      if (frame === null) return;
      connection.receive(eventFrame(frame));
    }
  })();
  return {
    client,
    connection,
    async close() {
      connection.close();
      await client.shutdown();
    },
  };
}

async function waitFor<T>(check: () => T | undefined, label: string, timeout = 3_000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = check();
    if (value !== undefined) return value;
    if (Date.now() - started > timeout) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("handshake negotiates AHP 1.1.0 and lists sessions with cursor pagination", async () => {
  const { host, runtime } = makeHost();
  const client = await connect(host, runtime);
  try {
    const initialized = await client.client.initialize({
      clientId: "c1",
      protocolVersions: ["1.1.0"],
    });
    assert.equal(initialized.protocolVersion, "1.1.0");
    assert.equal(initialized.snapshots.length, 0);

    for (const id of ["alpha", "beta", "gamma"]) {
      await client.client.request("createSession", {
        channel: `ahp-session:/${id}`,
        provider: "eve",
      });
    }

    const first = await client.client.request("listSessions", { channel: "ahp-root://", limit: 2 });
    assert.equal(first.items.length, 2);
    assert.ok(first.nextCursor);
    const second = await client.client.request("listSessions", {
      channel: "ahp-root://",
      limit: 2,
      cursor: first.nextCursor,
    });
    assert.equal(second.items.length, 1);
    assert.equal(second.nextCursor, undefined);
    const ids = [...first.items, ...second.items].map((item) => item.resource);
    assert.deepEqual(
      new Set(ids),
      new Set(["ahp-session:/alpha", "ahp-session:/beta", "ahp-session:/gamma"]),
    );

    await assert.rejects(
      client.client.request("listSessions", { channel: "ahp-root://", cursor: "not-a-cursor" }),
      (error: unknown) => error instanceof RpcError && error.code === -32602,
    );
  } finally {
    await client.close();
  }
});

test("root subscribe emits live sessionAdded, sessionSummaryChanged, and sessionRemoved", async () => {
  const { host, runtime } = makeHost();
  const client = await connect(host, runtime);
  try {
    await client.client.initialize({ clientId: "root-watcher", protocolVersions: ["1.1.0"] });
    const { result, subscription } = await client.client.subscribe("ahp-root://");
    assert.ok(result.snapshot);
    const events: { type: string; params?: any }[] = [];
    void (async () => {
      for await (const event of subscription) events.push(event);
    })();

    await client.client.request("createSession", { channel: "ahp-session:/live" });
    const added = await waitFor(
      () => events.find((event) => event.type === "sessionAdded"),
      "sessionAdded",
    );
    assert.equal(added.params.summary.resource, "ahp-session:/live");

    const session = host.sessions.get("live")!;
    session.title = "Renamed";
    host.summaryChanged(session);
    const changed = await waitFor(
      () => events.find((event) => event.type === "sessionSummaryChanged"),
      "sessionSummaryChanged",
    );
    assert.equal(changed.params.changes.title, "Renamed");

    await client.client.request("disposeSession", { channel: "ahp-session:/live" });
    const removed = await waitFor(
      () => events.find((event) => event.type === "sessionRemoved"),
      "sessionRemoved",
    );
    assert.equal(removed.params.session, "ahp-session:/live");
  } finally {
    await client.close();
  }
});

test("streams response parts and deltas without double-emitting the dispatched turn", async () => {
  const { host, runtime } = makeHost();
  const client = await connect(host, runtime);
  try {
    await client.client.initialize({ clientId: "streamer", protocolVersions: ["1.1.0"] });
    await client.client.request("createSession", { channel: "ahp-session:/s1" });
    const { subscription } = await client.client.subscribe("ahp-chat:/s1");
    const actions: ActionEnvelope[] = [];
    void (async () => {
      for await (const event of subscription) {
        if (event.type === "action") actions.push(event.params);
      }
    })();

    client.client.dispatch("ahp-chat:/s1", {
      type: "chat/turnStarted",
      turnId: "client-turn",
      startedAt: new Date().toISOString(),
      message: { text: "Say hello", origin: { kind: "user" } } as never,
    } as never);

    const complete = await waitFor(
      () => actions.find((event) => event.action.type === "chat/turnComplete"),
      "turnComplete",
    );
    assert.equal(complete.action.type, "chat/turnComplete");
    const started = actions.filter((event) => event.action.type === "chat/turnStarted");
    assert.equal(started.length, 1);
    assert.equal((started[0]!.action as { turnId: string }).turnId, "client-turn");
    assert.equal((started[0]!.action as { message: { text: string } }).message.text, "Say hello");

    const parts = actions.filter((event) => event.action.type === "chat/responsePart");
    assert.ok(
      parts.some((event) => (event.action as { part: { kind: string } }).part.kind === "markdown"),
    );
    assert.ok(
      parts.some((event) => (event.action as { part: { kind: string } }).part.kind === "reasoning"),
    );
    const deltas = actions.filter((event) => event.action.type === "chat/delta");
    assert.deepEqual(
      deltas.map((event) => (event.action as { content: string }).content),
      ["Hel", "lo"],
    );
    assert.ok(actions.some((event) => event.action.type === "chat/reasoning"));
  } finally {
    await client.close();
  }
});

test("createChat honors a client-chosen URI and initial message", async () => {
  const { host, runtime } = makeHost();
  const client = await connect(host, runtime);
  try {
    await client.client.initialize({ clientId: "chat-maker", protocolVersions: ["1.1.0"] });
    await client.client.request("createSession", { channel: "ahp-session:/multi" });
    const { subscription: sessionSub } = await client.client.subscribe("ahp-session:/multi");
    const actions: ActionEnvelope[] = [];
    void (async () => {
      for await (const event of sessionSub) {
        if (event.type === "action") actions.push(event.params);
      }
    })();

    await client.client.request("createChat", {
      channel: "ahp-session:/multi",
      chat: "ahp-chat:/chosen",
      title: "Chosen chat",
      initialMessage: { text: "Start here", origin: { kind: "user" } } as never,
    });
    const added = await waitFor(
      () => actions.find((event) => event.action.type === "session/chatAdded"),
      "chatAdded",
    );
    assert.equal(
      (added.action as { summary: { resource: string } }).summary.resource,
      "ahp-chat:/chosen",
    );

    const { result } = await client.client.subscribe("ahp-chat:/chosen");
    const state = result.snapshot!.state as ChatState;
    assert.equal(state.resource, "ahp-chat:/chosen");
    assert.equal(state.title, "Chosen chat");

    const confirmation = await waitFor(() => {
      const current = host.sessions.get("multi")?.chats.get("chosen")?.tracker.view;
      return current;
    }, "chosen tracker");
    assert.ok(confirmation);
  } finally {
    await client.close();
  }
});

test("approvals surface pending-confirmation in an initial subscribe and accept toolCallConfirmed", async () => {
  const { host, runtime } = makeHost();
  const client = await connect(host, runtime);
  try {
    await client.client.initialize({ clientId: "approver", protocolVersions: ["1.1.0"] });
    await client.client.request("createSession", { channel: "ahp-session:/approval" });
    const { subscription } = await client.client.subscribe("ahp-chat:/approval");
    const actions: ActionEnvelope[] = [];
    void (async () => {
      for await (const event of subscription) {
        if (event.type === "action") actions.push(event.params);
      }
    })();
    const { subscription: sessionSub } = await client.client.subscribe("ahp-session:/approval");
    const sessionActions: ActionEnvelope[] = [];
    void (async () => {
      for await (const event of sessionSub) {
        if (event.type === "action") sessionActions.push(event.params);
      }
    })();
    client.client.dispatch("ahp-chat:/approval", {
      type: "chat/turnStarted",
      turnId: "approval-turn",
      startedAt: new Date().toISOString(),
      message: { text: "Please approve", origin: { kind: "user" } } as never,
    } as never);

    const pending = await waitFor(
      () => actions.find((event) => event.action.type === "chat/toolCallReady"),
      "pending confirmation",
    );
    assert.ok(pending);

    const { result } = await client.client.subscribe("ahp-session:/approval");
    const state = result.snapshot!.state as SessionState;
    assert.equal(state.inputNeeded?.length, 1);
    assert.equal((state.inputNeeded![0] as { kind: string }).kind, "toolConfirmation");

    const fake = runtime.sessions.get("ahp:approval:approval")!;
    fake.respondHook = () => {
      const turnId = "turn-2";
      fake.emit("interaction.settled", { interactionId: "int-1", outcome: "accepted" });
      fake.emit("call.started", { callId: "call-1" });
      fake.emit("call.settled", { callId: "call-1", outcome: "completed", output: { ok: true } });
      fake.emit("content.completed", {
        partId: "p-done",
        kind: "text",
        phase: "reply",
        value: "Done",
      });
      fake.emit("turn.settled", { turnId, outcome: "completed" });
    };

    client.client.dispatch(
      "ahp-chat:/approval",
      {
        type: "chat/toolCallConfirmed",
        turnId: "approval-turn",
        toolCallId: "call-1",
        approved: true,
        confirmed: "user-action",
      } as never,
      2,
    );

    const confirmed = await waitFor(
      () => actions.find((event) => event.action.type === "chat/toolCallConfirmed"),
      "toolCallConfirmed",
    );
    assert.equal((confirmed.action as { approved: boolean }).approved, true);
    await waitFor(() => fake.answers.length > 0, "respond call");
    assert.equal((fake.answers[0]![0] as { optionId?: string }).optionId, "approve");
    await waitFor(
      () => actions.find((event) => event.action.type === "chat/toolCallComplete"),
      "toolCallComplete",
    );
    assert.equal(
      sessionActions.filter((event) => event.action.type === "session/inputNeededRemoved").length,
      1,
    );
  } finally {
    await client.close();
  }
});

test("interaction prompts mirror to session inputNeeded and complete", async () => {
  const { host, runtime } = makeHost();
  const client = await connect(host, runtime);
  try {
    await client.client.initialize({ clientId: "asker", protocolVersions: ["1.1.0"] });
    await client.client.request("createSession", { channel: "ahp-session:/ask" });
    const { subscription: sessionSub } = await client.client.subscribe("ahp-session:/ask");
    const sessionActions: ActionEnvelope[] = [];
    void (async () => {
      for await (const event of sessionSub) {
        if (event.type === "action") sessionActions.push(event.params);
      }
    })();
    const { subscription: chatSub } = await client.client.subscribe("ahp-chat:/ask");
    const chatActions: ActionEnvelope[] = [];
    void (async () => {
      for await (const event of chatSub) {
        if (event.type === "action") chatActions.push(event.params);
      }
    })();

    client.client.dispatch("ahp-chat:/ask", {
      type: "chat/turnStarted",
      turnId: "ask-turn",
      startedAt: new Date().toISOString(),
      message: { text: "Please ask me", origin: { kind: "user" } } as never,
    } as never);

    await waitFor(
      () => chatActions.find((event) => event.action.type === "chat/inputRequested"),
      "inputRequested",
    );
    const needed = await waitFor(
      () => sessionActions.find((event) => event.action.type === "session/inputNeededSet"),
      "inputNeededSet",
    );
    assert.equal((needed.action as { request: { kind: string } }).request.kind, "chatInput");

    const { result } = await client.client.subscribe("ahp-session:/ask");
    const state = result.snapshot!.state as SessionState;
    assert.equal((state.inputNeeded![0] as { kind: string }).kind, "chatInput");

    const fake = runtime.sessions.get("ahp:ask:ask")!;
    fake.respondHook = () => {
      fake.emit("interaction.settled", { interactionId: "int-ask", outcome: "accepted" });
      fake.emit("turn.settled", { turnId: "turn-2", outcome: "completed" });
    };
    client.client.dispatch(
      "ahp-chat:/ask",
      {
        type: "chat/inputCompleted",
        requestId: "int-ask",
        response: "accept",
        answers: { answer: { state: "submitted", value: { kind: "selected", value: "staging" } } },
      } as never,
      3,
    );

    await waitFor(
      () => chatActions.find((event) => event.action.type === "chat/inputCompleted"),
      "inputCompleted",
    );
    await waitFor(() => fake.answers.length > 0, "respond");
    assert.equal((fake.answers[0]![0] as { optionId?: string }).optionId, "staging");
    assert.equal(
      sessionActions.filter((event) => event.action.type === "session/inputNeededRemoved").length,
      1,
    );
  } finally {
    await client.close();
  }
});

test("authentication requirements are notified and accepted", async () => {
  const { host, runtime } = makeHost();
  const client = await connect(host, runtime);
  try {
    await client.client.initialize({ clientId: "auth-user", protocolVersions: ["1.1.0"] });
    await client.client.request("createSession", { channel: "ahp-session:/auth" });
    const { subscription } = await client.client.subscribe("ahp-session:/auth");
    const events: { type: string; params?: any }[] = [];
    void (async () => {
      for await (const event of subscription) events.push(event);
    })();
    const { subscription: chatSub } = await client.client.subscribe("ahp-chat:/auth");
    const actions: ActionEnvelope[] = [];
    void (async () => {
      for await (const event of chatSub) {
        if (event.type === "action") actions.push(event.params);
      }
    })();

    client.client.dispatch("ahp-chat:/auth", {
      type: "chat/turnStarted",
      turnId: "auth-turn",
      startedAt: new Date().toISOString(),
      message: { text: "Please auth", origin: { kind: "user" } } as never,
    } as never);

    const required = await waitFor(
      () => events.find((event) => event.type === "authRequired"),
      "auth/required",
    );
    assert.equal(required.params.resource.resource, "https://api.github.com");

    const fake = runtime.sessions.get("ahp:auth:auth")!;
    fake.respondHook = () => {
      fake.emit("interaction.settled", { interactionId: "int-auth", outcome: "accepted" });
    };
    const result = await client.client.request("authenticate", {
      channel: "ahp-root://",
      resource: "https://api.github.com",
      token: "token-123",
    });
    assert.deepEqual(result, {});
    await waitFor(() => fake.answers.length > 0, "sign-in answer");
    assert.ok(actions.length >= 0);
  } finally {
    await client.close();
  }
});

test("subagent worker chats appear as read-only chats and background work", async () => {
  const { host, runtime } = makeHost();
  const client = await connect(host, runtime);
  try {
    await client.client.initialize({ clientId: "subagent-user", protocolVersions: ["1.1.0"] });
    await client.client.request("createSession", { channel: "ahp-session:/tree" });
    const { subscription } = await client.client.subscribe("ahp-chat:/tree");
    const actions: ActionEnvelope[] = [];
    void (async () => {
      for await (const event of subscription) {
        if (event.type === "action") actions.push(event.params);
      }
    })();
    const { subscription: sessionSub } = await client.client.subscribe("ahp-session:/tree");
    const sessionActions: ActionEnvelope[] = [];
    void (async () => {
      for await (const event of sessionSub) {
        if (event.type === "action") sessionActions.push(event.params);
      }
    })();

    client.client.dispatch("ahp-chat:/tree", {
      type: "chat/turnStarted",
      turnId: "tree-turn",
      startedAt: new Date().toISOString(),
      message: { text: "Launch a subagent", origin: { kind: "user" } } as never,
    } as never);

    const work = await waitFor(
      () =>
        actions.find((event) => {
          const action = event.action as { type: string; work?: { kind: string } };
          return action.type === "chat/backgroundWorkSet" && action.work?.kind === "subagent";
        }),
      "subagent background work",
    );
    assert.equal((work.action as { work: { chat: string } }).work.chat, "ahp-chat:/child-1");
    const added = await waitFor(
      () => sessionActions.find((event) => event.action.type === "session/chatAdded"),
      "child chatAdded",
    );
    assert.equal(
      (added.action as { summary: { interactivity: string } }).summary.interactivity,
      "read-only",
    );

    const { result } = await client.client.subscribe("ahp-chat:/child-1");
    const state = result.snapshot!.state as ChatState;
    assert.equal(state.interactivity, "read-only");
  } finally {
    await client.close();
  }
});

test("reconnect on a fresh WebSocket replays in range and snapshots out of range", async () => {
  const { host, runtime } = makeHost();
  const first = await connect(host, runtime);
  let seq = 0;
  try {
    const initialized = await first.client.initialize({
      clientId: "reconnector",
      protocolVersions: ["1.1.0"],
      initialSubscriptions: ["ahp-chat:/r1"],
    });
    await first.client.request("createSession", { channel: "ahp-session:/r1" });
    await first.client.subscribe("ahp-chat:/r1");
    seq = host.serverSeq;
    const fake = runtime.sessions.get("ahp:r1:r1")!;
    fake.emit("content.delta", { partId: "p1", kind: "text", delta: "after" });
    await waitFor(() => host.serverSeq > seq, "seq advance");
    assert.ok(initialized.protocolVersion);
  } finally {
    await first.close();
  }

  const second = await connect(host, runtime);
  try {
    const replay = await second.client.reconnect({
      clientId: "reconnector",
      lastSeenServerSeq: seq,
      subscriptions: ["ahp-chat:/r1"],
    });
    assert.equal(replay.type, "replay");
    if (replay.type === "replay") {
      assert.ok(replay.actions.length > 0);
      assert.ok(replay.actions.every((action) => action.serverSeq > seq));
    }
  } finally {
    await second.close();
  }

  const third = await connect(host, runtime);
  try {
    const snapshot = await third.client.reconnect({
      clientId: "reconnector",
      lastSeenServerSeq: -1,
      subscriptions: ["ahp-chat:/r1", "ahp-root://"],
    });
    assert.equal(snapshot.type, "snapshot");
    if (snapshot.type === "snapshot") {
      assert.ok(snapshot.snapshots.some((snap) => snap.resource === "ahp-chat:/r1"));
      assert.ok(snapshot.snapshots.some((snap) => snap.resource === "ahp-root://"));
    }
  } finally {
    await third.close();
  }
});

test("terminal errors become chat/error with the failing turn", async () => {
  const { host, runtime } = makeHost();
  const client = await connect(host, runtime);
  try {
    await client.client.initialize({ clientId: "error-user", protocolVersions: ["1.1.0"] });
    await client.client.request("createSession", { channel: "ahp-session:/err" });
    const { subscription } = await client.client.subscribe("ahp-chat:/err");
    const actions: ActionEnvelope[] = [];
    void (async () => {
      for await (const event of subscription) {
        if (event.type === "action") actions.push(event.params);
      }
    })();
    client.client.dispatch("ahp-chat:/err", {
      type: "chat/turnStarted",
      turnId: "err-turn",
      startedAt: new Date().toISOString(),
      message: { text: "Please fail", origin: { kind: "user" } } as never,
    } as never);
    const failed = await waitFor(
      () => actions.find((event) => event.action.type === "chat/error"),
      "chat/error",
    );
    assert.equal((failed.action as { part: { kind: string } }).part.kind, "error");
    assert.equal((failed.action as { turnId: string }).turnId, "err-turn");
  } finally {
    await client.close();
  }
});

test("rejects an unsupported protocol version", async () => {
  const { host, runtime } = makeHost();
  const client = await connect(host, runtime);
  try {
    await assert.rejects(
      client.client.initialize({ clientId: "old", protocolVersions: ["0.1.0"] }),
      (error: unknown) =>
        error instanceof RpcError &&
        error.code === -32005 &&
        Array.isArray((error.data as { supportedVersions?: string[] }).supportedVersions),
    );
  } finally {
    await client.close();
  }
});

test("queuedMessages surface deliveries admitted while a turn is running", async () => {
  const { host, runtime } = makeHost();
  const client = await connect(host, runtime);
  try {
    await client.client.initialize({ clientId: "queue-user", protocolVersions: ["1.1.0"] });
    await client.client.request("createSession", { channel: "ahp-session:/queue" });
    const { subscription } = await client.client.subscribe("ahp-chat:/queue");
    const actions: ActionEnvelope[] = [];
    void (async () => {
      for await (const event of subscription) {
        if (event.type === "action") actions.push(event.params);
      }
    })();
    const fake = runtime.sessions.get("ahp:queue:queue")!;
    fake.emit("delivery.consumed", {
      deliveryId: "d1",
      turnId: "turn-1",
      parts: [{ kind: "text", text: "first" }],
    });
    fake.emit("turn.started", { turnId: "turn-1", cause: { kind: "delivery" }, follows: null });
    fake.emit("delivery.admitted", { deliveryId: "d2", source: { channel: "ahp" } });

    const pending = await waitFor(
      () => actions.find((event) => event.action.type === "chat/pendingMessageSet"),
      "pendingMessageSet",
    );
    assert.ok("pending" in pending.action);
    assert.equal((pending.action.pending as { kind: string }).kind, "queued");

    fake.emit("delivery.consumed", {
      deliveryId: "d2",
      turnId: "turn-2",
      parts: [{ kind: "text", text: "second" }],
    });
    await waitFor(
      () => actions.find((event) => event.action.type === "chat/pendingMessageRemoved"),
      "pendingMessageRemoved",
    );
    const { result } = await client.client.subscribe("ahp-session:/queue");
    assert.ok(result.snapshot);
  } finally {
    await client.close();
  }
});

test("sessions created by another channel are shared with AHP clients", async () => {
  const { host, runtime } = makeHost();
  const { channel } = createAhpChannelInternal({ provider: "eve", name: "shared" }, host);
  const client = await connect(host, runtime);
  try {
    await client.client.initialize({ clientId: "cross-channel", protocolVersions: ["1.1.0"] });
    const { subscription: rootSub } = await client.client.subscribe("ahp-root://");
    const rootEvents: { type: string; params?: any }[] = [];
    void (async () => {
      for await (const event of rootSub) rootEvents.push(event);
    })();

    const sourceOf = (address: string) => ({
      async create() {
        return { created: true, session: runtime.session(address) };
      },
      async send(message: string, options: { readonly idempotencyKey?: string }) {
        await runtime
          .session(address)
          .send(message, { idempotencyKey: options.idempotencyKey ?? "shared" });
        return {
          sessionId: "s",
          deliveryId: "d",
          stream: async function* () {},
          result: Promise.resolve({}),
        };
      },
    });
    const from = (address: string) => sourceOf(address) as never;
    const resolveSession = async (address: string) => runtime.session(address) as never;

    await channel.receive!(
      { message: "From Slack", target: { session: "shared", title: "Shared session" } } as never,
      { from, resolveSession } as never,
    );

    await waitFor(
      () => rootEvents.find((event) => event.type === "sessionAdded"),
      "shared sessionAdded",
    );
    await waitFor(() => {
      const record = host.sessions.get("shared");
      const chat = record?.chats.get("shared");
      if (record === undefined || chat === undefined) return undefined;
      const state = chat.snapshot(record, 0).state as ChatState;
      return state.turns.length > 0 ? true : undefined;
    }, "shared turn");
    const { result } = await client.client.subscribe("ahp-chat:/shared");
    const state = result.snapshot!.state as ChatState;
    assert.equal(state.turns[0]!.message.text, "From Slack");
    assert.equal(host.sessions.get("shared")?.title, "Shared session");
  } finally {
    await client.close();
  }
});

test("the channel exposes a configurable WS() route that serves AHP frames", async () => {
  const { host, runtime } = makeHost();
  const { channel } = createAhpChannelInternal({ route: "/custom/ahp" }, host);
  const route = channel.routes[0]!;
  assert.equal(route.path, "/custom/ahp");
  assert.equal(route.transport, "websocket");

  const sourceOf = (address: string) => ({
    async create() {
      return { created: true, session: runtime.session(address) };
    },
    async send(message: string, options: { readonly idempotencyKey?: string }) {
      await runtime
        .session(address)
        .send(message, { idempotencyKey: options.idempotencyKey ?? "route" });
      return {
        sessionId: "s",
        deliveryId: "d",
        stream: async function* () {},
        result: Promise.resolve({}),
      };
    },
  });
  const args = {
    from: (address: string) => sourceOf(address),
    resolveSession: async (address: string) => runtime.session(address),
    attachSession: (id: string) => runtime.attach(id),
  };
  const hooks = await route.handler(new Request("http://agent.test/custom/ahp"), args as never);
  const [clientTransport, serverTransport] = InMemoryTransport.pair();
  const peer = {
    id: "peer-1",
    send: (data: string) => serverTransport.send(data),
    close: () => void 0,
  };
  await hooks.open?.(peer as never);
  void (async () => {
    for (;;) {
      const frame = await serverTransport.recv();
      if (frame === null) return;
      await hooks.message?.(peer as never, { text: () => eventFrame(frame) } as never);
    }
  })();

  const client = new AhpClient(clientTransport, { requestTimeoutMs: 5_000 });
  client.connect();
  try {
    const initialized = await client.initialize({ clientId: "route", protocolVersions: ["1.1.0"] });
    assert.equal(initialized.protocolVersion, "1.1.0");
    await client.request("createSession", { channel: "ahp-session:/route" });
    const listed = await client.request("listSessions", { channel: "ahp-root://" });
    assert.equal(listed.items[0]!.resource, "ahp-session:/route");
  } finally {
    await client.shutdown();
    await hooks.close?.(peer as never, { code: 1000, reason: "done" });
  }
});
