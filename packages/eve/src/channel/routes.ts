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
import type { WebhookHandleFn, WebhookMethod, WebhookVerifyFn } from "#shared/webhook-events.js";

type WebSocketHeaders = Headers | readonly (readonly [string, string])[] | Record<string, string>;

/**
 * Second argument passed to every route handler. `from` binds local operations,
 * `resolveSession` snapshots the current owner, `to` selects a proactive target
 * on another channel, and `attachSession` binds an immutable-ID handle.
 */
export interface RouteHandlerArgs<TState = undefined> {
  /** Binds a raw channel-local address to its current-owner operations. */
  readonly from: ChannelFrom<TState>;
  /** Snapshots the session currently owning a raw channel-local address. */
  readonly resolveSession: ChannelResolveSession;
  /** Attaches a fixed operation handle to one exact durable session ID without performing I/O. */
  attachSession: AttachSessionFn;
  /**
   * Selects a proactive target on another channel. Call `.send(message, options)`
   * on the returned handle; the target channel owns its address and initial state.
   */
  readonly to: CrossChannelToFn;
  /**
   * Path parameters matched for the current route, percent-decoded except
   * `%2F` and `%5C`, which stay encoded so a parameter never gains a path
   * separator.
   */
  params: Readonly<Record<string, string>>;
  /** Experimental. These fields can change in a minor release. */
  readonly experimental: {
    readonly subscriptions: {
      /**
       * Hands one occurrence of `event` to every session subscribed to it with an equal `input`.
       * `occurrence.id` makes a redelivery of the same occurrence reach each subscriber once.
       * Resolves `true` when at least one subscription holds it and `false` when nobody is
       * subscribed. Throws when the host cannot hold subscriptions.
       */
      readonly emit: EmitChannelEventFn;
    };
  };
  /** Keeps background work alive after the route returns its response. */
  waitUntil: (task: Promise<unknown>) => void;
  /** Best-effort client IP reported by the host, or `null` when unavailable. */
  requestIp: string | null;
  /**
   * Describes the agent for callers: its name, description, the compiled
   * tools that can run outside a turn, and the name and description of each
   * compiled skill, sorted by name. Reads the compiled manifest only, no
   * skill file, and carries none of the inspection detail of `GET /eve/v1/info`.
   */
  describe(): Promise<AgentDescription>;
  /**
   * Lists the regular files of one compiled skill, each with its path under
   * the skill root and its size in bytes, sorted by path. Rejects a skill
   * the agent does not have.
   */
  listSkillFiles(skill: string): Promise<readonly AgentSkillFileDescription[]>;
  /**
   * Reads one file of a compiled skill as raw bytes. `path` is relative to
   * the skill root and defaults to its `SKILL.md`. Rejects paths that are
   * absolute or contain `.`, `..`, or empty segments, files the skill does
   * not list, and files over 512 KiB. Production builds embed skill files in
   * the server bundle, so they count toward the deployed function's size.
   */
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

/**
 * A connected WebSocket peer passed to every {@link WebSocketRouteHooks}
 * callback. Send frames with `send`; manage pub/sub topics with `subscribe`,
 * `unsubscribe`, and `publish` (`topics` is the current subscription set).
 * `close` closes gracefully; `terminate` aborts the socket immediately.
 */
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

/**
 * An inbound WebSocket frame passed to the `message` hook. `rawData` is the
 * original payload as received; `data` is the decoded value. Use `json`,
 * `text`, `arrayBuffer`, `blob`, or `uint8Array` to decode it explicitly.
 */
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

/**
 * The `Request` passed to the `upgrade` hook, extended with an optional
 * `context` bag carrying host-supplied data for the upgrade.
 */
export interface WebSocketUpgradeRequest extends Request {
  readonly context?: Record<string, unknown>;
}

/**
 * Return value of the `upgrade` hook. Return an object to attach `context`,
 * `headers`, or a `namespace`, or to mark the upgrade `handled`; return a
 * `Response` to reject the handshake; return `void` to proceed with defaults.
 */
export type WebSocketUpgradeResult =
  | {
      readonly context?: Record<string, unknown>;
      readonly handled?: boolean;
      readonly headers?: WebSocketHeaders;
      readonly namespace?: string;
    }
  | Response
  | void;

/**
 * Lifecycle callbacks for a WebSocket connection. `open`, `message`, `close`,
 * and `error` react to peer activity; `upgrade` runs first and may rewrite or
 * short-circuit the handshake by returning a {@link WebSocketUpgradeResult}.
 */
export interface WebSocketRouteHooks {
  close?(peer: WebSocketPeer, details: { code?: number; reason?: string }): void | Promise<void>;
  error?(peer: WebSocketPeer, error: Error): void | Promise<void>;
  message?(peer: WebSocketPeer, message: WebSocketMessage): void | Promise<void>;
  open?(peer: WebSocketPeer): void | Promise<void>;
  upgrade?(
    request: WebSocketUpgradeRequest,
  ): Promise<WebSocketUpgradeResult> | WebSocketUpgradeResult;
}

/**
 * Handler for a {@link WS} route. Runs once per upgrade request and returns the
 * {@link WebSocketRouteHooks} for that connection.
 */
export type WebSocketRouteHandler<TState = undefined> = (
  req: Request,
  args: RouteHandlerArgs<TState>,
) => Promise<WebSocketRouteHooks> | WebSocketRouteHooks;

/**
 * An HTTP route descriptor (method, path, handler). `transport` is optional and
 * treated as `"http"`: any route whose `transport` is not `"websocket"` is
 * dispatched over HTTP.
 */
export interface HttpRouteDefinition<TState = undefined> {
  readonly transport?: "http";
  readonly method: ChannelMethod;
  readonly path: string;
  readonly handler: RouteHandler<TState>;
}

/**
 * A WebSocket route descriptor produced by {@link WS}. Its `handler` returns the
 * {@link WebSocketRouteHooks} for each connection.
 */
export interface WebSocketRouteDefinition<TState = undefined> {
  readonly transport: "websocket";
  readonly method: "WEBSOCKET";
  readonly path: string;
  readonly handler: WebSocketRouteHandler<TState>;
}

/** Options passed to {@link WEBHOOK} to declare a durable webhook route on a channel. */
export interface WebhookRouteOptions {
  /** HTTP methods accepted by the webhook route. Defaults to `["POST"]`. */
  readonly methods?: readonly WebhookMethod[];
  /** Verifies the incoming HTTP request synchronously over raw bytes. */
  readonly verify: WebhookVerifyFn;
  /** Processes each verified occurrence inside a durable workflow step. */
  readonly handle: WebhookHandleFn;
}

/**
 * A durable webhook route descriptor produced by {@link WEBHOOK}. `defineChannel` expands it
 * into one HTTP route per configured method and dispatches verified occurrences through eve's
 * durable webhook workflow.
 */
export interface WebhookRouteDefinition {
  readonly transport: "webhook";
  readonly path: string;
  readonly methods: readonly WebhookMethod[];
  readonly verify: WebhookVerifyFn;
  readonly handle: WebhookHandleFn;
}

/**
 * A single compiled channel route: either an {@link HttpRouteDefinition} or a
 * {@link WebSocketRouteDefinition}. Produced by the {@link GET}, {@link HEAD}, {@link POST},
 * {@link PUT}, {@link PATCH}, {@link DELETE}, {@link OPTIONS}, and {@link WS} helpers.
 */
export type RouteDefinition<TState = undefined> =
  | HttpRouteDefinition<TState>
  | WebSocketRouteDefinition<TState>;

/**
 * Any route entry accepted in `defineChannel({ routes })`: an HTTP route, a WebSocket route, or a
 * durable {@link WEBHOOK} route descriptor.
 */
export type ChannelRouteInput<TState = undefined> =
  | RouteDefinition<TState>
  | WebhookRouteDefinition;

/**
 * Declares an HTTP `GET` route at `path`, dispatching to `handler`. The handler
 * receives the `Request` and {@link RouteHandlerArgs}.
 */
export function GET<TState = undefined>(
  path: string,
  handler: RouteHandler<TState>,
): HttpRouteDefinition<TState> {
  return { transport: "http", method: "GET", path, handler };
}

/**
 * Declares an HTTP `HEAD` route at `path`. See {@link GET} for the handler
 * contract.
 */
export function HEAD<TState = undefined>(
  path: string,
  handler: RouteHandler<TState>,
): HttpRouteDefinition<TState> {
  return { transport: "http", method: "HEAD", path, handler };
}

/**
 * Declares an HTTP `POST` route at `path`. See {@link GET} for the handler
 * contract.
 */
export function POST<TState = undefined>(
  path: string,
  handler: RouteHandler<TState>,
): HttpRouteDefinition<TState> {
  return { transport: "http", method: "POST", path, handler };
}

/**
 * Declares an HTTP `PUT` route at `path`. See {@link GET} for the handler
 * contract.
 */
export function PUT<TState = undefined>(
  path: string,
  handler: RouteHandler<TState>,
): HttpRouteDefinition<TState> {
  return { transport: "http", method: "PUT", path, handler };
}

/**
 * Declares an HTTP `PATCH` route at `path`. See {@link GET} for the handler
 * contract.
 */
export function PATCH<TState = undefined>(
  path: string,
  handler: RouteHandler<TState>,
): HttpRouteDefinition<TState> {
  return { transport: "http", method: "PATCH", path, handler };
}

/**
 * Declares an HTTP `DELETE` route at `path`. See {@link GET} for the handler
 * contract.
 */
export function DELETE<TState = undefined>(
  path: string,
  handler: RouteHandler<TState>,
): HttpRouteDefinition<TState> {
  return { transport: "http", method: "DELETE", path, handler };
}

/**
 * Declares an HTTP `OPTIONS` route at `path`. See {@link GET} for the handler
 * contract.
 */
export function OPTIONS<TState = undefined>(
  path: string,
  handler: RouteHandler<TState>,
): HttpRouteDefinition<TState> {
  return { transport: "http", method: "OPTIONS", path, handler };
}

/**
 * Declares a WebSocket channel route.
 *
 * The handler runs once per upgrade request and returns lifecycle hooks for
 * that connection. The hooks are eve-owned structural types so channel authors
 * can use CrossWS-compatible helpers without eve exposing CrossWS directly.
 */
export function WS<TState = undefined>(
  path: string,
  handler: WebSocketRouteHandler<TState>,
): WebSocketRouteDefinition<TState> {
  return { transport: "websocket", method: "WEBSOCKET", path, handler };
}

const VALID_WEBHOOK_METHODS = new Set<WebhookMethod>(["POST", "GET"]);

/**
 * Declares a durable webhook route at `path`. `verify` runs synchronously on the HTTP route,
 * and each verified occurrence runs `handle` inside eve's durable webhook workflow with delivery
 * deduplication and deterministic default `idempotencyKey` values.
 */
export function WEBHOOK(path: string, options: WebhookRouteOptions): WebhookRouteDefinition {
  if (typeof options.verify !== "function") {
    throw new Error('WEBHOOK() requires a "verify" function.');
  }
  if (typeof options.handle !== "function") {
    throw new Error('WEBHOOK() requires a "handle" function.');
  }
  const methods: WebhookMethod[] = [];
  if (options.methods === undefined) {
    methods.push("POST");
  } else {
    if (!Array.isArray(options.methods) || options.methods.length === 0) {
      throw new Error('WEBHOOK() "methods" must be a non-empty array of "POST" or "GET".');
    }
    for (const method of options.methods) {
      if (!VALID_WEBHOOK_METHODS.has(method)) {
        throw new Error(
          `WEBHOOK() "methods" only accepts "POST" and "GET", got ${JSON.stringify(method)}.`,
        );
      }
      if (!methods.includes(method)) methods.push(method);
    }
  }
  return {
    transport: "webhook",
    path,
    methods,
    verify: options.verify,
    handle: options.handle,
  };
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
