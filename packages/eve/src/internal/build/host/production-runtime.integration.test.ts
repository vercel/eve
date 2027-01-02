import { createConnection, type AddressInfo } from "node:net";

import { getRouterParams } from "h3";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createDirectApp,
  createDirectRouter,
  startDirectNodeServer,
} from "#internal/build/host/production-runtime.js";

function encodeClientFrame(input: {
  readonly fin?: boolean;
  readonly opcode: number;
  readonly payload: Buffer;
}): Buffer {
  const fin = input.fin ?? true;
  const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
  const len = input.payload.byteLength;
  let headerLen = 2;
  if (len >= 126 && len < 65536) headerLen = 4;
  else if (len >= 65536) headerLen = 10;
  const frame = Buffer.allocUnsafe(headerLen + 4 + len);
  frame[0] = (fin ? 0x80 : 0x00) | (input.opcode & 0x0f);
  if (len < 126) {
    frame[1] = 0x80 | len;
  } else if (len < 65536) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(len, 2);
  } else {
    frame[1] = 0x80 | 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
  }
  mask.copy(frame, headerLen);
  for (let i = 0; i < len; i++) {
    frame[headerLen + 4 + i] = input.payload[i]! ^ mask[i & 3]!;
  }
  return frame;
}

function sendRawTcp(port: number, raw: string | Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const socket = createConnection({ host: "127.0.0.1", port }, () => {
      socket.write(raw);
    });
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.on("end", () => resolve(Buffer.concat(chunks)));
    socket.on("close", () => resolve(Buffer.concat(chunks)));
    socket.on("error", reject);
  });
}

describe("production-runtime", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("returns 426 Upgrade Required for HTTP websocket upgrade requests matching a ws route", async () => {
    let seenId: string | undefined;
    const router = createDirectRouter({
      httpRoutes: [
        {
          handler: () => new Response("http-ok"),
          method: "GET",
          path: "/rooms/:id",
        },
      ],
      wsRoutes: [
        {
          handler: (event) => {
            seenId = getRouterParams(event).id;
            return { open() {} };
          },
          path: "/rooms/:id",
        },
      ],
    });

    const httpResponse = await router.fetch(new Request("https://example.com/rooms/42"));
    expect(httpResponse.status).toBe(200);

    const upgradeResponse = await router.fetch(
      new Request("https://example.com/rooms/42", { headers: { upgrade: "websocket" } }),
    );
    expect(upgradeResponse.status).toBe(426);
    expect(seenId).toBe("42");
  });

  it("returns 400 instead of crashing on malformed Host or TRACE requests", async () => {
    vi.stubEnv("HOST", "127.0.0.1");
    vi.stubEnv("PORT", "0");
    const app = createDirectApp();
    const router = createDirectRouter({
      httpRoutes: [{ handler: () => new Response("ok"), method: "GET", path: "/health" }],
      wsRoutes: [],
    });
    const server = await startDirectNodeServer(app, router);
    try {
      const port = (server.address() as AddressInfo).port;

      const traceResponse = (
        await sendRawTcp(
          port,
          "TRACE /health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
        )
      ).toString("utf8");
      expect(traceResponse).toContain("HTTP/1.1 400");

      const badHostResponse = (
        await sendRawTcp(
          port,
          "GET /health HTTP/1.1\r\nHost: [invalid\r\nConnection: close\r\n\r\n",
        )
      ).toString("utf8");
      expect(badHostResponse).toContain("HTTP/1.1 400");

      const healthResponse = await fetch(`http://127.0.0.1:${port}/health`);
      expect(healthResponse.status).toBe(200);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("reassembles fragmented websocket frames, contains synchronous hook errors, and rejects oversized frames", async () => {
    vi.stubEnv("HOST", "127.0.0.1");
    vi.stubEnv("PORT", "0");
    const receivedMessages: string[] = [];
    const observedErrors: string[] = [];
    const app = createDirectApp();
    const router = createDirectRouter({
      httpRoutes: [{ handler: () => new Response("ok"), method: "GET", path: "/health" }],
      wsRoutes: [
        {
          handler: () => ({
            close() {
              throw new Error("sync-close-error");
            },
            error(_peer, error) {
              observedErrors.push(error.message);
              throw new Error("sync-error-hook-error");
            },
            message(peer, message) {
              const text = message.text();
              if (text === "bad-json") {
                message.json();
              }
              receivedMessages.push(text);
              peer.send(`echo:${text}`);
            },
          }),
          path: "/ws",
        },
      ],
    });
    const server = await startDirectNodeServer(app, router, { websocket: true });
    try {
      const port = (server.address() as AddressInfo).port;

      const handshake =
        "GET /ws HTTP/1.1\r\n" +
        `Host: 127.0.0.1:${port}\r\n` +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
        "Sec-WebSocket-Version: 13\r\n\r\n";

      const fragResult = await new Promise<Buffer>((resolve, reject) => {
        const chunks: Buffer[] = [];
        let upgraded = false;
        const socket = createConnection({ host: "127.0.0.1", port }, () => {
          socket.write(handshake);
        });
        socket.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
          const merged = Buffer.concat(chunks);
          if (!upgraded && merged.includes("\r\n\r\n")) {
            upgraded = true;
            socket.write(
              Buffer.concat([
                encodeClientFrame({ fin: false, opcode: 0x01, payload: Buffer.from("hel") }),
                encodeClientFrame({ fin: true, opcode: 0x09, payload: Buffer.from("ping") }),
                encodeClientFrame({ fin: true, opcode: 0x00, payload: Buffer.from("lo") }),
                encodeClientFrame({ fin: true, opcode: 0x01, payload: Buffer.from("bad-json") }),
              ]),
            );
            setTimeout(() => {
              socket.write(
                encodeClientFrame({ fin: true, opcode: 0x08, payload: Buffer.alloc(0) }),
              );
            }, 50);
          }
        });
        socket.on("end", () => resolve(Buffer.concat(chunks)));
        socket.on("close", () => resolve(Buffer.concat(chunks)));
        socket.on("error", reject);
      });

      expect(fragResult.toString("utf8")).toContain("101 Switching Protocols");
      expect(fragResult.toString("utf8")).toContain("echo:hello");
      expect(receivedMessages).toEqual(["hello"]);
      expect(observedErrors.length).toBeGreaterThanOrEqual(1);

      const oversizedResult = await new Promise<Buffer>((resolve, reject) => {
        const chunks: Buffer[] = [];
        let upgraded = false;
        const socket = createConnection({ host: "127.0.0.1", port }, () => {
          socket.write(handshake);
        });
        socket.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
          const merged = Buffer.concat(chunks);
          if (!upgraded && merged.includes("\r\n\r\n")) {
            upgraded = true;
            const oversizedHeader = Buffer.alloc(14);
            oversizedHeader[0] = 0x82;
            oversizedHeader[1] = 0x80 | 127;
            oversizedHeader.writeBigUInt64BE(BigInt(32 * 1024 * 1024), 2);
            socket.write(oversizedHeader);
          }
        });
        socket.on("end", () => resolve(Buffer.concat(chunks)));
        socket.on("close", () => resolve(Buffer.concat(chunks)));
        socket.on("error", reject);
      });

      const headerEnd = oversizedResult.indexOf("\r\n\r\n");
      const wsBytes = oversizedResult.subarray(headerEnd + 4);
      expect(wsBytes[0]).toBe(0x88);
      expect(wsBytes.readUInt16BE(2)).toBe(1009);

      const emptyFloodResult = await new Promise<Buffer>((resolve, reject) => {
        const chunks: Buffer[] = [];
        let upgraded = false;
        const socket = createConnection({ host: "127.0.0.1", port }, () => {
          socket.write(handshake);
        });
        socket.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
          const merged = Buffer.concat(chunks);
          if (!upgraded && merged.includes("\r\n\r\n")) {
            upgraded = true;
            const frames: Buffer[] = [
              encodeClientFrame({ fin: false, opcode: 0x01, payload: Buffer.alloc(0) }),
            ];
            for (let i = 0; i < 1030; i++) {
              frames.push(
                encodeClientFrame({ fin: false, opcode: 0x00, payload: Buffer.alloc(0) }),
              );
            }
            socket.write(Buffer.concat(frames));
          }
        });
        socket.on("end", () => resolve(Buffer.concat(chunks)));
        socket.on("close", () => resolve(Buffer.concat(chunks)));
        socket.on("error", reject);
      });

      const emptyFloodWsBytes = emptyFloodResult.subarray(emptyFloodResult.indexOf("\r\n\r\n") + 4);
      expect(emptyFloodWsBytes[0]).toBe(0x88);
      expect(emptyFloodWsBytes.readUInt16BE(2)).toBe(1008);

      const healthAfter = await fetch(`http://127.0.0.1:${port}/health`);
      expect(healthAfter.status).toBe(200);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("isolates WebSocket topic broadcasts by upgrade namespace and decodes split TCP frame chunks", async () => {
    vi.stubEnv("HOST", "127.0.0.1");
    vi.stubEnv("PORT", "0");
    const app = createDirectApp();
    const receivedByTenant: Record<string, string[]> = { a: [], b: [] };
    const wsRouter = createDirectRouter({
      httpRoutes: [],
      wsRoutes: [
        {
          handler: () => ({
            message(peer, message) {
              const text = message.text();
              if (text.startsWith("pub:")) {
                peer.publish("updates", text.slice(4));
              } else {
                receivedByTenant[peer.namespace]?.push(text);
                peer.send(`ack:${text}`);
              }
            },
            open(peer) {
              peer.subscribe("updates");
            },
            upgrade(request) {
              const tenant = new URL(request.url).searchParams.get("tenant") ?? "a";
              return { namespace: tenant };
            },
          }),
          path: "/ws",
        },
      ],
    });

    const server = await startDirectNodeServer(app, wsRouter, { websocket: true });

    const connectWs = (tenant: string) =>
      new Promise<{
        readonly received: string[];
        readonly socket: ReturnType<typeof createConnection>;
        readonly waitForText: (expected: string) => Promise<void>;
      }>((resolve, reject) => {
        const address = server.address();
        if (address === null || typeof address === "string") {
          reject(new Error("Missing server port"));
          return;
        }
        const received: string[] = [];
        const waiters: Array<() => void> = [];
        let upgraded = false;
        let rx = Buffer.alloc(0);
        const socket = createConnection({ host: "127.0.0.1", port: address.port }, () => {
          socket.write(
            [
              `GET /ws?tenant=${tenant} HTTP/1.1`,
              `Host: 127.0.0.1:${address.port}`,
              "Upgrade: websocket",
              "Connection: Upgrade",
              "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
              "Sec-WebSocket-Version: 13",
              "",
              "",
            ].join("\r\n"),
          );
        });
        socket.on("data", (chunk: Buffer) => {
          rx = Buffer.concat([rx, chunk]);
          if (!upgraded) {
            const idx = rx.indexOf("\r\n\r\n");
            if (idx === -1) return;
            upgraded = true;
            rx = rx.subarray(idx + 4);
            resolve({
              received,
              socket,
              waitForText: (expected) =>
                new Promise<void>((res) => {
                  const check = () => {
                    if (received.includes(expected)) res();
                  };
                  waiters.push(check);
                  check();
                }),
            });
          }
          while (rx.byteLength >= 2) {
            const len = rx[1]! & 0x7f;
            if (len >= 126 || rx.byteLength < 2 + len) break;
            received.push(rx.subarray(2, 2 + len).toString("utf8"));
            rx = rx.subarray(2 + len);
            for (const w of waiters) w();
          }
        });
        socket.on("error", reject);
      });

    try {
      const a1 = await connectWs("a");
      const a2 = await connectWs("a");
      const b1 = await connectWs("b");

      const frame = encodeClientFrame({
        fin: true,
        opcode: 0x01,
        payload: Buffer.from("pub:secret-a"),
      });
      for (let i = 0; i < frame.byteLength; i += 2) {
        a1.socket.write(frame.subarray(i, Math.min(i + 2, frame.byteLength)));
        await new Promise((r) => setTimeout(r, 2));
      }

      await a2.waitForText("secret-a");
      b1.socket.write(
        encodeClientFrame({ fin: true, opcode: 0x01, payload: Buffer.from("ping-b") }),
      );
      await b1.waitForText("ack:ping-b");

      expect(a2.received).toContain("secret-a");
      expect(b1.received).not.toContain("secret-a");
      expect(receivedByTenant.b).toEqual(["ping-b"]);

      a1.socket.destroy();
      a2.socket.destroy();
      b1.socket.destroy();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
