import type { MessageContent } from "#shared/message-content.js";
import type { CrossChannelToFn } from "#channel/cross-channel-receive.js";
import type { ChannelFrom, ChannelResolveSession } from "#channel/channel-operations.js";
import type { InvokeToolFn } from "#channel/invoke-tool.js";
import type { Answer } from "#shared/input.js";
import type { Session } from "#channel/session.js";
import type { JsonObject } from "#shared/json.js";
import type { SessionHistoryMessage } from "#shared/session-history.js";
import type { ChannelMethod } from "#public/definitions/channel.js";
import type { EmitChannelEventFn } from "#shared/channel-subscriptions.js";
import type { AgentDescription, AgentSkillFileDescription } from "#channel/agent-description.js";

type WebSocketHeaders = Headers | readonly (readonly [string, string])[] | Record<string, string>;

/** Second argument passed to every channel route handler. */
export interface RouteHandlerArgs<TState = undefined> {
  /** Binds a raw channel-local address to its current-owner operations. */
  readonly from: ChannelFrom<TState>;
  /** Snapshots the session currently owning a raw channel-local address. */
  readonly resolveSession: ChannelResolveSession;
  /** Attaches a fixed operation handle to one exact durable session ID without performing I/O. */
  attachSession: AttachSessionFn;
  /** Selects a proactive target on another channel. */
  readonly to: CrossChannelToFn;
  /** Path parameters matched for the current route. */
  params: Readonly<Record<string, string>>;
  /** Experimental. These fields can change in a minor release. */
  readonly experimental: {
    readonly subscriptions: {
      /** Hands one occurrence of `event` to every matching subscribed session. */
      readonly emit: EmitChannelEventFn;
    };
  };
  /** Keeps background work alive after the route returns its response. */
  waitUntil: (task: Promise<unknown>) => void;
  /** Best-effort client IP reported by the host, or `null` when unavailable. */
  requestIp: string | null;
  /** Describes the agent's name, description, invocable tools, and compiled skills. */
  describe(): Promise<AgentDescription>;
  /** Lists the regular files of one compiled skill, sorted by path. */
  listSkillFiles(skill: string): Promise<readonly AgentSkillFileDescription[]>;
  /** Reads one file of a compiled skill as raw bytes (defaults to `SKILL.md`). */
  readSkill(skill: string, path?: string): Promise<Uint8Array>;
  /** Runs one of the agent's tools as `auth`, outside any conversation. */
  readonly invokeTool: InvokeToolFn;
}

export interface SendPayload {
  readonly message?: MessageContent;
  readonly [key: string]: unknown;
  readonly answers?: readonly Answer[];
  readonly context?: readonly string[];
  readonly history?: readonly SessionHistoryMessage[];
  readonly outputSchema?: JsonObject;
}

/** Attaches an I/O-free handle to one exact durable session ID. */
export type AttachSessionFn = (sessionId: string) => Session;

export type RouteHandler<TState = undefined> = (
  req: Request,
  args: RouteHandlerArgs<TState>,
) => Promise<Response>;

/** Connected WebSocket peer passed to {@link WebSocketRouteHooks} callbacks. */
export interface WebSocketPeer {
  readonly id: string;
  readonly context: Record<string, unknown>;
  readonly namespace: string;
  readonly request: Request;
  readonly remoteAddress?: string;
  readonly topics: Set<string>;
  close(code?: number, reason?: string): void;
  publish(topic: string, data: unknown, options?: { compress?: boolean }): void;
  send(data: unknown, options?: { compress?: boolean }): number | void | undefined;
  subscribe(topic: string): void;
  terminate(): void;
  unsubscribe(topic: string): void;
}

/** Inbound WebSocket frame passed to the `message` hook. */
export interface WebSocketMessage {
  readonly data: unknown;
  readonly id: string;
  readonly rawData: unknown;
  arrayBuffer(): ArrayBuffer | SharedArrayBuffer;
  blob(): Blob;
  json<T = unknown>(): T;
  text(): string;
  uint8Array(): Uint8Array;
}

/** `Request` passed to the `upgrade` hook, with an optional host-supplied `context` bag. */
export interface WebSocketUpgradeRequest extends Request {
  readonly context?: Record<string, unknown>;
}

/** Return value of the `upgrade` hook. */
export type WebSocketUpgradeResult =
  | {
      readonly context?: Record<string, unknown>;
      readonly handled?: boolean;
      readonly headers?: WebSocketHeaders;
      readonly namespace?: string;
    }
  | Response
  | void;

/** Lifecycle callbacks for a WebSocket connection. */
export interface WebSocketRouteHooks {
  close?(peer: WebSocketPeer, details: { code?: number; reason?: string }): void | Promise<void>;
  error?(peer: WebSocketPeer, error: Error): void | Promise<void>;
  message?(peer: WebSocketPeer, message: WebSocketMessage): void | Promise<void>;
  open?(peer: WebSocketPeer): void | Promise<void>;
  upgrade?(
    request: WebSocketUpgradeRequest,
  ): Promise<WebSocketUpgradeResult> | WebSocketUpgradeResult;
}

/** Handler for a {@link WS} route returning {@link WebSocketRouteHooks} for the connection. */
export type WebSocketRouteHandler<TState = undefined> = (
  req: Request,
  args: RouteHandlerArgs<TState>,
) => Promise<WebSocketRouteHooks> | WebSocketRouteHooks;

/** HTTP route descriptor (method, path, handler). */
export interface HttpRouteDefinition<TState = undefined> {
  readonly transport?: "http";
  readonly method: ChannelMethod;
  readonly path: string;
  readonly handler: RouteHandler<TState>;
}

/** WebSocket route descriptor produced by {@link WS}. */
export interface WebSocketRouteDefinition<TState = undefined> {
  readonly transport: "websocket";
  readonly method: "WEBSOCKET";
  readonly path: string;
  readonly handler: WebSocketRouteHandler<TState>;
}

/** Channel route descriptor: either HTTP or WebSocket. */
export type RouteDefinition<TState = undefined> =
  | HttpRouteDefinition<TState>
  | WebSocketRouteDefinition<TState>;

const httpRoute =
  (method: ChannelMethod) =>
  <TState = undefined>(
    path: string,
    handler: RouteHandler<TState>,
  ): HttpRouteDefinition<TState> => ({
    transport: "http",
    method,
    path,
    handler,
  });

/** Declares an HTTP `GET` route at `path`. */
export const GET = httpRoute("GET");
/** Declares an HTTP `HEAD` route at `path`. */
export const HEAD = httpRoute("HEAD");
/** Declares an HTTP `POST` route at `path`. */
export const POST = httpRoute("POST");
/** Declares an HTTP `PUT` route at `path`. */
export const PUT = httpRoute("PUT");
/** Declares an HTTP `PATCH` route at `path`. */
export const PATCH = httpRoute("PATCH");
/** Declares an HTTP `DELETE` route at `path`. */
export const DELETE = httpRoute("DELETE");
/** Declares an HTTP `OPTIONS` route at `path`. */
export const OPTIONS = httpRoute("OPTIONS");

/** Declares a WebSocket channel route at `path`. */
export function WS<TState = undefined>(
  path: string,
  handler: WebSocketRouteHandler<TState>,
): WebSocketRouteDefinition<TState> {
  return { transport: "websocket", method: "WEBSOCKET", path, handler };
}

export function isHttpRouteDefinition<TState>(
  route: RouteDefinition<TState>,
): route is HttpRouteDefinition<TState> {
  return route.transport !== "websocket";
}

export function isWebSocketRouteDefinition<TState>(
  route: RouteDefinition<TState>,
): route is WebSocketRouteDefinition<TState> {
  return route.transport === "websocket";
}
