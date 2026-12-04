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
  type AhpAllowedPrincipalsPolicy,
  type AhpPrincipal,
  type AhpPrincipalProfile,
  type AhpUserState,
  principalKeyOf,
  principalOf,
  parseUserStateUri,
  userStateUri,
  type AhpPresenceEntry,
} from "./multiplayer.ts";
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
    readonly auth?: AuthResult | null;
    readonly principal?: AhpPrincipal;
  }) => void | Promise<void>;
  readonly sessionNamespace?: (auth: AuthResult) => string;
  readonly principalProfile?: (auth: AuthResult) => AhpPrincipalProfile;
  readonly allowedPrincipals?: AhpAllowedPrincipalsPolicy;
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
const TYPING_TTL_MS = 5_000;

export const ANONYMOUS_PRINCIPAL = "anonymous";

function sessionKey(namespace: string, id: string): string {
  return `${namespace}\u0000${id}`;
}

interface ReplayEntry {
  readonly namespace: string;
  readonly targetPrincipal?: string;
  readonly envelope: ActionEnvelope;
}

interface SignInTarget {
  readonly sessionId: string;
  readonly interactionId: string;
  readonly principalKey?: string;
  readonly principalId?: string;
  readonly issuer?: string;
}

export class AhpHost {
  readonly provider: string;
  readonly models: readonly string[];
  readonly version: string;
  readonly onAuthenticate: AhpHostOptions["onAuthenticate"];
  readonly sessionNamespace: AhpHostOptions["sessionNamespace"];
  readonly principalProfile: AhpHostOptions["principalProfile"];
  readonly allowedPrincipals: AhpHostOptions["allowedPrincipals"];
  name: string;
  description: string;

  readonly sessions = new Map<string, AhpSessionRecord>();
  readonly connections = new Set<AhpConnection>();
  readonly chatLocations = new Map<
    string,
    { readonly sessionId: string; readonly provisional?: boolean }
  >();
  private readonly principalsById = new Map<string, AhpPrincipal>();
  private readonly userStates = new Map<string, AhpUserState>();
  private readonly presenceEntries = new Map<string, Map<string, AhpPresenceEntry>>();
  private readonly typingTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly signInTargets = new Map<string, Map<string, SignInTarget>>();
  private connectionSeq = 0;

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
    this.sessionNamespace = options.sessionNamespace;
    this.principalProfile = options.principalProfile;
    this.allowedPrincipals = options.allowedPrincipals;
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

  namespaceOf(auth: AuthResult | null, principalKey?: string): string {
    const key = principalKey ?? (auth === null ? ANONYMOUS_PRINCIPAL : principalKeyOf(auth));
    if (auth === null || this.sessionNamespace === undefined) return key;
    try {
      const namespace = this.sessionNamespace(auth);
      return typeof namespace === "string" && namespace.length > 0 ? namespace : key;
    } catch {
      return key;
    }
  }

  principalFor(auth: AuthResult | null): AhpPrincipal {
    let profile: AhpPrincipalProfile | undefined;
    if (auth !== null && this.principalProfile !== undefined) {
      try {
        profile = this.principalProfile(auth);
      } catch {
        profile = undefined;
      }
    }
    return principalOf(auth, profile);
  }

  principalForDelivery(
    namespace: string,
    principal?: { readonly id: string; readonly type: string },
    source?: { readonly channel?: string; readonly control?: string; readonly callback?: string },
  ): AhpPrincipal | undefined {
    if (principal === undefined) return undefined;
    const known = this.principalsById.get(`${namespace}\u0000${principal.id}`);
    const base: AhpPrincipal = known ?? { id: principal.id, kind: principal.type };
    if (typeof source?.channel !== "string") return base;
    return { ...base, via: base.via ?? source.channel };
  }

  principalForSignIn(
    principal:
      | { readonly id?: string; readonly type?: string; readonly issuer?: string }
      | undefined,
    namespace: string,
  ): { readonly principal: AhpPrincipal; readonly principalKey?: string } | undefined {
    if (principal?.id === undefined) return undefined;
    const matches = [...this.connections].filter(
      (connection) =>
        connection.namespace === namespace &&
        connection.principal.id === principal.id &&
        (principal.issuer === undefined || connection.auth?.issuer === principal.issuer),
    );
    const keys = new Set(matches.map((connection) => connection.principalKey));
    if (principal.issuer === undefined && keys.size > 1) return undefined;
    const connection = matches[0];
    if (connection !== undefined) {
      return { principal: connection.principal, principalKey: connection.principalKey };
    }
    const known = this.principalsById.get(`${namespace}\u0000${principal.id}`);
    return { principal: known ?? { id: principal.id, kind: principal.type ?? "user" } };
  }

  connect(
    peer: AhpPeer,
    runtime: AhpRuntime,
    principalKey: string = ANONYMOUS_PRINCIPAL,
    auth: AuthResult | null = null,
  ): AhpConnection {
    const namespace = this.namespaceOf(auth, principalKey);
    const principal = this.principalFor(auth);
    this.runtimes.set(namespace, runtime);
    this.principalsById.set(`${namespace}\u0000${principal.id}`, principal);
    this.connectionSeq += 1;
    const connection = new AhpConnection(
      this,
      peer,
      runtime,
      principalKey,
      auth,
      namespace,
      principal,
      `c${this.connectionSeq}`,
    );
    this.connections.add(connection);
    return connection;
  }

  disconnect(connection: AhpConnection): void {
    this.removePresence(connection);
    this.connections.delete(connection);
  }

  principalKeyFor(namespace: string, principalId: string, issuer?: string): string | undefined {
    const keys = new Set(
      [...this.connections]
        .filter(
          (connection) =>
            connection.namespace === namespace &&
            connection.principal.id === principalId &&
            connection.auth?.issuer === issuer,
        )
        .map((connection) => connection.principalKey),
    );
    return keys.size === 1 ? [...keys][0] : undefined;
  }

  principalIssuerFor(namespace: string, principalId: string): string | undefined {
    const issuers = new Set(
      [...this.connections]
        .filter(
          (connection) =>
            connection.namespace === namespace && connection.principal.id === principalId,
        )
        .flatMap((connection) => {
          const issuer = connection.auth?.issuer;
          return issuer === undefined ? [] : [issuer];
        }),
    );
    return issuers.size === 1 ? [...issuers][0] : undefined;
  }

  sessionsOf(namespace: string): AhpSessionRecord[] {
    return [...this.sessions.values()].filter((record) => record.namespace === namespace);
  }

  sessionRecord(namespace: string, id: string): AhpSessionRecord | undefined {
    return this.sessions.get(sessionKey(namespace, id));
  }

  broadcastAction(
    namespace: string,
    channel: URI,
    action: StateAction,
    origin?: ActionOrigin,
    targetPrincipal?: string,
  ): ActionEnvelope {
    this.seq += 1;
    const envelope: ActionEnvelope = { channel, action, serverSeq: this.seq, origin };
    this.replay.push({
      namespace,
      envelope,
      ...(targetPrincipal !== undefined && { targetPrincipal }),
    });
    if (this.replay.length > REPLAY_LIMIT) this.replay.shift();
    for (const connection of this.connections) {
      if (connection.namespace !== namespace) continue;
      if (targetPrincipal !== undefined && connection.principalKey !== targetPrincipal) continue;
      if (connection.subscribed(channel)) connection.sendNotification("action", envelope);
    }
    return envelope;
  }

  broadcastNotification(
    namespace: string,
    method: string,
    params: object,
    targetPrincipal?: string,
  ): void {
    const channel = (params as { channel?: URI }).channel;
    if (channel === undefined) return;
    for (const connection of this.connections) {
      if (connection.namespace !== namespace) continue;
      if (targetPrincipal !== undefined && connection.principalKey !== targetPrincipal) continue;
      if (connection.subscribed(channel)) connection.sendNotification(method, params);
    }
  }

  rootState(namespace: string): RootState {
    return { agents: this.agents(), activeSessions: this.sessionsOf(namespace).length };
  }

  rootSnapshot(namespace: string): Snapshot {
    return { resource: ROOT_URI, state: this.rootState(namespace), fromSeq: this.seq };
  }

  async snapshot(
    namespace: string,
    channel: URI,
    runtime?: AhpRuntime,
    principalKey: string = ANONYMOUS_PRINCIPAL,
  ): Promise<Snapshot | undefined> {
    if (channel === ROOT_URI) return this.rootSnapshot(namespace);
    const stateSession = parseUserStateUri(channel);
    if (stateSession !== undefined) {
      return this.userStateSnapshot(namespace, principalKey, stateSession, runtime);
    }
    const sessionId = parseSessionUri(channel);
    if (sessionId !== undefined) {
      const record =
        this.sessionRecord(namespace, sessionId) ??
        (await this.hydrateSession(namespace, sessionId, runtime));
      await Promise.all([...record.chats.values()].map((chat) => chat.tracker.ready));
      return record.snapshot(this.seq);
    }
    if (stateSession === undefined) {
      const chatId = parseChatUri(channel);
      if (chatId !== undefined) {
        const found =
          this.findChat(namespace, channel) ?? (await this.hydrateChat(namespace, chatId, runtime));
        await found.chat.tracker.ready;
        return found.chat.snapshot(found.session, this.seq);
      }
      throw new AhpRequestError(-32602, "Unknown channel");
    }
    return undefined;
  }

  findChat(
    namespace: string,
    channel: URI,
  ): { session: AhpSessionRecord; chat: AhpChatRecord } | undefined {
    for (const session of this.sessionsOf(namespace)) {
      for (const chat of session.chats.values()) {
        if (chat.uri === channel) return { session, chat };
      }
    }
    return undefined;
  }

  listSessions(namespace: string, options: SessionListOptions = {}): SessionListPage {
    const all = this.sessionsOf(namespace)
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
    namespace: string,
    principalKey: string = namespace,
  ): ActionEnvelope[] {
    const subscribed = new Set(subscriptions);
    return this.replay
      .filter(
        (entry) =>
          entry.namespace === namespace &&
          (entry.targetPrincipal === undefined || entry.targetPrincipal === principalKey),
      )
      .map((entry) => entry.envelope)
      .filter((envelope) => envelope.serverSeq > lastSeen && subscribed.has(envelope.channel));
  }

  canReplay(lastSeen: number, namespace: string, principalKey: string = namespace): boolean {
    if (lastSeen < 0 || lastSeen > this.seq || this.seq === 0) return false;
    if (lastSeen === this.seq) return true;
    const oldest = this.replay.find(
      (entry) =>
        entry.namespace === namespace &&
        (entry.targetPrincipal === undefined || entry.targetPrincipal === principalKey),
    );
    return oldest !== undefined && lastSeen + 1 >= oldest.envelope.serverSeq;
  }

  userState(namespace: string, principalKey: string, sessionId: string): AhpUserState {
    const key = `${namespace}\u0000${principalKey}\u0000${sessionId}`;
    const existing = this.userStates.get(key);
    if (existing !== undefined) return existing;
    const state: AhpUserState = { readWatermarks: {}, drafts: {} };
    this.userStates.set(key, state);
    return state;
  }

  async userStateSnapshot(
    namespace: string,
    principalKey: string,
    sessionId: string,
    runtime?: AhpRuntime,
  ): Promise<Snapshot> {
    await this.hydrateSession(namespace, sessionId, runtime);
    const state = this.userState(namespace, principalKey, sessionId);
    const snapshot: AhpUserState = {
      ...state,
      readWatermarks: { ...state.readWatermarks },
      drafts: { ...state.drafts },
    };
    return {
      resource: userStateUri(sessionId),
      state: snapshot as Snapshot["state"],
      fromSeq: this.seq,
    };
  }

  allowedPrincipalsFor(input: {
    readonly principal?: AhpPrincipal;
    readonly interactionId: string;
    readonly chat: URI;
    readonly turnId?: string;
  }): readonly string[] | undefined {
    if (this.allowedPrincipals !== undefined) {
      const allowed = this.allowedPrincipals({
        principal: input.principal ?? { id: ANONYMOUS_PRINCIPAL, kind: "anonymous" },
        interactionId: input.interactionId,
        chat: input.chat,
        ...(input.turnId !== undefined && { turnId: input.turnId }),
      });
      if (allowed !== undefined) return allowed;
    }
    return input.principal === undefined ? [] : [input.principal.id];
  }

  registerSignIn(input: {
    readonly namespace: string;
    readonly sessionId: string;
    readonly resource: string;
    readonly interactionId: string;
    readonly principalKey?: string;
    readonly principalId?: string;
    readonly issuer?: string;
  }): void {
    const key = `${input.namespace}\u0000${input.resource}`;
    const targets = this.signInTargets.get(key) ?? new Map<string, SignInTarget>();
    targets.set(`${input.sessionId}\u0000${input.interactionId}`, {
      sessionId: input.sessionId,
      interactionId: input.interactionId,
      ...(input.principalKey !== undefined && { principalKey: input.principalKey }),
      ...(input.principalId !== undefined && { principalId: input.principalId }),
      ...(input.issuer !== undefined && { issuer: input.issuer }),
    });
    this.signInTargets.set(key, targets);
  }

  signInTargetsExist(namespace: string, resource: string): boolean {
    return (this.signInTargets.get(`${namespace}\u0000${resource}`)?.size ?? 0) > 0;
  }

  signInTarget(
    namespace: string,
    resource: string,
    caller: {
      readonly principalKey: string;
      readonly principalId: string;
      readonly issuer?: string;
    },
  ): SignInTarget | undefined {
    const targets = this.signInTargets.get(`${namespace}\u0000${resource}`);
    if (targets === undefined) return undefined;
    for (const target of targets.values()) {
      if (target.principalKey !== undefined) {
        if (target.principalKey === caller.principalKey) return target;
        continue;
      }
      if (target.principalId !== undefined) {
        if (target.principalId !== caller.principalId) continue;
        if (target.issuer !== undefined && target.issuer !== caller.issuer) continue;
        return target;
      }
      return target;
    }
    return undefined;
  }

  establishChat(namespace: string, chatId: string, sessionId: string): void {
    this.chatLocations.set(sessionKey(namespace, chatUri(chatId)), {
      sessionId,
      provisional: false,
    });
  }

  associateChat(namespace: string, chatId: string, sessionId: string): void {
    const uri = chatUri(chatId);
    const key = sessionKey(namespace, uri);
    const existing = this.chatLocations.get(key);
    if (existing !== undefined && existing.provisional !== true) return;
    const found = this.findChat(namespace, uri);
    if (existing === undefined) {
      if (found !== undefined) return;
      this.chatLocations.set(key, { sessionId, provisional: false });
      return;
    }
    if (existing.sessionId === sessionId) {
      this.chatLocations.set(key, { sessionId, provisional: false });
      return;
    }
    if (found === undefined) {
      this.chatLocations.set(key, { sessionId, provisional: false });
      return;
    }
    const target =
      this.sessionRecord(namespace, sessionId) ?? this.ensureSession(namespace, { id: sessionId });
    const provisional = found.session;
    provisional.chats.delete(chatId);
    found.chat.session = target;
    target.chats.set(chatId, found.chat);
    this.chatLocations.set(key, { sessionId, provisional: false });
    if (
      provisional.chats.size === 0 &&
      provisional.id !== sessionId &&
      this.sessionRecord(namespace, provisional.id) === provisional
    ) {
      this.sessions.delete(sessionKey(namespace, provisional.id));
    }
  }

  clearSignIn(namespace: string, resource: string, interactionId?: string): void {
    const key = `${namespace}\u0000${resource}`;
    const targets = this.signInTargets.get(key);
    if (targets === undefined) return;
    if (interactionId === undefined) {
      this.signInTargets.delete(key);
      return;
    }
    for (const [targetKey, target] of targets) {
      if (target.interactionId === interactionId) targets.delete(targetKey);
    }
    if (targets.size === 0) this.signInTargets.delete(key);
  }

  authRequired(
    session: AhpSessionRecord,
    resource: string,
    detail: { readonly resource_name?: string },
    target:
      | {
          readonly principal: AhpPrincipal;
          readonly principalKey?: string;
          readonly issuer?: string;
        }
      | undefined,
  ): void {
    const params = {
      channel: session.uri,
      resource: { resource, ...detail },
      reason: "required",
    };
    if (target === undefined) {
      if (this.sessionNamespace !== undefined) return;
      this.broadcastNotification(session.namespace, "auth/required", params);
      return;
    }
    for (const connection of this.connections) {
      if (connection.namespace !== session.namespace) continue;
      if (target.principalKey !== undefined) {
        if (connection.principalKey !== target.principalKey) continue;
      } else {
        if (connection.principal.id !== target.principal.id) continue;
        if (target.issuer !== undefined && connection.auth?.issuer !== target.issuer) continue;
      }
      if (connection.subscribed(session.uri)) {
        connection.sendNotification("auth/required", params);
      }
    }
  }

  addPresence(connection: AhpConnection, sessionId: string, chat?: URI): void {
    const key = `${connection.namespace}\u0000${sessionId}`;
    const entries = this.presenceEntries.get(key) ?? new Map<string, AhpPresenceEntry>();
    entries.set(connection.id, {
      principal: connection.principal,
      state: "viewing",
      clientId: connection.clientId ?? connection.id,
      ...(chat !== undefined && { chat }),
    });
    this.presenceEntries.set(key, entries);
    this.emitPresence(connection.namespace, sessionId);
  }

  setTyping(connection: AhpConnection, sessionId: string, chat: URI, typing: boolean): void {
    const key = `${connection.namespace}\u0000${sessionId}`;
    const entries = this.presenceEntries.get(key);
    if (entries === undefined) return;
    const timerKey = `${key}\u0000${connection.id}`;
    const existingTimer = this.typingTimers.get(timerKey);
    if (existingTimer !== undefined) {
      clearTimeout(existingTimer);
      this.typingTimers.delete(timerKey);
    }
    entries.set(connection.id, {
      principal: connection.principal,
      state: typing ? "typing" : "viewing",
      clientId: connection.clientId ?? connection.id,
      chat,
    });
    this.emitPresence(connection.namespace, sessionId);
    if (!typing) return;
    const timer = setTimeout(() => {
      this.typingTimers.delete(timerKey);
      const current = this.presenceEntries.get(key)?.get(connection.id);
      if (current === undefined) return;
      this.presenceEntries.get(key)?.set(connection.id, { ...current, state: "viewing" });
      this.emitPresence(connection.namespace, sessionId);
    }, TYPING_TTL_MS);
    timer.unref?.();
    this.typingTimers.set(timerKey, timer);
  }

  removePresence(connection: AhpConnection, sessionId?: string): void {
    for (const [key, entries] of this.presenceEntries) {
      const [namespace, id] = key.split("\u0000");
      if (namespace !== connection.namespace) continue;
      if (sessionId !== undefined && id !== sessionId) continue;
      if (!entries.delete(connection.id)) continue;
      const timerKey = `${key}\u0000${connection.id}`;
      const timer = this.typingTimers.get(timerKey);
      if (timer !== undefined) {
        clearTimeout(timer);
        this.typingTimers.delete(timerKey);
      }
      if (entries.size === 0) this.presenceEntries.delete(key);
      if (id !== undefined) this.emitPresence(connection.namespace, id);
    }
  }

  presenceOf(namespace: string, sessionId: string): AhpPresenceEntry[] {
    return [...(this.presenceEntries.get(`${namespace}\u0000${sessionId}`)?.values() ?? [])];
  }

  private emitPresence(namespace: string, sessionId: string): void {
    const params = {
      channel: sessionUri(sessionId),
      presence: this.presenceOf(namespace, sessionId),
    };
    for (const connection of this.connections) {
      if (connection.namespace !== namespace) continue;
      if (connection.subscribed(sessionUri(sessionId))) {
        connection.sendNotification("x-session/presenceChanged", params);
      }
    }
  }

  async createSession(
    runtime: AhpRuntime,
    input: {
      readonly id: string;
      readonly namespace: string;
      readonly auth: AuthResult | null;
      readonly provider?: string;
      readonly title?: string;
    },
  ): Promise<AhpSessionRecord> {
    if (input.provider !== undefined && input.provider !== this.provider) {
      throw new AhpRequestError(-32002, "No agent for provider");
    }
    if (this.sessionRecord(input.namespace, input.id) !== undefined) {
      throw new AhpRequestError(-32003, "Session already exists");
    }
    if (this.findChat(input.namespace, chatUri(input.id)) !== undefined) {
      throw new AhpRequestError(-32602, "Chat already exists");
    }
    const id = input.id;
    const title = input.title ?? this.name;
    const createdAt = now();
    const address = channelAddress(input.namespace, id);
    if ((await runtime.resolve(address)) !== undefined) {
      throw new AhpRequestError(-32003, "Session already exists");
    }
    let ops: AhpSessionOps;
    try {
      ops = await runtime.create(
        address,
        { ahpSession: sessionUri(id), ahpChat: chatUri(id), title },
        title,
        input.auth,
      );
    } catch (error) {
      if (error instanceof AhpRequestError && error.code === -32602) {
        throw new AhpRequestError(-32003, "Session already exists");
      }
      throw error;
    }
    return this.addSession(input.namespace, id, title, createdAt, ops, runtime);
  }

  async createChat(
    runtime: AhpRuntime,
    input: {
      readonly session: AhpSessionRecord;
      readonly id: string;
      readonly auth: AuthResult | null;
      readonly title?: string;
      readonly initialText?: string;
      readonly initialPrincipal?: AhpPrincipal;
      readonly parentCallId?: string;
    },
  ): Promise<AhpChatRecord> {
    const namespace = input.session.namespace;
    if (this.findChat(namespace, chatUri(input.id)) !== undefined) {
      throw new AhpRequestError(-32602, "Chat already exists");
    }
    const title = input.title ?? "Chat";
    const address = channelAddress(namespace, input.id);
    if ((await runtime.resolve(address)) !== undefined) {
      throw new AhpRequestError(-32602, "Chat URI already exists");
    }
    const ops = await runtime.create(
      address,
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
    this.chatLocations.set(sessionKey(namespace, chat.uri), {
      sessionId: input.session.id,
      provisional: false,
    });
    this.broadcastAction(namespace, input.session.uri, {
      type: ActionType.SessionChatAdded,
      summary: chat.summary(),
    });
    if (input.initialText !== undefined && input.initialText.length > 0) {
      chat.tracker.setNextAuthor(input.initialPrincipal);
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
      this.runtimes.get(session.namespace) ?? attachRuntime(attach),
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
    this.broadcastAction(session.namespace, session.uri, {
      type: ActionType.SessionChatAdded,
      summary: chat.summary(),
    });
    this.summaryChanged(session);
    return chat;
  }

  ensureSession(
    namespace: string,
    input: { readonly id: string; readonly title?: string },
  ): AhpSessionRecord {
    const existing = this.sessionRecord(namespace, input.id);
    if (existing !== undefined) return existing;
    const createdAt = now();
    const record = new AhpSessionRecord(this, {
      id: input.id,
      namespace,
      title: input.title ?? "Session",
      createdAt,
      defaultChat: chatUri(input.id),
    });
    this.sessions.set(sessionKey(namespace, input.id), record);
    this.broadcastNotification(namespace, "root/sessionAdded", {
      channel: ROOT_URI,
      summary: record.summary(),
    } satisfies SessionAddedParams);
    return record;
  }

  removeSession(record: AhpSessionRecord): void {
    this.sessions.delete(sessionKey(record.namespace, record.id));
    for (const chat of record.chats.values()) {
      chat.stop();
      this.chatLocations.delete(sessionKey(record.namespace, chat.uri));
    }
    this.broadcastNotification(record.namespace, "root/sessionRemoved", {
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
    this.broadcastNotification(record.namespace, "root/sessionSummaryChanged", {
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
    namespace: string,
    id: string,
    title: string,
    createdAt: string,
    ops: AhpSessionOps,
    runtime: AhpRuntime,
  ): AhpSessionRecord {
    const record = new AhpSessionRecord(this, {
      id,
      namespace,
      title,
      createdAt,
      defaultChat: chatUri(id),
    });
    this.sessions.set(sessionKey(namespace, id), record);
    const chat = this.addChat(record, id, title, ops, runtime);
    this.chatLocations.set(sessionKey(namespace, chatUri(id)), {
      sessionId: id,
      provisional: false,
    });
    void chat.start();
    this.broadcastNotification(namespace, "root/sessionAdded", {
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
    namespace: string,
    id: string,
    runtime?: AhpRuntime,
  ): Promise<AhpSessionRecord> {
    const existing = this.sessionRecord(namespace, id);
    if (existing !== undefined) return existing;
    const pending = this.hydration.get(sessionKey(namespace, sessionUri(id)));
    if (pending !== undefined) return (await pending) as AhpSessionRecord;
    const task = (async () => {
      const bound = runtime ?? this.requireRuntime(namespace);
      const ops = await bound.resolve(channelAddress(namespace, id));
      if (ops === undefined) throw new AhpRequestError(-32001, "Session not found");
      const record = new AhpSessionRecord(this, {
        id,
        namespace,
        title: this.name,
        createdAt: now(),
        defaultChat: chatUri(id),
      });
      this.sessions.set(sessionKey(namespace, id), record);
      const chat = this.addChat(record, id, this.name, ops, bound);
      this.chatLocations.set(sessionKey(namespace, chat.uri), {
        sessionId: id,
        provisional: false,
      });
      void chat.start();
      await chat.tracker.ready;
      return record;
    })();
    this.hydration.set(sessionKey(namespace, sessionUri(id)), task);
    try {
      return (await task) as AhpSessionRecord;
    } finally {
      this.hydration.delete(sessionKey(namespace, sessionUri(id)));
    }
  }

  private async hydrateChat(
    namespace: string,
    chatId: string,
    runtime?: AhpRuntime,
  ): Promise<{ session: AhpSessionRecord; chat: AhpChatRecord }> {
    const known = this.chatLocations.get(sessionKey(namespace, chatUri(chatId)));
    const sessionId = known?.sessionId ?? chatId;
    const pending = this.hydration.get(sessionKey(namespace, chatUri(chatId)));
    if (pending !== undefined) {
      return (await pending) as { session: AhpSessionRecord; chat: AhpChatRecord };
    }
    const task = (async () => {
      const bound = runtime ?? this.requireRuntime(namespace);
      const ops = await bound.resolve(channelAddress(namespace, chatId));
      if (ops === undefined) throw new AhpRequestError(-32001, "Chat not found");
      const session =
        this.sessionRecord(namespace, sessionId) ??
        this.ensureSession(namespace, { id: sessionId });
      const chat = this.addChat(session, chatId, "Chat", ops, bound);
      this.chatLocations.set(
        sessionKey(namespace, chat.uri),
        known ?? { sessionId, provisional: true },
      );
      void chat.start();
      await chat.tracker.ready;
      return { session, chat };
    })();
    this.hydration.set(sessionKey(namespace, chatUri(chatId)), task);
    try {
      return (await task) as { session: AhpSessionRecord; chat: AhpChatRecord };
    } finally {
      this.hydration.delete(sessionKey(namespace, chatUri(chatId)));
    }
  }

  private requireRuntime(namespace: string): AhpRuntime {
    const runtime = this.runtimes.get(namespace);
    if (runtime === undefined) {
      throw new AhpRequestError(-32603, "AHP has no session runtime");
    }
    return runtime;
  }
}

export class AhpSessionRecord {
  readonly host: AhpHost;
  readonly id: string;
  readonly namespace: string;
  readonly uri: URI;
  title: string;
  createdAt: string;
  modifiedAt: string;
  defaultChat: URI;
  summaryFingerprint: string | undefined;
  readonly chats = new Map<string, AhpChatRecord>();

  get principalKey(): string {
    return this.namespace;
  }

  constructor(
    host: AhpHost,
    input: {
      readonly id: string;
      readonly namespace: string;
      readonly title: string;
      readonly createdAt: string;
      readonly defaultChat: URI;
    },
  ) {
    this.host = host;
    this.id = input.id;
    this.namespace = input.namespace;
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
  session: AhpSessionRecord;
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
