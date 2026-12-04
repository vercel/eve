import { ActionType, ChatInteractivity, SessionStatus } from "@microsoft/agent-host-protocol";
import type {
  ActionEnvelope,
  ActionOrigin,
  AgentInfo,
  ChatOrigin,
  ChatState,
  ChatSummary,
  RootState,
  SessionAddedParams,
  SessionInputRequest,
  SessionRemovedParams,
  SessionState,
  SessionSummary,
  SessionSummaryChangedParams,
  Snapshot,
  StateAction,
  URI,
} from "@microsoft/agent-host-protocol";

import type { AuthResult } from "eve/channels/auth";

import { sessionStateOf, sessionSummaryOf } from "./projection.ts";
import { AhpConnection } from "./connection.ts";
import { ChatTracker } from "./tracker.ts";
import type { AhpRuntime, AhpSessionOps } from "./runtime.ts";
import {
  channelAddress,
  chatUri,
  parseChatUri,
  parseSessionUri,
  ROOT_URI,
  sessionUri,
} from "./uri.ts";

export interface AhpHostOptions {
  readonly provider: string;
  readonly name: string;
  readonly description: string;
  readonly models?: readonly string[];
  readonly version?: string;
  readonly onAuthenticate?: (input: {
    readonly resource: string;
    readonly token: string;
  }) => void | Promise<void>;
}

export interface AhpIdentity {
  readonly name?: string;
  readonly description?: string;
}

export interface AhpPeer {
  send(data: string): void;
  close?(code?: number, reason?: string): void;
}

export interface SessionListOptions {
  readonly limit?: number;
  readonly cursor?: string;
}

export interface SessionListPage {
  readonly items: SessionSummary[];
  readonly nextCursor?: string;
}

export class AhpRequestError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "AhpRequestError";
    this.code = code;
    if (data !== undefined) this.data = data;
  }
}

const REPLAY_LIMIT = 2048;
const DEFAULT_PAGE = 50;
const MAX_PAGE = 200;

export const ANONYMOUS_PRINCIPAL = "anonymous";

function sessionKey(principalKey: string, id: string): string {
  return `${principalKey}\u0000${id}`;
}

interface ReplayEntry {
  readonly principal: string;
  readonly envelope: ActionEnvelope;
}

export class AhpHost {
  readonly provider: string;
  readonly models: readonly string[];
  readonly version: string;
  readonly onAuthenticate: AhpHostOptions["onAuthenticate"];
  name: string;
  description: string;

  readonly sessions = new Map<string, AhpSessionRecord>();
  readonly connections = new Set<AhpConnection>();
  readonly chatLocations = new Map<string, { readonly sessionId: string }>();

  private readonly runtimes = new Map<string, AhpRuntime>();

  private seq = 0;
  private readonly replay: ReplayEntry[] = [];

  constructor(options: AhpHostOptions) {
    this.provider = options.provider;
    this.name = options.name;
    this.description = options.description;
    this.models =
      options.models === undefined || options.models.length === 0
        ? [options.provider]
        : options.models;
    this.version = options.version ?? "1.0.0";
    this.onAuthenticate = options.onAuthenticate;
  }

  setIdentity(identity: AhpIdentity): void {
    if (identity.name !== undefined && identity.name.length > 0) this.name = identity.name;
    if (identity.description !== undefined && identity.description.length > 0) {
      this.description = identity.description;
    }
  }

  get serverSeq(): number {
    return this.seq;
  }

  agents(): AgentInfo[] {
    return [
      {
        provider: this.provider,
        displayName: this.name,
        description: this.description,
        models: this.models.map((id) => ({ id, provider: this.provider, name: id })),
      },
    ];
  }

  connect(
    peer: AhpPeer,
    runtime: AhpRuntime,
    principalKey: string = ANONYMOUS_PRINCIPAL,
    auth: AuthResult | null = null,
  ): AhpConnection {
    this.runtimes.set(principalKey, runtime);
    const connection = new AhpConnection(this, peer, runtime, principalKey, auth);
    this.connections.add(connection);
    return connection;
  }

  disconnect(connection: AhpConnection): void {
    this.connections.delete(connection);
  }

  sessionsOf(principalKey: string): AhpSessionRecord[] {
    return [...this.sessions.values()].filter((record) => record.principalKey === principalKey);
  }

  sessionRecord(principalKey: string, id: string): AhpSessionRecord | undefined {
    return this.sessions.get(sessionKey(principalKey, id));
  }

  broadcastAction(
    principalKey: string,
    channel: URI,
    action: StateAction,
    origin?: ActionOrigin,
  ): ActionEnvelope {
    this.seq += 1;
    const envelope: ActionEnvelope = { channel, action, serverSeq: this.seq, origin };
    this.replay.push({ principal: principalKey, envelope });
    if (this.replay.length > REPLAY_LIMIT) this.replay.shift();
    for (const connection of this.connections) {
      if (connection.principalKey !== principalKey) continue;
      if (connection.subscribed(channel)) connection.sendNotification("action", envelope);
    }
    return envelope;
  }

  broadcastNotification(principalKey: string, method: string, params: object): void {
    const channel = (params as { channel?: URI }).channel;
    if (channel === undefined) return;
    for (const connection of this.connections) {
      if (connection.principalKey !== principalKey) continue;
      if (connection.subscribed(channel)) connection.sendNotification(method, params);
    }
  }

  rootState(principalKey: string): RootState {
    return { agents: this.agents(), activeSessions: this.sessionsOf(principalKey).length };
  }

  rootSnapshot(principalKey: string): Snapshot {
    return { resource: ROOT_URI, state: this.rootState(principalKey), fromSeq: this.seq };
  }

  async snapshot(
    principalKey: string,
    channel: URI,
    runtime?: AhpRuntime,
  ): Promise<Snapshot | undefined> {
    if (channel === ROOT_URI) return this.rootSnapshot(principalKey);
    const sessionId = parseSessionUri(channel);
    if (sessionId !== undefined) {
      const record =
        this.sessionRecord(principalKey, sessionId) ??
        (await this.hydrateSession(principalKey, sessionId, runtime));
      await Promise.all([...record.chats.values()].map((chat) => chat.tracker.ready));
      return record.snapshot(this.seq);
    }
    const chatId = parseChatUri(channel);
    if (chatId !== undefined) {
      const found =
        this.findChat(principalKey, channel) ??
        (await this.hydrateChat(principalKey, chatId, runtime));
      await found.chat.tracker.ready;
      return found.chat.snapshot(found.session, this.seq);
    }
    throw new AhpRequestError(-32602, "Unknown channel");
  }

  findChat(
    principalKey: string,
    channel: URI,
  ): { session: AhpSessionRecord; chat: AhpChatRecord } | undefined {
    for (const session of this.sessionsOf(principalKey)) {
      for (const chat of session.chats.values()) {
        if (chat.uri === channel) return { session, chat };
      }
    }
    return undefined;
  }

  listSessions(principalKey: string, options: SessionListOptions = {}): SessionListPage {
    const all = this.sessionsOf(principalKey)
      .map((record) => record.summary())
      .sort((a, b) =>
        a.modifiedAt === b.modifiedAt
          ? a.resource.localeCompare(b.resource)
          : b.modifiedAt.localeCompare(a.modifiedAt),
      );
    const limit = Math.min(Math.max(options.limit ?? DEFAULT_PAGE, 1), MAX_PAGE);
    let offset = 0;
    if (options.cursor !== undefined) {
      try {
        const decoded = JSON.parse(Buffer.from(options.cursor, "base64url").toString("utf8")) as {
          offset?: unknown;
        };
        if (
          typeof decoded.offset !== "number" ||
          !Number.isInteger(decoded.offset) ||
          decoded.offset < 0
        ) {
          throw new Error("invalid cursor");
        }
        offset = decoded.offset;
      } catch {
        throw new AhpRequestError(-32602, "Invalid cursor");
      }
    }
    const items = all.slice(offset, offset + limit);
    const next =
      offset + items.length < all.length
        ? Buffer.from(JSON.stringify({ offset: offset + items.length })).toString("base64url")
        : undefined;
    return next === undefined ? { items } : { items, nextCursor: next };
  }

  replayFrom(
    lastSeen: number,
    subscriptions: readonly URI[],
    principalKey: string,
  ): ActionEnvelope[] {
    const subscribed = new Set(subscriptions);
    return this.replay
      .filter((entry) => entry.principal === principalKey)
      .map((entry) => entry.envelope)
      .filter((envelope) => envelope.serverSeq > lastSeen && subscribed.has(envelope.channel));
  }

  canReplay(lastSeen: number, principalKey: string): boolean {
    if (lastSeen < 0 || lastSeen > this.seq || this.seq === 0) return false;
    if (lastSeen === this.seq) return true;
    const oldest = this.replay.find((entry) => entry.principal === principalKey);
    return oldest !== undefined && lastSeen + 1 >= oldest.envelope.serverSeq;
  }

  async createSession(
    runtime: AhpRuntime,
    input: {
      readonly id: string;
      readonly principalKey: string;
      readonly auth: AuthResult | null;
      readonly provider?: string;
      readonly title?: string;
    },
  ): Promise<AhpSessionRecord> {
    if (input.provider !== undefined && input.provider !== this.provider) {
      throw new AhpRequestError(-32002, "No agent for provider");
    }
    if (this.sessionRecord(input.principalKey, input.id) !== undefined) {
      throw new AhpRequestError(-32003, "Session already exists");
    }
    if (this.findChat(input.principalKey, chatUri(input.id)) !== undefined) {
      throw new AhpRequestError(-32602, "Chat already exists");
    }
    const id = input.id;
    const title = input.title ?? this.name;
    const createdAt = now();
    const ops = await runtime.create(
      channelAddress(input.principalKey, id, id),
      { ahpSession: sessionUri(id), ahpChat: chatUri(id), title },
      title,
      input.auth,
    );
    return this.addSession(input.principalKey, id, title, createdAt, ops, runtime);
  }

  async createChat(
    runtime: AhpRuntime,
    input: {
      readonly session: AhpSessionRecord;
      readonly id: string;
      readonly auth: AuthResult | null;
      readonly title?: string;
      readonly initialText?: string;
      readonly parentCallId?: string;
    },
  ): Promise<AhpChatRecord> {
    const principalKey = input.session.principalKey;
    if (this.findChat(principalKey, chatUri(input.id)) !== undefined) {
      throw new AhpRequestError(-32602, "Chat already exists");
    }
    const title = input.title ?? "Chat";
    const ops = await runtime.create(
      channelAddress(principalKey, input.session.id, input.id),
      {
        ahpSession: input.session.uri,
        ahpChat: chatUri(input.id),
        title,
        ...(input.parentCallId !== undefined && { parentCallId: input.parentCallId }),
      },
      title,
      input.auth,
    );
    const chat = this.addChat(input.session, input.id, title, ops, runtime, {
      ...(input.parentCallId !== undefined && { parentCallId: input.parentCallId }),
    });
    this.chatLocations.set(sessionKey(principalKey, chat.uri), { sessionId: input.session.id });
    this.broadcastAction(principalKey, input.session.uri, {
      type: ActionType.SessionChatAdded,
      summary: chat.summary(),
    });
    if (input.initialText !== undefined && input.initialText.length > 0) {
      await chat.send(input.initialText, `ahp-chat:${input.id}`, input.auth);
    }
    this.summaryChanged(input.session);
    return chat;
  }

  async childChat(
    session: AhpSessionRecord,
    childSessionId: string,
    name: string,
    attach: (sessionId: string) => AhpSessionOps,
    parentCallId?: string,
  ): Promise<AhpChatRecord> {
    const existing = session.chats.get(childSessionId);
    if (existing !== undefined) return existing;
    const ops = attach(childSessionId);
    const chat = this.addChat(
      session,
      childSessionId,
      name,
      ops,
      this.runtimes.get(session.principalKey) ?? attachRuntime(attach),
      {
        interactivity: ChatInteractivity.ReadOnly,
        ...(parentCallId !== undefined && {
          origin: {
            kind: "tool",
            chat: session.defaultChat,
            toolCallId: parentCallId,
          } as ChatOrigin,
        }),
      },
    );
    this.broadcastAction(session.principalKey, session.uri, {
      type: ActionType.SessionChatAdded,
      summary: chat.summary(),
    });
    this.summaryChanged(session);
    return chat;
  }

  ensureSession(
    principalKey: string,
    input: { readonly id: string; readonly title?: string },
  ): AhpSessionRecord {
    const existing = this.sessionRecord(principalKey, input.id);
    if (existing !== undefined) return existing;
    const createdAt = now();
    const record = new AhpSessionRecord(this, {
      id: input.id,
      principalKey,
      title: input.title ?? "Session",
      createdAt,
      defaultChat: chatUri(input.id),
    });
    this.sessions.set(sessionKey(principalKey, input.id), record);
    this.broadcastNotification(principalKey, "root/sessionAdded", {
      channel: ROOT_URI,
      summary: record.summary(),
    } satisfies SessionAddedParams);
    return record;
  }

  removeSession(record: AhpSessionRecord): void {
    this.sessions.delete(sessionKey(record.principalKey, record.id));
    for (const chat of record.chats.values()) {
      chat.stop();
      this.chatLocations.delete(sessionKey(record.principalKey, chat.uri));
    }
    this.broadcastNotification(record.principalKey, "root/sessionRemoved", {
      channel: ROOT_URI,
      session: record.uri,
    } satisfies SessionRemovedParams);
  }

  summaryChanged(record: AhpSessionRecord): void {
    const latest = [...record.chats.values()]
      .map((chat) => chat.tracker.modifiedAt)
      .sort()
      .at(-1);
    if (latest !== undefined) record.modifiedAt = latest;
    const summary = record.summary();
    const fingerprint = summaryFingerprint(summary);
    if (record.summaryFingerprint === fingerprint) return;
    record.summaryFingerprint = fingerprint;
    this.broadcastNotification(record.principalKey, "root/sessionSummaryChanged", {
      channel: ROOT_URI,
      session: record.uri,
      changes: {
        title: summary.title,
        status: summary.status,
        activity: summary.activity,
        modifiedAt: summary.modifiedAt,
        chats: summary.chats,
        defaultChat: summary.defaultChat,
      },
    } satisfies SessionSummaryChangedParams);
  }

  private addSession(
    principalKey: string,
    id: string,
    title: string,
    createdAt: string,
    ops: AhpSessionOps,
    runtime: AhpRuntime,
  ): AhpSessionRecord {
    const record = new AhpSessionRecord(this, {
      id,
      principalKey,
      title,
      createdAt,
      defaultChat: chatUri(id),
    });
    this.sessions.set(sessionKey(principalKey, id), record);
    const chat = this.addChat(record, id, title, ops, runtime);
    this.chatLocations.set(sessionKey(principalKey, chatUri(id)), { sessionId: id });
    void chat.start();
    this.broadcastNotification(principalKey, "root/sessionAdded", {
      channel: ROOT_URI,
      summary: record.summary(),
    } satisfies SessionAddedParams);
    return record;
  }

  private addChat(
    session: AhpSessionRecord,
    id: string,
    title: string,
    ops: AhpSessionOps,
    runtime: AhpRuntime,
    extra: {
      readonly interactivity?: ChatSummary["interactivity"];
      readonly origin?: ChatOrigin;
      readonly parentCallId?: string;
    } = {},
  ): AhpChatRecord {
    const chat = new AhpChatRecord(session, {
      id,
      title,
      uri: chatUri(id),
      ops,
      attach: (sessionId) => runtime.attach(sessionId),
      ...extra,
    });
    session.chats.set(id, chat);
    void chat.start();
    return chat;
  }

  private hydration = new Map<
    string,
    Promise<AhpSessionRecord | { session: AhpSessionRecord; chat: AhpChatRecord }>
  >();

  private async hydrateSession(
    principalKey: string,
    id: string,
    runtime?: AhpRuntime,
  ): Promise<AhpSessionRecord> {
    const existing = this.sessionRecord(principalKey, id);
    if (existing !== undefined) return existing;
    const pending = this.hydration.get(sessionKey(principalKey, sessionUri(id)));
    if (pending !== undefined) return (await pending) as AhpSessionRecord;
    const task = (async () => {
      const bound = runtime ?? this.requireRuntime(principalKey);
      const ops = await bound.resolve(channelAddress(principalKey, id, id));
      if (ops === undefined) throw new AhpRequestError(-32001, "Session not found");
      const record = new AhpSessionRecord(this, {
        id,
        principalKey,
        title: this.name,
        createdAt: now(),
        defaultChat: chatUri(id),
      });
      this.sessions.set(sessionKey(principalKey, id), record);
      const chat = this.addChat(record, id, this.name, ops, bound);
      this.chatLocations.set(sessionKey(principalKey, chat.uri), { sessionId: id });
      void chat.start();
      await chat.tracker.ready;
      return record;
    })();
    this.hydration.set(sessionKey(principalKey, sessionUri(id)), task);
    try {
      return (await task) as AhpSessionRecord;
    } finally {
      this.hydration.delete(sessionKey(principalKey, sessionUri(id)));
    }
  }

  private async hydrateChat(
    principalKey: string,
    chatId: string,
    runtime?: AhpRuntime,
  ): Promise<{ session: AhpSessionRecord; chat: AhpChatRecord }> {
    const known = this.chatLocations.get(sessionKey(principalKey, chatUri(chatId)));
    const sessionId = known?.sessionId ?? chatId;
    const pending = this.hydration.get(sessionKey(principalKey, chatUri(chatId)));
    if (pending !== undefined) {
      return (await pending) as { session: AhpSessionRecord; chat: AhpChatRecord };
    }
    const task = (async () => {
      const bound = runtime ?? this.requireRuntime(principalKey);
      const ops = await bound.resolve(channelAddress(principalKey, sessionId, chatId));
      if (ops === undefined) throw new AhpRequestError(-32001, "Chat not found");
      const session =
        this.sessionRecord(principalKey, sessionId) ??
        this.ensureSession(principalKey, { id: sessionId });
      const chat = this.addChat(session, chatId, "Chat", ops, bound);
      this.chatLocations.set(sessionKey(principalKey, chat.uri), { sessionId });
      void chat.start();
      await chat.tracker.ready;
      return { session, chat };
    })();
    this.hydration.set(sessionKey(principalKey, chatUri(chatId)), task);
    try {
      return (await task) as { session: AhpSessionRecord; chat: AhpChatRecord };
    } finally {
      this.hydration.delete(sessionKey(principalKey, chatUri(chatId)));
    }
  }

  private requireRuntime(principalKey: string): AhpRuntime {
    const runtime = this.runtimes.get(principalKey);
    if (runtime === undefined) {
      throw new AhpRequestError(-32603, "AHP has no session runtime");
    }
    return runtime;
  }
}

export class AhpSessionRecord {
  readonly host: AhpHost;
  readonly id: string;
  readonly principalKey: string;
  readonly uri: URI;
  title: string;
  createdAt: string;
  modifiedAt: string;
  defaultChat: URI;
  summaryFingerprint: string | undefined;
  readonly chats = new Map<string, AhpChatRecord>();

  constructor(
    host: AhpHost,
    input: {
      readonly id: string;
      readonly principalKey: string;
      readonly title: string;
      readonly createdAt: string;
      readonly defaultChat: URI;
    },
  ) {
    this.host = host;
    this.id = input.id;
    this.principalKey = input.principalKey;
    this.uri = sessionUri(input.id);
    this.title = input.title;
    this.createdAt = input.createdAt;
    this.modifiedAt = input.createdAt;
    this.defaultChat = input.defaultChat;
  }

  summary(): SessionSummary {
    return sessionSummaryOf({
      uri: this.uri,
      provider: this.host.provider,
      title: this.title,
      createdAt: this.createdAt,
      modifiedAt: this.modifiedAt,
      defaultChat: this.defaultChat,
      chats: [...this.chats.values()],
    });
  }

  snapshot(seq: number): Snapshot {
    const state: SessionState = sessionStateOf({
      uri: this.uri,
      provider: this.host.provider,
      title: this.title,
      createdAt: this.createdAt,
      modifiedAt: this.modifiedAt,
      defaultChat: this.defaultChat,
      chats: [...this.chats.values()],
    });
    return { resource: this.uri, state, fromSeq: seq };
  }
}

export class AhpChatRecord {
  readonly session: AhpSessionRecord;
  readonly id: string;
  readonly uri: URI;
  readonly ops: AhpSessionOps;
  readonly attach: (sessionId: string) => AhpSessionOps;
  readonly interactivity?: ChatSummary["interactivity"];
  readonly origin?: ChatOrigin;
  readonly parentCallId?: string;
  title: string;
  readonly tracker: ChatTracker;

  constructor(
    session: AhpSessionRecord,
    input: {
      readonly id: string;
      readonly title: string;
      readonly uri: URI;
      readonly ops: AhpSessionOps;
      readonly attach: (sessionId: string) => AhpSessionOps;
      readonly interactivity?: ChatSummary["interactivity"];
      readonly origin?: ChatOrigin;
      readonly parentCallId?: string;
    },
  ) {
    this.session = session;
    this.id = input.id;
    this.uri = input.uri;
    this.ops = input.ops;
    this.attach = input.attach;
    this.title = input.title;
    this.interactivity = input.interactivity;
    this.origin = input.origin;
    this.parentCallId = input.parentCallId;
    this.tracker = new ChatTracker(this);
  }

  get host(): AhpHost {
    return this.session.host;
  }

  start(): Promise<void> {
    return this.tracker.start();
  }

  stop(): void {
    this.tracker.stop();
  }

  async send(text: string, idempotencyKey: string, auth: AuthResult | null): Promise<void> {
    await this.ops.send(text, { auth, idempotencyKey });
  }

  summary(): ChatSummary {
    return this.tracker.summary();
  }

  inputNeeded(): SessionInputRequest[] {
    return this.tracker.inputNeeded();
  }

  snapshot(session: AhpSessionRecord, seq: number): Snapshot {
    const state: ChatState = this.tracker.snapshot();
    return { resource: this.uri, state, fromSeq: seq };
  }
}

function attachRuntime(attach: (sessionId: string) => AhpSessionOps): AhpRuntime {
  return {
    async create() {
      throw new Error("AHP child chats cannot create sessions.");
    },
    async resolve() {
      return undefined;
    },
    attach,
  };
}

function now(): string {
  return new Date().toISOString();
}

function summaryFingerprint(summary: SessionSummary): string {
  return JSON.stringify({
    title: summary.title,
    status: summary.status,
    activity: summary.activity,
    defaultChat: summary.defaultChat,
    chats: (summary.chats ?? []).map((chat) => ({
      resource: chat.resource,
      title: chat.title,
      status: chat.status,
      interactivity: chat.interactivity,
    })),
  });
}

export { SessionStatus };
