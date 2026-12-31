import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

import nodeAdapter, { type NodeOptions } from "crossws/adapters/node";

import type { WebSocketPeer, WebSocketRouteHooks } from "#channel/routes.js";

const MAX_WS_PAYLOAD_BYTES = 16 * 1024 * 1024;
const MAX_WS_FRAGMENTS = 1024;

export interface NodeWebSocketServer {
  handleUpgrade(incoming: IncomingMessage, socket: Duplex, head: Buffer): Promise<void>;
  closeAll(code?: number, reason?: string): void;
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function containWebSocketHooks(
  hooks: WebSocketRouteHooks,
  isDestroyed: () => boolean,
): NonNullable<NodeOptions["hooks"]> {
  const reportError = async (peer: WebSocketPeer, error: unknown): Promise<void> => {
    if (hooks.error === undefined) return;
    try {
      await hooks.error(peer, toError(error));
    } catch {}
  };

  return {
    ...(hooks.upgrade !== undefined && {
      async upgrade(request) {
        try {
          const result = await hooks.upgrade!(request);
          if (isDestroyed()) return { handled: true };
          if (result instanceof Response) return result;
          return result as Awaited<
            ReturnType<NonNullable<NonNullable<NodeOptions["hooks"]>["upgrade"]>>
          >;
        } catch (error) {
          if (isDestroyed()) return { handled: true };
          throw error;
        }
      },
    }),
    ...(hooks.open !== undefined && {
      async open(peer) {
        try {
          await hooks.open!(peer);
        } catch (error) {
          await reportError(peer, error);
          peer.terminate();
        }
      },
    }),
    ...(hooks.message !== undefined && {
      async message(peer, message) {
        try {
          await hooks.message!(peer, message);
        } catch (error) {
          await reportError(peer, error);
        }
      },
    }),
    ...(hooks.close !== undefined && {
      async close(peer, details) {
        try {
          await hooks.close!(peer, details);
        } catch {}
      },
    }),
    ...(hooks.error !== undefined && {
      async error(peer, error) {
        await reportError(peer, error);
      },
    }),
  };
}

export function createNodeWebSocketServer(
  resolveHooks: (request: Request) => Promise<WebSocketRouteHooks>,
): NodeWebSocketServer {
  const requestSockets = new WeakMap<Request, Duplex>();
  const adapter = nodeAdapter({
    serverOptions: {
      maxFragments: MAX_WS_FRAGMENTS,
      maxPayload: MAX_WS_PAYLOAD_BYTES,
    } as NodeOptions["serverOptions"],
    async resolve(request) {
      const socket = requestSockets.get(request);
      const isDestroyed = () => socket?.destroyed === true;
      const hooks = await resolveHooks(request);
      if (isDestroyed()) {
        return { upgrade: () => ({ handled: true }) };
      }
      return containWebSocketHooks(hooks, isDestroyed);
    },
  });

  return {
    async handleUpgrade(incoming, socket, head) {
      const onPreUpgradeError = () => {
        if (!socket.destroyed) socket.destroy();
      };
      socket.on("error", onPreUpgradeError);
      try {
        const host = incoming.headers.host ?? "localhost";
        const protocol =
          (incoming.socket as { readonly encrypted?: boolean } | undefined)?.encrypted === true ||
          incoming.headers["x-forwarded-proto"] === "https"
            ? "https"
            : "http";
        const headers = new Headers();
        for (const [key, value] of Object.entries(incoming.headers)) {
          if (value === undefined) continue;
          if (Array.isArray(value)) {
            for (const item of value) headers.append(key, item);
          } else {
            headers.set(key, value);
          }
        }
        let webRequest: Request;
        try {
          webRequest = new Request(`${protocol}://${host}${incoming.url ?? "/"}`, {
            headers,
            method: "GET",
          });
        } catch {
          if (!socket.destroyed) {
            socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
          }
          return;
        }
        const remoteAddress = incoming.socket?.remoteAddress;
        if (remoteAddress !== undefined) {
          Object.defineProperty(webRequest, "ip", {
            configurable: true,
            value: remoteAddress,
          });
        }
        requestSockets.set(webRequest, socket);
        await adapter.handleUpgrade(incoming, socket, head, webRequest);
      } finally {
        socket.off("error", onPreUpgradeError);
      }
    },

    closeAll(code = 1001, reason = "") {
      void adapter.close(code, reason);
    },
  };
}
