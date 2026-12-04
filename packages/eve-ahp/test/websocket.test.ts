import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";

import { WebSocketServer } from "ws";
import type { WsSocket } from "ws";
import { AhpClient } from "@microsoft/agent-host-protocol/client";
import type { RootState } from "@microsoft/agent-host-protocol";
import { WebSocketTransport } from "@microsoft/agent-host-protocol/ws";

import type { WebSocketRouteHooks } from "eve/channels";
import { none } from "eve/channels/auth";
import type { AuthResult } from "eve/channels/auth";

import { ahpChannel } from "../extension/lib/channel.ts";
import { FakeRuntime } from "./fake.ts";

function routeArgs(runtime: FakeRuntime) {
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
        idempotencyKey: options.idempotencyKey ?? "ws",
      });
      return {
        sessionId: "s",
        deliveryId: "d",
        stream: async function* () {},
        result: Promise.resolve({}),
      };
    },
  });
  return {
    describe: async () => ({
      name: "Described agent",
      description: "Described by eve",
      tools: [],
      skills: [],
    }),
    from: (address: string) => sourceOf(address),
    resolveSession: async (address: string) => runtime.session(address),
    attachSession: (id: string) => runtime.attach(id),
    params: {},
    requestIp: null,
    waitUntil: () => void 0,
    experimental: { subscriptions: { emit: async () => false } },
    invokeTool: async () => {
      throw new Error("unused");
    },
    listSkillFiles: async () => [],
    readSkill: async () => new Uint8Array(),
    to: async () => {
      throw new Error("unused");
    },
  };
}

async function startServer() {
  const channel = ahpChannel({ route: "/ahp", auth: none() });
  const route = channel.routes[0]!;
  if (route.transport !== "websocket") throw new Error("expected a websocket route");
  const runtime = new FakeRuntime();
  const server = new WebSocketServer({ port: 0 });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const peers = new Map<
    WsSocket,
    {
      readonly hooks: WebSocketRouteHooks;
      readonly peer: { readonly id: string; send(data: string): void; close(): void };
    }
  >();
  let peerIndex = 0;
  server.on("connection", (socket) => {
    void (async () => {
      const request = new Request("http://agent.test/ahp");
      const hooks = await route.handler(request, routeArgs(runtime) as never);
      const upgraded = await hooks.upgrade?.(request);
      if (upgraded instanceof Response) {
        socket.close();
        return;
      }
      peerIndex += 1;
      const peer = {
        id: `peer-${peerIndex}`,
        context: upgraded?.context ?? {},
        send: (data: string) => socket.send(data),
        close: () => socket.close(),
      };
      peers.set(socket, { hooks, peer });
      await hooks.open?.(peer as never);
    })();
    socket.on("message", (data) => {
      const entry = peers.get(socket);
      if (entry === undefined) return;
      void entry.hooks.message?.(
        entry.peer as never,
        {
          text: () => data.toString(),
        } as never,
      );
    });
    socket.on("close", () => {
      const entry = peers.get(socket);
      if (entry === undefined) return;
      void entry.hooks.close?.(entry.peer as never, { code: 1000, reason: "done" });
      peers.delete(socket);
    });
  });
  const port = (server.address() as AddressInfo).port;
  return {
    runtime,
    url: `ws://127.0.0.1:${port}`,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function openClient(url: string) {
  const transport = await WebSocketTransport.connect(url);
  const client = new AhpClient(transport, { requestTimeoutMs: 5_000 });
  client.connect();
  return client;
}

test("the actual ahpChannel WS() route serves initialize, createSession, and listSessions", async () => {
  const server = await startServer();
  const client = await openClient(server.url);
  try {
    const initialized = await client.initialize({
      clientId: "ws-client",
      protocolVersions: ["1.1.0"],
      initialSubscriptions: ["ahp-root://"],
    });
    assert.equal(initialized.protocolVersion, "1.1.0");
    const root = initialized.snapshots.find((snapshot) => snapshot.resource === "ahp-root://")!;
    assert.equal((root.state as RootState).agents[0]!.displayName, "Described agent");
    assert.equal((root.state as RootState).agents[0]!.description, "Described by eve");

    await client.request("createSession", { channel: "ahp-session:/ws" });
    const listed = await client.request("listSessions", { channel: "ahp-root://" });
    assert.equal(listed.items.length, 1);
    assert.equal(listed.items[0]!.resource, "ahp-session:/ws");

    const { subscription } = await client.subscribe("ahp-chat:/ws");
    const actions: string[] = [];
    void (async () => {
      for await (const event of subscription) {
        if (event.type === "action") actions.push(event.params.action.type);
      }
    })();
    client.dispatch("ahp-chat:/ws", {
      type: "chat/turnStarted",
      turnId: "ws-turn",
      startedAt: new Date().toISOString(),
      message: { text: "Say hello", origin: { kind: "user" } } as never,
    } as never);
    const start = Date.now();
    while (!actions.includes("chat/turnComplete") && Date.now() - start < 3_000) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.ok(actions.includes("chat/responsePart"));
    assert.ok(actions.includes("chat/turnComplete"));
  } finally {
    await client.shutdown();
    await server.close();
  }
});

test("reconnect works on a brand-new WebSocket through the channel route without initialize", async () => {
  const server = await startServer();
  const first = await openClient(server.url);
  let lastSeen = 0;
  try {
    const initialized = await first.initialize({
      clientId: "reconnect-ws",
      protocolVersions: ["1.1.0"],
    });
    await first.request("createSession", { channel: "ahp-session:/ws-reconnect" });
    const { subscription } = await first.subscribe("ahp-chat:/ws-reconnect");
    const actions: string[] = [];
    void (async () => {
      for await (const event of subscription) {
        if (event.type === "action") actions.push(event.params.action.type);
      }
    })();
    lastSeen = initialized.serverSeq;
    first.dispatch("ahp-chat:/ws-reconnect", {
      type: "chat/turnStarted",
      turnId: "ws-reconnect-turn",
      startedAt: new Date().toISOString(),
      message: { text: "Say hello", origin: { kind: "user" } } as never,
    } as never);
    const start = Date.now();
    while (!actions.includes("chat/turnComplete") && Date.now() - start < 3_000) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  } finally {
    await first.shutdown();
  }

  const second = await openClient(server.url);
  try {
    const replay = await second.reconnect({
      clientId: "reconnect-ws",
      lastSeenServerSeq: lastSeen,
      subscriptions: ["ahp-chat:/ws-reconnect"],
    });
    assert.equal(replay.type, "replay");
    if (replay.type === "replay") assert.ok(replay.actions.length > 0);

    const snapshot = await second.reconnect({
      clientId: "reconnect-ws",
      lastSeenServerSeq: -1,
      subscriptions: ["ahp-chat:/ws-reconnect"],
    });
    assert.equal(snapshot.type, "snapshot");
    if (snapshot.type === "snapshot") {
      assert.ok(snapshot.snapshots.some((item) => item.resource === "ahp-chat:/ws-reconnect"));
    }
  } finally {
    await second.shutdown();
    await server.close();
  }
});
