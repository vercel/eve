import {
  defineChannel,
  POST,
  SessionStrandedError,
  type Channel,
  type ChannelContinuationOps,
  type ChannelFrom,
  type ChannelSendOptions,
  type ChannelSource,
  type MessageContent,
  type TurnPolicy,
  type UploadPolicyInput,
} from "eve/channels";
import { call as callOf, type Interaction, type SessionView } from "eve/events";
import {
  createLogger,
  postedIn,
  renderTextInteraction,
  surfaceEvents,
  type PromptQueueState,
  type SignInSurface,
} from "eve/internal/channels";

import {
  configuredSyncEntries,
  matchesBoard,
  resolveBoards,
  resolveWakeBoard,
  selectBoardAsync,
  type ResolvedBoardConfig,
} from "./boards.ts";
import {
  BOARD_TEXT_LIMIT,
  boardAllows,
  boardErrorCode,
  boardPostId,
  type BoardCan,
  type BoardClaim,
  type BoardClient,
  type BoardMatch,
  type BoardMessage,
  type BoardPostOptions,
  type BoardSettings,
} from "./client.ts";
import {
  boardMessageContent,
  boardSessionAddress,
  boardThreadId,
  defaultBoardAuth,
  fetchBoardAttachment,
  formatBoardContext,
  formatTaskContext,
  formatTaskFollowUpContext,
  formatWatchContext,
} from "./inbound.ts";
import {
  DEFAULT_BOARD_ROUTE_BASE,
  LEGACY_BOARD_WAKE_ROUTE,
  normalizeBoardRouteBase,
} from "./route.ts";
import {
  CLAIM_LEASE_SECONDS,
  CLAIM_WATCH_LABEL,
  endClaimRenewal,
  keepClaimInSlot,
  renewClaimBeforeTask,
  renewClaimDuringCall,
  settleClaim,
  settlementOf,
  stopClaimRenewal,
  type BoardSettlement,
  type ClaimSlot,
} from "./claims.ts";
import {
  boardClients,
  BoardWatchConfigError,
  checkQueueScope,
  coversChannel,
  findWatchRecord,
  syncBoardRegistration,
  type BoardWatchRecord,
} from "./watches.ts";

export { settleClaim, settlementOf, type BoardSettlement };

const log = createLogger("board.channel");

const MAX_PULLS_PER_WAKE = 20;
const MATCHES_PER_PULL = 10;
const DEFAULT_MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const CLAIM_EVENTS = new Set([
  "task.assigned",
  "task.created",
  "task.expired",
  "task.ready",
  "task.released",
  "task.reopened",
  "task.unblocked",
]);

/** JSON-serializable state for one board thread's session. */
export interface BoardChannelState extends PromptQueueState {
  /** The board key or discovered board ID (`brd_…`) for this session, or omitted on a pinned single-board mount. */
  readonly board?: string | null;
  readonly channel: string | null;
  /** The thread's root message ID, which replies name. */
  readonly threadId: string | null;
  /** The watch whose match started the session. */
  readonly watch?: string | null;
  /** The task this session claimed, renewed while it works; `null` once it's settled or lost. */
  task?: BoardClaim | null;
  /** Whether the current turn answers a board-only message, so its automatic replies stay off synced platforms. */
  noSync?: boolean;
  pendingSignIns?: Record<string, string>;
}

export interface BoardThreadHandle {
  reply(input: string | BoardPostOptions): Promise<BoardMessage>;
  typing(status?: string): Promise<void>;
}

export interface BoardChannelContext {
  readonly board: BoardThreadHandle;
  state: BoardChannelState;
}

export interface BoardEventContext extends BoardChannelContext, ChannelContinuationOps {}

/**
 * Target accepted by `to(board, target)` for proactive sessions: an existing thread by any
 * message ID in it, or a new thread in a channel. Pass `board` by key, name, or ID (`brd_…`) to
 * target a board other than the default.
 */
export type BoardReceiveTarget =
  | { readonly board?: string; readonly thread: string }
  | {
      readonly board?: string;
      readonly channel: string;
      readonly text: string;
      readonly labels?: Readonly<Record<string, string>>;
    };

/** How the board channel runs turns and downloads attachments. Board settings come from the extension's configuration. */
export interface BoardChannelConfig {
  readonly turnPolicy?: TurnPolicy;
  /** Size and media-type limits for attachments eve downloads from the board. */
  readonly uploadPolicy?: UploadPolicyInput;
}

/** What the board channel reports about a session to tools, hooks, and instrumentation. */
export interface BoardChannelMetadata extends Record<string, unknown> {
  /** The board key or discovered board ID (`brd_…`) for this session, or `null` for a pinned single-board mount. */
  readonly board: string | null;
  /** The board channel the session's thread is in. */
  readonly boardChannel: string | null;
  /** The task the session holds, with when its claim ends, or `null`. */
  readonly boardTask: { readonly id: string; readonly until: string } | null;
  /** The root message ID of the session's thread. */
  readonly boardThread: string | null;
  /** The watch whose match started the session. */
  readonly boardWatch: string | null;
}

/** The board channel's type. */
export interface BoardChannel extends Channel<
  BoardChannelState,
  BoardReceiveTarget,
  BoardChannelMetadata
> {}

export function createBoardChannel(
  settings: () => BoardSettings,
  options: BoardChannelConfig = {},
): BoardChannel {
  const deploymentFor = async (state: BoardChannelState) =>
    boardClients(await selectBoardAsync(settings(), undefined, state.board)).deployment;
  const keepClaim = async (state: BoardChannelState) => {
    if (state.task != null) await keepBoardClaim(await deploymentFor(state), state);
  };

  const draining = new Map<string, { again: boolean }>();
  const coalesced = (key: string, drain: () => Promise<number>): Promise<number> | undefined => {
    const existing = draining.get(key);
    if (existing !== undefined) {
      existing.again = true;
      return undefined;
    }
    const current = { again: false };
    draining.set(key, current);
    return (async () => {
      let dispatched = 0;
      try {
        do {
          current.again = false;
          dispatched += await drain();
        } while (current.again);
      } finally {
        if (draining.get(key) === current) draining.delete(key);
      }
      return dispatched;
    })();
  };

  const surface = surfaceEvents<BoardEventContext>({
    post: postChunks,
    restart: "thread",
    requests: { showOne: showPrompt },
    signIns: boardSignIns,
    typing: async (channel) => {
      await bestEffort("typing", () => channel.board.typing());
    },
  });

  const routeBase = normalizeBoardRouteBase(settings().route);
  const wakeTarget = (
    board: ResolvedBoardConfig,
    from: ChannelFrom<BoardChannelState>,
    waitUntil: (promise: Promise<unknown>) => void,
  ) => {
    const wake = coalesced(board.key, () => drainMatches({ board, from }));
    if (wake !== undefined) {
      waitUntil(
        wake.catch((error) => logError("board wake-up failed", error, { board: board.key })),
      );
    }
    return Response.json({ ok: true }, { status: 202 });
  };
  const syncRegistered = new Map<string, Promise<unknown>>();
  const ensureSyncRegistered = (target: ResolvedBoardConfig, deployment: BoardClient) => {
    const entries = configuredSyncEntries(target.sync);
    if (entries === undefined) return Promise.resolve();
    const cacheKey = `${target.key}\n${target.registrationRouteBase}\n${JSON.stringify(entries)}`;
    let pending = syncRegistered.get(cacheKey);
    if (pending === undefined) {
      pending = syncBoardRegistration({
        boardKey: target.key,
        client: deployment,
        routeBase: target.registrationRouteBase,
        sync: entries,
        watchChannel: target.watchChannel,
      }).catch((error: unknown) => {
        syncRegistered.delete(cacheKey);
        throw error;
      });
      syncRegistered.set(cacheKey, pending);
    }
    return pending;
  };

  const resolveRouteTarget = async (
    named: boolean,
    boardKey: string | undefined,
  ): Promise<{ readonly target: ResolvedBoardConfig } | { readonly error: Response }> => {
    if (named && boardKey === undefined) {
      return {
        error: Response.json({ error: "Unknown board.", ok: false }, { status: 404 }),
      } as const;
    }
    const target = await resolveWakeBoard(settings(), boardKey).catch((error: unknown) => {
      logError("board wake-up failed", error, { board: boardKey ?? null });
      return undefined;
    });
    if (target === undefined) {
      const error =
        !named && resolveBoards(settings()).fallback === undefined
          ? "Board key is required."
          : "Unknown board.";
      return {
        error: Response.json({ error, ok: false }, { status: 404 }),
      } as const;
    }
    return { target } as const;
  };

  const wakeHandler =
    (named: boolean) =>
    async (
      _request: Request,
      {
        from,
        params,
        waitUntil,
      }: {
        readonly from: ChannelFrom<BoardChannelState>;
        readonly params?: Readonly<Record<string, string>>;
        readonly waitUntil: (promise: Promise<unknown>) => void;
      },
    ) => {
      const resolved = await resolveRouteTarget(named, named ? params?.board : undefined);
      if ("error" in resolved) return resolved.error;
      return wakeTarget(resolved.target, from, waitUntil);
    };

  const webhookHandler =
    (named: boolean) =>
    async (
      request: Request,
      {
        params,
      }: {
        readonly params?: Readonly<Record<string, string>>;
      },
    ) => {
      const syncKey = params?.key;
      if (syncKey === undefined) {
        return Response.json({ error: "Unknown sync entry.", ok: false }, { status: 404 });
      }
      const resolved = await resolveRouteTarget(named, named ? params?.board : undefined);
      if ("error" in resolved) return resolved.error;
      const { target } = resolved;
      if (target.sync === undefined || !Object.hasOwn(target.sync, syncKey)) {
        return Response.json({ error: "Unknown sync entry.", ok: false }, { status: 404 });
      }
      const { deployment } = boardClients(target);
      await ensureSyncRegistered(target, deployment);
      return await deployment.handleWebhook(request);
    };

  const watchersHandler =
    (named: boolean) =>
    async (
      _request: Request,
      {
        params,
      }: {
        readonly params?: Readonly<Record<string, string>>;
      },
    ) => {
      const resolved = await resolveRouteTarget(named, named ? params?.board : undefined);
      if ("error" in resolved) return resolved.error;
      const { target } = resolved;
      const { deployment } = boardClients(target);
      const registration = await syncBoardRegistration({
        boardKey: target.key,
        client: deployment,
        routeBase: target.registrationRouteBase,
        sync: configuredSyncEntries(target.sync),
        watchChannel: target.watchChannel,
      });
      return Response.json(registration ?? { ok: true });
    };

  const handleShorthandWake = wakeHandler(false);
  const routes = [
    POST<BoardChannelState>(`${routeBase}/wake`, handleShorthandWake),
    POST<BoardChannelState>(`${routeBase}/:board/wake`, wakeHandler(true)),
    POST<BoardChannelState>(`${routeBase}/webhooks/:key`, webhookHandler(false)),
    POST<BoardChannelState>(`${routeBase}/:board/webhooks/:key`, webhookHandler(true)),
    POST<BoardChannelState>(`${routeBase}/watchers`, watchersHandler(false)),
    POST<BoardChannelState>(`${routeBase}/:board/watchers`, watchersHandler(true)),
    ...(routeBase === DEFAULT_BOARD_ROUTE_BASE
      ? [POST<BoardChannelState>(LEGACY_BOARD_WAKE_ROUTE, handleShorthandWake)]
      : []),
  ];

  const channel = defineChannel<
    BoardChannelState,
    BoardChannelContext,
    BoardReceiveTarget,
    BoardChannelMetadata
  >({
    turnPolicy: options.turnPolicy,
    state: { channel: null, task: null, threadId: null },

    context(state) {
      return {
        board: threadHandle(
          async () =>
            boardClients(await selectBoardAsync(settings(), undefined, state.board)).model,
          state,
        ),
        state,
      };
    },

    metadata(state): BoardChannelMetadata {
      return {
        board: state.board ?? null,
        boardChannel: state.channel,
        boardTask: state.task == null ? null : { id: state.task.taskId, until: state.task.until },
        boardThread: state.threadId,
        boardWatch: state.watch ?? null,
      };
    },

    deliver(payload, ctx) {
      if (payload.state?.task !== undefined) ctx.state.task = payload.state.task;
      if (payload.state?.noSync !== undefined) ctx.state.noSync = payload.state.noSync;
    },

    routes,

    async receive({ message, target, ...send }, { from }) {
      const resolved = await selectBoardAsync(settings(), target.board, undefined);
      const board = boardClients(resolved).model;
      let root: BoardMessage;
      if ("thread" in target) {
        root = (await board.thread(target.thread)).message;
      } else {
        if (target.text.length === 0) {
          throw new Error("boardChannel().receive needs target.text to start a thread.");
        }
        root = await board.post(target.channel, {
          id: send.idempotencyKey === undefined ? undefined : boardPostId(send.idempotencyKey),
          labels: target.labels,
          text: target.text,
        });
      }
      const boardKey = resolved.shorthand ? undefined : resolved.key;
      return await sendRecovering(
        from(boardSessionAddress(board.profile, root, boardKey)),
        message,
        {
          ...send,
          state: {
            ...(boardKey !== undefined && { board: boardKey }),
            channel: root.channel,
            noSync: false,
            threadId: root.id,
          },
        },
      );
    },

    fetchFile(url, context) {
      const policy = options.uploadPolicy;
      if (policy === "disabled") return Promise.resolve(null);
      const sessionBoard =
        typeof context?.state.board === "string" && context.state.board.length > 0
          ? context.state.board
          : undefined;
      return fetchBoardAttachment(
        url,
        async (boardKey) => {
          const current = settings();
          const set = resolveBoards(current);
          if (boardKey !== undefined && set.shorthand) return undefined;
          let target: ResolvedBoardConfig;
          try {
            target = await selectBoardAsync(current, boardKey, sessionBoard, { verify: true });
          } catch {
            return undefined;
          }
          if (context !== undefined) {
            if (sessionBoard !== undefined) {
              if (!matchesBoard(target, sessionBoard)) return undefined;
            } else if (boardKey !== undefined && !target.shorthand) {
              return undefined;
            }
          }
          return boardClients(target).model;
        },
        policy?.maxBytes ?? DEFAULT_MAX_UPLOAD_BYTES,
      );
    },
    uploadPolicy: options.uploadPolicy,

    events: {
      ...surface,
      async "turn.started"(event, ctx) {
        await keepClaim(ctx.channel.state);
        await surface["turn.started"]?.(event, ctx);
      },
      async "call.requested"(event, ctx) {
        await keepClaim(ctx.channel.state);
        const { capability } = event.data;
        const status = capability.hidden === true ? undefined : capability.label;
        await bestEffort("typing", () => ctx.channel.board.typing(status));
      },
      async "call.started"(event, ctx) {
        if (event.data.taskId === undefined) {
          renewDuringCall(
            () => deploymentFor(ctx.channel.state),
            ctx.channel.state,
            event.data.callId,
          );
        } else if (ctx.channel.state.task != null) {
          await renewBeforeTask(await deploymentFor(ctx.channel.state), ctx.channel.state);
        }
      },
      async "call.settled"(event, ctx) {
        endRenewal(ctx.channel.state, event.data.callId);
        if (ctx.channel.state.task == null) return;
        await settleAfterCall(
          await deploymentFor(ctx.channel.state),
          ctx.channel,
          ctx.view,
          event.data,
        );
      },
      async "turn.settled"(event, ctx) {
        endRenewal(ctx.channel.state);
        await surface["turn.settled"](event, ctx);
      },
    },
  });

  return channel;
}

interface Wake {
  readonly boardKey: string | undefined;
  readonly can?: BoardCan;
  readonly deployment: BoardClient;
  readonly key: string;
  readonly model: BoardClient;
  readonly from: ChannelFrom<BoardChannelState>;
  readonly name: string | undefined;
  readonly self: { readonly actor: string };
  readonly shorthand: boolean;
  readonly watchChannel: string;
  recordOf(id: string): Promise<BoardWatchRecord>;
}

export async function drainMatches(
  options:
    | {
        readonly board: ResolvedBoardConfig;
        readonly from: ChannelFrom<BoardChannelState>;
        readonly wait?: number;
      }
    | {
        readonly settings: BoardSettings;
        readonly board?: string;
        readonly from: ChannelFrom<BoardChannelState>;
        readonly wait?: number;
      },
): Promise<number> {
  const target =
    "settings" in options
      ? await selectBoardAsync(options.settings, options.board, undefined)
      : options.board;
  const { deployment, model, watchChannel } = boardClients(target);
  const self = await deployment.me();
  const records = new Map<string, Promise<BoardWatchRecord>>();
  const wake: Wake = {
    boardKey: target.shorthand ? undefined : target.key,
    can: target.can,
    deployment,
    from: options.from,
    key: target.key,
    model,
    name: target.name,
    recordOf(id) {
      let record = records.get(id);
      if (record === undefined) {
        record = findWatchRecord({ client: deployment, id, self, watchChannel });
        records.set(id, record);
      }
      return record;
    },
    self,
    shorthand: target.shorthand,
    watchChannel,
  };
  const wait = options.wait ?? 0;
  const hasSync = configuredSyncEntries(target.sync) !== undefined;
  let dispatched = 0;
  for (let pull = 0; pull < MAX_PULLS_PER_WAKE; pull += 1) {
    const matches = await deployment
      .matches({ limit: MATCHES_PER_PULL, wait })
      .catch((error: unknown) => {
        if (boardErrorCode(error) === "no_registration") return [];
        throw error;
      });
    for (const match of matches) {
      if (match.watcher === "@sync") {
        if (await handleSyncMatch(deployment, match, hasSync)) dispatched += 1;
        continue;
      }
      if (await handleMatch(wake, match)) dispatched += 1;
    }
    if (wait > 0 || matches.length === 0) break;
  }
  if (hasSync) {
    await deployment
      .pullSyncInbox()
      .then((ran) => {
        dispatched += ran;
      })
      .catch((error) => logError("board sync inbox pull failed", error, { board: target.key }));
  }
  return dispatched;
}

async function handleSyncMatch(
  deployment: BoardClient,
  match: BoardMatch,
  hasSync: boolean,
): Promise<boolean> {
  if (!hasSync) {
    await deployment
      .ack(match, { skip: true })
      .catch((ackError) => logError("board ack failed", ackError, { match: match.id }));
    return false;
  }
  try {
    await deployment.deliverSync(match);
    await deployment.ack(match);
    return true;
  } catch (error) {
    const outcome = {
      error: `eve couldn't deliver this sync match (error id ${logError("board sync delivery failed", error, { match: match.id })})`,
    };
    await deployment
      .ack(match, outcome)
      .catch((ackError) => logError("board ack failed", ackError, { match: match.id }));
    return false;
  }
}

async function handleMatch(wake: Wake, match: BoardMatch): Promise<boolean> {
  const { deployment } = wake;
  try {
    const record = await wake.recordOf(match.watcher);
    if (record.retired) {
      await deployment.ack(match, { skip: true });
      return false;
    }
    if (record.action.type === "claim") {
      try {
        checkQueueScope(record.action.queue, wake);
      } catch (error) {
        throw new BoardWatchConfigError(
          `Board watch ${record.id} claims outside this agent's scope: ${(error as Error).message}`,
        );
      }
    }
    const dispatched = await dispatch(wake, match, record);
    await deployment.ack(match);
    return dispatched;
  } catch (error) {
    const misconfigured = error instanceof BoardWatchConfigError;
    if (misconfigured) log.warn(error.message, { match: match.id });
    const outcome = misconfigured
      ? { skip: true }
      : {
          error: `eve couldn't dispatch this match (error id ${logError("board match failed", error, { match: match.id })})`,
        };
    await deployment
      .ack(match, outcome)
      .catch((ackError) => logError("board ack failed", ackError, { match: match.id }));
    return false;
  }
}

async function dispatch(wake: Wake, match: BoardMatch, record: BoardWatchRecord): Promise<boolean> {
  const { boardKey, can, deployment, self } = wake;
  const posted = match.event.message;
  if (posted !== undefined && coversChannel(wake.watchChannel, posted.channel)) return false;
  const idempotencyPrefix = boardKey === undefined ? "board" : `board:${boardKey}`;
  const start = (
    message: BoardMessage,
    context: string,
    idempotencyKey: string,
    options?: { readonly selfSchedule?: boolean; readonly task?: BoardClaim },
  ) =>
    sendRecovering(
      wake.from(boardSessionAddress(record.id, message, boardKey)),
      boardMessageContent(message, boardKey),
      {
        auth: defaultBoardAuth(message, {
          key: wake.key,
          name: wake.name,
          selfSchedule: options?.selfSchedule ?? false,
          shorthand: wake.shorthand,
          watch: record.id,
        }),
        context: [formatWatchContext(record, boardKey), context],
        idempotencyKey,
        state: {
          ...(boardKey !== undefined && { board: boardKey }),
          channel: message.channel,
          noSync: message.noSync,
          threadId: boardThreadId(message),
          watch: record.id,
          ...(options?.task !== undefined && { task: options.task }),
        },
      },
    );

  if (match.event.type === "message.posted") {
    if (posted === undefined || posted.deleted) return false;
    const selfSchedule = posted.by.actor === self.actor && posted.schedule !== undefined;
    if (posted.by.actor === self.actor && !selfSchedule) return false;
    if (!boardAllows(can, posted.channel, "read")) {
      log.warn("board watch matched a channel outside the agent's read scope; skipped it", {
        ...(boardKey !== undefined && { board: boardKey }),
        channel: posted.channel,
        watch: record.id,
      });
      return false;
    }
    if (record.action.type !== "claim") {
      await start(
        posted,
        formatBoardContext(posted, boardKey),
        `${idempotencyPrefix}:${match.id}`,
        {
          selfSchedule,
        },
      );
      return true;
    }
    if (posted.re === null) return false;
    const root = (await deployment.thread(posted.re)).message;
    const held = root.task?.claim;
    if (held?.actor !== self.actor || Date.parse(held.until) <= Date.now()) return false;
    if (root.labels[CLAIM_WATCH_LABEL] !== record.id) return false;
    await start(
      posted,
      formatTaskFollowUpContext(posted, boardKey),
      `${idempotencyPrefix}:${match.id}`,
      { selfSchedule },
    );
    return true;
  }

  if (record.action.type !== "claim" || !CLAIM_EVENTS.has(match.event.type)) return false;
  const claimed = await wake.model.claimReady({
    ...record.action.queue,
    lease: CLAIM_LEASE_SECONDS,
  });
  if (claimed === null) return false;
  const { task, ...claim } = claimed;
  if (!boardAllows(can, task.channel, "read") || !boardAllows(can, task.channel, "label")) {
    await deployment.held(claim).release();
    log.warn("board watch claimed a task outside the agent's read scope; released it", {
      ...(boardKey !== undefined && { board: boardKey }),
      task: task.id,
      watch: record.id,
    });
    return false;
  }
  try {
    await deployment.label(task.id, { set: { [CLAIM_WATCH_LABEL]: record.id } });
    await start(
      task,
      formatTaskContext(claimed, boardKey),
      `${idempotencyPrefix}:task:${task.id}:${claim.epoch}`,
      { selfSchedule: false, task: claim },
    );
  } catch (error) {
    await deployment
      .held(claim)
      .release()
      .catch((releaseError) =>
        logError("board task release failed", releaseError, { task: task.id }),
      );
    throw error;
  }
  return true;
}

async function sendRecovering(
  source: ChannelSource<BoardChannelState>,
  message: MessageContent,
  options: ChannelSendOptions<BoardChannelState>,
) {
  try {
    return await source.send(message, options);
  } catch (error) {
    if (!SessionStrandedError.is(error)) throw error;
    log.warn("board thread's session was stranded by an eve upgrade; starting a new one", {
      error,
    });
    await source.end({ reason: "Stranded by an eve upgrade; the board thread starts over." });
    return await source.send(message, options);
  }
}

function stateSlot(state: BoardChannelState): ClaimSlot {
  return {
    get: () => state.task ?? null,
    set: (claim) => {
      state.task = claim;
    },
  };
}

export function renewDuringCall(
  client: () => BoardClient | Promise<BoardClient>,
  state: BoardChannelState,
  callId: string,
): void {
  renewClaimDuringCall(client, state.task ?? null, callId);
}

export function endRenewal(state: BoardChannelState, callId?: string): void {
  endClaimRenewal(stateSlot(state), callId);
}

export async function keepBoardClaim(client: BoardClient, state: BoardChannelState): Promise<void> {
  await keepClaimInSlot(client, stateSlot(state));
}

export async function renewBeforeTask(
  client: BoardClient,
  state: BoardChannelState,
): Promise<void> {
  await renewClaimBeforeTask(client, stateSlot(state));
}

export async function settleAfterCall(
  client: BoardClient,
  channel: Pick<BoardEventContext, "board" | "state">,
  view: SessionView | undefined,
  call: { readonly callId: string; readonly outcome: string; readonly output?: unknown },
): Promise<void> {
  const { state } = channel;
  const claim = state.task;
  const observed = view === undefined ? undefined : callOf(view, call.callId);
  const settlement =
    claim != null && call.outcome === "completed" && observed !== undefined
      ? settlementOf(call.output, claim.taskId, observed)
      : undefined;
  if (claim == null || settlement === undefined) {
    await keepBoardClaim(client, state);
    return;
  }
  const { problem } = await settleClaim(client, claim, settlement);
  state.task = null;
  stopClaimRenewal(claim.token);
  if (problem !== undefined) {
    await bestEffort(
      "note",
      async () => void (await channel.board.reply({ noSync: true, text: problem })),
    );
  }
}

function threadHandle(
  client: () => Promise<BoardClient>,
  state: Pick<BoardChannelState, "threadId" | "noSync">,
): BoardThreadHandle {
  const threadId = state.threadId ?? "";
  return {
    reply: async (post) =>
      await (
        await client()
      ).reply(
        threadId,
        typeof post === "string" ? { noSync: state.noSync === true, text: post } : post,
      ),
    typing: async (status) => await (await client()).typing(threadId, status),
  };
}

async function showPrompt(channel: BoardEventContext, request: Interaction): Promise<void> {
  const body = renderTextInteraction(request.request);
  const freeform =
    request.request.allowFreeform === true ? "\n\nYou can also reply with a custom answer." : "";
  await postChunks(channel, `${body}${freeform}\n\nReply in this thread to answer.`);
}

function boardSignIns(channel: BoardEventContext): SignInSurface {
  const post = async (text: string) => (await channel.board.reply(text)).id;
  return {
    post,
    postChallenge: async () => undefined,
    postStatus: (signIn) =>
      post(
        `Authorization required for ${signIn.displayName}. Board threads are shared, so connect it through a private channel with this agent, then reply here.`,
      ),
    posted: postedIn(channel.state, "pendingSignIns"),
    private: false,
  };
}

async function postChunks(channel: BoardEventContext, text: string): Promise<void> {
  for (const chunk of splitBoardText(text)) await channel.board.reply(chunk);
}

export function splitBoardText(text: string, limit = BOARD_TEXT_LIMIT): string[] {
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    const cut = rest.lastIndexOf("\n", limit);
    let end = cut > limit / 2 ? cut : limit;
    const last = rest.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end -= 1;
    chunks.push(rest.slice(0, end));
    rest = rest.slice(end).replace(/^\n/u, "");
  }
  if (rest.length > 0) chunks.push(rest);
  return chunks;
}

async function bestEffort(what: string, act: () => Promise<void>): Promise<void> {
  try {
    await act();
  } catch (error) {
    logError(`board ${what} failed — swallowed`, error);
  }
}

function logError(message: string, error: unknown, fields: Record<string, unknown> = {}): string {
  const errorId = crypto.randomUUID();
  log.error(message, { ...fields, error, errorId });
  return errorId;
}
