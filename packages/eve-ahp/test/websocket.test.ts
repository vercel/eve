import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";

import { WebSocketServer } from "ws";
import { AhpClient } from "@microsoft/agent-host-protocol/client";
import { WebSocketTransport } from "@microsoft/agent-host-protocol/ws";

import { AhpHost } from "../extension/lib/host.ts";
import { FakeRuntime } from "./fake.ts";

async function startServer() {
  const host = new AhpHost({
    provider: "eve",
    name: "ws test agent",
    description: "Test agent",
  });
  const runtime = new FakeRuntime();
  const server = new WebSocketServer({ port: 0 });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  server.on("connection", (socket) => {
    const connection = host.connect(
      {
        send: (data) => socket.send(data),
        close: () => socket.close(),
      },
      runtime,
    );
    socket.on("message", (data) => connection.receive(data.toString()));
    socket.on("close", () => connection.close());
  });
  const port = (server.address() as AddressInfo).port;
  return {
    host,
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

test("official WebSocketTransport completes initialize, createSession, and listSessions", async () => {
  const server = await startServer();
  const client = await openClient(server.url);
  try {
    const initialized = await client.initialize({
      clientId: "ws-client",
      protocolVersions: ["1.1.0"],
      initialSubscriptions: ["ahp-root://"],
    });
    assert.equal(initialized.protocolVersion, "1.1.0");
    assert.ok(initialized.snapshots.some((snapshot) => snapshot.resource === "ahp-root://"));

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
      message: { text: "Say hello", origin: { kind: "user" } },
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

test("reconnect works on a brand-new WebSocket without initialize", async () => {
  const server = await startServer();
  const first = await openClient(server.url);
  let lastSeen = 0;
  try {
    const initialized = await first.initialize({
      clientId: "reconnect-ws",
      protocolVersions: ["1.1.0"],
    });
    await first.request("createSession", { channel: "ahp-session:/ws-reconnect" });
    await first.subscribe("ahp-chat:/ws-reconnect");
    lastSeen = initialized.serverSeq;
    const fake = server.runtime.sessions.get("ahp:ws-reconnect:ws-reconnect")!;
    fake.emit("content.delta", { partId: "p1", kind: "text", delta: "after" });
    const start = Date.now();
    while (server.host.serverSeq <= lastSeen && Date.now() - start < 3_000) {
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
