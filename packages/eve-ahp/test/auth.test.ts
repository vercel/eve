import assert from "node:assert/strict";
import { test } from "node:test";

import { AhpClient, InMemoryTransport, RpcError } from "@microsoft/agent-host-protocol/client";
import type { WebSocketRouteHooks } from "eve/channels";
import type { AuthResult } from "eve/channels/auth";

import { AhpHost } from "../extension/lib/host.ts";
import { createAhpChannelInternal } from "../extension/lib/create.ts";
import { FakeRuntime, eventFrame } from "./fake.ts";

interface Captured {
  readonly creates: { address: string; auth?: AuthResult | null }[];
  readonly sends: { address: string; auth?: AuthResult | null }[];
}

function agent(name: string, principalId: string): AuthResult {
  return {
    attributes: {},
    authenticator: "test",
    principalId: `${principalId}:${name}`,
    principalType: "user",
  };
}

function sources(runtime: FakeRuntime, captured: Captured) {
  return (address: string) => ({
    async create(options: { readonly auth?: AuthResult | null }) {
      captured.creates.push({ address, auth: options.auth });
      return { created: true, session: runtime.session(address) };
    },
    async send(message: string, options: { readonly auth?: AuthResult | null }) {
      captured.sends.push({ address, auth: options.auth });
      await runtime.session(address).send(message, { idempotencyKey: "auth-test" });
      return {
        sessionId: "s",
        deliveryId: "d",
        stream: async function* () {},
        result: Promise.resolve({}),
      };
    },
  });
}

function routeArgs(runtime: FakeRuntime, captured: Captured) {
  return {
    describe: async () => ({
      name: "Auth agent",
      description: "Auth agent",
      tools: [],
      skills: [],
    }),
    from: sources(runtime, captured),
    resolveSession: async (address: string) => runtime.resolve(address),
    attachSession: (id: string) => runtime.attach(id),
  };
}

function makeChannel(auth: (request: Request) => AuthResult | null, existingHost?: AhpHost) {
  const host =
    existingHost ??
    new AhpHost({
      provider: "eve",
      name: "Auth agent",
      description: "Auth agent",
    });
  const { channel } = createAhpChannelInternal(() => ({ auth, route: "/ahp" }), host);
  const route = channel.routes[0]!;
  if (route.transport !== "websocket") throw new Error("expected a websocket route");
  return { host, channel, route };
}

async function connect(
  route: { readonly handler: (request: Request, args: never) => unknown },
  runtime: FakeRuntime,
  captured: Captured,
  request: Request,
): Promise<
  | { readonly rejected: Response }
  | {
      readonly rejected?: undefined;
      readonly client: AhpClient;
      readonly hooks: WebSocketRouteHooks;
      readonly peer: { readonly id: string; readonly context: Record<string, unknown> };
      readonly close: () => Promise<void>;
    }
> {
  const hooks = (await route.handler(
    request,
    routeArgs(runtime, captured) as never,
  )) as WebSocketRouteHooks;
  const upgraded = await hooks.upgrade?.(request);
  if (upgraded instanceof Response) return { rejected: upgraded };
  const [clientTransport, serverTransport] = InMemoryTransport.pair();
  const peer = {
    id: `peer-${Math.random()}`,
    context: upgraded?.context ?? {},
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
  return {
    client,
    hooks,
    peer,
    async close() {
      await client.shutdown();
      await hooks.close?.(peer as never, { code: 1000, reason: "done" });
    },
  };
}

test("an upgrade without an auth policy is rejected with a 401 response", async () => {
  const host = new AhpHost({ provider: "eve", name: "eve", description: "eve" });
  const { channel } = createAhpChannelInternal(() => ({ route: "/ahp" }), host);
  const route = channel.routes[0]!;
  if (route.transport !== "websocket") throw new Error("expected a websocket route");
  const hooks = await route.handler(new Request("http://agent.test/ahp"), {} as never);
  const upgraded = await hooks.upgrade?.(new Request("http://agent.test/ahp"));
  assert.ok(upgraded instanceof Response);
  assert.equal(upgraded.status, 401);
});

test("principals are isolated and their auth reaches eve create and send", async () => {
  const { channel, route } = makeChannel((request) => {
    const header = request.headers.get("x-principal");
    return header === null ? null : agent(header, header);
  });
  const runtime = new FakeRuntime();
  const captured: Captured = { creates: [], sends: [] };

  const alice = await connect(
    route,
    runtime,
    captured,
    new Request("http://agent.test/ahp", { headers: { "x-principal": "alice" } }),
  );
  const bob = await connect(
    route,
    runtime,
    captured,
    new Request("http://agent.test/ahp", { headers: { "x-principal": "bob" } }),
  );
  assert.ok(alice.rejected === undefined && bob.rejected === undefined);
  try {
    await alice.client.initialize({ clientId: "alice", protocolVersions: ["1.1.0"] });
    await bob.client.initialize({ clientId: "bob", protocolVersions: ["1.1.0"] });
    await alice.client.request("createSession", { channel: "ahp-session:/alice" });
    await alice.client.request("createChat", {
      channel: "ahp-session:/alice",
      chat: "ahp-chat:/alice-work",
      title: "Alice chat",
      initialMessage: { text: "Hello", origin: { kind: "user" } } as never,
    });
    await bob.client.request("createSession", { channel: "ahp-session:/bob" });

    const aliceList = await alice.client.request("listSessions", { channel: "ahp-root://" });
    const bobList = await bob.client.request("listSessions", { channel: "ahp-root://" });
    assert.deepEqual(
      aliceList.items.map((item) => item.resource),
      ["ahp-session:/alice"],
    );
    assert.deepEqual(
      bobList.items.map((item) => item.resource),
      ["ahp-session:/bob"],
    );

    await assert.rejects(
      bob.client.subscribe("ahp-chat:/alice-work"),
      (error: unknown) => error instanceof RpcError && error.code === -32001,
    );
    await assert.rejects(
      bob.client.request("disposeSession", { channel: "ahp-session:/alice" }),
      (error: unknown) => error instanceof RpcError && error.code === -32001,
    );

    const aliceAuth = agent("alice", "alice");
    assert.ok(captured.creates.some((entry) => entry.auth?.principalId === aliceAuth.principalId));
    await channel.receive!(
      {
        message: "Hello again",
        target: { session: "alice", chat: "alice-work" },
        auth: aliceAuth,
      } as never,
      {
        from: sources(runtime, captured) as never,
        resolveSession: async (address: string) => runtime.resolve(address),
      } as never,
    );
    assert.ok(captured.sends.some((entry) => entry.auth?.principalId === aliceAuth.principalId));
  } finally {
    await alice.close();
    await bob.close();
  }
});

test("reconnect replays only the reconnecting principal's actions", async () => {
  const { route } = makeChannel((request) => {
    const header = request.headers.get("x-principal");
    return header === null ? null : agent(header, header);
  });
  const runtime = new FakeRuntime();
  const captured: Captured = { creates: [], sends: [] };

  const alice = await connect(
    route,
    runtime,
    captured,
    new Request("http://agent.test/ahp", { headers: { "x-principal": "alice" } }),
  );
  const bob = await connect(
    route,
    runtime,
    captured,
    new Request("http://agent.test/ahp", { headers: { "x-principal": "bob" } }),
  );
  assert.ok(alice.rejected === undefined && bob.rejected === undefined);
  let lastSeen = 0;
  try {
    const initialized = await alice.client.initialize({
      clientId: "alice",
      protocolVersions: ["1.1.0"],
    });
    lastSeen = initialized.serverSeq;
    await alice.client.request("createSession", { channel: "ahp-session:/same" });
    alice.client.dispatch("ahp-chat:/same", {
      type: "chat/turnStarted",
      turnId: "alice-turn",
      startedAt: new Date().toISOString(),
      message: { text: "Alice turn", origin: { kind: "user" } } as never,
    } as never);

    await bob.client.initialize({ clientId: "bob", protocolVersions: ["1.1.0"] });
    await bob.client.request("createSession", { channel: "ahp-session:/same" });
    bob.client.dispatch("ahp-chat:/same", {
      type: "chat/turnStarted",
      turnId: "bob-turn",
      startedAt: new Date().toISOString(),
      message: { text: "Bob turn", origin: { kind: "user" } } as never,
    } as never);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const root = await alice.client.subscribe("ahp-root://");
    const rootState = root.result.snapshot!.state as { readonly activeSessions: number };
    assert.equal(rootState.activeSessions, 1);
  } finally {
    await alice.close();
    await bob.close();
  }

  const reconnect = await connect(
    route,
    runtime,
    captured,
    new Request("http://agent.test/ahp", { headers: { "x-principal": "alice" } }),
  );
  assert.ok(reconnect.rejected === undefined);
  try {
    const result = await reconnect.client.reconnect({
      clientId: "alice",
      lastSeenServerSeq: lastSeen,
      subscriptions: ["ahp-chat:/same"],
    });
    assert.equal(result.type, "replay");
    if (result.type !== "replay") return;
    const turnIds = result.actions
      .filter((entry) => entry.action.type === "chat/turnStarted")
      .map((entry) => (entry.action as { turnId: string }).turnId);
    assert.ok(turnIds.includes("alice-turn"));
    assert.ok(!turnIds.includes("bob-turn"));
  } finally {
    await reconnect.close();
  }
});

test("a principal cannot hydrate another principal's durable session by URI", async () => {
  const authOf = (request: Request) => {
    const header = request.headers.get("x-principal");
    return header === null ? null : agent(header, header);
  };
  const { route } = makeChannel(authOf);
  const runtime = new FakeRuntime();
  const captured: Captured = { creates: [], sends: [] };
  const aliceRequest = () =>
    new Request("http://agent.test/ahp", { headers: { "x-principal": "alice" } });
  const bobRequest = () =>
    new Request("http://agent.test/ahp", { headers: { "x-principal": "bob" } });

  const alice = await connect(route, runtime, captured, aliceRequest());
  assert.ok(alice.rejected === undefined);
  try {
    await alice.client.initialize({ clientId: "alice", protocolVersions: ["1.1.0"] });
    await alice.client.request("createSession", { channel: "ahp-session:/secret" });
    alice.client.dispatch("ahp-chat:/secret", {
      type: "chat/turnStarted",
      turnId: "alice-secret",
      startedAt: new Date().toISOString(),
      message: { text: "Alice secret", origin: { kind: "user" } } as never,
    } as never);
    await new Promise((resolve) => setTimeout(resolve, 50));
  } finally {
    await alice.close();
  }

  const liveBob = await connect(route, runtime, captured, bobRequest());
  assert.ok(liveBob.rejected === undefined);
  try {
    await liveBob.client.initialize({ clientId: "bob", protocolVersions: ["1.1.0"] });
    await assert.rejects(
      liveBob.client.subscribe("ahp-session:/secret"),
      (error: unknown) => error instanceof RpcError && error.code === -32001,
    );
    await assert.rejects(
      liveBob.client.subscribe("ahp-chat:/secret"),
      (error: unknown) => error instanceof RpcError && error.code === -32001,
    );
    const liveReconnect = await liveBob.client.reconnect({
      clientId: "bob",
      lastSeenServerSeq: -1,
      subscriptions: ["ahp-session:/secret", "ahp-chat:/secret"],
    });
    assert.equal(liveReconnect.type, "snapshot");
    if (liveReconnect.type === "snapshot") assert.equal(liveReconnect.snapshots.length, 0);
  } finally {
    await liveBob.close();
  }

  const coldHost = new AhpHost({
    provider: "eve",
    name: "Auth agent",
    description: "Auth agent",
  });
  const { route: coldRoute } = makeChannel(authOf, coldHost);
  const coldBob = await connect(coldRoute, runtime, captured, bobRequest());
  assert.ok(coldBob.rejected === undefined);
  try {
    await coldBob.client.initialize({ clientId: "bob", protocolVersions: ["1.1.0"] });
    await assert.rejects(
      coldBob.client.subscribe("ahp-session:/secret"),
      (error: unknown) => error instanceof RpcError && error.code === -32001,
    );
    await assert.rejects(
      coldBob.client.subscribe("ahp-chat:/secret"),
      (error: unknown) => error instanceof RpcError && error.code === -32001,
    );
    const coldReconnect = await coldBob.client.reconnect({
      clientId: "bob",
      lastSeenServerSeq: -1,
      subscriptions: ["ahp-session:/secret", "ahp-chat:/secret"],
    });
    assert.equal(coldReconnect.type, "snapshot");
    if (coldReconnect.type === "snapshot") assert.equal(coldReconnect.snapshots.length, 0);
  } finally {
    await coldBob.close();
  }

  const coldAlice = await connect(coldRoute, runtime, captured, aliceRequest());
  assert.ok(coldAlice.rejected === undefined);
  try {
    await coldAlice.client.initialize({ clientId: "alice", protocolVersions: ["1.1.0"] });
    const resumed = await coldAlice.client.reconnect({
      clientId: "alice",
      lastSeenServerSeq: -1,
      subscriptions: ["ahp-session:/secret", "ahp-chat:/secret"],
    });
    assert.equal(resumed.type, "snapshot");
    if (resumed.type !== "snapshot") return;
    assert.equal(resumed.snapshots.length, 2);
    const chat = resumed.snapshots.find((snapshot) => snapshot.resource === "ahp-chat:/secret");
    assert.ok(chat !== undefined);
    const turns = (
      chat.state as { readonly turns: readonly { readonly message: { readonly text: string } }[] }
    ).turns;
    assert.equal(turns[0]!.message.text, "Alice secret");
  } finally {
    await coldAlice.close();
  }
});
