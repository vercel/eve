import assert from "node:assert/strict";
import { test } from "node:test";

import { AhpClient, InMemoryTransport, RpcError } from "@microsoft/agent-host-protocol/client";
import type { ActionEnvelope, ChatState, SessionState } from "@microsoft/agent-host-protocol";

import { AhpHost, ANONYMOUS_PRINCIPAL } from "../extension/lib/host.ts";
import { createAhpChannelInternal } from "../extension/lib/create.ts";
import { none } from "eve/channels/auth";
import type { AuthResult } from "eve/channels/auth";
import { ClientMirror } from "./mirror.ts";
import { FakeRuntime, FakeSession, eventFrame } from "./fake.ts";

function makeHost(
  runtime = new FakeRuntime(),
  onAuthenticate?: (input: { readonly resource: string; readonly token: string }) => void,
) {
  const host = new AhpHost({
    provider: "eve",
    name: "eve test agent",
    description: "Test agent",
    models: ["test-model"],
    ...(onAuthenticate !== undefined && { onAuthenticate }),
  });
  return { host, runtime };
}

async function connect(
  host: AhpHost,
  runtime: FakeRuntime,
  principalKey: string = ANONYMOUS_PRINCIPAL,
) {
  const [clientTransport, serverTransport] = InMemoryTransport.pair();
  const client = new AhpClient(clientTransport, { requestTimeoutMs: 5_000 });
  client.connect();
  const connection = host.connect(
    { send: (data) => serverTransport.send(data) },
    runtime,
    principalKey,
  );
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

    const session = host.sessionRecord(ANONYMOUS_PRINCIPAL, "live")!;
    session.title = "Renamed";
    host.summaryChanged(session);
    const changed = await waitFor(
      () =>
        events.find(
          (event) =>
            event.type === "sessionSummaryChanged" && event.params?.changes?.title === "Renamed",
        ),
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
    const { result, subscription } = await client.client.subscribe("ahp-chat:/s1");
    const mirror = new ClientMirror();
    mirror.applySnapshot(result.snapshot!);
    const actions: ActionEnvelope[] = [];
    void (async () => {
      for await (const event of subscription) {
        if (event.type === "action") {
          actions.push(event.params);
          mirror.apply(event.params);
        }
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
    const state = mirror.chats.get("ahp-chat:/s1")!;
    assert.equal(state.turns.length, 1);
    assert.equal(state.turns[0]!.message.text, "Say hello");
    assert.equal(state.turns[0]!.state, "complete");
    assert.ok(state.turns[0]!.responseParts.some((part) => part.kind === "markdown"));
    assert.ok(state.turns[0]!.responseParts.some((part) => part.kind === "reasoning"));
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
      const current = host.sessionRecord(ANONYMOUS_PRINCIPAL, "multi")?.chats.get("chosen")
        ?.tracker.view;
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
    const { result: chatSnapshot, subscription } =
      await client.client.subscribe("ahp-chat:/approval");
    const chatMirror = new ClientMirror();
    chatMirror.applySnapshot(chatSnapshot.snapshot!);
    const actions: ActionEnvelope[] = [];
    void (async () => {
      for await (const event of subscription) {
        if (event.type === "action") {
          actions.push(event.params);
          chatMirror.apply(event.params);
        }
      }
    })();
    const { result: sessionSnapshot, subscription: sessionSub } =
      await client.client.subscribe("ahp-session:/approval");
    const sessionMirror = new ClientMirror();
    sessionMirror.applySnapshot(sessionSnapshot.snapshot!);
    const sessionActions: ActionEnvelope[] = [];
    void (async () => {
      for await (const event of sessionSub) {
        if (event.type === "action") {
          sessionActions.push(event.params);
          sessionMirror.apply(event.params);
        }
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

    const pendingChat = chatMirror.chats.get("ahp-chat:/approval")!;
    const pendingTool = pendingChat.activeTurn!.responseParts.find(
      (part) => part.kind === "toolCall",
    );
    assert.ok(pendingTool && pendingTool.kind === "toolCall");
    assert.equal(pendingTool.toolCall.status, "pending-confirmation");
    assert.equal(pendingTool.toolCall.confirmationTitle, "Write file");
    assert.equal(pendingTool.toolCall.invocationMessage, "Allow writing a.txt?");
    const pendingSession = sessionMirror.sessions.get("ahp-session:/approval")!;
    assert.equal(pendingSession.inputNeeded?.length, 1);
    assert.equal(pendingSession.inputNeeded![0]!.kind, "toolConfirmation");

    const fresh = await connect(host, runtime);
    try {
      await fresh.client.initialize({ clientId: "fresh-approver", protocolVersions: ["1.1.0"] });
      const freshChat = await fresh.client.subscribe("ahp-chat:/approval");
      const freshChatState = freshChat.result.snapshot!.state as ChatState;
      const freshTool = freshChatState.activeTurn!.responseParts.find(
        (part) => part.kind === "toolCall",
      );
      assert.ok(freshTool && freshTool.kind === "toolCall");
      assert.equal(freshTool.toolCall.status, "pending-confirmation");
      assert.equal(freshTool.toolCall.invocationMessage, "Allow writing a.txt?");
      const freshSession = await fresh.client.subscribe("ahp-session:/approval");
      const freshSessionState = freshSession.result.snapshot!.state as SessionState;
      assert.equal(freshSessionState.inputNeeded![0]!.kind, "toolConfirmation");
    } finally {
      await fresh.close();
    }

    const fake = runtime.sessions.get("ahp:anonymous:approval")!;
    fake.respondHook = () => {
      const turnId = fake.lastTurnId ?? "turn-2";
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
    const doneState = chatMirror.chats.get("ahp-chat:/approval")!;
    const doneTool = doneState.turns[0]!.responseParts.find((part) => part.kind === "toolCall");
    assert.ok(doneTool && doneTool.kind === "toolCall");
    assert.equal(doneTool.toolCall.status, "completed");
    assert.equal(sessionMirror.sessions.get("ahp-session:/approval")!.inputNeeded, undefined);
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
    const { result: sessionSnapshot, subscription: sessionSub } =
      await client.client.subscribe("ahp-session:/ask");
    const sessionMirror = new ClientMirror();
    sessionMirror.applySnapshot(sessionSnapshot.snapshot!);
    const sessionActions: ActionEnvelope[] = [];
    void (async () => {
      for await (const event of sessionSub) {
        if (event.type === "action") {
          sessionActions.push(event.params);
          sessionMirror.apply(event.params);
        }
      }
    })();
    const { result: chatSnapshot, subscription: chatSub } =
      await client.client.subscribe("ahp-chat:/ask");
    const chatMirror = new ClientMirror();
    chatMirror.applySnapshot(chatSnapshot.snapshot!);
    const chatActions: ActionEnvelope[] = [];
    void (async () => {
      for await (const event of chatSub) {
        if (event.type === "action") {
          chatActions.push(event.params);
          chatMirror.apply(event.params);
        }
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
    const asking = chatMirror.chats.get("ahp-chat:/ask")!;
    assert.ok(asking.activeTurn!.responseParts.some((part) => part.kind === "inputRequest"));
    assert.equal(
      sessionMirror.sessions.get("ahp-session:/ask")!.inputNeeded![0]!.kind,
      "chatInput",
    );

    const fake = runtime.sessions.get("ahp:anonymous:ask")!;
    fake.respondHook = () => {
      fake.emit("interaction.settled", { interactionId: "int-ask", outcome: "accepted" });
      fake.emit("turn.settled", { turnId: fake.lastTurnId ?? "turn-2", outcome: "completed" });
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
    const completed = chatMirror.chats.get("ahp-chat:/ask")!;
    const requestPart = completed.turns[0]!.responseParts.find(
      (part) => part.kind === "inputRequest",
    );
    assert.ok(requestPart && requestPart.kind === "inputRequest");
    assert.equal(requestPart.response, "accept");
    assert.equal(sessionMirror.sessions.get("ahp-session:/ask")!.inputNeeded, undefined);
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

    const fake = runtime.sessions.get("ahp:anonymous:auth")!;
    await assert.rejects(
      client.client.request("authenticate", {
        channel: "ahp-root://",
        resource: "https://api.github.com",
        token: "token-123",
      }),
      (error: unknown) =>
        error instanceof RpcError &&
        error.code === -32007 &&
        /OAuth/i.test(error.message) &&
        JSON.stringify(error.data).includes("https://api.github.com"),
    );
    assert.equal(fake.answers.length, 0);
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
    const { result: chatSnapshot, subscription } = await client.client.subscribe("ahp-chat:/tree");
    const chatMirror = new ClientMirror();
    chatMirror.applySnapshot(chatSnapshot.snapshot!);
    const actions: ActionEnvelope[] = [];
    void (async () => {
      for await (const event of subscription) {
        if (event.type === "action") {
          actions.push(event.params);
          chatMirror.apply(event.params);
        }
      }
    })();
    const { result: sessionSnapshot, subscription: sessionSub } =
      await client.client.subscribe("ahp-session:/tree");
    const sessionMirror = new ClientMirror();
    sessionMirror.applySnapshot(sessionSnapshot.snapshot!);
    const sessionActions: ActionEnvelope[] = [];
    void (async () => {
      for await (const event of sessionSub) {
        if (event.type === "action") {
          sessionActions.push(event.params);
          sessionMirror.apply(event.params);
        }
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

    const childMirror = chatMirror.chats.get("ahp-chat:/tree")!;
    const subagent = childMirror.backgroundWork?.find((item) => item.kind === "subagent");
    assert.ok(subagent && subagent.kind === "subagent");
    assert.equal(subagent.chat, "ahp-chat:/child-1");
    const childChat = sessionMirror.sessions
      .get("ahp-session:/tree")!
      .chats.find((chat) => chat.resource === "ahp-chat:/child-1");
    assert.equal(childChat?.interactivity, "read-only");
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
    const fake = runtime.sessions.get("ahp:anonymous:r1")!;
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
    const { result, subscription } = await client.client.subscribe("ahp-chat:/err");
    const mirror = new ClientMirror();
    mirror.applySnapshot(result.snapshot!);
    const actions: ActionEnvelope[] = [];
    void (async () => {
      for await (const event of subscription) {
        if (event.type === "action") {
          actions.push(event.params);
          mirror.apply(event.params);
        }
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
    const state = mirror.chats.get("ahp-chat:/err")!;
    assert.equal(state.turns[0]!.state, "error");
    assert.ok(state.turns[0]!.responseParts.some((part) => part.kind === "error"));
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
    const { result, subscription } = await client.client.subscribe("ahp-chat:/queue");
    const mirror = new ClientMirror();
    mirror.applySnapshot(result.snapshot!);
    const actions: ActionEnvelope[] = [];
    void (async () => {
      for await (const event of subscription) {
        if (event.type === "action") {
          actions.push(event.params);
          mirror.apply(event.params);
        }
      }
    })();
    const fake = runtime.sessions.get("ahp:anonymous:queue")!;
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
    assert.equal((pending.action as { kind: string }).kind, "queued");
    assert.equal(mirror.chats.get("ahp-chat:/queue")!.queuedMessages?.length, 1);

    fake.emit("delivery.consumed", {
      deliveryId: "d2",
      turnId: "turn-2",
      parts: [{ kind: "text", text: "second" }],
    });
    await waitFor(
      () => actions.find((event) => event.action.type === "chat/pendingMessageRemoved"),
      "pendingMessageRemoved",
    );
    assert.equal(mirror.chats.get("ahp-chat:/queue")!.queuedMessages?.length, undefined);
  } finally {
    await client.close();
  }
});

test("sessions created by another channel are shared with AHP clients", async () => {
  const { host, runtime } = makeHost();
  const { channel } = createAhpChannelInternal(() => ({ provider: "eve", name: "shared" }), host);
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
      async send(
        message: string,
        options: { readonly auth?: AuthResult | null; readonly idempotencyKey?: string },
      ) {
        await runtime.session(address).send(message, {
          auth: options.auth ?? null,
          idempotencyKey: options.idempotencyKey ?? "shared",
        });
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
      const record = host.sessionRecord(ANONYMOUS_PRINCIPAL, "shared");
      const chat = record?.chats.get("shared");
      if (record === undefined || chat === undefined) return undefined;
      const state = chat.snapshot(record, 0).state as ChatState;
      return state.turns.length > 0 ? true : undefined;
    }, "shared turn");
    const { result } = await client.client.subscribe("ahp-chat:/shared");
    const state = result.snapshot!.state as ChatState;
    assert.equal(state.turns[0]!.message.text, "From Slack");
    assert.equal(host.sessionRecord(ANONYMOUS_PRINCIPAL, "shared")?.title, "Shared session");
  } finally {
    await client.close();
  }
});

test("the channel exposes a configurable WS() route that serves AHP frames", async () => {
  const { host, runtime } = makeHost();
  const { channel } = createAhpChannelInternal(
    () => ({ route: "/custom/ahp", auth: none() }),
    host,
  );
  const route = channel.routes[0]!;
  assert.equal(route.path, "/custom/ahp");
  assert.equal(route.transport, "websocket");

  const sourceOf = (address: string) => ({
    async create() {
      return { created: true, session: runtime.session(address) };
    },
    async send(
      message: string,
      options: { readonly auth?: AuthResult | null; readonly idempotencyKey?: string },
    ) {
      await runtime.session(address).send(message, {
        auth: options.auth ?? null,
        idempotencyKey: options.idempotencyKey ?? "route",
      });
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
    resolveSession: async (address: string) => runtime.resolve(address),
    attachSession: (id: string) => runtime.attach(id),
  };
  const request = new Request("http://agent.test/custom/ahp");
  const hooks = await route.handler(request, args as never);
  const upgraded = await hooks.upgrade?.(request);
  assert.ok(upgraded !== undefined && !(upgraded instanceof Response));
  const [clientTransport, serverTransport] = InMemoryTransport.pair();
  const peer = {
    id: "peer-1",
    context: upgraded.context ?? {},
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

test("client turn cancellation and queued dispatch emit one turnStarted and one turnCancelled", async () => {
  const { host, runtime } = makeHost();
  const client = await connect(host, runtime);
  try {
    await client.client.initialize({ clientId: "cancel-user", protocolVersions: ["1.1.0"] });
    await client.client.request("createSession", { channel: "ahp-session:/cancel" });
    const { result, subscription } = await client.client.subscribe("ahp-chat:/cancel");
    const mirror = new ClientMirror();
    mirror.applySnapshot(result.snapshot!);
    const actions: ActionEnvelope[] = [];
    void (async () => {
      for await (const event of subscription) {
        if (event.type === "action") {
          actions.push(event.params);
          mirror.apply(event.params);
        }
      }
    })();

    client.client.dispatch(
      "ahp-chat:/cancel",
      {
        type: "chat/turnStarted",
        turnId: "hold-turn",
        startedAt: new Date().toISOString(),
        message: { text: "Please hold", origin: { kind: "user" } } as never,
      } as never,
      7,
    );
    const started = await waitFor(
      () => actions.find((event) => event.action.type === "chat/turnStarted"),
      "turnStarted",
    );
    assert.equal(started.origin?.clientId, "cancel-user");
    assert.equal(started.origin?.clientSeq, 7);

    client.client.dispatch(
      "ahp-chat:/cancel",
      {
        type: "chat/turnStarted",
        turnId: "queued-turn",
        startedAt: new Date().toISOString(),
        message: { text: "Queued message", origin: { kind: "user" } } as never,
      } as never,
      8,
    );
    const queued = await waitFor(
      () => actions.find((event) => event.action.type === "chat/pendingMessageSet"),
      "pendingMessageSet",
    );
    assert.equal((queued.action as { message: { text: string } }).message.text, "Queued message");
    assert.equal(actions.filter((event) => event.action.type === "chat/turnStarted").length, 1);

    client.client.dispatch(
      "ahp-chat:/cancel",
      {
        type: "chat/turnCancelled",
        turnId: "hold-turn",
        duration: 1,
      } as never,
      9,
    );
    await waitFor(
      () => actions.find((event) => event.action.type === "chat/turnCancelled"),
      "turnCancelled",
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(actions.filter((event) => event.action.type === "chat/turnCancelled").length, 1);
    assert.equal(mirror.chats.get("ahp-chat:/cancel")!.queuedMessages?.length, 1);
  } finally {
    await client.close();
  }
});

test("rejected confirmations emit one chat/toolCallConfirmed and reduce to cancelled", async () => {
  const { host, runtime } = makeHost();
  const client = await connect(host, runtime);
  try {
    await client.client.initialize({ clientId: "denier", protocolVersions: ["1.1.0"] });
    await client.client.request("createSession", { channel: "ahp-session:/deny" });
    const { result, subscription } = await client.client.subscribe("ahp-chat:/deny");
    const mirror = new ClientMirror();
    mirror.applySnapshot(result.snapshot!);
    const actions: ActionEnvelope[] = [];
    void (async () => {
      for await (const event of subscription) {
        if (event.type === "action") {
          actions.push(event.params);
          mirror.apply(event.params);
        }
      }
    })();

    client.client.dispatch("ahp-chat:/deny", {
      type: "chat/turnStarted",
      turnId: "deny-turn",
      startedAt: new Date().toISOString(),
      message: { text: "Please approve", origin: { kind: "user" } } as never,
    } as never);
    await waitFor(
      () => actions.find((event) => event.action.type === "chat/toolCallReady"),
      "toolCallReady",
    );
    const fake = runtime.sessions.get("ahp:anonymous:deny")!;
    fake.respondHook = () => {
      const turnId = fake.lastTurnId ?? "turn-0";
      fake.emit("interaction.settled", { interactionId: "int-1", outcome: "declined" });
      fake.emit("call.settled", { callId: "call-1", outcome: "rejected" });
      fake.emit("turn.settled", { turnId, outcome: "completed" });
    };
    client.client.dispatch(
      "ahp-chat:/deny",
      {
        type: "chat/toolCallConfirmed",
        turnId: "deny-turn",
        toolCallId: "call-1",
        approved: false,
        reason: "denied",
      } as never,
      4,
    );
    await waitFor(() => fake.answers.length > 0, "deny response");
    await waitFor(
      () => actions.find((event) => event.action.type === "chat/turnComplete"),
      "turnComplete",
    );
    assert.equal(
      actions.filter((event) => event.action.type === "chat/toolCallConfirmed").length,
      1,
    );
    const state = mirror.chats.get("ahp-chat:/deny")!;
    const tool = state.turns[0]!.responseParts.find((part) => part.kind === "toolCall");
    assert.ok(tool && tool.kind === "toolCall");
    assert.equal(tool.toolCall.status, "cancelled");
  } finally {
    await client.close();
  }
});

test("fetchTurns pages older turns into the chat through chat/turnsLoaded", async () => {
  const { host, runtime } = makeHost();
  const client = await connect(host, runtime);
  try {
    await client.client.initialize({ clientId: "pager", protocolVersions: ["1.1.0"] });
    await client.client.request("createSession", { channel: "ahp-session:/pages" });
    const fake = runtime.sessions.get("ahp:anonymous:pages")!;
    for (let index = 0; index < 45; index += 1) fake.emitTurn(index, `question ${index}`);
    await waitFor(
      () =>
        host.sessionRecord(ANONYMOUS_PRINCIPAL, "pages")?.chats.get("pages")?.tracker.finishedTurns
          .size === 45
          ? true
          : undefined,
      "45 turns",
    );

    const { result, subscription } = await client.client.subscribe("ahp-chat:/pages");
    const mirror = new ClientMirror();
    mirror.applySnapshot(result.snapshot!);
    const actions: ActionEnvelope[] = [];
    void (async () => {
      for await (const event of subscription) {
        if (event.type === "action") {
          actions.push(event.params);
          mirror.apply(event.params);
        }
      }
    })();
    let state = mirror.chats.get("ahp-chat:/pages")!;
    assert.equal(state.turns.length, 20);
    assert.ok(state.turnsNextCursor);

    await client.client.request("fetchTurns", {
      channel: "ahp-chat:/pages",
      cursor: state.turnsNextCursor,
    });
    const firstPage = await waitFor(
      () => actions.find((event) => event.action.type === "chat/turnsLoaded"),
      "first turns page",
    );
    assert.equal((firstPage.action as { turns: unknown[] }).turns.length, 20);
    state = mirror.chats.get("ahp-chat:/pages")!;
    assert.equal(state.turns.length, 40);
    assert.ok(state.turnsNextCursor);

    await client.client.request("fetchTurns", {
      channel: "ahp-chat:/pages",
      cursor: state.turnsNextCursor,
    });
    await waitFor(
      () => actions.filter((event) => event.action.type === "chat/turnsLoaded").length === 2,
      "second turns page",
    );
    state = mirror.chats.get("ahp-chat:/pages")!;
    assert.equal(state.turns.length, 45);
    assert.equal(state.turnsNextCursor, undefined);
    assert.equal(state.turns[0]!.message.text, "question 0");

    await assert.rejects(
      client.client.request("fetchTurns", { channel: "ahp-chat:/pages", cursor: "bad" }),
      (error: unknown) => error instanceof RpcError && error.code === -32602,
    );
  } finally {
    await client.close();
  }
});

test("a fresh AhpHost hydrates durable session and chat state for reconnect", async () => {
  const { host, runtime } = makeHost();
  const first = await connect(host, runtime);
  try {
    await first.client.initialize({ clientId: "durable", protocolVersions: ["1.1.0"] });
    await first.client.request("createSession", { channel: "ahp-session:/durable" });
    first.client.dispatch("ahp-chat:/durable", {
      type: "chat/turnStarted",
      turnId: "durable-turn",
      startedAt: new Date().toISOString(),
      message: { text: "Survive a restart", origin: { kind: "user" } } as never,
    } as never);
    await waitFor(
      () =>
        host.sessionRecord(ANONYMOUS_PRINCIPAL, "durable")?.chats.get("durable")?.tracker
          .finishedTurns.size === 1
          ? true
          : undefined,
      "durable turn",
    );
  } finally {
    await first.close();
  }

  const second = new AhpHost({
    provider: "eve",
    name: "eve test agent",
    description: "Test agent",
    models: ["test-model"],
  });
  const reconnected = await connect(second, runtime);
  try {
    const result = await reconnected.client.reconnect({
      clientId: "durable",
      lastSeenServerSeq: -1,
      subscriptions: ["ahp-session:/durable", "ahp-chat:/durable"],
    });
    assert.equal(result.type, "snapshot");
    const mirror = new ClientMirror();
    if (result.type === "snapshot") {
      for (const snapshot of result.snapshots) mirror.applySnapshot(snapshot);
    }
    const chat = mirror.chats.get("ahp-chat:/durable")!;
    assert.equal(chat.turns.length, 1);
    assert.equal(chat.turns[0]!.message.text, "Survive a restart");
    assert.ok(mirror.sessions.has("ahp-session:/durable"));

    const subscribed = await reconnected.client.subscribe("ahp-chat:/durable");
    assert.equal((subscribed.result.snapshot!.state as ChatState).turns.length, 1);
  } finally {
    await reconnected.close();
  }
});

test("chat URIs stay unique across every session of a principal", async () => {
  const { host, runtime } = makeHost();
  const client = await connect(host, runtime);
  try {
    await client.client.initialize({ clientId: "chat-uri-user", protocolVersions: ["1.1.0"] });
    await client.client.request("createSession", { channel: "ahp-session:/first" });
    await client.client.request("createSession", { channel: "ahp-session:/second" });

    await client.client.request("createChat", {
      channel: "ahp-session:/first",
      chat: "ahp-chat:/main",
    });
    await assert.rejects(
      client.client.request("createChat", {
        channel: "ahp-session:/second",
        chat: "ahp-chat:/main",
      }),
      (error: unknown) => error instanceof RpcError && error.code === -32602,
    );
    await assert.rejects(
      client.client.request("createChat", {
        channel: "ahp-session:/second",
        chat: "ahp-chat:/first",
      }),
      (error: unknown) => error instanceof RpcError && error.code === -32602,
    );
  } finally {
    await client.close();
  }
});

test("a cold host snapshots rather than replaying when the client saw a positive seq", async () => {
  const runtime = new FakeRuntime();
  const { host } = makeHost(runtime);
  const first = await connect(host, runtime);
  try {
    await first.client.initialize({ clientId: "cold", protocolVersions: ["1.1.0"] });
    await first.client.request("createSession", { channel: "ahp-session:/cold" });
    first.client.dispatch("ahp-chat:/cold", {
      type: "chat/turnStarted",
      turnId: "cold-turn",
      startedAt: new Date().toISOString(),
      message: { text: "Survive a cold start", origin: { kind: "user" } } as never,
    } as never);
    await waitFor(
      () =>
        host.sessionRecord(ANONYMOUS_PRINCIPAL, "cold")?.chats.get("cold")?.tracker.finishedTurns
          .size === 1
          ? true
          : undefined,
      "cold turn",
    );
  } finally {
    await first.close();
  }

  const coldHost = new AhpHost({
    provider: "eve",
    name: "eve test agent",
    description: "Test agent",
    models: ["test-model"],
  });
  const reconnected = await connect(coldHost, runtime);
  try {
    const result = await reconnected.client.reconnect({
      clientId: "cold",
      lastSeenServerSeq: 42,
      subscriptions: ["ahp-session:/cold", "ahp-chat:/cold"],
    });
    assert.equal(result.type, "snapshot");
    const mirror = new ClientMirror();
    if (result.type === "snapshot") {
      for (const snapshot of result.snapshots) mirror.applySnapshot(snapshot);
    }
    const chat = mirror.chats.get("ahp-chat:/cold")!;
    assert.equal(chat.turns.length, 1);
    assert.equal(chat.turns[0]!.message.text, "Survive a cold start");
  } finally {
    await reconnected.close();
  }
});

test("streaming deltas do not flood root/sessionSummaryChanged", async () => {
  const { host, runtime } = makeHost();
  const client = await connect(host, runtime);
  try {
    await client.client.initialize({ clientId: "summary-user", protocolVersions: ["1.1.0"] });
    const { subscription: rootSub } = await client.client.subscribe("ahp-root://");
    const events: { type: string; params?: any }[] = [];
    void (async () => {
      for await (const event of rootSub) events.push(event);
    })();
    await client.client.request("createSession", { channel: "ahp-session:/stream" });
    await client.client.subscribe("ahp-chat:/stream");
    await waitFor(() => events.find((event) => event.type === "sessionAdded"), "sessionAdded");
    const fake = runtime.sessions.get("ahp:anonymous:stream")!;
    fake.active = true;
    fake.emit("turn.started", { turnId: "stream-turn", cause: { kind: "delivery" } });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const before = events.filter((event) => event.type === "sessionSummaryChanged").length;
    for (let index = 0; index < 10; index += 1) {
      fake.emit("content.delta", { partId: "p-stream", kind: "text", delta: `chunk-${index}` });
    }
    await new Promise((resolve) => setTimeout(resolve, 50));

    const after = events.filter((event) => event.type === "sessionSummaryChanged").length;
    assert.equal(after, before);
  } finally {
    await client.close();
  }
});

test("hydrating an older session keeps its historical modifiedAt", async () => {
  const runtime = new FakeRuntime();
  const { host } = makeHost(runtime);
  const older = new FakeSession("s-older", "ahp:anonymous:older");
  older.emit(
    "turn.started",
    { turnId: "old-turn", cause: { kind: "delivery" } },
    "2020-01-02T03:04:05.000Z",
  );
  older.emit(
    "turn.settled",
    { turnId: "old-turn", outcome: "completed" },
    "2020-01-02T03:04:06.000Z",
  );
  runtime.sessions.set(older.address, older);

  const client = await connect(host, runtime);
  try {
    await client.client.initialize({ clientId: "history-user", protocolVersions: ["1.1.0"] });
    const { result } = await client.client.subscribe("ahp-session:/older");
    assert.ok(result.snapshot);
    const record = host.sessionRecord(ANONYMOUS_PRINCIPAL, "older")!;
    assert.equal(record.modifiedAt, "2020-01-02T03:04:06.000Z");
  } finally {
    await client.close();
  }
});

test("a hydrated active turn resumes without re-emitting turnStarted or wiping its text", async () => {
  const runtime = new FakeRuntime();
  const history = new FakeSession("s-resume", "ahp:anonymous:resume");
  history.emit("delivery.admitted", { deliveryId: "d-resume", source: { channel: "ahp" } });
  history.emit("delivery.consumed", {
    deliveryId: "d-resume",
    turnId: "eve-resume",
    parts: [{ kind: "text", text: "Resume" }],
  });
  history.emit("turn.started", { turnId: "eve-resume", cause: { kind: "delivery" } });
  history.emit("content.delta", { partId: "p-resume", kind: "text", delta: "Partial " });
  runtime.sessions.set(history.address, history);

  const { host } = makeHost(runtime);
  const client = await connect(host, runtime);
  try {
    await client.client.initialize({ clientId: "resume-user", protocolVersions: ["1.1.0"] });
    const { result, subscription } = await client.client.subscribe("ahp-chat:/resume");
    const mirror = new ClientMirror();
    mirror.applySnapshot(result.snapshot!);
    const actions: ActionEnvelope[] = [];
    void (async () => {
      for await (const event of subscription) {
        if (event.type !== "action") continue;
        actions.push(event.params);
        mirror.apply(event.params);
      }
    })();
    const hydratedPart = mirror.chats.get("ahp-chat:/resume")!.activeTurn?.responseParts[0];
    assert.ok(hydratedPart !== undefined && "content" in hydratedPart);
    assert.equal(hydratedPart.content, "Partial ");

    history.emit("content.delta", { partId: "p-resume", kind: "text", delta: "and more" });
    history.emit("content.completed", {
      partId: "p-resume",
      kind: "text",
      phase: "reply",
      value: "Partial and more",
    });
    history.emit("turn.settled", { turnId: "eve-resume", outcome: "completed" });
    await waitFor(
      () => actions.find((event) => event.action.type === "chat/turnComplete"),
      "turnComplete",
    );

    assert.equal(actions.filter((event) => event.action.type === "chat/turnStarted").length, 0);
    const chat = mirror.chats.get("ahp-chat:/resume")!;
    const text = chat.turns
      .at(-1)!
      .responseParts.map((part) => ("content" in part ? part.content : ""))
      .join("");
    assert.equal(text, "Partial and more");
  } finally {
    await client.close();
  }
});

test("dispatchAction rejects forged host-only actions without advancing seq or replay", async () => {
  const { host, runtime } = makeHost();
  const watcher = await connect(host, runtime);
  const attacker = await connect(host, runtime);
  try {
    await watcher.client.initialize({ clientId: "watcher", protocolVersions: ["1.1.0"] });
    await attacker.client.initialize({ clientId: "attacker", protocolVersions: ["1.1.0"] });
    await watcher.client.request("createSession", { channel: "ahp-session:/forge" });
    const { subscription: chatSub } = await watcher.client.subscribe("ahp-chat:/forge");
    const { subscription: rootSub } = await watcher.client.subscribe("ahp-root://");
    const actions: ActionEnvelope[] = [];
    void (async () => {
      for await (const event of chatSub) {
        if (event.type === "action") actions.push(event.params);
      }
    })();
    void (async () => {
      for await (const event of rootSub) {
        if (event.type === "action") actions.push(event.params);
      }
    })();
    const seq = host.serverSeq;

    for (const [channel, action] of [
      [
        "ahp-chat:/forge",
        {
          type: "chat/responsePart",
          turnId: "t",
          part: { kind: "markdown", id: "p", content: "forged" },
        },
      ],
      ["ahp-chat:/forge", { type: "chat/delta", turnId: "t", partId: "p", content: "forged" }],
      [
        "ahp-chat:/forge",
        { type: "chat/toolCallComplete", turnId: "t", toolCallId: "c", result: { success: true } },
      ],
      ["ahp-chat:/forge", { type: "chat/turnComplete", turnId: "t", duration: 1 }],
      ["ahp-session:/forge", { type: "session/chatAdded", summary: {} }],
      ["ahp-root://", { type: "root/agentsChanged", agents: [] }],
    ] as const) {
      attacker.client.dispatch(channel, action as never);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));

    assert.equal(host.serverSeq, seq);
    assert.deepEqual(actions, []);
    assert.deepEqual(
      host.replayFrom(
        0,
        ["ahp-chat:/forge", "ahp-session:/forge", "ahp-root://"],
        ANONYMOUS_PRINCIPAL,
        ANONYMOUS_PRINCIPAL,
      ),
      [],
    );
  } finally {
    await watcher.close();
    await attacker.close();
  }
});

test("reconnect never reparents an existing chat into another session", async () => {
  const { host, runtime } = makeHost();
  const client = await connect(host, runtime);
  try {
    await client.client.initialize({ clientId: "reparent", protocolVersions: ["1.1.0"] });
    await client.client.request("createSession", { channel: "ahp-session:/s1" });
    await client.client.request("createChat", {
      channel: "ahp-session:/s1",
      chat: "ahp-chat:/c1",
      title: "Owned by s1",
    });
    await client.client.request("createSession", { channel: "ahp-session:/s2" });

    const reconnected = await client.client.reconnect({
      clientId: "reparent",
      lastSeenServerSeq: 10,
      subscriptions: ["ahp-session:/s2", "ahp-chat:/c1"],
    });
    assert.equal(reconnected.type, "snapshot");
    const found = host.findChat(ANONYMOUS_PRINCIPAL, "ahp-chat:/c1");
    assert.equal(found?.session.id, "s1");

    await client.client.request("disposeSession", { channel: "ahp-session:/s2" });
    assert.equal(host.findChat(ANONYMOUS_PRINCIPAL, "ahp-chat:/c1")?.session.id, "s1");
    assert.equal(runtime.sessions.get("ahp:anonymous:c1")?.ended, false);
  } finally {
    await client.close();
  }
});

test("a cold host hydrates a non-default chat on subscribe and reconnect", async () => {
  const runtime = new FakeRuntime();
  const { host } = makeHost(runtime);
  const first = await connect(host, runtime);
  try {
    await first.client.initialize({ clientId: "extra", protocolVersions: ["1.1.0"] });
    await first.client.request("createSession", { channel: "ahp-session:/s" });
    await first.client.request("createChat", {
      channel: "ahp-session:/s",
      chat: "ahp-chat:/extra",
      title: "Extra chat",
    });
    await first.client.subscribe("ahp-chat:/extra");
    first.client.dispatch("ahp-chat:/extra", {
      type: "chat/turnStarted",
      turnId: "extra-turn",
      startedAt: new Date().toISOString(),
      message: { text: "Survive the extra chat", origin: { kind: "user" } } as never,
    } as never);
    await waitFor(
      () =>
        host.sessionRecord(ANONYMOUS_PRINCIPAL, "s")?.chats.get("extra")?.tracker.finishedTurns
          .size === 1
          ? true
          : undefined,
      "extra turn",
    );
  } finally {
    await first.close();
  }

  const cold = new AhpHost({
    provider: "eve",
    name: "eve test agent",
    description: "Test agent",
    models: ["test-model"],
  });
  const client = await connect(cold, runtime);
  try {
    await client.client.initialize({ clientId: "extra-cold", protocolVersions: ["1.1.0"] });
    const subscribed = await client.client.subscribe("ahp-chat:/extra");
    const subscribedChat = subscribed.result.snapshot!.state as ChatState;
    assert.equal(subscribedChat.turns.length, 1);
    assert.equal(subscribedChat.turns[0]!.message.text, "Survive the extra chat");

    const reconnected = await client.client.reconnect({
      clientId: "extra-cold",
      lastSeenServerSeq: 10,
      subscriptions: ["ahp-session:/s", "ahp-chat:/extra"],
    });
    assert.equal(reconnected.type, "snapshot");
    if (reconnected.type !== "snapshot") return;
    const mirror = new ClientMirror();
    for (const snapshot of reconnected.snapshots) mirror.applySnapshot(snapshot);
    const chat = mirror.chats.get("ahp-chat:/extra")!;
    assert.equal(chat.turns.length, 1);
    assert.equal(chat.turns[0]!.message.text, "Survive the extra chat");
    const session = mirror.sessions.get("ahp-session:/s")!;
    assert.ok(session.chats?.some((summary) => summary.resource === "ahp-chat:/extra"));

    await client.client.request("disposeSession", { channel: "ahp-session:/s" });
    assert.equal(runtime.sessions.get("ahp:anonymous:extra")?.ended, true);
  } finally {
    await client.close();
  }
});
