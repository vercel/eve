import type { WebSocketRouteHooks } from "#channel/routes.js";
import {
  createNodeWebSocketServer,
  type NodeWebSocketServer,
} from "#services/http/websocket-server.js";

export type DevWebSocketAdapter = NodeWebSocketServer;

export function createDevWebSocketAdapter(
  resolveHooks: (request: Request) => Promise<WebSocketRouteHooks>,
): DevWebSocketAdapter {
  return createNodeWebSocketServer(resolveHooks);
}
