import { subscribe, unsubscribe } from "node:diagnostics_channel";
import type { Socket } from "node:net";
import { Server as TlsServer, type TLSSocket } from "node:tls";

interface ConnectionMessage {
  readonly socket: Socket;
}

interface Connection {
  socket: Socket;
  inFlight: number;
}

interface NitroAppLike {
  readonly hooks?: {
    hook(name: "shutdown" | "close", handler: () => void): unknown;
  };
}

function tcpSocket(socket: Socket): Socket {
  return (socket as Socket & { readonly _parent?: Socket | null })._parent ?? socket;
}

function upgraded(socket: Socket): boolean {
  return (socket as Socket & { readonly parser?: unknown }).parser === null;
}

export default function connectionDrainPlugin(nitroApp?: NitroAppLike): void {
  if (nitroApp?.hooks === undefined) return;

  const connections = new Map<Socket, Connection>();
  const tlsServers = new WeakSet<TlsServer>();
  let stopping = false;

  const onSocket = (message: unknown) => {
    const { socket } = message as ConnectionMessage;
    connections.set(socket, { socket, inFlight: 0 });
    socket.once("close", () => connections.delete(socket));
    const { server } = socket as Socket & { readonly server?: unknown };
    if (server instanceof TlsServer && !tlsServers.has(server)) {
      tlsServers.add(server);
      server.on("secureConnection", (tlsSocket: TLSSocket) => {
        const connection = connections.get(tcpSocket(tlsSocket));
        if (connection !== undefined) connection.socket = tlsSocket;
      });
    }
  };
  const onRequestStart = (message: unknown) => {
    const { socket } = message as ConnectionMessage;
    const connection = connections.get(tcpSocket(socket));
    if (connection !== undefined) connection.inFlight += 1;
  };
  const onResponseFinish = (message: unknown) => {
    const { socket } = message as ConnectionMessage;
    const connection = connections.get(tcpSocket(socket));
    if (connection === undefined) return;
    connection.inFlight -= 1;
    if (stopping && connection.inFlight === 0) socket.destroySoon();
  };

  subscribe("net.server.socket", onSocket);
  subscribe("http.server.request.start", onRequestStart);
  subscribe("http.server.response.finish", onResponseFinish);

  nitroApp.hooks.hook("shutdown", () => {
    stopping = true;
    for (const { socket, inFlight } of connections.values()) {
      if (inFlight === 0 && !upgraded(socket)) socket.destroy();
    }
  });
  nitroApp.hooks.hook("close", () => {
    unsubscribe("net.server.socket", onSocket);
    unsubscribe("http.server.request.start", onRequestStart);
    unsubscribe("http.server.response.finish", onResponseFinish);
    connections.clear();
  });
}
