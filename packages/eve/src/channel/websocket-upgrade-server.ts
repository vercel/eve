import { createServer, type IncomingMessage, type Server } from "node:http";
import type { Duplex } from "node:stream";
import type {
  WebSocketRouteHandler,
  WebSocketRouteHooks,
  WebSocketUpgradeRequest,
} from "#channel/routes.js";

type NodeUpgradeListener = (request: IncomingMessage, socket: Duplex, head: Buffer) => unknown;

interface NodeWebSocketUpgradeRequest extends WebSocketUpgradeRequest {
  readonly runtime?: {
    readonly node?: {
      readonly req?: IncomingMessage;
      readonly upgrade?: { readonly head?: Buffer; readonly socket?: Duplex };
    };
  };
}

/** Escape hatch exposing a Node HTTP server facade for `WS()` route upgrade handlers. */
export interface WebSocketUpgradeServerBridge {
  readonly route: WebSocketRouteHandler;
  readonly server: Server;
}

/** Creates a Node HTTP server facade and `WS()` route handler forwarding raw upgrade events into it. */
export function createWebSocketUpgradeServer(): WebSocketUpgradeServerBridge {
  const server = createServer();
  const route: WebSocketRouteHandler = () =>
    ({
      async upgrade(request) {
        const node = (request as NodeWebSocketUpgradeRequest).runtime?.node;
        const nodeRequest = node?.req;
        const socket = node?.upgrade?.socket;
        const head = node?.upgrade?.head;
        if (!nodeRequest || !socket || !head) {
          return Response.json(
            {
              error: "This WebSocket route cannot expose a Node upgrade event on the current host.",
              ok: false,
            },
            { status: 501 },
          );
        }
        if (typeof nodeRequest.url !== "string" || nodeRequest.url.length === 0) {
          const url = new URL(request.url);
          nodeRequest.url = `${url.pathname}${url.search}`;
        }
        const listeners = server.listeners("upgrade") as NodeUpgradeListener[];
        if (listeners.length === 0) {
          return Response.json(
            {
              error: "No upgrade listeners are registered on this WebSocket server bridge.",
              ok: false,
            },
            { status: 500 },
          );
        }
        for (const listener of listeners) {
          await Promise.resolve(listener.call(server, nodeRequest, socket, head));
        }
        return { handled: true };
      },
    }) satisfies WebSocketRouteHooks;
  return { route, server };
}
