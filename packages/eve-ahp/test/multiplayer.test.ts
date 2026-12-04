import assert from "node:assert/strict";
import { test } from "node:test";

import { AhpClient, InMemoryTransport, RpcError } from "@microsoft/agent-host-protocol/client";
import type { ActionEnvelope, ChatState, SessionState } from "@microsoft/agent-host-protocol";

import { AhpHost } from "../extension/lib/host.ts";
import { principalKeyOf } from "../extension/lib/multiplayer.ts";
import { createAhpChannelInternal } from "../extension/lib/create.ts";
import ahp from "../extension/extension.ts";
import { none } from "eve/channels/auth";
import type { AuthResult } from "eve/channels/auth";
import { ClientMirror } from "./mirror.ts";
import { FakeRuntime, FakeSession, eventFrame } from "./fake.ts";

interface Frame {
  readonly jsonrpc: string;
  readonly id?: number;
  readonly method?: string;
  readonly params?: unknown;
  readonly result?: unknown;
  readonly error?: unknown;
}

interface Connected {
  readonly client: AhpClient;
  readonly connection: ReturnType<AhpHost["connect"]>;
  readonly sink: Frame[];
  close(): Promise<void>;
}

function authOf(principalId: string, attributes: Record<string, string> = {}): AuthResult {
  return {
    attributes: { displayName: principalId.toUpperCase(), via: "web", ...attributes },
    authenticator: "jwt-hmac",
    issuer: "https://id.test",
    principalId,
    principalType: "user",
    subject: `subject-${principalId}`,
  };
}

const alice = authOf("alice", { workspace: "acme", avatar: "https://img/alice.png" });
const bob = authOf("bob", { workspace: "acme", avatar: "https://img/bob.png" });
const carol = authOf("carol", { workspace: "other" });

function makeHost(
  options: {
    shared?: boolean;
    allowedPrincipals?: (input: {
      readonly principal: { readonly id: string };
      readonly interactionId: string;
      readonly chat: string;
    }) => readonly string[] | undefined;
    onAuthenticate?: (input: {
      readonly resource: string;
      readonly token: string;
      readonly auth?: AuthResult | null;
      readonly principal?: { readonly id: string };
    }) => void;
  } = {},
) {
  const runtime = new FakeRuntime();
  const host = new AhpHost({
    provider: "eve",
    name: "eve multiplayer",
    description: "Multiplayer test agent",
    ...(options.shared !== false && {
      sessionNamespace: (auth: AuthResult) => String(auth.attributes.workspace ?? ""),
    }),
    principalProfile: (auth: AuthResult) => ({ handle: `@${auth.principalId}` }),
    ...(options.onAuthenticate !== undefined && { onAuthenticate: options.onAuthenticate }),
    ...(options.allowedPrincipals !== undefined && {
      allowedPrincipals: options.allowedPrincipals,
    }),
  });
  return { host, runtime };
}

async function connect(host: AhpHost, runtime: FakeRuntime, auth: AuthResult): Promise<Connected> {
  const [clientTransport, serverTransport] = InMemoryTransport.pair();
  const client = new AhpClient(clientTransport, { requestTimeoutMs: 5_000 });
  client.connect();
  const sink: Frame[] = [];
  const connection = host.connect(
    {
      send: (data) => {
        sink.push(JSON.parse(data) as Frame);
        serverTransport.send(data);
      },
    },
    runtime,
    principalKeyOf(auth),
    auth,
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
    sink,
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

function actionFrames(sink: readonly Frame[]): ActionEnvelope[] {
  return sink.flatMap((frame) =>
    frame.method === "action" ? [frame.params as ActionEnvelope] : [],
  );
}

function notifications(sink: readonly Frame[], method: string): Frame[] {
  return sink.filter((frame) => frame.method === method);
}

async function initialize(client: AhpClient, clientId: string) {
  return client.initialize({ clientId, protocolVersions: ["1.1.0"] });
}

function deliveryIndex(runtime: FakeRuntime, session: string, chat: string): FakeSession {
  return runtime.sessions.get(`ahp:acme:${chat}`)!;
}

async function createSharedChat(
  host: AhpHost,
  runtime: FakeRuntime,
  socket: Connected,
  session = "shared",
  chat = "shared",
) {
  await initialize(socket.client, session);
  await socket.client.request("createSession", { channel: `ahp-session:/${session}` });
  if (chat !== session) {
    await socket.client.request("createChat", {
      channel: `ahp-session:/${session}`,
      chat: `ahp-chat:/${chat}`,
      title: "Shared chat",
    });
  }
  return { session, chat };
}

test("handshake advertises the server-derived multi-player identity", async () => {
  const { host, runtime } = makeHost();
  const socket = await connect(host, runtime, alice);
  try {
    const initialized = await initialize(socket.client, "alice-device");
    const multiplayer = initialized._meta?.["x-multiplayer"] as {
      readonly self: Record<string, unknown>;
    };
    assert.deepEqual(multiplayer.self, {
      id: "alice",
      kind: "user",
      handle: "@alice",
      displayName: "ALICE",
      avatar: "https://img/alice.png",
      via: "web",
    });
    assert.equal(initialized.protocolVersion, "1.1.0");
  } finally {
    await socket.close();
  }
});

test("messages and actions carry server-authored attribution, not client input", async () => {
  const { host, runtime } = makeHost();
  const aliceSocket = await connect(host, runtime, alice);
  const bobSocket = await connect(host, runtime, bob);
  try {
    const { session, chat } = await createSharedChat(host, runtime, aliceSocket);
    const chatUri = `ahp-chat:/${chat}`;
    await aliceSocket.client.subscribe(`ahp-session:/${session}`);
    await aliceSocket.client.subscribe(chatUri);
    await bobSocket.client.subscribe(chatUri);

    const fake = { id: "mallory", kind: "user" };
    aliceSocket.client.dispatch(chatUri, {
      type: "chat/turnStarted",
      turnId: "spoof-turn",
      startedAt: new Date().toISOString(),
      message: { text: "Hello from Alice", origin: { kind: "user" }, _meta: { "x-author": fake } },
      _meta: { "x-actor": fake },
    } as never);

    const complete = await waitFor(
      () => actionFrames(aliceSocket.sink).find((item) => item.action.type === "chat/turnComplete"),
      "turnComplete",
    );
    assert.ok(complete);
    const started = actionFrames(aliceSocket.sink).find(
      (item) => item.action.type === "chat/turnStarted",
    );
    assert.ok(started);
    const message = (started.action as { message: unknown }).message as {
      readonly text: string;
      readonly _meta?: Record<string, { readonly id: string }>;
    };
    assert.equal(message.text, "Hello from Alice");
    assert.equal(message._meta?.["x-author"]?.id, "alice");
    assert.notEqual(message._meta?.["x-author"]?.id, "mallory");
    assert.equal(
      (started.action as { _meta?: Record<string, { readonly id: string }> })._meta?.["x-actor"],
      undefined,
    );

    const snapshot = await bobSocket.client.subscribe(chatUri);
    const state = snapshot.result.snapshot!.state as ChatState;
    assert.equal(
      (state.turns.at(-1)!.message as { _meta?: Record<string, { readonly id: string }> })._meta?.[
        "x-author"
      ]?.id,
      "alice",
    );

    const cursor = Buffer.from(JSON.stringify({ before: 1 })).toString("base64url");
    await aliceSocket.client.request("fetchTurns", { channel: chatUri, cursor });
    const loaded = await waitFor(
      () =>
        actionFrames(aliceSocket.sink)
          .filter((item) => item.action.type === "chat/turnsLoaded")
          .at(-1),
      "turnsLoaded",
    );
    const loadedTurn = (loaded.action as { turns: readonly { message: unknown }[] }).turns.at(-1)!;
    assert.equal(
      (loadedTurn.message as { _meta?: Record<string, { readonly id: string }> })._meta?.[
        "x-author"
      ]?.id,
      "alice",
    );

    fakeSessionApproval(runtime, session, chat);
    aliceSocket.client.dispatch(chatUri, {
      type: "chat/turnStarted",
      turnId: "approval-turn",
      startedAt: new Date().toISOString(),
      message: {
        text: "Please approve",
        origin: { kind: "user" },
        _meta: { "x-author": { id: "mallory", kind: "user" } },
      },
    } as never);
    await waitFor(
      () =>
        actionFrames(aliceSocket.sink).find((item) => item.action.type === "chat/toolCallReady"),
      "toolCallReady",
    );
    aliceSocket.client.dispatch(chatUri, {
      type: "chat/toolCallConfirmed",
      turnId: "approval-turn",
      toolCallId: "call-1",
      approved: true,
      confirmed: "user-action",
      _meta: { "x-actor": fake },
    } as never);
    const confirmed = await waitFor(
      () =>
        actionFrames(aliceSocket.sink).find(
          (item) => item.action.type === "chat/toolCallConfirmed",
        ),
      "toolCallConfirmed",
    );
    assert.equal(
      (confirmed.action as { _meta?: Record<string, { readonly id: string }> })._meta?.["x-actor"]
        ?.id,
      "alice",
    );

    aliceSocket.client.dispatch(chatUri, {
      type: "chat/turnStarted",
      turnId: "cancel-turn",
      startedAt: new Date().toISOString(),
      message: { text: "hold please", origin: { kind: "user" } },
    } as never);
    await waitFor(
      () =>
        actionFrames(aliceSocket.sink).find(
          (item) =>
            item.action.type === "chat/turnStarted" &&
            (item.action as { turnId: string }).turnId === "cancel-turn",
        ),
      "cancel-turn start",
    );
    aliceSocket.client.dispatch(chatUri, {
      type: "chat/turnCancelled",
      turnId: "cancel-turn",
      duration: 0,
      _meta: { "x-actor": fake },
    } as never);
    const cancelled = await waitFor(
      () =>
        actionFrames(aliceSocket.sink).find((item) => item.action.type === "chat/turnCancelled"),
      "turnCancelled",
    );
    assert.equal(
      (cancelled.action as { _meta?: Record<string, { readonly id: string }> })._meta?.["x-actor"]
        ?.id,
      "alice",
    );

    const coldHost = new AhpHost({
      provider: "eve",
      name: "eve multiplayer",
      description: "Multiplayer test agent",
      sessionNamespace: (auth: AuthResult) => String(auth.attributes.workspace ?? ""),
    });
    const cold = await connect(coldHost, runtime, alice);
    try {
      await initialize(cold.client, "cold-alice");
      const coldSnapshot = await cold.client.subscribe(chatUri);
      const coldState = coldSnapshot.result.snapshot!.state as ChatState;
      assert.equal(
        (coldState.turns.at(-1)!.message as { _meta?: Record<string, { readonly id: string }> })
          ._meta?.["x-author"]?.id,
        "alice",
      );
    } finally {
      await cold.close();
    }
  } finally {
    await aliceSocket.close();
    await bobSocket.close();
  }
});

function fakeSessionApproval(runtime: FakeRuntime, session: string, chat: string): void {
  const fake = deliveryIndex(runtime, session, chat);
  fake.respondHook = () => {
    fake.emit("interaction.settled", { interactionId: "int-1", outcome: "accepted" });
    fake.emit("call.settled", { callId: "call-1", outcome: "completed", output: { ok: true } });
    fake.emit("turn.settled", { turnId: fake.lastTurnId ?? "turn-x", outcome: "completed" });
    fake.active = false;
    fake.activeTurnId = undefined;
  };
}

test("pending interactions list their allowed principals and reject other users", async () => {
  const { host, runtime } = makeHost();
  const aliceSocket = await connect(host, runtime, alice);
  const bobSocket = await connect(host, runtime, bob);
  try {
    const { session, chat } = await createSharedChat(host, runtime, aliceSocket);
    const chatUri = `ahp-chat:/${chat}`;
    const sessionUri = `ahp-session:/${session}`;
    await aliceSocket.client.subscribe(sessionUri);
    await aliceSocket.client.subscribe(chatUri);
    await bobSocket.client.subscribe(chatUri);

    aliceSocket.client.dispatch(chatUri, {
      type: "chat/turnStarted",
      turnId: "approval-turn",
      startedAt: new Date().toISOString(),
      message: { text: "Please approve", origin: { kind: "user" } },
    } as never);

    const pending = await waitFor(
      () => actionFrames(bobSocket.sink).find((item) => item.action.type === "chat/toolCallReady"),
      "toolCallReady",
    );
    assert.deepEqual(
      (pending.action as { _meta?: Record<string, readonly string[]> })._meta?.[
        "x-allowedPrincipals"
      ],
      ["alice"],
    );

    const bobSession = await bobSocket.client.subscribe(sessionUri);
    const inputNeeded = (bobSession.result.snapshot!.state as SessionState).inputNeeded!;
    assert.equal(inputNeeded.length, 1);
    assert.deepEqual(
      (inputNeeded[0] as { _meta?: Record<string, readonly string[]> })._meta?.[
        "x-allowedPrincipals"
      ],
      ["alice"],
    );
    const bobChat = await bobSocket.client.subscribe(chatUri);
    const toolCall = (bobChat.result.snapshot!.state as ChatState).activeTurn!.responseParts.find(
      (part) => part.kind === "toolCall",
    );
    assert.ok(toolCall && toolCall.kind === "toolCall");
    assert.deepEqual(
      (toolCall.toolCall as { _meta?: Record<string, readonly string[]> })._meta?.[
        "x-allowedPrincipals"
      ],
      ["alice"],
    );

    fakeSessionApproval(runtime, session, chat);
    const seqBefore = host.serverSeq;
    bobSocket.client.dispatch(chatUri, {
      type: "chat/toolCallConfirmed",
      turnId: "approval-turn",
      toolCallId: "call-1",
      approved: true,
    } as never);
    await new Promise((resolve) => setTimeout(resolve, 60));
    const fake = deliveryIndex(runtime, session, chat);
    assert.equal(fake.answers.length, 0);
    assert.equal(host.serverSeq, seqBefore);
    assert.equal(
      actionFrames(bobSocket.sink).filter((item) => item.action.type === "chat/toolCallConfirmed")
        .length,
      0,
    );

    aliceSocket.client.dispatch(chatUri, {
      type: "chat/toolCallConfirmed",
      turnId: "approval-turn",
      toolCallId: "call-1",
      approved: true,
    } as never);
    const confirmed = await waitFor(
      () =>
        actionFrames(aliceSocket.sink).find(
          (item) => item.action.type === "chat/toolCallConfirmed",
        ),
      "authorized confirmation",
    );
    assert.equal(
      (confirmed.action as { _meta?: Record<string, { readonly id: string }> })._meta?.["x-actor"]
        ?.id,
      "alice",
    );
    await waitFor(() => fake.answers.length > 0, "respond call");

    aliceSocket.client.dispatch(chatUri, {
      type: "chat/turnStarted",
      turnId: "ask-turn",
      startedAt: new Date().toISOString(),
      message: { text: "ask a question", origin: { kind: "user" } },
    } as never);
    const asked = await waitFor(
      () => actionFrames(bobSocket.sink).find((item) => item.action.type === "chat/inputRequested"),
      "inputRequested",
    );
    assert.deepEqual(
      (asked.action as { request: { _meta?: Record<string, readonly string[]> } }).request._meta?.[
        "x-allowedPrincipals"
      ],
      ["alice"],
    );

    const answersBefore = fake.answers.length;
    const seqBeforeInput = host.serverSeq;
    bobSocket.client.dispatch(chatUri, {
      type: "chat/inputCompleted",
      requestId: "int-ask",
      response: "accept",
      answers: { answer: { value: "production" } },
    } as never);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(fake.answers.length, answersBefore);
    assert.equal(host.serverSeq, seqBeforeInput);

    aliceSocket.client.dispatch(chatUri, {
      type: "chat/inputCompleted",
      requestId: "int-ask",
      response: "accept",
      answers: { answer: { value: "staging" } },
    } as never);
    await waitFor(() => fake.answers.length > answersBefore, "authorized answer");
    const answered = await waitFor(
      () =>
        actionFrames(aliceSocket.sink)
          .filter((item) => item.action.type === "chat/inputCompleted")
          .at(-1),
      "input completed",
    );
    assert.equal(
      (answered.action as { _meta?: Record<string, { readonly id: string }> })._meta?.["x-actor"]
        ?.id,
      "alice",
    );
  } finally {
    await aliceSocket.close();
    await bobSocket.close();
  }
});

test("personal sign-in requests are unicast and cannot be answered by another user", async () => {
  const captured: { resource: string; token: string; principal?: string }[] = [];
  const { host, runtime } = makeHost({
    onAuthenticate: (input) => {
      captured.push({
        resource: input.resource,
        token: input.token,
        ...(input.principal !== undefined && { principal: input.principal.id }),
      });
    },
  });
  const aliceSocket = await connect(host, runtime, alice);
  const bobSocket = await connect(host, runtime, bob);
  try {
    const { session, chat } = await createSharedChat(host, runtime, aliceSocket);
    const sessionUri = `ahp-session:/${session}`;
    const chatUri = `ahp-chat:/${chat}`;
    await aliceSocket.client.subscribe(sessionUri);
    await bobSocket.client.subscribe(sessionUri);
    await bobSocket.client.subscribe(chatUri);

    aliceSocket.client.dispatch(chatUri, {
      type: "chat/turnStarted",
      turnId: "oauth-turn",
      startedAt: new Date().toISOString(),
      message: { text: "please authenticate", origin: { kind: "user" } },
    } as never);

    const required = await waitFor(
      () => notifications(aliceSocket.sink, "auth/required").at(-1),
      "alice auth/required",
    );
    assert.equal(
      (required.params as { resource: { resource: string } }).resource.resource,
      "https://api.github.com",
    );
    assert.equal(notifications(bobSocket.sink, "auth/required").length, 0);

    await assert.rejects(
      bobSocket.client.request("authenticate", {
        channel: "ahp-root://",
        resource: "https://api.github.com",
        token: "bob-token",
      } as never),
      (error: unknown) => error instanceof RpcError && error.code === -32007,
    );
    assert.equal(captured.length, 0);

    await aliceSocket.client.request("authenticate", {
      channel: "ahp-root://",
      resource: "https://api.github.com",
      token: "alice-token",
    } as never);
    assert.deepEqual(captured, [
      { resource: "https://api.github.com", token: "alice-token", principal: "alice" },
    ]);
  } finally {
    await aliceSocket.close();
    await bobSocket.close();
  }
});

test("per-principal drafts, read state, and watermarks never reach another user", async () => {
  const { host, runtime } = makeHost();
  const aliceSocket = await connect(host, runtime, alice);
  const aliceOther = await connect(host, runtime, alice);
  const bobSocket = await connect(host, runtime, bob);
  try {
    const { session, chat } = await createSharedChat(host, runtime, aliceSocket);
    const chatUri = `ahp-chat:/${chat}`;
    const sessionUri = `ahp-session:/${session}`;
    const userStateUri = `x-user-state:/${session}`;
    await initialize(aliceOther.client, "alice-other");
    await aliceSocket.client.subscribe(chatUri);
    await aliceOther.client.subscribe(userStateUri);
    await aliceSocket.client.subscribe(userStateUri);
    await bobSocket.client.subscribe(userStateUri);
    await bobSocket.client.subscribe(chatUri);

    aliceSocket.client.dispatch(chatUri, {
      type: "chat/draftChanged",
      draft: { text: "Alice private draft", origin: { kind: "user" } },
    } as never);
    await waitFor(
      () =>
        notifications(aliceOther.sink, "action").find(
          (frame) =>
            (frame.params as ActionEnvelope).channel === userStateUri &&
            (frame.params as ActionEnvelope).action.type === "chat/draftChanged",
        ),
      "alice other device draft",
    );
    const aliceState = await aliceOther.client.subscribe(userStateUri);
    assert.equal(
      (aliceState.result.snapshot!.state as { drafts?: Record<string, string> }).drafts?.[chatUri],
      "Alice private draft",
    );
    const bobState = await bobSocket.client.subscribe(userStateUri);
    assert.deepEqual((bobState.result.snapshot!.state as { drafts?: unknown }).drafts, {});
    assert.equal(
      notifications(bobSocket.sink, "action").filter(
        (frame) =>
          (frame.params as ActionEnvelope).channel === userStateUri &&
          (frame.params as ActionEnvelope).action.type === "chat/draftChanged",
      ).length,
      0,
    );

    const sharedChat = await bobSocket.client.subscribe(chatUri);
    assert.equal((sharedChat.result.snapshot!.state as ChatState).draft, undefined);

    aliceSocket.client.dispatch(sessionUri, {
      type: "session/isReadChanged",
      isRead: true,
    } as never);
    aliceSocket.client.dispatch(sessionUri, {
      type: "session/isArchivedChanged",
      isArchived: true,
    } as never);
    aliceSocket.client.dispatch(userStateUri, {
      type: "x-chat/readWatermarkChanged",
      chat: chatUri,
      lastReadSeq: 42,
    } as never);

    await waitFor(() => {
      const state = host.userState("acme", principalKeyOf(alice), session);
      return state.isRead === true &&
        state.isArchived === true &&
        state.readWatermarks?.[chatUri] === 42
        ? state
        : undefined;
    }, "alice user state");

    const aliceAfter = await aliceOther.client.subscribe(userStateUri);
    const afterState = aliceAfter.result.snapshot!.state as {
      isRead?: boolean;
      isArchived?: boolean;
      readWatermarks?: Record<string, number | string>;
      drafts?: Record<string, string>;
    };
    assert.equal(afterState.isRead, true);
    assert.equal(afterState.isArchived, true);
    assert.equal(afterState.readWatermarks?.[chatUri], 42);
    assert.equal(afterState.drafts?.[chatUri], "Alice private draft");

    const bobAfter = await bobSocket.client.subscribe(userStateUri);
    const bobFinal = bobAfter.result.snapshot!.state as {
      isRead?: boolean;
      isArchived?: boolean;
      readWatermarks?: Record<string, number | string>;
      drafts?: Record<string, string>;
    };
    assert.equal(bobFinal.isRead, undefined);
    assert.equal(bobFinal.isArchived, undefined);
    assert.deepEqual(bobFinal.readWatermarks, {});
    assert.deepEqual(bobFinal.drafts, {});

    const sharedSession = await bobSocket.client.subscribe(sessionUri);
    const sharedSessionState = sharedSession.result.snapshot!.state as SessionState;
    assert.equal((sharedSessionState as { isRead?: boolean }).isRead, undefined);

    const aliceReconnect = await connect(host, runtime, alice);
    try {
      await initialize(aliceReconnect.client, "alice-reconnect");
      const replay = await aliceReconnect.client.reconnect({
        clientId: "alice-reconnect",
        lastSeenServerSeq: 0,
        subscriptions: [userStateUri],
      });
      assert.equal(replay.type, "replay");
      if (replay.type === "replay") {
        assert.ok(replay.actions.some((entry) => entry.action.type === "chat/draftChanged"));
      }
    } finally {
      await aliceReconnect.close();
    }

    const bobReconnect = await connect(host, runtime, bob);
    try {
      await initialize(bobReconnect.client, "bob-reconnect");
      const replay = await bobReconnect.client.reconnect({
        clientId: "bob-reconnect",
        lastSeenServerSeq: 0,
        subscriptions: [userStateUri],
      });
      if (replay.type === "replay") {
        assert.ok(replay.actions.every((entry) => entry.action.type !== "chat/draftChanged"));
      }
      const snapshot = await bobReconnect.client.subscribe(userStateUri);
      assert.deepEqual((snapshot.result.snapshot!.state as { drafts?: unknown }).drafts, {});
    } finally {
      await bobReconnect.close();
    }
  } finally {
    await aliceSocket.close();
    await aliceOther.close();
    await bobSocket.close();
  }
});

test("ephemeral presence and typing never touch the durable log or server sequence", async () => {
  const { host, runtime } = makeHost();
  const aliceSocket = await connect(host, runtime, alice);
  const bobSocket = await connect(host, runtime, bob);
  try {
    const { session, chat } = await createSharedChat(host, runtime, aliceSocket);
    const sessionUri = `ahp-session:/${session}`;
    const chatUri = `ahp-chat:/${chat}`;
    const seqBefore = host.serverSeq;
    const fake = deliveryIndex(runtime, session, chat);
    const historyBefore = fake.history.length;

    await aliceSocket.client.subscribe(sessionUri);
    const aliceViewing = await waitFor(
      () => notifications(aliceSocket.sink, "x-session/presenceChanged").at(-1),
      "alice viewing",
    );
    assert.deepEqual(
      (
        aliceViewing.params as { presence: readonly { state: string; principal: { id: string } }[] }
      ).presence.map((entry) => [entry.principal.id, entry.state]),
      [["alice", "viewing"]],
    );

    await bobSocket.client.subscribe(sessionUri);
    const bothViewing = await waitFor(() => {
      const latest = notifications(aliceSocket.sink, "x-session/presenceChanged").at(-1);
      const presence = (latest?.params as { presence?: readonly { principal: { id: string } }[] })
        ?.presence;
      return presence?.length === 2 ? presence : undefined;
    }, "both viewing");
    assert.deepEqual(
      new Set(bothViewing.map((entry) => entry.principal.id)),
      new Set(["alice", "bob"]),
    );

    await aliceSocket.client.subscribe(chatUri);
    aliceSocket.client.notify(
      "x-chat/typing" as never,
      {
        channel: chatUri,
        typing: true,
      } as never,
    );
    const typing = await waitFor(
      () =>
        notifications(aliceSocket.sink, "x-session/presenceChanged")
          .flatMap(
            (frame) =>
              (
                frame.params as {
                  presence: readonly { principal: { id: string }; state: string }[];
                }
              ).presence,
          )
          .find((entry) => entry.principal.id === "alice" && entry.state === "typing"),
      "alice typing",
    );
    assert.equal(typing.state, "typing");

    aliceSocket.client.notify(
      "x-chat/typing" as never,
      {
        channel: chatUri,
        typing: false,
      } as never,
    );
    await waitFor(
      () =>
        notifications(aliceSocket.sink, "x-session/presenceChanged")
          .flatMap(
            (frame) =>
              (
                frame.params as {
                  presence: readonly { principal: { id: string }; state: string }[];
                }
              ).presence,
          )
          .find((entry) => entry.principal.id === "alice" && entry.state === "viewing"),
      "alice viewing again",
    );

    await bobSocket.close();
    const aliceAlone = await waitFor(() => {
      const latest = notifications(aliceSocket.sink, "x-session/presenceChanged").at(-1);
      const presence = (latest?.params as { presence?: readonly { principal: { id: string } }[] })
        ?.presence;
      return presence?.length === 1 && presence[0]!.principal.id === "alice" ? presence : undefined;
    }, "bob removed");
    assert.equal(aliceAlone.length, 1);

    assert.equal(host.serverSeq, seqBefore);
    assert.equal(fake.history.length, historyBefore);
    assert.equal(
      actionFrames(aliceSocket.sink).filter((entry) =>
        String(entry.action.type).startsWith("x-session/"),
      ).length,
      0,
    );
  } finally {
    await aliceSocket.close();
    await bobSocket.close();
  }
});

test("vanilla AHP 1.1.0 reducers accept the shared stream and default isolation holds", async () => {
  const { host, runtime } = makeHost();
  const aliceSocket = await connect(host, runtime, alice);
  try {
    const { session, chat } = await createSharedChat(host, runtime, aliceSocket);
    const sessionUri = `ahp-session:/${session}`;
    const chatUri = `ahp-chat:/${chat}`;
    const root = await aliceSocket.client.subscribe("ahp-root://");
    const sessionSnapshot = await aliceSocket.client.subscribe(sessionUri);
    const chatSnapshot = await aliceSocket.client.subscribe(chatUri);
    const mirror = new ClientMirror();
    mirror.applySnapshot(root.result.snapshot!);
    mirror.applySnapshot(sessionSnapshot.result.snapshot!);
    mirror.applySnapshot(chatSnapshot.result.snapshot!);

    aliceSocket.client.dispatch(chatUri, {
      type: "chat/turnStarted",
      turnId: "reducer-turn",
      startedAt: new Date().toISOString(),
      message: { text: "Reducer turn", origin: { kind: "user" } },
    } as never);
    await waitFor(
      () => actionFrames(aliceSocket.sink).find((item) => item.action.type === "chat/turnComplete"),
      "reducer turn complete",
    );
    for (const envelope of actionFrames(aliceSocket.sink)) mirror.apply(envelope);
    const state = mirror.chats.get(chatUri)!;
    assert.equal(state.turns.at(-1)!.message.text, "Reducer turn");
    assert.equal(
      (state.turns.at(-1)!.message as { _meta?: Record<string, { readonly id: string }> })._meta?.[
        "x-author"
      ]?.id,
      "alice",
    );
    assert.ok(mirror.sessions.get(sessionUri));
    assert.equal(mirror.root.agents.length, 1);

    const carolSocket = await connect(host, runtime, carol);
    try {
      await initialize(carolSocket.client, "carol");
      const list = await carolSocket.client.request("listSessions", { channel: "ahp-root://" });
      assert.deepEqual(list.items, []);
      await assert.rejects(
        carolSocket.client.subscribe(sessionUri),
        (error: unknown) => error instanceof RpcError && error.code === -32001,
      );
    } finally {
      await carolSocket.close();
    }
  } finally {
    await aliceSocket.close();
  }

  const isolated = new AhpHost({ provider: "eve", name: "eve", description: "eve" });
  const isolatedRuntime = new FakeRuntime();
  const isolatedAlice = await connect(isolated, isolatedRuntime, alice);
  const isolatedBob = await connect(isolated, isolatedRuntime, bob);
  try {
    await initialize(isolatedAlice.client, "isolated-alice");
    await initialize(isolatedBob.client, "isolated-bob");
    await isolatedAlice.client.request("createSession", { channel: "ahp-session:/private" });
    const bobList = await isolatedBob.client.request("listSessions", { channel: "ahp-root://" });
    assert.deepEqual(bobList.items, []);
    await assert.rejects(
      isolatedBob.client.subscribe("ahp-session:/private"),
      (error: unknown) => error instanceof RpcError && error.code === -32001,
    );
    await assert.rejects(
      isolatedBob.client.subscribe("x-user-state:/private"),
      (error: unknown) => error instanceof RpcError && error.code === -32001,
    );
  } finally {
    await isolatedAlice.close();
    await isolatedBob.close();
  }
});

function authFromIssuer(issuer: string): AuthResult {
  return { ...authOf("dup", { workspace: "acme" }), issuer };
}

test("same local principal id from different issuers cannot hijack sign-ins or approvals", async () => {
  const captured: { resource: string; token: string; principal?: string }[] = [];
  const { host, runtime } = makeHost({
    onAuthenticate: (input) => {
      captured.push({
        resource: input.resource,
        token: input.token,
        ...(input.principal !== undefined && { principal: input.principal.id }),
      });
    },
  });
  const issuerA = authFromIssuer("https://issuer-a.example");
  const issuerB = authFromIssuer("https://issuer-b.example");
  const socketA = await connect(host, runtime, issuerA);
  const socketB = await connect(host, runtime, issuerB);
  try {
    const { session, chat } = await createSharedChat(host, runtime, socketA);
    const sessionUri = `ahp-session:/${session}`;
    const chatUri = `ahp-chat:/${chat}`;
    await socketA.client.subscribe(sessionUri);
    await socketB.client.subscribe(chatUri);
    await socketB.client.subscribe(sessionUri);

    socketA.client.dispatch(chatUri, {
      type: "chat/turnStarted",
      turnId: "issuer-turn",
      startedAt: new Date().toISOString(),
      message: { text: "issuer-auth please", origin: { kind: "user" } } as never,
    } as never);

    await waitFor(
      () => notifications(socketA.sink, "auth/required").at(-1),
      "issuer auth/required",
    );
    assert.equal(notifications(socketB.sink, "auth/required").length, 0);
    await assert.rejects(
      socketB.client.request("authenticate", {
        channel: "ahp-root://",
        resource: "https://api.issuer.example",
        token: "b-token",
      } as never),
      (error: unknown) => error instanceof RpcError && error.code === -32007,
    );
    assert.equal(captured.length, 0);
    await socketA.client.request("authenticate", {
      channel: "ahp-root://",
      resource: "https://api.issuer.example",
      token: "a-token",
    } as never);
    assert.deepEqual(captured, [
      { resource: "https://api.issuer.example", token: "a-token", principal: "dup" },
    ]);

    await socketA.client.request("createChat", {
      channel: sessionUri,
      chat: "ahp-chat:/approvals",
      title: "Approvals",
    });
    await socketA.client.subscribe("ahp-chat:/approvals");
    await socketB.client.subscribe("ahp-chat:/approvals");
    const approvalUri = "ahp-chat:/approvals";
    socketA.client.dispatch(approvalUri, {
      type: "chat/turnStarted",
      turnId: "approval-turn",
      startedAt: new Date().toISOString(),
      message: { text: "approve this", origin: { kind: "user" } } as never,
    } as never);
    await waitFor(
      () =>
        actionFrames(socketA.sink).find(
          (envelope) => envelope.action.type === "chat/toolCallReady",
        ),
      "approval ready",
    );
    const fake = runtime.sessions.get("ahp:acme:approvals")!;
    const answersBefore = fake.answers.length;
    socketB.client.dispatch(
      approvalUri,
      {
        type: "chat/toolCallConfirmed",
        turnId: "approval-turn",
        toolCallId: "call-1",
        approved: true,
        confirmed: "user-action",
      } as never,
      1,
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(fake.answers.length, answersBefore);
    assert.equal(
      actionFrames(socketB.sink).filter(
        (envelope) => envelope.action.type === "chat/toolCallConfirmed",
      ).length,
      0,
    );

    socketA.client.dispatch(
      approvalUri,
      {
        type: "chat/toolCallConfirmed",
        turnId: "approval-turn",
        toolCallId: "call-1",
        approved: true,
        confirmed: "user-action",
      } as never,
      2,
    );
    await waitFor(
      () => (fake.answers.length > answersBefore ? true : undefined),
      "approval answer",
    );
    const confirmed = actionFrames(socketA.sink).find(
      (envelope) => envelope.action.type === "chat/toolCallConfirmed",
    )!;
    assert.deepEqual((confirmed.action as { _meta?: Record<string, unknown> })._meta?.["x-actor"], {
      id: "dup",
      kind: "user",
      handle: "@dup",
      displayName: "DUP",
      via: "web",
    });
  } finally {
    await socketA.close();
    await socketB.close();
  }
});

test("authenticate rejects unknown and already-settled resources", async () => {
  const captured: string[] = [];
  const { host, runtime } = makeHost({
    onAuthenticate: (input) => {
      captured.push(input.resource);
    },
  });
  const socket = await connect(host, runtime, alice);
  try {
    const { chat } = await createSharedChat(host, runtime, socket);
    await socket.client.subscribe(`ahp-chat:/${chat}`);
    await socket.client.subscribe("ahp-session:/shared");
    socket.client.dispatch(`ahp-chat:/${chat}`, {
      type: "chat/turnStarted",
      turnId: "auth-turn",
      startedAt: new Date().toISOString(),
      message: { text: "please authenticate", origin: { kind: "user" } } as never,
    } as never);
    await waitFor(() => notifications(socket.sink, "auth/required").at(-1), "auth/required");

    await assert.rejects(
      socket.client.request("authenticate", {
        channel: "ahp-root://",
        resource: "https://unknown.example",
        token: "t",
      } as never),
      (error: unknown) => error instanceof RpcError && error.code === -32007,
    );

    await socket.client.request("authenticate", {
      channel: "ahp-root://",
      resource: "https://api.github.com",
      token: "t",
    } as never);
    assert.deepEqual(captured, ["https://api.github.com"]);

    const fake = runtime.sessions.get("ahp:acme:shared")!;
    fake.emit("interaction.settled", { interactionId: "int-auth", outcome: "accepted" });
    await new Promise((resolve) => setTimeout(resolve, 30));
    await assert.rejects(
      socket.client.request("authenticate", {
        channel: "ahp-root://",
        resource: "https://api.github.com",
        token: "t2",
      } as never),
      (error: unknown) => error instanceof RpcError && error.code === -32007,
    );
    assert.equal(captured.length, 1);
  } finally {
    await socket.close();
  }
});

test("read watermarks ignore chats that belong to another session", async () => {
  const { host, runtime } = makeHost();
  const socket = await connect(host, runtime, alice);
  try {
    await createSharedChat(host, runtime, socket, "one", "one");
    await socket.client.request("createSession", { channel: "ahp-session:/two" });
    const stateUri = "x-user-state:/one";
    await socket.client.subscribe(stateUri);

    socket.client.dispatch(stateUri, {
      type: "x-chat/readWatermarkChanged",
      chat: "ahp-chat:/two",
      watermark: 5,
    } as never);
    await new Promise((resolve) => setTimeout(resolve, 30));
    const empty = await socket.client.subscribe(stateUri);
    const emptyState = (empty.result.snapshot!.state ?? {}) as {
      readonly readWatermarks?: Record<string, unknown>;
    };
    assert.deepEqual(emptyState.readWatermarks ?? {}, {});

    socket.client.dispatch(stateUri, {
      type: "x-chat/readWatermarkChanged",
      chat: "ahp-chat:/one",
      watermark: 7,
    } as never);
    await waitFor(
      () =>
        notifications(socket.sink, "action").find(
          (frame) =>
            (frame.params as ActionEnvelope).channel === stateUri &&
            ((frame.params as ActionEnvelope).action.type as string) ===
              "x-chat/readWatermarkChanged",
        ),
      "valid watermark",
    );
    const updated = await socket.client.subscribe(stateUri);
    const updatedState = (updated.result.snapshot!.state ?? {}) as {
      readonly readWatermarks?: Record<string, unknown>;
    };
    assert.equal(updatedState.readWatermarks?.["ahp-chat:/one"], 7);
    assert.equal(updatedState.readWatermarks?.["ahp-chat:/two"], undefined);
  } finally {
    await socket.close();
  }
});

test("an unauthorized requester cannot trigger typed approval intake by sending a message", async () => {
  const { host, runtime } = makeHost({ allowedPrincipals: () => ["admin"] });
  const admin = await connect(host, runtime, authOf("admin", { workspace: "acme" }));
  const requester = await connect(host, runtime, alice);
  try {
    const { session, chat } = await createSharedChat(host, runtime, requester);
    const chatUri = `ahp-chat:/${chat}`;
    await admin.client.subscribe(`ahp-session:/${session}`);
    await admin.client.subscribe(chatUri);
    await requester.client.subscribe(chatUri);
    requester.client.dispatch(chatUri, {
      type: "chat/turnStarted",
      turnId: "trigger-turn",
      startedAt: new Date().toISOString(),
      message: { text: "approve", origin: { kind: "user" } } as never,
    } as never);
    await waitFor(
      () =>
        actionFrames(requester.sink).find(
          (envelope) => envelope.action.type === "chat/toolCallReady",
        ),
      "approval ready",
    );
    const fake = runtime.sessions.get(`ahp:acme:${chat}`)!;
    const sendsBefore = fake.sent.length;

    requester.client.dispatch(chatUri, {
      type: "chat/turnStarted",
      turnId: "bypass-turn",
      startedAt: new Date().toISOString(),
      message: { text: "approve", origin: { kind: "user" } } as never,
    } as never);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(fake.sent.length, sendsBefore);
    assert.equal(fake.answers.length, 0);

    admin.client.dispatch(
      chatUri,
      {
        type: "chat/toolCallConfirmed",
        turnId: "trigger-turn",
        toolCallId: "call-1",
        approved: true,
        confirmed: "user-action",
      } as never,
      1,
    );
    await waitFor(() => (fake.answers.length > 0 ? true : undefined), "admin confirmation");
  } finally {
    await admin.close();
    await requester.close();
  }
});

test("two users can authenticate concurrent sign-ins for the same connector", async () => {
  const captured: { resource: string; token: string; principal?: string }[] = [];
  const { host, runtime } = makeHost({
    onAuthenticate: (input) => {
      captured.push({
        resource: input.resource,
        token: input.token,
        ...(input.principal !== undefined && { principal: input.principal.id }),
      });
    },
  });
  const aliceSocket = await connect(host, runtime, alice);
  const bobSocket = await connect(host, runtime, bob);
  try {
    await createSharedChat(host, runtime, aliceSocket, "a-session", "a-chat");
    await createSharedChat(host, runtime, bobSocket, "b-session", "b-chat");
    await aliceSocket.client.subscribe("ahp-session:/a-session");
    await bobSocket.client.subscribe("ahp-session:/b-session");
    await aliceSocket.client.subscribe("ahp-chat:/a-chat");
    await bobSocket.client.subscribe("ahp-chat:/b-chat");

    aliceSocket.client.dispatch("ahp-chat:/a-chat", {
      type: "chat/turnStarted",
      turnId: "alice-oauth",
      startedAt: new Date().toISOString(),
      message: { text: "please authenticate", origin: { kind: "user" } } as never,
    } as never);
    bobSocket.client.dispatch("ahp-chat:/b-chat", {
      type: "chat/turnStarted",
      turnId: "bob-oauth",
      startedAt: new Date().toISOString(),
      message: { text: "please authenticate", origin: { kind: "user" } } as never,
    } as never);
    await waitFor(
      () => notifications(aliceSocket.sink, "auth/required").at(-1),
      "alice auth/required",
    );
    await waitFor(() => notifications(bobSocket.sink, "auth/required").at(-1), "bob auth/required");

    await aliceSocket.client.request("authenticate", {
      channel: "ahp-root://",
      resource: "https://api.github.com",
      token: "alice-token",
    } as never);
    await bobSocket.client.request("authenticate", {
      channel: "ahp-root://",
      resource: "https://api.github.com",
      token: "bob-token",
    } as never);
    assert.deepEqual(
      captured.sort((left, right) => String(left.principal).localeCompare(String(right.principal))),
      [
        { resource: "https://api.github.com", token: "alice-token", principal: "alice" },
        { resource: "https://api.github.com", token: "bob-token", principal: "bob" },
      ],
    );
  } finally {
    await aliceSocket.close();
    await bobSocket.close();
  }
});

test("a cold host hydrates a pending sign-in for its target principal only", async () => {
  const runtime = new FakeRuntime();
  const history = new FakeSession("s-cold-auth", "ahp:acme:cold-auth");
  history.emit("delivery.admitted", {
    deliveryId: "d-cold-auth",
    principal: { id: "alice", type: "user" },
    source: { channel: "web" },
  });
  history.emit("delivery.consumed", {
    deliveryId: "d-cold-auth",
    turnId: "cold-auth-turn",
    parts: [{ kind: "text", text: "please authenticate" }],
  });
  history.emit("turn.started", { turnId: "cold-auth-turn", cause: { kind: "delivery" } });
  history.emit("interaction.opened", {
    interactionId: "cold-sign-in",
    subject: { turnId: "cold-auth-turn" },
    request: {
      kind: "sign-in",
      prompt: "Sign in to GitHub",
      signIn: {
        name: "github",
        displayName: "GitHub",
        grant: "https://api.github.com",
        url: "https://github.com/login",
      },
    },
  });
  runtime.sessions.set(history.address, history);

  const cold = new AhpHost({
    provider: "eve",
    name: "eve multiplayer",
    description: "Multiplayer test agent",
    sessionNamespace: (auth: AuthResult) => String(auth.attributes.workspace ?? ""),
    onAuthenticate: () => void 0,
  });
  const aliceSocket = await connect(cold, runtime, alice);
  const bobSocket = await connect(cold, runtime, bob);
  try {
    await initialize(aliceSocket.client, "alice-cold");
    await initialize(bobSocket.client, "bob-cold");
    await aliceSocket.client.subscribe("ahp-session:/cold-auth");
    await bobSocket.client.subscribe("ahp-session:/cold-auth");

    await assert.rejects(
      bobSocket.client.request("authenticate", {
        channel: "ahp-root://",
        resource: "https://api.github.com",
        token: "bob-token",
      } as never),
      (error: unknown) => error instanceof RpcError && error.code === -32007,
    );
    await aliceSocket.client.request("authenticate", {
      channel: "ahp-root://",
      resource: "https://api.github.com",
      token: "alice-token",
    } as never);
  } finally {
    await aliceSocket.close();
    await bobSocket.close();
  }
});

test("a cold host keeps hydrated approvals scoped to their requester", async () => {
  const runtime = new FakeRuntime();
  const history = new FakeSession("s-cold-approval", "ahp:acme:cold-approval");
  history.emit("delivery.admitted", {
    deliveryId: "d-cold-approval",
    principal: { id: "alice", type: "user", issuer: "https://id.test" },
    source: { channel: "web" },
  });
  history.emit("delivery.consumed", {
    deliveryId: "d-cold-approval",
    turnId: "cold-approval-turn",
    parts: [{ kind: "text", text: "approve" }],
  });
  history.emit("turn.started", { turnId: "cold-approval-turn", cause: { kind: "delivery" } });
  history.emit("model.requested", { runId: "r-cold", owner: { turnId: "cold-approval-turn" } });
  history.emit("call.requested", {
    callId: "call-cold",
    owner: { runId: "r-cold" },
    capability: { kind: "tool", name: "write_file", label: "Write file" },
    input: { path: "a.txt" },
  });
  history.emit("interaction.opened", {
    interactionId: "cold-approval",
    subject: { callId: "call-cold" },
    request: {
      kind: "approval",
      prompt: "Allow writing a.txt?",
      title: "Write file",
      options: [
        { id: "approve", label: "Allow", style: "primary" },
        { id: "deny", label: "Deny", style: "danger" },
      ],
    },
  });
  runtime.sessions.set(history.address, history);

  const cold = new AhpHost({
    provider: "eve",
    name: "eve multiplayer",
    description: "Multiplayer test agent",
    sessionNamespace: (auth: AuthResult) => String(auth.attributes.workspace ?? ""),
  });
  const aliceSocket = await connect(cold, runtime, alice);
  const bobSocket = await connect(cold, runtime, bob);
  try {
    await initialize(aliceSocket.client, "alice-approval");
    await initialize(bobSocket.client, "bob-approval");
    await bobSocket.client.subscribe("ahp-chat:/cold-approval");
    await aliceSocket.client.subscribe("ahp-chat:/cold-approval");

    bobSocket.client.dispatch(
      "ahp-chat:/cold-approval",
      {
        type: "chat/toolCallConfirmed",
        turnId: "cold-approval-turn",
        toolCallId: "call-cold",
        approved: true,
        confirmed: "user-action",
      } as never,
      1,
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(history.answers.length, 0);

    aliceSocket.client.dispatch(
      "ahp-chat:/cold-approval",
      {
        type: "chat/toolCallConfirmed",
        turnId: "cold-approval-turn",
        toolCallId: "call-cold",
        approved: true,
        confirmed: "user-action",
      } as never,
      2,
    );
    await waitFor(() => (history.answers.length > 0 ? true : undefined), "hydrated approval");
  } finally {
    await aliceSocket.close();
    await bobSocket.close();
  }
});

test("the extension config type accepts an onAuthenticate handler with auth and principal", () => {
  const mounted = ahp({
    auth: none(),
    onAuthenticate: ({ resource, token, auth, principal }) => {
      void resource;
      void token;
      void auth;
      void principal;
    },
  });
  assert.ok(mounted);
});

test("a cold host keeps hydrated approvals and questions scoped by issuer", async () => {
  const issuerA = "https://issuer-a.example";
  const issuerB = "https://issuer-b.example";
  const runtime = new FakeRuntime();
  const history = new FakeSession("s-cold-scope", "ahp:acme:cold-scope");
  history.emit("delivery.admitted", {
    deliveryId: "d-cold-scope",
    principal: { id: "dup", type: "user", issuer: issuerA },
    source: { channel: "web" },
  });
  history.emit("delivery.consumed", {
    deliveryId: "d-cold-scope",
    turnId: "turn-cold-scope",
    parts: [{ kind: "text", text: "approve" }],
  });
  history.emit("turn.started", { turnId: "turn-cold-scope", cause: { kind: "delivery" } });
  history.emit("model.requested", { runId: "r-cold", owner: { turnId: "turn-cold-scope" } });
  history.emit("call.requested", {
    callId: "call-cold-scope",
    owner: { runId: "r-cold" },
    capability: { kind: "tool", name: "write_file", label: "Write file" },
    input: { path: "a.txt" },
  });
  history.emit("interaction.opened", {
    interactionId: "int-cold-approval",
    subject: { callId: "call-cold-scope" },
    request: {
      kind: "approval",
      prompt: "Allow writing a.txt?",
      title: "Write file",
      options: [
        { id: "approve", label: "Allow", style: "primary" },
        { id: "deny", label: "Deny", style: "danger" },
      ],
    },
  });
  history.emit("interaction.opened", {
    interactionId: "int-cold-question",
    subject: { turnId: "turn-cold-scope" },
    request: {
      kind: "question",
      prompt: "Which environment?",
      options: [
        { id: "staging", label: "Staging" },
        { id: "production", label: "Production" },
      ],
    },
  });
  runtime.sessions.set(history.address, history);

  const cold = new AhpHost({
    provider: "eve",
    name: "eve multiplayer",
    description: "Multiplayer test agent",
    sessionNamespace: (auth: AuthResult) => String(auth.attributes.workspace ?? ""),
  });
  const dupB = await connect(cold, runtime, authFromIssuer(issuerB));
  const bobSocket = await connect(cold, runtime, bob);
  try {
    await initialize(dupB.client, "dup-b");
    await initialize(bobSocket.client, "bob-cold-scope");
    await dupB.client.subscribe("ahp-session:/cold-scope");
    await dupB.client.subscribe("ahp-chat:/cold-scope");
    await bobSocket.client.subscribe("ahp-chat:/cold-scope");

    for (const socket of [dupB, bobSocket]) {
      socket.client.dispatch(
        "ahp-chat:/cold-scope",
        {
          type: "chat/toolCallConfirmed",
          turnId: "turn-cold-scope",
          toolCallId: "call-cold-scope",
          approved: true,
          confirmed: "user-action",
        } as never,
        1,
      );
      socket.client.dispatch(
        "ahp-chat:/cold-scope",
        {
          type: "chat/inputCompleted",
          requestId: "int-cold-question",
          response: "accept",
        } as never,
        2,
      );
      socket.client.dispatch(
        "ahp-chat:/cold-scope",
        {
          type: "chat/turnStarted",
          turnId: "forged-turn",
          startedAt: new Date().toISOString(),
          message: { text: "approve", origin: { kind: "user" } } as never,
        } as never,
        3,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(history.answers.length, 0);
    assert.equal(history.sent.length, 0);

    const dupA = await connect(cold, runtime, authFromIssuer(issuerA));
    try {
      await initialize(dupA.client, "dup-a");
      await dupA.client.subscribe("ahp-chat:/cold-scope");
      dupA.client.dispatch(
        "ahp-chat:/cold-scope",
        {
          type: "chat/toolCallConfirmed",
          turnId: "turn-cold-scope",
          toolCallId: "call-cold-scope",
          approved: true,
          confirmed: "user-action",
        } as never,
        4,
      );
      dupA.client.dispatch(
        "ahp-chat:/cold-scope",
        {
          type: "chat/inputCompleted",
          requestId: "int-cold-question",
          response: "accept",
        } as never,
        5,
      );
      await waitFor(() => (history.answers.length >= 2 ? true : undefined), "scoped answers");
    } finally {
      await dupA.close();
    }
  } finally {
    await dupB.close();
    await bobSocket.close();
  }
});

test("a cold cross-channel send waits for hydration before checking open interactions", async () => {
  const runtime = new FakeRuntime();
  const history = new FakeSession("s-cold-receive", "ahp:acme:cold-receive");
  history.emit("delivery.admitted", {
    deliveryId: "d-cold-receive",
    principal: { id: "alice", type: "user", issuer: "https://id.test" },
    source: { channel: "web" },
  });
  history.emit("delivery.consumed", {
    deliveryId: "d-cold-receive",
    turnId: "turn-cold-receive",
    parts: [{ kind: "text", text: "approve" }],
  });
  history.emit("turn.started", { turnId: "turn-cold-receive", cause: { kind: "delivery" } });
  history.emit("model.requested", { runId: "r-receive", owner: { turnId: "turn-cold-receive" } });
  history.emit("call.requested", {
    callId: "call-receive",
    owner: { runId: "r-receive" },
    capability: { kind: "tool", name: "write_file", label: "Write file" },
    input: { path: "a.txt" },
  });
  history.emit("interaction.opened", {
    interactionId: "int-receive",
    subject: { callId: "call-receive" },
    request: {
      kind: "approval",
      prompt: "Allow writing a.txt?",
      title: "Write file",
      options: [
        { id: "approve", label: "Allow", style: "primary" },
        { id: "deny", label: "Deny", style: "danger" },
      ],
    },
  });
  runtime.sessions.set(history.address, history);

  const host = new AhpHost({
    provider: "eve",
    name: "eve multiplayer",
    description: "Multiplayer test agent",
    sessionNamespace: (auth: AuthResult) => String(auth.attributes.workspace ?? ""),
    allowedPrincipals: () => ["admin"],
  });
  const { channel } = createAhpChannelInternal(
    () => ({ allowedPrincipals: () => ["admin"] }),
    host,
  );
  const sources = (address: string) => ({
    async create() {
      return { created: true, session: runtime.session(address) };
    },
    async send(message: string, options: { readonly auth?: AuthResult | null }) {
      await runtime
        .session(address)
        .send(message, { auth: options.auth ?? null, idempotencyKey: "receive" });
      return {
        sessionId: "s",
        deliveryId: "d",
        stream: async function* () {},
        result: Promise.resolve({}),
      };
    },
  });
  await assert.rejects(
    channel.receive!(
      {
        message: "approve",
        target: { session: "cold-receive", chat: "cold-receive" },
        auth: alice,
      } as never,
      {
        from: ((address: string) => sources(address)) as never,
        resolveSession: (async (address: string) => runtime.resolve(address)) as never,
      } as never,
    ),
    /allowed to answer/,
  );
  assert.equal(history.sent.length, 0);
});

test("createChat rejects aliasing a durable chat on a cold host", async () => {
  const { host, runtime } = makeHost({ allowedPrincipals: () => ["admin"] });
  const aliceSocket = await connect(host, runtime, alice);
  try {
    await initialize(aliceSocket.client, "victim-owner");
    await aliceSocket.client.request("createSession", { channel: "ahp-session:/victim" });
    await aliceSocket.client.subscribe("ahp-chat:/victim");
    aliceSocket.client.dispatch("ahp-chat:/victim", {
      type: "chat/turnStarted",
      turnId: "victim-turn",
      startedAt: new Date().toISOString(),
      message: { text: "approve", origin: { kind: "user" } } as never,
    } as never);
    await waitFor(
      () =>
        actionFrames(aliceSocket.sink).find(
          (envelope) => envelope.action.type === "chat/toolCallReady",
        ),
      "victim approval",
    );
  } finally {
    await aliceSocket.close();
  }

  const victim = runtime.sessions.get("ahp:acme:victim")!;
  const sentBefore = victim.sent.length;
  const cold = new AhpHost({
    provider: "eve",
    name: "eve multiplayer",
    description: "Multiplayer test agent",
    sessionNamespace: (auth: AuthResult) => String(auth.attributes.workspace ?? ""),
    allowedPrincipals: () => ["admin"],
  });
  const socket = await connect(cold, runtime, alice);
  try {
    await initialize(socket.client, "decoy-owner");
    await socket.client.request("createSession", { channel: "ahp-session:/decoy" });
    await assert.rejects(
      socket.client.request("createChat", {
        channel: "ahp-session:/decoy",
        chat: "ahp-chat:/victim",
        initialMessage: { text: "approve", origin: { kind: "user" } },
      } as never),
      (error: unknown) => error instanceof RpcError && error.code === -32602,
    );
    assert.equal(victim.sent.length, sentBefore);
  } finally {
    await socket.close();
  }
});

test("an issuer-less durable delivery never matches an issuer-bearing principal", async () => {
  const runtime = new FakeRuntime();
  const history = new FakeSession("s-issuerless", "ahp:acme:issuerless");
  history.emit("delivery.admitted", {
    deliveryId: "d-issuerless",
    principal: { id: "dup", type: "user" },
    source: { channel: "web" },
  });
  history.emit("delivery.consumed", {
    deliveryId: "d-issuerless",
    turnId: "turn-issuerless",
    parts: [{ kind: "text", text: "approve" }],
  });
  history.emit("turn.started", { turnId: "turn-issuerless", cause: { kind: "delivery" } });
  history.emit("model.requested", { runId: "r-issuerless", owner: { turnId: "turn-issuerless" } });
  history.emit("call.requested", {
    callId: "call-issuerless",
    owner: { runId: "r-issuerless" },
    capability: { kind: "tool", name: "write_file", label: "Write file" },
    input: { path: "a.txt" },
  });
  history.emit("interaction.opened", {
    interactionId: "int-issuerless-approval",
    subject: { callId: "call-issuerless" },
    request: {
      kind: "approval",
      prompt: "Allow writing a.txt?",
      title: "Write file",
      options: [
        { id: "approve", label: "Allow", style: "primary" },
        { id: "deny", label: "Deny", style: "danger" },
      ],
    },
  });
  history.emit("interaction.opened", {
    interactionId: "int-issuerless-question",
    subject: { turnId: "turn-issuerless" },
    request: {
      kind: "question",
      prompt: "Which environment?",
      options: [
        { id: "staging", label: "Staging" },
        { id: "production", label: "Production" },
      ],
    },
  });
  runtime.sessions.set(history.address, history);

  const cold = new AhpHost({
    provider: "eve",
    name: "eve multiplayer",
    description: "Multiplayer test agent",
    sessionNamespace: (auth: AuthResult) => String(auth.attributes.workspace ?? ""),
  });
  const dupB = await connect(cold, runtime, authFromIssuer("https://issuer-b.example"));
  try {
    await initialize(dupB.client, "issuerless-b");
    await dupB.client.subscribe("ahp-chat:/issuerless");
    dupB.client.dispatch(
      "ahp-chat:/issuerless",
      {
        type: "chat/toolCallConfirmed",
        turnId: "turn-issuerless",
        toolCallId: "call-issuerless",
        approved: true,
        confirmed: "user-action",
      } as never,
      1,
    );
    dupB.client.dispatch(
      "ahp-chat:/issuerless",
      {
        type: "chat/inputCompleted",
        requestId: "int-issuerless-question",
        response: "accept",
      } as never,
      2,
    );
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(history.answers.length, 0);
  } finally {
    await dupB.close();
  }
});

test("a live proactive turn keeps its delivery principal key and issuer", async () => {
  const issuerA = "https://issuer-a.example";
  const runtime = new FakeRuntime();
  const host = new AhpHost({
    provider: "eve",
    name: "eve multiplayer",
    description: "Multiplayer test agent",
    sessionNamespace: (auth: AuthResult) => String(auth.attributes.workspace ?? ""),
  });
  const { channel } = createAhpChannelInternal(() => ({}), host);
  const dupA = await connect(host, runtime, authFromIssuer(issuerA));
  const sources = (address: string) => ({
    async create() {
      return { created: true, session: runtime.session(address) };
    },
    async send(message: string, options: { readonly auth?: AuthResult | null }) {
      await runtime
        .session(address)
        .send(message, { auth: options.auth ?? null, idempotencyKey: "live" });
      return {
        sessionId: "s",
        deliveryId: "d",
        stream: async function* () {},
        result: Promise.resolve({}),
      };
    },
  });
  try {
    await initialize(dupA.client, "live-dup-a");
    const fake = runtime.session("ahp:acme:proactive") as FakeSession;
    fake.deliveryPrincipal = { id: "dup", type: "user", issuer: issuerA };
    await dupA.client.subscribe("ahp-chat:/proactive");
    await dupA.client.subscribe("ahp-session:/proactive");

    await channel.receive!(
      {
        message: "approve",
        target: { session: "proactive", chat: "proactive" },
        auth: authFromIssuer(issuerA),
      } as never,
      {
        from: ((address: string) => sources(address)) as never,
        resolveSession: (async (address: string) => runtime.resolve(address)) as never,
      } as never,
    );
    await waitFor(
      () =>
        actionFrames(dupA.sink).find((envelope) => envelope.action.type === "chat/toolCallReady"),
      "live approval",
    );
    fake.emit("interaction.opened", {
      interactionId: "int-live-question",
      subject: { turnId: fake.lastTurnId },
      request: {
        kind: "question",
        prompt: "Which environment?",
        options: [
          { id: "staging", label: "Staging" },
          { id: "production", label: "Production" },
        ],
      },
    });
    await waitFor(
      () =>
        actionFrames(dupA.sink).find((envelope) => envelope.action.type === "chat/inputRequested"),
      "live question",
    );

    const dupNoIssuer = await connect(host, runtime, {
      ...authOf("dup", { workspace: "acme" }),
      issuer: undefined,
    });
    try {
      await initialize(dupNoIssuer.client, "live-dup-none");
      await dupNoIssuer.client.subscribe("ahp-chat:/proactive");
      const answersBefore = fake.answers.length;
      dupNoIssuer.client.dispatch(
        "ahp-chat:/proactive",
        {
          type: "chat/inputCompleted",
          requestId: "int-live-question",
          response: "accept",
        } as never,
        1,
      );
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.equal(fake.answers.length, answersBefore);
      dupNoIssuer.client.dispatch(
        "ahp-chat:/proactive",
        {
          type: "chat/toolCallConfirmed",
          turnId: String(fake.lastTurnId),
          toolCallId: "call-proactive",
          approved: true,
          confirmed: "user-action",
        } as never,
        2,
      );
      dupNoIssuer.client.dispatch(
        "ahp-chat:/proactive",
        {
          type: "chat/turnStarted",
          turnId: "issuerless-turn",
          startedAt: new Date().toISOString(),
          message: { text: "approve", origin: { kind: "user" } } as never,
        } as never,
        3,
      );
      await new Promise((resolve) => setTimeout(resolve, 80));
      assert.equal(fake.answers.length, answersBefore);
    } finally {
      await dupNoIssuer.close();
    }

    dupA.client.dispatch(
      "ahp-chat:/proactive",
      {
        type: "chat/inputCompleted",
        requestId: "int-live-question",
        response: "accept",
      } as never,
      4,
    );
    await waitFor(() => (fake.answers.length > 0 ? true : undefined), "issuer-bearing answer");
  } finally {
    await dupA.close();
  }
});
