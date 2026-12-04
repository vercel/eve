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
import { interactions, openInteractions } from "eve/events";
import type { SessionView } from "eve/events";

import { buildTurns, encodeCursor, TURN_PAGE_SIZE, turnPage } from "./projection.ts";
import type { AhpChatRecord, AhpHost, AhpPeer, AhpSessionRecord } from "./host.ts";
import { AhpRequestError } from "./host.ts";
import type { AhpRuntime } from "./runtime.ts";
import {
  ALLOWED_PRINCIPALS_META,
  AUTHOR_META,
  ACTOR_META,
  MULTIPLAYER_META,
  parseUserStateUri,
  userStateUri,
  type AhpPrincipal,
} from "./multiplayer.ts";
import { ROOT_URI, parseChatUri, parseSessionUri } from "./uri.ts";

type StampedAction = StateAction & { readonly _meta?: Record<string, unknown> };

export class AhpConnection {
  readonly host: AhpHost;
  readonly peer: AhpPeer;
  readonly runtime: AhpRuntime;
  readonly principalKey: string;
  readonly auth: AuthResult | null;
  readonly namespace: string;
  readonly principal: AhpPrincipal;
  readonly id: string;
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
    namespace: string,
    principal: AhpPrincipal,
    id: string,
  ) {
    this.host = host;
    this.peer = peer;
    this.runtime = runtime;
    this.principalKey = principalKey;
    this.auth = auth;
    this.namespace = namespace;
    this.principal = principal;
    this.id = id;
  }

  subscribed(channel: URI): boolean {
    return this.subscriptions.has(channel);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.host.removePresence(this);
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
        return this.host.listSessions(this.namespace, {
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
        if (typeof params.channel === "string") {
          this.subscriptions.delete(params.channel);
          this.refreshPresence();
        }
        return;
      case "dispatchAction":
        await this.dispatch(params);
        return;
      case "x-chat/typing":
        this.typing(params);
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
    this.refreshPresence();
    return {
      protocolVersion,
      serverSeq: this.host.serverSeq,
      serverInfo: { name: "eve-ahp", version: this.host.version, title: "eve" },
      _meta: { [MULTIPLAYER_META]: { self: this.principal } },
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
    const sessionIds = requested
      .map((uri) => parseSessionUri(uri))
      .filter((id): id is string => id !== undefined);
    if (sessionIds.length === 1) {
      const [sessionId] = sessionIds;
      for (const uri of requested) {
        const chatId = parseChatUri(uri);
        if (chatId !== undefined && chatId !== sessionId) {
          this.host.associateChat(this.namespace, chatId, sessionId);
        }
      }
    }
    for (const uri of requested) {
      if (parseChatUri(uri) !== undefined) await this.trySnapshot(uri);
    }
    const lastSeen = typeof params.lastSeenServerSeq === "number" ? params.lastSeenServerSeq : 0;
    if (this.host.canReplay(lastSeen, this.namespace, this.principalKey)) {
      const missing: URI[] = [];
      for (const uri of requested) {
        if (uri === ROOT_URI) continue;
        if ((await this.trySnapshot(uri)) === undefined) missing.push(uri);
      }
      this.refreshPresence();
      return {
        type: ReconnectResultType.Replay,
        actions: this.host.replayFrom(lastSeen, requested, this.namespace, this.principalKey),
        missing,
      };
    }
    const snapshots: Snapshot[] = [];
    for (const uri of requested) {
      const snapshot = await this.trySnapshot(uri);
      if (snapshot !== undefined) snapshots.push(snapshot);
    }
    this.refreshPresence();
    return { type: ReconnectResultType.Snapshot, snapshots };
  }

  private async subscribe(params: Record<string, unknown>): Promise<{ snapshot?: Snapshot }> {
    if (typeof params.channel !== "string") {
      throw new AhpRequestError(JsonRpcErrorCodes.InvalidParams, "subscribe requires a channel");
    }
    const channel = params.channel;
    const snapshot = await this.host.snapshot(
      this.namespace,
      channel,
      this.runtime,
      this.principalKey,
    );
    this.subscriptions.add(channel);
    this.refreshPresence();
    return { snapshot };
  }

  private refreshPresence(): void {
    this.host.removePresence(this);
    for (const channel of this.subscriptions) {
      const stateSession = parseUserStateUri(channel);
      if (stateSession !== undefined) continue;
      const sessionId = parseSessionUri(channel);
      if (sessionId !== undefined) {
        this.host.addPresence(this, sessionId);
        continue;
      }
      const chatSession = this.sessionOfChat(channel);
      if (chatSession.length > 0) this.host.addPresence(this, chatSession, channel);
    }
  }

  private sessionOfChat(channel: URI): string {
    return this.host.findChat(this.namespace, channel)?.session.id ?? parseChatUri(channel) ?? "";
  }
  private typing(params: Record<string, unknown>): void {
    if (typeof params.channel !== "string") return;
    const found = this.host.findChat(this.namespace, params.channel);
    if (found === undefined) return;
    if (!this.subscriptions.has(found.chat.uri) && !this.subscriptions.has(found.session.uri)) {
      return;
    }
    this.host.setTyping(this, found.session.id, params.channel, params.typing !== false);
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
      namespace: this.namespace,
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
    const session = this.host.sessionRecord(this.namespace, sessionId);
    if (session === undefined)
      throw new AhpRequestError(AhpErrorCodes.SessionNotFound, "Session not found");
    const initial = params.initialMessage as Message | undefined;
    await this.host.createChat(this.runtime, {
      session,
      id: chatId,
      auth: this.auth,
      initialPrincipal: this.principal,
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
    const session = id === undefined ? undefined : this.host.sessionRecord(this.namespace, id);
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
    const found = this.host.findChat(this.namespace, params.channel);
    if (found === undefined)
      throw new AhpRequestError(JsonRpcErrorCodes.InvalidParams, "Chat not found");
    try {
      await found.chat.ops.end();
    } catch {
      void 0;
    }
    found.chat.stop();
    found.session.chats.delete(found.chat.id);
    this.host.broadcastAction(this.namespace, found.session.uri, {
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
        this.host.signInTargetsExist(this.namespace, params.resource)
          ? "This sign-in belongs to another principal"
          : `No pending sign-in for ${params.resource}`,
        { resources: [{ resource: params.resource }] },
      );
    }
    if (pending.principalKey !== undefined) {
      if (pending.principalKey !== this.principalKey) {
        throw new AhpRequestError(
          AhpErrorCodes.AuthRequired,
          "This sign-in belongs to another principal",
          { resources: [{ resource: params.resource }] },
        );
      }
    } else if (pending.principalId !== undefined) {
      if (
        pending.principalId !== this.principal.id ||
        (pending.issuer !== undefined && this.auth?.issuer !== pending.issuer)
      ) {
        throw new AhpRequestError(
          AhpErrorCodes.AuthRequired,
          "This sign-in belongs to another principal",
          { resources: [{ resource: params.resource }] },
        );
      }
    } else if (this.host.sessionNamespace !== undefined) {
      throw new AhpRequestError(
        AhpErrorCodes.AuthRequired,
        "This sign-in has no single target principal",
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
    await onAuthenticate({
      resource: params.resource,
      token: params.token,
      auth: this.auth,
      principal: this.principal,
    });
    return {};
  }

  private pendingSignIn(resource: string):
    | {
        readonly interactionId: string;
        readonly name?: string;
        readonly principalKey?: string;
        readonly principalId?: string;
        readonly issuer?: string;
      }
    | undefined {
    const target = this.host.signInTarget(this.namespace, resource, {
      principalKey: this.principalKey,
      principalId: this.principal.id,
      ...(this.auth?.issuer !== undefined && { issuer: this.auth.issuer }),
    });
    if (target === undefined) return undefined;
    const name = this.signInNameFor(target.sessionId, target.interactionId);
    return {
      interactionId: target.interactionId,
      ...(name !== undefined && { name }),
      ...(target.principalKey !== undefined && { principalKey: target.principalKey }),
      ...(target.principalId !== undefined && { principalId: target.principalId }),
      ...(target.issuer !== undefined && { issuer: target.issuer }),
    };
  }

  private signInNameFor(sessionId: string, interactionId: string): string | undefined {
    const chat = this.host.sessionRecord(this.namespace, sessionId)?.chats.values();
    for (const record of chat ?? []) {
      const interaction = interactions(record.tracker.view).find(
        (item) => item.interactionId === interactionId,
      );
      const name = interaction?.request.signIn?.name ?? interaction?.request.signIn?.displayName;
      if (name !== undefined || interaction !== undefined) return name;
    }
    return undefined;
  }

  private async fetchTurns(params: Record<string, unknown>): Promise<Record<string, never>> {
    if (typeof params.channel !== "string") {
      throw new AhpRequestError(JsonRpcErrorCodes.InvalidParams, "fetchTurns requires a chat URI");
    }
    const found = this.host.findChat(this.namespace, params.channel);
    if (found === undefined) {
      throw new AhpRequestError(AhpErrorCodes.SessionNotFound, "Chat not found");
    }
    const all = buildTurns(
      found.chat.tracker.view,
      (id) => found.chat.tracker.turnId(id),
      (delivery) => found.chat.tracker.authorOfDelivery(delivery),
      (interaction) => found.chat.tracker.allowedFor(interaction),
    );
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
    this.host.broadcastAction(this.namespace, found.chat.uri, {
      type: ActionType.ChatTurnsLoaded,
      turns: page.turns,
      ...(page.turnsNextCursor !== undefined && { turnsNextCursor: page.turnsNextCursor }),
    });
    return {};
  }

  private async trySnapshot(uri: URI): Promise<Snapshot | undefined> {
    try {
      return await this.host.snapshot(this.namespace, uri, this.runtime, this.principalKey);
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
    const action = stripAttribution(params.action as StateAction);
    const clientSeq = typeof params.clientSeq === "number" ? params.clientSeq : 0;
    const origin: ActionOrigin = { clientId: this.clientId ?? "unknown", clientSeq };
    const chat = this.host.findChat(this.namespace, channel);
    if (chat !== undefined) {
      const type: string = action.type;
      if (type === "x-chat/readWatermarkChanged") {
        this.updateWatermark(chat.session, action, origin);
        return;
      }
      if (!isClientChatAction(action)) return;
      await this.dispatchChat(chat.session, chat.chat, action, origin);
      return;
    }
    const sessionId = parseSessionUri(channel);
    if (sessionId !== undefined) {
      if (!isClientSessionAction(action)) return;
      await this.dispatchSession(
        this.host.sessionRecord(this.namespace, sessionId),
        action,
        origin,
      );
      return;
    }
    const stateSession = parseUserStateUri(channel);
    if (stateSession !== undefined) {
      await this.dispatchUserState(stateSession, action, origin);
    }
  }

  private echo(channel: URI, action: StateAction, origin: ActionOrigin): void {
    this.host.broadcastAction(this.namespace, channel, action, origin);
  }

  private echoOwn(channel: URI, action: StateAction, origin: ActionOrigin): void {
    this.host.broadcastAction(this.namespace, channel, action, origin, this.principalKey);
  }

  private stampActor(action: StateAction): StampedAction {
    const current = Reflect.get(action, "_meta");
    const safe = isRecord(current) ? { ...current } : {};
    delete safe[AUTHOR_META];
    delete safe[ACTOR_META];
    return { ...action, _meta: { ...safe, [ACTOR_META]: this.principal } } as StampedAction;
  }

  private allowedToAnswer(chat: AhpChatRecord, interactionId: string): boolean {
    const interaction = interactions(chat.tracker.view).find(
      (item) => item.interactionId === interactionId,
    );
    if (interaction === undefined) return true;
    const allowed = chat.tracker.allowedFor(interaction) ?? [];
    if (this.host.allowedPrincipals === undefined) {
      const authorKey = chat.tracker.authorKeyOfTurn(interaction.turnId);
      if (authorKey !== undefined) return authorKey === this.principalKey;
      if (!allowed.includes(this.principal.id)) return false;
      const authorIssuer = chat.tracker.authorIssuerOfTurn(interaction.turnId);
      return authorIssuer === undefined
        ? this.auth?.issuer === undefined
        : this.auth?.issuer === authorIssuer;
    }
    return (
      allowed.length === 0 ||
      allowed.includes(this.principalKey) ||
      allowed.includes(this.principal.id)
    );
  }

  private async dispatchChat(
    session: AhpSessionRecord,
    chat: AhpChatRecord,
    action: StateAction,
    origin: ActionOrigin,
  ): Promise<void> {
    await chat.tracker.ready;
    switch (action.type) {
      case ActionType.ChatTurnStarted: {
        const blocked = openInteractions(chat.tracker.view).some(
          (interaction) =>
            interaction.request.kind !== "sign-in" &&
            !this.allowedToAnswer(chat, interaction.interactionId),
        );
        if (blocked) return;
        chat.tracker.registerTurn(
          action.turnId,
          action.message.text,
          origin,
          this.principal,
          this.principalKey,
          this.auth?.issuer,
        );
        try {
          await chat.send(
            action.message.text,
            `ahp:${origin.clientId}:${origin.clientSeq}`,
            this.auth,
          );
        } catch (error) {
          this.host.broadcastAction(chat.session.namespace, chat.uri, {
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
        if (interaction !== undefined && !this.allowedToAnswer(chat, interaction.id)) {
          return;
        }
        this.echo(chat.uri, this.stampActor(action), origin);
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
        if (interaction !== undefined && !this.allowedToAnswer(chat, interaction.id)) {
          return;
        }
        this.echo(chat.uri, this.stampActor(action), origin);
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
        this.echo(chat.uri, this.stampActor(action), origin);
        try {
          await chat.ops.cancel();
        } catch {
          return;
        }
        return;
      }
      case ActionType.ChatToolCallResultConfirmed: {
        this.echo(chat.uri, this.stampActor(action), origin);
        return;
      }
      case ActionType.ChatDraftChanged: {
        this.updateDraft(chat, action, origin);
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
    const read = (key: string): unknown => Reflect.get(action, key);
    if (action.type === ActionType.SessionTitleChanged) {
      session.title = action.title;
      this.host.summaryChanged(session);
    } else if (action.type === ActionType.SessionIsReadChanged) {
      this.host.userState(this.namespace, this.principalKey, session.id).isRead =
        read("isRead") === true;
      this.echoState(session.id, session.uri, action, origin);
      return;
    } else if (action.type === ActionType.SessionIsArchivedChanged) {
      this.host.userState(this.namespace, this.principalKey, session.id).isArchived =
        read("isArchived") === true;
      this.echoState(session.id, session.uri, action, origin);
      return;
    }
    this.echo(session.uri, action, origin);
  }

  private async dispatchUserState(
    sessionId: string,
    action: StateAction,
    origin: ActionOrigin,
  ): Promise<void> {
    const session = this.host.sessionRecord(this.namespace, sessionId);
    if (session === undefined) return;
    if (action.type === ActionType.SessionIsReadChanged) {
      this.host.userState(this.namespace, this.principalKey, sessionId).isRead =
        Reflect.get(action, "isRead") === true;
      this.echoState(sessionId, userStateUri(sessionId), action, origin);
      return;
    }
    if (action.type === ActionType.SessionIsArchivedChanged) {
      this.host.userState(this.namespace, this.principalKey, sessionId).isArchived =
        Reflect.get(action, "isArchived") === true;
      this.echoState(sessionId, userStateUri(sessionId), action, origin);
      return;
    }
    this.updateWatermark(session, action, origin);
  }

  private updateDraft(chat: AhpChatRecord, action: StateAction, origin: ActionOrigin): void {
    const draft = Reflect.get(action, "draft");
    const state = this.host.userState(this.namespace, this.principalKey, chat.session.id);
    state.drafts ??= {};
    if (draft === undefined) {
      delete state.drafts[chat.uri];
    } else {
      if (!isRecord(draft) || typeof Reflect.get(draft, "text") !== "string") return;
      state.drafts[chat.uri] = Reflect.get(draft, "text") as string;
    }
    this.echoState(chat.session.id, chat.uri, action, origin);
  }

  private updateWatermark(
    session: AhpSessionRecord,
    action: StateAction,
    origin: ActionOrigin,
  ): void {
    const type: string = action.type;
    if (type !== "x-chat/readWatermarkChanged") return;
    const chat = Reflect.get(action, "chat");
    if (typeof chat !== "string") return;
    const found = this.host.findChat(this.namespace, chat);
    if (found === undefined || found.session.id !== session.id) return;
    const watermark =
      Reflect.get(action, "watermark") ??
      Reflect.get(action, "lastReadSeq") ??
      Reflect.get(action, "lastReadTurnId");
    if (typeof watermark !== "string" && typeof watermark !== "number") return;
    const state = this.host.userState(this.namespace, this.principalKey, session.id);
    state.readWatermarks ??= {};
    state.readWatermarks[chat] = watermark;
    this.echoState(session.id, userStateUri(session.id), action, origin);
  }

  private echoState(
    sessionId: string,
    channel: URI,
    action: StateAction,
    origin: ActionOrigin,
  ): void {
    const stateChannel = userStateUri(sessionId);
    this.echoOwn(channel, action, origin);
    if (channel !== stateChannel) this.echoOwn(stateChannel, action, origin);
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

function stripAttribution(action: StateAction): StateAction {
  const next = { ...action };
  const meta = stripMeta(Reflect.get(action, "_meta"));
  if (meta !== undefined) Reflect.set(next, "_meta", meta);
  const message = Reflect.get(action, "message");
  if (isRecord(message)) {
    const messageMeta = stripMeta(Reflect.get(message, "_meta"));
    if (messageMeta !== undefined) Reflect.set(next, "message", { ...message, _meta: messageMeta });
  }
  return next;
}

function stripMeta(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  const meta = { ...value };
  delete meta[AUTHOR_META];
  delete meta[ACTOR_META];
  delete meta[ALLOWED_PRINCIPALS_META];
  return meta;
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
    case ActionType.ChatDraftChanged: {
      const draft = read("draft");
      return (
        draft === undefined || (isRecord(draft) && typeof Reflect.get(draft, "text") === "string")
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
    case ActionType.SessionIsReadChanged:
      return typeof read("isRead") === "boolean";
    case ActionType.SessionIsArchivedChanged:
      return typeof read("isArchived") === "boolean";
    default:
      return false;
  }
}
