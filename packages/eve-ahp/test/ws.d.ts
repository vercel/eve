declare module "ws" {
  export interface WsSocket {
    on(event: "message", listener: (data: { toString(): string }) => void): void;
    on(event: "close", listener: () => void): void;
    send(data: string): void;
    close(): void;
  }

  export class WebSocketServer {
    constructor(options: { port: number });
    on(event: "listening", listener: () => void): void;
    once(event: "listening", listener: () => void): void;
    on(event: "connection", listener: (socket: WsSocket) => void): void;
    address(): { port: number };
    close(callback: () => void): void;
  }
}
