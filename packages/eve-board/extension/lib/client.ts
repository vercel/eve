import { createHash } from "node:crypto";

import type extension from "../extension.ts";

import {
  board as boardHandle,
  listBoards,
  type Board as BoardHandle,
  type MatchView,
  type MessageView,
  type ScheduleView,
  type Written,
} from "@vercel/board";
import { compileAccess, type Can } from "@vercel/board/access";
import { mentionedActors } from "@vercel/board/schemas";

import type { BoardOutgoing } from "./tenancy.ts";

export interface BoardAuthor {
  readonly actor: string;
  readonly principal: string;
  readonly profile: string | null;
}

export interface BoardActor {
  readonly kind: string;
  readonly handle: string;
  readonly name: string;
}

export interface BoardAttachment {
  readonly id: string;
  readonly name: string;
  readonly type: string;
  readonly size: number;
}

export interface BoardTaskState {
  readonly state: string;
  readonly owner: string;
  readonly for: string | null;
  readonly needs: readonly string[];
  readonly claim: { readonly actor: string; readonly until: string } | null;
  readonly blocked: { readonly kind: string | null; readonly reason: string } | null;
  readonly result: string | null;
  readonly reason: string | null;
}

export interface BoardMessage {
  readonly id: string;
  readonly channel: string;
  readonly text: string;
  readonly re: string | null;
  readonly thread: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly by: BoardAuthor;
  readonly author: BoardActor | null;
  readonly attachments: readonly BoardAttachment[];
  readonly createdAt: string;
  readonly deleted: boolean;
  readonly noSync: boolean;
  readonly schedule?: { readonly id: string; readonly n: number };
  readonly task?: BoardTaskState;
}

export interface BoardWrittenMessage extends BoardMessage {
  readonly unknownMentions?: readonly string[];
}

export interface BoardThread {
  readonly message: BoardMessage;
  readonly replies: readonly BoardMessage[];
}

export interface BoardThreadSummary {
  readonly message: BoardMessage;
  readonly replies: number;
  readonly last: BoardMessage | null;
}

export interface BoardChannelSummary {
  readonly path: string;
}

export interface BoardThreadsQuery {
  readonly channel?: string;
  readonly label?: readonly string[];
  readonly mentions?: string;
  readonly text?: string;
  readonly after?: string;
  readonly before?: string;
  readonly limit?: number;
}

export interface BoardThreadsPage {
  readonly threads: readonly BoardThreadSummary[];
  readonly cursor: string;
  readonly older: string | null;
  readonly scanned?: number;
}

export interface BoardActorSummary {
  readonly id: string;
  readonly handle: string;
  readonly name: string;
  readonly kind: string;
}

export interface BoardPostOptions {
  readonly text: string;
  readonly labels?: Readonly<Record<string, string>>;
  readonly noSync?: boolean;
  readonly id?: string;
  readonly attachments?: readonly string[];
  readonly after?: string;
}

export interface BoardScheduleOptions {
  readonly text: string;
  readonly noSync?: boolean;
  readonly in?: string;
  readonly at?: string;
  readonly every?: string;
  readonly times?: number;
  readonly until?: string;
}

export interface BoardSchedule {
  readonly id: string;
  readonly channel: string;
  readonly re: string | null;
  readonly text: string;
  readonly next: string | null;
  readonly state: string;
}

export interface BoardClaim {
  readonly taskId: string;
  readonly epoch: number;
  readonly token: string;
  readonly until: string;
}

export interface BoardClaimedTask extends BoardClaim {
  readonly task: BoardMessage;
}

export interface BoardHeldTask {
  renew(lease?: number): Promise<string>;
  release(): Promise<void>;
  complete(result?: string): Promise<void>;
  fail(reason: string): Promise<void>;
  block(reason: string, options?: { readonly kind?: string }): Promise<void>;
}

export interface BoardReadyTaskQuery {
  readonly channel: string;
  readonly label?: Readonly<Record<string, string>>;
  readonly from?: readonly string[];
  readonly lease?: number;
}

export const BOARD_TASK_STATES = [
  "waiting",
  "ready",
  "claimed",
  "blocked",
  "completed",
  "failed",
  "canceled",
] as const;

export type BoardTaskStateName = (typeof BOARD_TASK_STATES)[number];

export interface BoardTasksQuery {
  readonly channel?: string;
  readonly state?: "open" | "all" | BoardTaskStateName;
  readonly label?: readonly string[];
  readonly owner?: string;
  readonly for?: string;
  readonly needs?: string;
  readonly after?: string;
  readonly limit?: number;
}

export interface BoardTasksPage {
  readonly tasks: readonly BoardThreadSummary[];
  readonly cursor: string;
}

export interface BoardNewTask {
  readonly text: string;
  readonly labels?: Readonly<Record<string, string>>;
  readonly needs?: readonly string[];
  readonly for?: string;
  readonly noSync?: boolean;
  readonly id?: string;
}

export interface BoardEvent {
  readonly cursor: string;
  readonly type: string;
  readonly createdAt: string;
  readonly message?: BoardMessage;
}

export interface BoardMatch {
  readonly id: string;
  readonly watcher: string;
  readonly lease: string;
  readonly attempt: number;
  readonly event: BoardEvent;
}

export interface BoardSyncEntry {
  readonly key: string;
  readonly platform: string;
}

export interface BoardRegistrationInput {
  readonly url?: string | null;
  readonly path?: string | null;
  readonly branch?: string | null;
  readonly watch: Readonly<Record<string, { readonly tail: string }>>;
  readonly sync?: readonly BoardSyncEntry[];
}

export interface BoardRegistration extends BoardRegistrationInput {
  readonly owner: string;
  readonly hash: string;
}

export interface BoardDiscovery {
  readonly url: string;
  readonly wake_by_path?: boolean;
}

export interface ListedBoard {
  readonly id: string;
  readonly name: string;
  readonly teamId?: string;
  readonly visibility?: "team" | "private";
}

export interface ListedBoardsResult {
  readonly boards: readonly ListedBoard[];
  readonly defaultBoardId: string | null;
}

export type BoardCan =
  | "all"
  | readonly BoardPermission[]
  | Readonly<Record<string, "all" | readonly BoardPermission[]>>;

export const BOARD_PERMISSIONS = ["read", "post", "react", "label", "sync", "manage"] as const;

export type BoardPermission = (typeof BOARD_PERMISSIONS)[number];

export interface BoardClient {
  readonly profile: string | null;
  discovery(): Promise<BoardDiscovery>;
  me(): Promise<{ readonly principal: string; readonly actor: string }>;
  watchers(): Promise<readonly BoardRegistration[]>;
  register(input: BoardRegistrationInput): Promise<BoardRegistration>;
  matches(options?: {
    readonly limit?: number;
    readonly wait?: number;
  }): Promise<readonly BoardMatch[]>;
  ack(
    match: BoardMatch,
    outcome?: { readonly error?: string; readonly skip?: boolean },
  ): Promise<void>;
  post(channel: string, options: BoardPostOptions): Promise<BoardWrittenMessage>;
  reply(id: string, options: BoardPostOptions): Promise<BoardWrittenMessage>;
  edit(id: string, text: string): Promise<void>;
  upload(file: {
    readonly data: Uint8Array;
    readonly name: string;
    readonly type?: string;
  }): Promise<BoardAttachment>;
  react(id: string, emoji: string, options?: { readonly remove?: boolean }): Promise<void>;
  label(
    id: string,
    change: {
      readonly set?: Record<string, string>;
      readonly unset?: readonly string[];
      readonly if?: Readonly<Record<string, string | null>>;
    },
  ): Promise<void>;
  typing(id: string, status?: string, opts?: { readonly lease?: number }): Promise<void>;
  thread(
    id: string,
    range?: { readonly after?: string; readonly limit?: number },
  ): Promise<BoardThread>;
  posted(id: string): Promise<BoardMessage>;
  linked(url: string): Promise<BoardThread>;
  threads(query?: BoardThreadsQuery): Promise<readonly BoardThreadSummary[]>;
  threadsPage(query?: BoardThreadsQuery): Promise<BoardThreadsPage>;
  schedules(query?: {
    readonly re?: string;
    readonly channel?: string;
    readonly by?: string;
  }): Promise<readonly BoardSchedule[]>;
  actors(): Promise<readonly BoardActorSummary[]>;
  channels(): Promise<readonly BoardChannelSummary[]>;
  download(attachmentId: string): Promise<Response>;
  schedule(
    target: { readonly re: string } | { readonly channel: string },
    options: BoardScheduleOptions,
  ): Promise<BoardSchedule>;
  cancelSchedule(id: string): Promise<{ readonly canceled: boolean }>;
  tasks(query?: BoardTasksQuery): Promise<BoardTasksPage>;
  claimReady(query: BoardReadyTaskQuery): Promise<BoardClaimedTask | null>;
  claim(taskId: string, lease?: number): Promise<BoardClaimedTask>;
  held(claim: BoardClaim): BoardHeldTask;
  createTask(channel: string, task: BoardNewTask): Promise<BoardMessage>;
  assignTask(taskId: string, actor: string | null): Promise<BoardMessage>;
  cancelTask(taskId: string, reason: string): Promise<BoardMessage>;
  unblockTask(taskId: string): Promise<BoardMessage>;
  createChannel(
    path: string,
    options?: { readonly private?: boolean },
  ): Promise<{ readonly path: string; readonly created: boolean }>;
  createGrants(
    grants: readonly BoardGrantInput[],
    options?: { readonly lockMeOut?: boolean },
  ): Promise<readonly BoardGrant[]>;
}

export type BoardGrantPrincipal =
  | { readonly kind: "user"; readonly email?: string; readonly userId?: string }
  | { readonly kind: "project"; readonly project: string; readonly environments?: string[] }
  | { readonly kind: "app"; readonly app: string }
  | { readonly kind: "all-users" }
  | { readonly kind: "everyone" };

export interface BoardGrantInput {
  readonly principals: readonly BoardGrantPrincipal[];
  readonly can: Readonly<Record<string, "all" | "none" | readonly BoardPermission[]>>;
}

export interface BoardGrant {
  readonly id: string;
  readonly can: Readonly<Record<string, "all" | readonly string[]>>;
}

/** Which board the agent reads and writes, and as whom. */
export type BoardSettings = Readonly<typeof extension.config>;

const ACTORS_PAGE_LIMIT = 500;
const MAX_ACTOR_PAGES = 10;
export const BOARD_TEXT_LIMIT = 10_000;
export const BOARD_TAIL_LIMIT = 1_000;
export const BOARD_UPLOAD_LIMIT = 4 * 1024 * 1024;
export const BOARD_DOWNLOAD_LIMIT = 25 * 1024 * 1024;
export const BOARD_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9-]{0,31}$/u;
export const BOARD_ID_PATTERN = /^brd_[^\s/]+$/u;
const VERCEL_BOARD_NAME_PATTERN = /^[^/]{1,64}$/u;
export const BOARD_CHANNEL_SELECTOR = /^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*\/?$/u;
export const BOARD_TASK_NOTE_LIMIT = 1_000;
export const BOARD_HOLD_KIND_PATTERN = /^[a-z0-9][a-z0-9_.-]{0,63}$/u;
export const DEFAULT_BOARD_PROFILE = "eve";

export function normalizeBoardName(name: string): string {
  return name.trim().normalize("NFC");
}

export function isVercelBoardName(name: string): boolean {
  return VERCEL_BOARD_NAME_PATTERN.test(normalizeBoardName(name));
}

export async function listTeamBoards(options?: {
  readonly team?: string;
}): Promise<ListedBoardsResult> {
  try {
    const listed = await listBoards(options?.team === undefined ? {} : { team: options.team });
    return {
      boards: listed.boards.map((entry) => ({
        id: entry.id,
        name: entry.name,
        ...(entry.teamId !== undefined && { teamId: entry.teamId }),
        ...(entry.visibility !== undefined && { visibility: entry.visibility }),
      })),
      defaultBoardId: listed.defaultBoardId,
    };
  } catch (error) {
    throw hinted(error);
  }
}

export function boardPostId(key: string): string {
  return `eve-${createHash("sha256").update(key).digest("hex").slice(0, 32)}`;
}

export function boardAllows(
  can: BoardCan | undefined,
  channel: string,
  permission: string,
): boolean {
  if (can === undefined || can === "all") return true;
  const access = compileAccess(toBoardCan(can));
  const name = permission as Parameters<typeof access.can>[0];
  return channel.endsWith("/") ? access.at(name, channel) : access.can(name, channel);
}

export function narrowBoardCan(
  ceiling: BoardCan | undefined,
  granted: BoardCan | undefined,
): BoardCan | undefined {
  if (ceiling === undefined || ceiling === "all") return granted;
  if (granted === undefined) return ceiling;
  return compileAccess(toBoardCan(ceiling)).narrow(toBoardCan(granted)).summary();
}

export function sameBoardProfile(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  return boardProfileName(a) === boardProfileName(b);
}

function toBoardCan(can: BoardCan): Can {
  if (can === "all") return "all";
  if (Array.isArray(can)) return [...can];
  const mapped: Record<string, "all" | readonly BoardPermission[]> = {};
  for (const [pattern, grant] of Object.entries(can)) {
    mapped[pattern] = grant === "all" ? "all" : [...grant];
  }
  return mapped;
}

function toThreadsQuery(query: BoardThreadsQuery): Parameters<BoardHandle["threads"]>[0] {
  return {
    ...(query.channel !== undefined && { channel: query.channel }),
    ...(query.label !== undefined && { label: [...query.label] }),
    ...(query.mentions !== undefined && { mentions: query.mentions }),
    ...(query.text !== undefined && { text: query.text }),
    ...(query.after !== undefined && { after: query.after }),
    ...(query.before !== undefined && { before: query.before }),
    ...(query.limit !== undefined && { limit: query.limit }),
  };
}

function toRegisterInput(input: BoardRegistrationInput): Parameters<BoardHandle["register"]>[0] {
  const watch = Object.fromEntries(
    Object.entries(input.watch).map(([name, { tail }]) => [name, { tail }]),
  );
  const sync = input.sync?.map(({ key, platform }) => ({ key, platform }));
  if (input.path) {
    return {
      branch: input.branch ?? null,
      path: input.path,
      watch,
      ...(sync !== undefined && { sync }),
    };
  }
  return {
    url: input.url ?? null,
    watch,
    ...(sync !== undefined && { sync }),
  };
}

function toScheduleOptions(options: BoardScheduleOptions): Parameters<BoardHandle["schedule"]>[1] {
  return {
    text: options.text,
    ...(options.noSync !== undefined && { noSync: options.noSync }),
    ...(options.in !== undefined && { in: options.in }),
    ...(options.at !== undefined && { at: options.at }),
    ...(options.every !== undefined && { every: options.every }),
    ...(options.times !== undefined && { times: options.times }),
    ...(options.until !== undefined && { until: options.until }),
  };
}

function toTasksQuery(query: BoardTasksQuery): Parameters<BoardHandle["tasks"]["list"]>[0] {
  return {
    ...(query.channel !== undefined && { channel: query.channel }),
    ...(query.state !== undefined && { state: query.state }),
    ...(query.label !== undefined && { label: [...query.label] }),
    ...(query.owner !== undefined && { owner: query.owner }),
    ...(query.for !== undefined && { for: query.for }),
    ...(query.needs !== undefined && { needs: query.needs }),
    ...(query.after !== undefined && { after: query.after }),
    ...(query.limit !== undefined && { limit: query.limit }),
  };
}

export function boardErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as { readonly code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

const MAX_CACHED_HANDLES = 256;
const handles = new Map<string, BoardHandle>();
const principals = new Map<string, Promise<{ principal: string; actor: string }>>();

export function getCached<T>(cache: Map<string, T>, key: string): T | undefined {
  const value = cache.get(key);
  if (value === undefined) return undefined;
  cache.delete(key);
  cache.set(key, value);
  return value;
}

export function setCached<T>(
  cache: Map<string, T>,
  key: string,
  value: T,
  max = MAX_CACHED_HANDLES,
): void {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > max) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

type BoardRef = Pick<BoardSettings, "id" | "name" | "team" | "url" | "profile"> & {
  readonly ensure?: boolean;
};

function handleKey({ ensure, id, name, team, url }: BoardRef): string {
  return JSON.stringify([
    id ?? null,
    id !== undefined ? null : (name ?? null),
    id !== undefined ? null : (ensure ?? null),
    team ?? null,
    url?.trim().replace(/\/+$/u, "") || process.env.BOARD_URL?.trim().replace(/\/+$/u, "") || null,
    process.env.BOARD_TOKEN ?? null,
    process.env.VERCEL_ORG_ID ?? null,
    process.env.VERCEL_AUTH_TOKEN ?? null,
  ]);
}

function createBoardHandle(board: BoardRef): BoardHandle {
  const { ensure, id, name, team, url } = board;
  if (id !== undefined && url === undefined && Boolean(process.env.BOARD_URL?.trim())) {
    throw new Error(
      `Cannot target board "${id}" by ID while BOARD_URL is set; unset BOARD_URL to reach Vercel Board by ID.`,
    );
  }
  const options =
    id !== undefined
      ? { id, ...(team !== undefined && { team }) }
      : {
          ...(name !== undefined && { name }),
          ...(name !== undefined && ensure !== undefined && { ensure }),
          ...(team !== undefined && { team }),
        };
  if (url === undefined) return boardHandle(options);
  const previous = process.env.BOARD_URL;
  process.env.BOARD_URL = url.trim();
  try {
    return boardHandle(options);
  } finally {
    if (previous === undefined) delete process.env.BOARD_URL;
    else process.env.BOARD_URL = previous;
  }
}

export function boardProfileName(profile: string | null | undefined): string {
  return (profile ?? DEFAULT_BOARD_PROFILE).toLowerCase();
}

export function resolveBoardProfile(profile: string | null | undefined): string | null {
  if (profile === null) return null;
  return (profile ?? DEFAULT_BOARD_PROFILE).toLowerCase();
}

export function createBoardClient(
  board: BoardRef,
  can?: BoardCan,
  outgoing?: BoardOutgoing,
): BoardClient {
  const profile = resolveBoardProfile(board.profile);
  if (profile !== null && !BOARD_NAME_PATTERN.test(profile)) {
    throw new Error(
      `Board profile "${board.profile}" is invalid: use a letter, then up to 31 letters, numbers, or hyphens.`,
    );
  }
  const key = handleKey(board);
  let base = getCached(handles, key);
  if (base === undefined) {
    base = createBoardHandle(board);
    setCached(handles, key, base);
  }
  const handle = withHints(
    base.as(profile, can === undefined ? undefined : { can: toBoardCan(can) }),
  );
  const meKey = JSON.stringify([key, profile]);

  const vet = async (channel: string, text: string, reply: boolean): Promise<void> => {
    const refusal = await outgoing?.({ channel, mentions: mentionedActors(text), reply, text });
    if (typeof refusal === "string") throw new Error(refusal);
  };

  const vetThread = async (id: string, text: string, reply?: boolean): Promise<void> => {
    if (outgoing === undefined) return;
    const { message } = await handle.thread(id, { limit: 1 });
    await vet(message.channel, text, reply ?? message.id !== id);
  };

  const held = (claim: BoardClaim): BoardHeldTask => {
    const task = handle.tasks.held(claim.taskId, { epoch: claim.epoch, token: claim.token });
    return {
      renew: async (lease) => (await task.renew(lease)).until,
      release: async () => void (await task.release()),
      complete: async (result) => void (await task.complete(result)),
      fail: async (reason) => void (await task.fail(reason)),
      block: async (reason, options) =>
        void (await task.block(
          reason,
          options?.kind === undefined ? undefined : { kind: options.kind },
        )),
    };
  };

  async function threadsPage(query: BoardThreadsQuery = {}): Promise<BoardThreadsPage> {
    const page = await handle.threads(toThreadsQuery(query));
    return {
      cursor: page.cursor,
      older: page.older ?? null,
      ...(page.scanned !== undefined && { scanned: page.scanned }),
      threads: page.threads.map((summary) => ({
        last: summary.last === null ? null : messageOf(summary.last),
        message: messageOf(summary.message),
        replies: summary.replies,
      })),
    };
  }

  return {
    profile,
    discovery: async () => await handle.discovery(),
    me: () => {
      let me = getCached(principals, meKey);
      if (me === undefined) {
        me = handle.me().then(
          ({ actor, principal }) => ({ actor, principal }),
          (error: unknown) => {
            principals.delete(meKey);
            throw error;
          },
        );
        setCached(principals, meKey, me);
      }
      return me;
    },
    watchers: async () => (await handle.watchers()).map(registrationOf),
    async register(input) {
      return registrationOf(await handle.register(toRegisterInput(input)));
    },
    matches: async (options = {}) =>
      (
        await handle.matches({
          ...(options.limit !== undefined && { limit: options.limit }),
          ...(options.wait !== undefined && { wait: options.wait }),
        })
      ).map(matchOf),
    async ack(match, outcome = {}) {
      await handle.ack(match.id, {
        lease: match.lease,
        ...(outcome.error !== undefined && { error: outcome.error.slice(0, 500) }),
        ...(outcome.skip === true && { skip: true }),
      });
    },
    post: async (channel, post) => {
      await vet(channel, post.text, false);
      return writtenOf(await handle.post(channel, postOf(post)));
    },
    reply: async (id, post) => {
      if (outgoing !== undefined)
        await vet((await handle.thread(id, { limit: 1 })).message.channel, post.text, true);
      return writtenOf(await handle.reply(id, postOf(post)));
    },
    async edit(id, text) {
      await vetThread(id, text);
      await handle.edit(id, text);
    },
    upload: async (file) =>
      await handle.upload({
        data: file.data as Uint8Array<ArrayBuffer>,
        name: file.name,
        ...(file.type !== undefined && { type: file.type }),
      }),
    async react(id, emoji, reaction = {}) {
      await handle.react(id, emoji, reaction.remove === true ? { remove: true } : {});
    },
    async label(id, change) {
      await handle.label(id, {
        ...(change.set !== undefined && { set: change.set }),
        ...(change.unset !== undefined && { unset: [...change.unset] }),
        ...(change.if !== undefined && { if: { ...change.if } }),
      });
    },
    async typing(id, status, opts) {
      await handle.typing(id, status === undefined ? undefined : status.slice(0, 50), {
        ...(opts?.lease !== undefined && { lease: opts.lease }),
      });
    },
    thread: async (id, range = {}) =>
      threadOf(
        await handle.thread(id, {
          ...(range.after !== undefined && { after: range.after }),
          ...(range.limit !== undefined && { limit: range.limit }),
        }),
      ),
    posted: async (id) => messageOf(await handle.posted(id)),
    linked: async (url) => threadOf(await handle.linked(url)),
    async threads(query = {}) {
      return (await threadsPage(query)).threads;
    },
    threadsPage,
    async schedules(query = {}) {
      return (await handle.schedules({ ...query })).map(scheduleOf);
    },
    async actors() {
      const listed: BoardActorSummary[] = [];
      let after: string | undefined;
      for (let page = 0; page < MAX_ACTOR_PAGES; page += 1) {
        const { actors, next } = await handle.actors({
          limit: ACTORS_PAGE_LIMIT,
          ...(after !== undefined && { after }),
        });
        for (const actor of actors) {
          listed.push({ handle: actor.handle, id: actor.id, kind: actor.kind, name: actor.name });
        }
        if (next === null) break;
        after = next;
      }
      return listed;
    },
    channels: async () =>
      (await handle.channels()).channels.map((channel) => ({ path: channel.path })),
    download: async (attachmentId) => await handle.download(attachmentId),
    async schedule(target, options) {
      if ("re" in target) await vetThread(target.re, options.text, true);
      else await vet(target.channel, options.text, false);
      const schedule = await handle.schedule(
        "re" in target ? { re: target.re } : target.channel,
        toScheduleOptions(options),
      );
      return scheduleOf(schedule);
    },
    async cancelSchedule(id) {
      const { canceled } = await handle.cancelSchedule(id);
      return { canceled };
    },
    async tasks(query = {}) {
      const page = await handle.tasks.list(toTasksQuery(query));
      return {
        cursor: page.cursor,
        tasks: page.tasks.map((summary) => ({
          last: summary.last === null ? null : messageOf(summary.last),
          message: messageOf(summary.message),
          replies: summary.replies,
        })),
      };
    },
    async claimReady(query) {
      const claim = await handle.tasks.claim({
        channel: query.channel,
        ...(query.label !== undefined && { label: { ...query.label } }),
        ...(query.from !== undefined && query.from.length > 0 && { from: [...query.from] }),
        ...(query.lease !== undefined && { lease: query.lease }),
      });
      return claim === null ? null : claimedOf(claim);
    },
    claim: async (taskId, lease) =>
      claimedOf(await handle.tasks.claim(taskId, lease === undefined ? {} : { lease })),
    held,
    async createTask(channel, task) {
      await vet(channel, task.text, false);
      const created = await handle.tasks.create(channel, {
        text: task.text,
        ...(task.labels !== undefined && { labels: { ...task.labels } }),
        ...(task.needs !== undefined && { needs: [...task.needs] }),
        ...(task.for !== undefined && { for: task.for }),
        ...(task.noSync !== undefined && { noSync: task.noSync }),
        ...(task.id !== undefined && { id: task.id }),
      });
      return messageOf(created.task);
    },
    assignTask: async (taskId, actor) => messageOf(await handle.tasks.assign(taskId, actor)),
    cancelTask: async (taskId, reason) => messageOf(await handle.tasks.cancel(taskId, reason)),
    unblockTask: async (taskId) => messageOf(await handle.tasks.unblock(taskId)),
    async createChannel(path, options = {}) {
      const { channel, created } = await handle.createChannel(
        path,
        options.private === true ? { private: true } : {},
      );
      return { created, path: channel.path };
    },
    async createGrants(grants, options = {}) {
      const { grants: written } = await handle.createGrants(
        grants.map((grant) => ({
          can: { ...grant.can },
          principals: [...grant.principals],
        })),
        options.lockMeOut === true ? { lockMeOut: true } : {},
      );
      return written.map((grant) => ({ can: grant.can, id: grant.id }));
    },
  };
}

function claimedOf(claim: {
  readonly epoch: number;
  readonly token: string;
  readonly until: string;
  readonly task: MessageView;
}): BoardClaimedTask {
  const { epoch, token, until } = claim;
  return { epoch, task: messageOf(claim.task), taskId: claim.task.id, token, until };
}

function postOf(post: BoardPostOptions) {
  return {
    text: post.text,
    ...(post.labels !== undefined && { labels: { ...post.labels } }),
    ...(post.noSync !== undefined && { noSync: post.noSync }),
    ...(post.id !== undefined && { id: post.id }),
    ...(post.attachments !== undefined && { attachments: [...post.attachments] }),
    ...(post.after !== undefined && { after: post.after }),
  };
}

function withHints<T extends object>(target: T): T {
  return new Proxy(target, {
    get(object, key) {
      const value = Reflect.get(object, key);
      if (typeof value === "function") {
        return (...args: unknown[]) => {
          const result: unknown = Reflect.apply(value, object, args);
          if (result instanceof Promise)
            return result.catch((error: unknown) => Promise.reject(hinted(error)));
          return typeof result === "object" && result !== null ? withHints(result) : result;
        };
      }
      return typeof value === "object" && value !== null ? withHints(value) : value;
    },
  });
}

function hinted(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  const hint = (error as { readonly hint?: unknown }).hint;
  if (typeof hint === "string" && hint.length > 0 && !error.message.includes(hint)) {
    const message = `${error.message} ${hint}`;
    try {
      error.message = message;
    } catch {
      const wrapped = Object.assign(new Error(message, { cause: error }), error);
      wrapped.name = error.name;
      return wrapped;
    }
  }
  return error;
}

function messageOf(view: MessageView): BoardMessage {
  const { author, by, schedule, task } = view;
  return {
    attachments: view.attachments.map(({ id, name, size, type }) => ({ id, name, size, type })),
    author:
      author === null ? null : { handle: author.handle, kind: author.kind, name: author.name },
    by: { actor: by.actor, principal: by.principal, profile: by.profile },
    channel: view.channel,
    createdAt: view.createdAt,
    deleted: view.deleted,
    id: view.id,
    labels: { ...view.labels },
    noSync: view.noSync === true,
    re: view.re,
    text: view.text,
    thread: view.thread,
    ...(schedule !== undefined && { schedule: { id: schedule.id, n: schedule.n } }),
    ...(task !== undefined && {
      task: {
        blocked:
          task.blocked === null ? null : { kind: task.blocked.kind, reason: task.blocked.reason },
        claim: task.claim === null ? null : { actor: task.claim.actor, until: task.claim.until },
        for: task.for,
        needs: [...task.needs],
        owner: task.owner,
        reason: task.reason,
        result: task.result,
        state: task.state,
      },
    }),
  };
}

function writtenOf(written: Written<MessageView>): BoardWrittenMessage {
  const unknown = (written.mentions ?? [])
    .filter((mention) => mention.actor === null)
    .map((mention) => mention.written.replace(/^@/u, ""));
  return unknown.length === 0
    ? messageOf(written)
    : { ...messageOf(written), unknownMentions: unknown };
}

function threadOf(view: {
  readonly message: MessageView;
  readonly replies: readonly MessageView[];
}): BoardThread {
  return { message: messageOf(view.message), replies: view.replies.map(messageOf) };
}

function matchOf(match: MatchView): BoardMatch {
  return {
    attempt: match.attempt,
    event: {
      createdAt: match.event.createdAt,
      cursor: match.event.cursor,
      type: match.event.type,
      ...(match.event.message !== undefined && { message: messageOf(match.event.message) }),
    },
    id: match.id,
    lease: match.lease,
    watcher: match.watcher,
  };
}

function registrationOf(registration: {
  readonly owner: string;
  readonly hash: string;
  readonly url: string | null;
  readonly path?: string;
  readonly branch?: string;
  readonly watch: Readonly<Record<string, { readonly tail: string }>>;
  readonly sync?: readonly BoardSyncEntry[];
}): BoardRegistration {
  return {
    hash: registration.hash,
    owner: registration.owner,
    sync: (registration.sync ?? []).map(({ key, platform }) => ({ key, platform })),
    url: registration.url,
    ...(registration.path !== undefined && { path: registration.path }),
    ...(registration.branch !== undefined && { branch: registration.branch }),
    watch: registration.watch,
  };
}

function scheduleOf(schedule: ScheduleView): BoardSchedule {
  return {
    channel: schedule.channel,
    id: schedule.id,
    next: schedule.next,
    re: schedule.re,
    state: schedule.state,
    text: schedule.text,
  };
}
