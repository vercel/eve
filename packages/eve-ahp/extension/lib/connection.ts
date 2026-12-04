import {
  ActionType,
  AhpErrorCodes,
  JsonRpcErrorCodes,
  ReconnectResultType,
  ResponsePartKind,
  negotiateProtocolVersion,
  SUPPORTED_PROTOCOL_VERSIONS,
} from "@microsoft/agent-host-protocol";
import type {
  ActionOrigin,
  InitializeResult,
  Message,
  ReconnectResult,
  Snapshot,
  StateAction,
  URI,
} from "@microsoft/agent-host-protocol";

import type { AuthResult } from "eve/channels/auth";
import { interactions } from "eve/events";
import type { SessionView } from "eve/events";

import { buildTurns, encodeCursor, TURN_PAGE_SIZE, turnPage } from "./projection.ts";
import type { AhpChatRecord, AhpHost, AhpPeer, AhpSessionRecord } from "./host.ts";
import { AhpRequestError } from "./host.ts";
import type { AhpRuntime } from "./runtime.ts";
import { ROOT_URI, parseChatUri, parseSessionUri } from "./uri.ts";

export class AhpConnection {
  readonly host: AhpHost;
  readonly peer: AhpPeer;
  readonly runtime: AhpRuntime;
  readonly principalKey: string;
  readonly auth: AuthResult | null;
  clientId: string | undefined;
  initialized = false;
  closed = false;
  readonly subscriptions = new Set<URI>();

  constructor(
    host: AhpHost,
    peer: AhpPeer,
    runtime: AhpRuntime,
    principalKey: string,
    auth: AuthResult | null,
  ) {
    this.host = host;
    this.peer = peer;
    this.runtime = runtime;
    this.principalKey = principalKey;
    this.auth = auth;
  }

  subscribed(channel: URI): boolean {
    return this.subscriptions.has(channel);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.host.disconnect(this);
    this.peer.close?.();
  }

  receive(text: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      this.sendRaw({
        jsonrpc: "2.0",
        id: null,
        error: { code: JsonRpcErrorCodes.ParseError, message: "Invalid JSON" },
      });
      return;
    }
    if (Array.isArray(parsed)) {
      for (const message of parsed) void this.handle(message);
      return;
    }
    void this.handle(parsed);
  }

  private async handle(raw: unknown): Promise<void> {
    if (typeof raw !== "object" || raw === null) {
      this.sendRaw({
        jsonrpc: "2.0",
        id: null,
        error: { code: JsonRpcErrorCodes.InvalidRequest, message: "Invalid request" },
      });
      return;
    }
    const message = raw as { id?: unknown; method?: unknown; params?: unknown };
    if (typeof message.method !== "string") {
      this.sendRaw({
        jsonrpc: "2.0",
        id: null,
        error: { code: JsonRpcErrorCodes.InvalidRequest, message: "Invalid request" },
      });
      return;
    }
    const params = (message.params ?? {}) as Record<string, unknown>;
    if (typeof message.id !== "number") {
      try {
        await this.handleNotification(message.method, params);
      } catch {
        return;
      }
      return;
    }
    try {
      const result = await this.handleRequest(message.method, params);
      this.sendRaw({ jsonrpc: "2.0", id: message.id, result });
    } catch (error) {
      const requestError =
        error instanceof AhpRequestError
          ? error
          : new AhpRequestError(
              JsonRpcErrorCodes.InternalError,
              error instanceof Error ? error.message : String(error),
            );
      this.sendRaw({
        jsonrpc: "2.0",
        id: message.id,
        error: {
          code: requestError.code,
          message: requestError.message,
          ...(requestError.data !== undefined && { data: requestError.data }),
        },
      });
    }
  }

  private async handleRequest(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case "initialize":
        return this.initialize(params);
      case "reconnect":
        return this.reconnect(params);
      case "ping":
        return {};
      case "subscribe":
        return this.subscribe(params);
      case "listSessions":
        return this.host.listSessions(this.principalKey, {
          ...(typeof params.limit === "number" && { limit: params.limit }),
          ...(typeof params.cursor === "string" && { cursor: params.cursor }),
        });
      case "createSession":
        return this.createSession(params);
      case "createChat":
        return this.createChat(params);
      case "disposeSession":
        return this.disposeSession(params);
      case "disposeChat":
        return this.disposeChat(params);
      case "authenticate":
        return this.authenticate(params);
      case "fetchTurns":
        return this.fetchTurns(params);
      case "completions":
        return { items: [] };
      case "resolveSessionConfig":
        return { schema: { type: "object" }, values: {} };
      case "sessionConfigCompletions":
        return { items: [] };
      default:
        throw new AhpRequestError(JsonRpcErrorCodes.MethodNotFound, `Unknown method: ${method}`);
    }
  }

  private async handleNotification(method: string, params: Record<string, unknown>): Promise<void> {
    switch (method) {
      case "unsubscribe":
        if (typeof params.channel === "string") this.subscriptions.delete(params.channel);
        return;
      case "dispatchAction":
        await this.dispatch(params);
        return;
      default:
        return;
    }
  }

  private async initialize(params: Record<string, unknown>): Promise<InitializeResult> {
    if (params.channel !== ROOT_URI) {
      throw new AhpRequestError(JsonRpcErrorCodes.InvalidParams, "initialize targets ahp-root://");
    }
    if (
      !Array.isArray(params.protocolVersions) ||
      params.protocolVersions.some((version) => typeof version !== "string")
    ) {
      throw new AhpRequestError(
        JsonRpcErrorCodes.InvalidParams,
        "protocolVersions must be strings",
      );
    }
    let protocolVersion: string | undefined;
    try {
      protocolVersion = negotiateProtocolVersion(params.protocolVersions as string[]);
    } catch {
      protocolVersion = undefined;
    }
    if (protocolVersion === undefined) {
      throw new AhpRequestError(
        AhpErrorCodes.UnsupportedProtocolVersion,
        "Unsupported protocol version",
        { supportedVersions: [...SUPPORTED_PROTOCOL_VERSIONS] },
      );
    }
    this.clientId = typeof params.clientId === "string" ? params.clientId : undefined;
    this.initialized = true;
    const requested = Array.isArray(params.initialSubscriptions)
      ? (params.initialSubscriptions as unknown[]).filter(
          (uri): uri is URI => typeof uri === "string",
        )
      : [];
    const snapshots: Snapshot[] = [];
    for (const uri of requested) {
      const snapshot = await this.trySnapshot(uri);
      if (snapshot !== undefined) {
        this.subscriptions.add(uri);
        snapshots.push(snapshot);
      }
    }
    return {
      protocolVersion,
      serverSeq: this.host.serverSeq,
      serverInfo: { name: "eve-ahp", version: this.host.version, title: "eve" },
      snapshots,
    };
  }

  private async reconnect(params: Record<string, unknown>): Promise<ReconnectResult> {
    if (params.channel !== ROOT_URI) {
      throw new AhpRequestError(JsonRpcErrorCodes.InvalidParams, "reconnect targets ahp-root://");
    }
    this.clientId = typeof params.clientId === "string" ? params.clientId : this.clientId;
    const requested = Array.isArray(params.subscriptions)
      ? (params.subscriptions as unknown[]).filter((uri): uri is URI => typeof uri === "string")
      : [];
    this.subscriptions.clear();
    for (const uri of requested) this.subscriptions.add(uri);
    const lastSeen = typeof params.lastSeenServerSeq === "number" ? params.lastSeenServerSeq : 0;
    if (this.host.canReplay(lastSeen, this.principalKey)) {
      const missing: URI[] = [];
      for (const uri of requested) {
        if (uri === ROOT_URI) continue;
        if ((await this.trySnapshot(uri)) === undefined) missing.push(uri);
      }
      return {
        type: ReconnectResultType.Replay,
        actions: this.host.replayFrom(lastSeen, requested, this.principalKey),
        missing,
      };
    }
    const snapshots: Snapshot[] = [];
    for (const uri of requested) {
      const snapshot = await this.trySnapshot(uri);
      if (snapshot !== undefined) snapshots.push(snapshot);
    }
    return { type: ReconnectResultType.Snapshot, snapshots };
  }

  private async subscribe(params: Record<string, unknown>): Promise<{ snapshot?: Snapshot }> {
    if (typeof params.channel !== "string") {
      throw new AhpRequestError(JsonRpcErrorCodes.InvalidParams, "subscribe requires a channel");
    }
    const channel = params.channel;
    const snapshot = await this.host.snapshot(this.principalKey, channel, this.runtime);
    this.subscriptions.add(channel);
    return { snapshot };
  }

  private async createSession(params: Record<string, unknown>): Promise<null> {
    if (typeof params.channel !== "string") {
      throw new AhpRequestError(
        JsonRpcErrorCodes.InvalidParams,
        "createSession requires a session URI",
      );
    }
    const id = parseSessionUri(params.channel);
    if (id === undefined)
      throw new AhpRequestError(JsonRpcErrorCodes.InvalidParams, "Invalid session URI");
    await this.host.createSession(this.runtime, {
      id,
      principalKey: this.principalKey,
      auth: this.auth,
      ...(typeof params.provider === "string" && { provider: params.provider }),
    });
    return null;
  }

  private async createChat(params: Record<string, unknown>): Promise<null> {
    if (typeof params.channel !== "string" || typeof params.chat !== "string") {
      throw new AhpRequestError(
        JsonRpcErrorCodes.InvalidParams,
        "createChat requires a session and a chat URI",
      );
    }
    const sessionId = parseSessionUri(params.channel);
    const chatId = parseChatUri(params.chat);
    if (sessionId === undefined || chatId === undefined) {
      throw new AhpRequestError(JsonRpcErrorCodes.InvalidParams, "Invalid session or chat URI");
    }
    const session = this.host.sessionRecord(this.principalKey, sessionId);
    if (session === undefined)
      throw new AhpRequestError(AhpErrorCodes.SessionNotFound, "Session not found");
    const initial = params.initialMessage as Message | undefined;
    await this.host.createChat(this.runtime, {
      session,
      id: chatId,
      auth: this.auth,
      ...(typeof params.title === "string" && { title: params.title }),
      ...(initial !== undefined &&
        typeof initial.text === "string" && { initialText: initial.text }),
    });
    return null;
  }

  private async disposeSession(params: Record<string, unknown>): Promise<null> {
    if (typeof params.channel !== "string") {
      throw new AhpRequestError(
        JsonRpcErrorCodes.InvalidParams,
        "disposeSession requires a session URI",
      );
    }
    const id = parseSessionUri(params.channel);
    const session = id === undefined ? undefined : this.host.sessionRecord(this.principalKey, id);
    if (session === undefined)
      throw new AhpRequestError(AhpErrorCodes.SessionNotFound, "Session not found");
    for (const chat of session.chats.values()) {
      try {
        await chat.ops.end();
      } catch {
        continue;
      }
    }
    this.host.removeSession(session);
    return null;
  }

  private async disposeChat(params: Record<string, unknown>): Promise<null> {
    if (typeof params.channel !== "string") {
      throw new AhpRequestError(JsonRpcErrorCodes.InvalidParams, "disposeChat requires a chat URI");
    }
    const found = this.host.findChat(this.principalKey, params.channel);
    if (found === undefined)
      throw new AhpRequestError(JsonRpcErrorCodes.InvalidParams, "Chat not found");
    try {
      await found.chat.ops.end();
    } catch {
      void 0;
    }
    found.chat.stop();
    found.session.chats.delete(found.chat.id);
    this.host.broadcastAction(this.principalKey, found.session.uri, {
      type: ActionType.SessionChatRemoved,
      chat: found.chat.uri,
    });
    this.host.summaryChanged(found.session);
    return null;
  }

  private async authenticate(params: Record<string, unknown>): Promise<Record<string, never>> {
    if (typeof params.resource !== "string" || typeof params.token !== "string") {
      throw new AhpRequestError(
        JsonRpcErrorCodes.InvalidParams,
        "authenticate requires a resource and token",
      );
    }
    const pending = this.pendingSignIn(params.resource);
    if (pending === undefined) {
      throw new AhpRequestError(
        AhpErrorCodes.AuthRequired,
        `No pending sign-in for ${params.resource}`,
        { resources: [{ resource: params.resource }] },
      );
    }
    const onAuthenticate = this.host.onAuthenticate;
    if (onAuthenticate === undefined) {
      throw new AhpRequestError(
        AhpErrorCodes.AuthRequired,
        "eve connector sign-in completes through the connector's OAuth flow, not an AHP authenticate token; configure onAuthenticate to accept one.",
        {
          resources: [
            {
              resource: params.resource,
              ...(pending.name !== undefined && { resource_name: pending.name }),
            },
          ],
        },
      );
    }
    await onAuthenticate({ resource: params.resource, token: params.token });
    return {};
  }

  private pendingSignIn(
    resource: string,
  ): { readonly interactionId: string; readonly name?: string } | undefined {
    for (const session of this.host.sessionsOf(this.principalKey)) {
      for (const chat of session.chats.values()) {
        for (const [interactionId, signInResource] of chat.tracker.signIns) {
          if (signInResource !== resource) continue;
          return { interactionId, ...this.signInName(chat, interactionId) };
        }
      }
    }
    return undefined;
  }

  private signInName(chat: AhpChatRecord, interactionId: string): { readonly name?: string } {
    const interaction = interactions(chat.tracker.view).find(
      (item) => item.interactionId === interactionId,
    );
    const name = interaction?.request.signIn?.name ?? interaction?.request.signIn?.displayName;
    return name === undefined ? {} : { name };
  }

  private async fetchTurns(params: Record<string, unknown>): Promise<Record<string, never>> {
    if (typeof params.channel !== "string") {
      throw new AhpRequestError(JsonRpcErrorCodes.InvalidParams, "fetchTurns requires a chat URI");
    }
    const found = this.host.findChat(this.principalKey, params.channel);
    if (found === undefined) {
      throw new AhpRequestError(AhpErrorCodes.SessionNotFound, "Chat not found");
    }
    const all = buildTurns(found.chat.tracker.view, (id) => found.chat.tracker.turnId(id));
    let cursor = typeof params.cursor === "string" ? params.cursor : undefined;
    if (cursor === undefined && all.length > TURN_PAGE_SIZE) {
      cursor = encodeCursor(Math.max(0, all.length - TURN_PAGE_SIZE));
    }
    let page;
    try {
      page = turnPage(all, cursor);
    } catch {
      throw new AhpRequestError(JsonRpcErrorCodes.InvalidParams, "Invalid cursor");
    }
    if (page.turns.length === 0) return {};
    this.host.broadcastAction(this.principalKey, found.chat.uri, {
      type: ActionType.ChatTurnsLoaded,
      turns: page.turns,
      ...(page.turnsNextCursor !== undefined && { turnsNextCursor: page.turnsNextCursor }),
    });
    return {};
  }

  private async trySnapshot(uri: URI): Promise<Snapshot | undefined> {
    try {
      return await this.host.snapshot(this.principalKey, uri, this.runtime);
    } catch {
      return undefined;
    }
  }

  private async dispatch(params: Record<string, unknown>): Promise<void> {
    if (
      typeof params.channel !== "string" ||
      typeof params.action !== "object" ||
      params.action === null
    ) {
      return;
    }
    const channel = params.channel;
    const action = params.action as StateAction;
    const clientSeq = typeof params.clientSeq === "number" ? params.clientSeq : 0;
    const origin: ActionOrigin = { clientId: this.clientId ?? "unknown", clientSeq };
    const chat = this.host.findChat(this.principalKey, channel);
    if (chat !== undefined) {
      if (!isClientChatAction(action)) return;
      await this.dispatchChat(chat.session, chat.chat, action, origin);
      return;
    }
    const sessionId = parseSessionUri(channel);
    if (sessionId !== undefined) {
      if (!isClientSessionAction(action)) return;
      await this.dispatchSession(
        this.host.sessionRecord(this.principalKey, sessionId),
        action,
        origin,
      );
    }
  }

  private echo(channel: URI, action: StateAction, origin: ActionOrigin): void {
    this.host.broadcastAction(this.principalKey, channel, action, origin);
  }

  private async dispatchChat(
    session: AhpSessionRecord,
    chat: AhpChatRecord,
    action: StateAction,
    origin: ActionOrigin,
  ): Promise<void> {
    switch (action.type) {
      case ActionType.ChatTurnStarted: {
        chat.tracker.registerTurn(action.turnId, action.message.text, origin);
        try {
          await chat.send(
            action.message.text,
            `ahp:${origin.clientId}:${origin.clientSeq}`,
            this.auth,
          );
        } catch (error) {
          this.host.broadcastAction(chat.session.principalKey, chat.uri, {
            type: ActionType.ChatError,
            turnId: action.turnId,
            duration: 0,
            part: {
              kind: ResponsePartKind.Error,
              error: {
                errorType: "send-failed",
                message: error instanceof Error ? error.message : String(error),
              },
            },
          });
        }
        return;
      }
      case ActionType.ChatToolCallConfirmed: {
        const interaction = chat.tracker
          .inputNeeded()
          .find(
            (item) =>
              item.kind === "toolConfirmation" && item.toolCall.toolCallId === action.toolCallId,
          );
        this.echo(chat.uri, action, origin);
        if (interaction === undefined) return;
        chat.tracker.registerConfirmation(interaction.id, action.toolCallId, action.approved);
        const optionId = action.approved
          ? (action.selectedOptionId ??
            pickOption(chat.tracker.view, interaction.id, "primary") ??
            "approve")
          : (pickOption(chat.tracker.view, interaction.id, "danger") ?? "deny");
        try {
          await chat.ops.respond([{ interactionId: interaction.id, optionId }], {
            auth: this.auth,
          });
        } catch {
          return;
        }
        return;
      }
      case ActionType.ChatInputCompleted: {
        const interaction = chat.tracker.inputNeeded().find((item) => item.id === action.requestId);
        this.echo(chat.uri, action, origin);
        if (interaction === undefined) return;
        chat.tracker.registerInputCompletion(interaction.id);
        const answer = action.answers?.answer as { value?: unknown } | undefined;
        const rawValue = answer?.value;
        const answerValue =
          typeof rawValue === "string"
            ? rawValue
            : typeof rawValue === "object" && rawValue !== null && "value" in rawValue
              ? Array.isArray((rawValue as { value?: unknown }).value)
                ? ((rawValue as { value?: unknown[] }).value?.[0] as string | undefined)
                : typeof (rawValue as { value?: unknown }).value === "string"
                  ? (rawValue as { value: string }).value
                  : undefined
              : undefined;
        try {
          await chat.ops.respond(
            [
              {
                interactionId: interaction.id,
                ...(answerValue !== undefined && { optionId: answerValue }),
                text: answerValue ?? (action.response === "accept" ? "yes" : action.response),
              },
            ],
            { auth: this.auth },
          );
        } catch {
          return;
        }
        return;
      }
      case ActionType.ChatTurnCancelled: {
        chat.tracker.registerCancellation(action.turnId);
        this.echo(chat.uri, action, origin);
        try {
          await chat.ops.cancel();
        } catch {
          return;
        }
        return;
      }
      case ActionType.ChatToolCallResultConfirmed: {
        this.echo(chat.uri, action, origin);
        return;
      }
      default:
        return;
    }
  }

  private async dispatchSession(
    session: AhpSessionRecord | undefined,
    action: StateAction,
    origin: ActionOrigin,
  ): Promise<void> {
    if (session === undefined) return;
    if (action.type === ActionType.SessionTitleChanged) {
      session.title = action.title;
      this.host.summaryChanged(session);
    }
    this.echo(session.uri, action, origin);
  }

  sendNotification(method: string, params: object): void {
    this.sendRaw({ jsonrpc: "2.0", method, params });
  }

  private sendRaw(message: unknown): void {
    if (this.closed) return;
    try {
      this.peer.send(JSON.stringify(message));
    } catch {
      this.closed = true;
      this.host.disconnect(this);
    }
  }
}

function pickOption(
  view: SessionView,
  interactionId: string,
  style: "primary" | "danger",
): string | undefined {
  const options = findInteraction(view, interactionId)?.request.options ?? [];
  return options.find((option) => option.style === style)?.id;
}

function findInteraction(view: SessionView, interactionId: string) {
  return interactions(view).find((item) => item.interactionId === interactionId);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isClientChatAction(action: StateAction): boolean {
  const read = (key: string): unknown => Reflect.get(action, key);
  switch (action.type) {
    case ActionType.ChatTurnStarted: {
      const message = read("message");
      return (
        typeof read("turnId") === "string" &&
        isRecord(message) &&
        typeof Reflect.get(message, "text") === "string"
      );
    }
    case ActionType.ChatTurnCancelled:
      return typeof read("turnId") === "string";
    case ActionType.ChatToolCallConfirmed:
    case ActionType.ChatToolCallResultConfirmed:
      return (
        typeof read("turnId") === "string" &&
        typeof read("toolCallId") === "string" &&
        typeof read("approved") === "boolean"
      );
    case ActionType.ChatInputCompleted: {
      const response = read("response");
      return (
        typeof read("requestId") === "string" &&
        (response === "accept" || response === "decline" || response === "cancel")
      );
    }
    default:
      return false;
  }
}

function isClientSessionAction(action: StateAction): boolean {
  const read = (key: string): unknown => Reflect.get(action, key);
  switch (action.type) {
    case ActionType.SessionTitleChanged:
      return typeof read("title") === "string";
    case ActionType.SessionConfigChanged: {
      const replace = read("replace");
      return isRecord(read("config")) && (replace === undefined || typeof replace === "boolean");
    }
    default:
      return false;
  }
}
