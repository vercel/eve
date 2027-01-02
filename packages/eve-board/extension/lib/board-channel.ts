import {
  defineChannel,
  POST,
  SessionStrandedError,
  type Channel,
  type ChannelContinuationOps,
  type ChannelFrom,
  type ChannelRespondOptions,
  type ChannelSendOptions,
  type ChannelSource,
  type MessageContent,
  type TurnPolicy,
  type UploadPolicyInput,
} from "eve/channels";
import { none, routeAuth, type AuthFn } from "eve/channels/auth";
import { mentionedActors } from "@vercel/board/schemas";
import type { SessionAuthContext } from "eve/context";
import { SessionNotActiveError } from "eve/sessions";
import { call as callOf, nextPrompt, type Interaction, type SessionView } from "eve/events";
import * as eveInternalChannels from "eve/internal/channels";
import type { ChannelSpanAttributes, SignIn, SignInSurface } from "eve/internal/channels";

const {
  createLogger,
  heldWithin,
  LiveTurnStatus,
  postedIn,
  startsReplyTurn,
  surfaceEvents,
  THINKING_STATUS,
} = eveInternalChannels;

type TraceChannelSpan = <T>(
  name: string,
  attributes: ChannelSpanAttributes,
  run: () => Promise<T>,
) => Promise<T>;

const traceBoardSpan: TraceChannelSpan =
  "traceChannelSpan" in eveInternalChannels &&
  typeof eveInternalChannels.traceChannelSpan === "function"
    ? eveInternalChannels.traceChannelSpan
    : async (_name, _attributes, run) => await run();

import {
  matchesBoard,
  resolveBoards,
  boardTenant,
  isPinnedToBoardUrl,
  isTenantSession,
  resolveWakeBoard,
  parseTenant,
  selectBoardAsync,
  selectSessionBoard,
  tenantBoardConfig,
  type ResolvedBoardConfig,
} from "./boards.ts";
import {
  BOARD_TEXT_LIMIT,
  boardAllows,
  boardErrorCode,
  DEFAULT_BOARD_PROFILE,
  boardPostId,
  boardProfileName,
  narrowBoardCan,
  sameBoardProfile,
  type BoardCan,
  type BoardClaim,
  type BoardClaimedTask,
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
  withoutChannelAttributes,
} from "./inbound.ts";
import type {
  BoardSessionResolver,
  BoardTarget,
  BoardTargetResolver,
  BoardTenant,
} from "./tenancy.ts";
import {
  fitsCard,
  parseInteractionAnswer,
  parseInteractionCard,
  renderInteractionFallback,
  renderInteractionMessage,
  settleInteractionCard,
  type InteractionAnswer,
  type InteractionCard,
  type InteractionCardOutcome,
  type InteractionCardSettlement,
} from "./hitl.ts";
import {
  DEFAULT_BOARD_ROUTE_BASE,
  LEGACY_BOARD_WAKE_ROUTE,
  normalizeBoardRouteBase,
} from "./route.ts";
import {
  CLAIM_LEASE_SECONDS,
  CLAIM_WATCH_LABEL,
  consumeVerifiedTaskCancel,
  releasedByLabel,
  endClaimRenewal,
  isTerminalTaskState,
  keepClaimInSlot,
  looksLikeCancelResultFor,
  renewClaimInSlot,
  heldTaskClient,
  keepsClaim,
  renewClaimDuringCall,
  settleClaim,
  settlementOf,
  stopClaimRenewal,
  type BoardSettlement,
  type ClaimSlot,
} from "./claims.ts";
import {
  laterMessageId,
  threadContext,
  threadContextLimits,
  type ThreadContextOption,
} from "./thread-context.ts";
import {
  boardClients,
  BoardWatchConfigError,
  checkQueueScope,
  coversChannel,
  findWatchRecord,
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

/** The messages one prompt went out as, and whether the first holds a typed card that edits can settle. */
export interface BoardPostedCard {
  readonly ids: readonly string[];
  readonly typed: boolean;
}

/** JSON-serializable state for one board thread's session. */
export interface BoardChannelState {
  /** The board key or discovered board ID (`brd_…`) for this session, or omitted on a pinned single-board mount. */
  readonly board?: string | null;
  readonly channel: string | null;
  /** The root message ID of the thread the latest wake came from, which replies name. */
  threadId: string | null;
  /** The watch whose match started the session. */
  readonly watch?: string | null;
  /** The team a tenant session belongs to, from the tenant wake route. Every outbound call of the session acts in it. */
  readonly team?: string | null;
  /** The profile a `multiTenant.resolve` session acts as. `multiTenant.session` turns it back into grants. */
  readonly profile?: string | null;
  /** The task this session claimed, renewed while it works; `null` once it's settled or lost. */
  task?: BoardClaim | null;
  /** Whether the claim goes back to the queue when a turn ends with the task still held. Set on tasks a `multiTenant.resolve` wake claimed. */
  releaseOnIdle?: boolean;
  /** The newest message of the thread this session has been shown, as the turn's message or as catch-up context. It only moves forward. */
  lastDeliveredMessageId?: string | null;
  /** The thread `lastDeliveredMessageId` belongs to. A session keeps one cursor, for the thread it was last woken in: a session a resolver reuses for another thread starts that thread's catch-up from nothing, and so does a return to the earlier thread. */
  lastDeliveredThreadId?: string | null;
  /** The message the delivery being admitted carries; `deliver` turns it into `lastDeliveredMessageId` and clears it. */
  incomingMessageId?: string;
  /** The channel of the task the session claimed. A later message can move `channel` while the claim stays held, so grants are checked here. */
  taskChannel?: string | null;
  /** Whether the current turn answers a board-only message, so its automatic replies stay off synced platforms. */
  noSync?: boolean;
  /** Whether each answered interaction's answer was a board-only message, by interaction ID, until its card settles. */
  answeredNoSync?: Record<string, boolean>;
  /** The request a typed reply answers: the one prompt shown now, while the others wait. */
  shownPromptId?: string;
  pendingSignIns?: Record<string, string>;
  /** The open approval, question, and budget cards in this thread, by interaction ID, for the edit when they settle. */
  cards?: Record<string, string>;
  /** The sign-in cards posted to a private channel, by interaction ID, for the edit when they end. */
  privateCards?: Record<string, BoardPostedCard>;
}

export interface BoardThreadHandle {
  reply(input: string | BoardPostOptions): Promise<BoardMessage>;
  post(channel: string, input: BoardPostOptions): Promise<BoardMessage>;
  edit(messageId: string, text: string): Promise<void>;
  read(messageId: string): Promise<BoardMessage>;
  handleOf(actor: string): Promise<string | undefined>;
  typing(status?: string, opts?: { readonly lease?: number }): Promise<void>;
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
  /** Authentication policy for the board wake routes. Defaults to `none()` so Vercel Board can deliver wakes without credentials. */
  readonly wakeAuth?: AuthFn<Request> | readonly AuthFn<Request>[];
  /** Size and media-type limits for attachments eve downloads from the board. */
  readonly uploadPolicy?: UploadPolicyInput;
  /**
   * The private channel where this person (a board actor ID) can be sent a sign-in link, such as their
   * own `<handle>/main`, or `undefined` for none. A link only goes into that channel, never into a
   * shared thread, and is never synced to Slack. Without it, sign-in cards in shared threads carry no link.
   */
  readonly privateChannelFor?: (
    principalId: string,
    state: BoardChannelState,
  ) => Promise<string | undefined> | string | undefined;
  /**
   * How much of its thread a session is shown on each wake: the latest `catchupLimit` messages (20)
   * on its first wake, then only what others posted since, capped at `maxDeltaChars` (32768)
   * characters. `false` sends the triggering message alone.
   */
  readonly threadContext?: ThreadContextOption;
  /** Extra turn context for a wake, such as who the sender is or what the task belongs to. Return nothing to add none. */
  readonly wakeContext?: (input: {
    readonly message: BoardMessage;
    readonly threadId: string;
    readonly state: BoardChannelState;
    readonly kind: "message" | "task";
    readonly profile?: string;
    readonly tenant: BoardTenant;
  }) => Promise<string | undefined> | string | undefined;
}

/** What the board channel reports about a session to tools, hooks, and instrumentation. */
export interface BoardChannelMetadata extends Record<string, unknown> {
  /** The board key or discovered board ID (`brd_…`) for this session, or `null` for a pinned single-board mount. */
  readonly board: string | null;
  /** The board channel the session's thread is in. */
  readonly boardChannel: string | null;
  /** The task the session holds, with when its claim ends, or `null`. */
  readonly boardTask: {
    readonly id: string;
    readonly until: string;
    /** The task's own channel, which the session's grants must still let it label. */
    readonly channel: string | null;
  } | null;
  /** The root message ID of the session's thread. */
  readonly boardThread: string | null;
  /** The watch whose match started the session. */
  readonly boardWatch: string | null;
  /** The team and profile of a `multiTenant` session, for tools to scope themselves. */
  readonly boardTeam?: string | null;
  readonly boardProfile?: string | null;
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
  const limits = threadContextLimits(options.threadContext);
  const omitReply = () => settings().omitReply === true;
  const keepClaim = async (state: BoardChannelState) => {
    const client = state.task == null ? null : await heldBoardClient(settings(), state);
    if (client !== null) await keepBoardClaim(client, state);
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
    requests: { show: showRequest, settle: settleCard },
    signIns: (channel) => boardSignIns(channel, options.privateChannelFor),
    omitReply,
  });

  const routeBase = normalizeBoardRouteBase(settings().route);
  const defaultWakeAuth = none();
  const authenticateWake = (request: Request) =>
    routeAuth(request, options.wakeAuth ?? settings().wakeAuth ?? defaultWakeAuth);
  const wakeTarget = (
    board: ResolvedBoardConfig,
    from: ChannelFrom<BoardChannelState>,
    waitUntil: (promise: Promise<unknown>) => void,
  ) => {
    try {
      boardClients(board);
    } catch (error) {
      logError("board wake-up failed", error, { board: board.key });
      return Response.json({ error: "This board can't be reached.", ok: false }, { status: 502 });
    }
    const wake = coalesced(
      board.tenant === undefined ? board.key : `${board.tenant.team}/${board.key}`,
      () =>
        drainMatches({
          board,
          from,
          omitReply: omitReply(),
          resolve: settings().multiTenant?.resolve,
          session: settings().multiTenant?.session,
          wakeContext: options.wakeContext,
        }),
    );
    if (wake !== undefined) {
      waitUntil(
        wake.catch((error) => logError("board wake-up failed", error, { board: board.key })),
      );
    }
    return Response.json({ ok: true }, { status: 202 });
  };
  const wakeHandler =
    (named: boolean) =>
    async (
      request: Request,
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
      const caller = await authenticateWake(request);
      if (caller instanceof Response) return caller;
      const boardKey = named ? params?.board : undefined;
      if (named && boardKey === undefined) {
        return Response.json({ error: "Unknown board.", ok: false }, { status: 404 });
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
        return Response.json({ error, ok: false }, { status: 404 });
      }
      return wakeTarget(target, from, waitUntil);
    };
  const handleShorthandWake = wakeHandler(false);
  const tenantWakeHandler = async (
    request: Request,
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
    const caller = await authenticateWake(request);
    if (caller instanceof Response) return caller;
    const tenant = parseTenant(params?.team, params?.board);
    const current = settings();
    if (
      tenant === null ||
      isPinnedToBoardUrl(current) ||
      (await current.multiTenant?.accept?.(tenant)) !== true
    ) {
      return Response.json({ error: "Unknown board.", ok: false }, { status: 404 });
    }
    return wakeTarget(tenantBoardConfig(current, tenant), from, waitUntil);
  };
  const routes = [
    POST<BoardChannelState>(`${routeBase}/wake`, handleShorthandWake),
    POST<BoardChannelState>(`${routeBase}/:board/wake`, wakeHandler(true)),
    ...(routeBase === DEFAULT_BOARD_ROUTE_BASE
      ? [POST<BoardChannelState>(LEGACY_BOARD_WAKE_ROUTE, handleShorthandWake)]
      : []),
    ...(settings().multiTenant?.accept === undefined
      ? []
      : [POST<BoardChannelState>(`${routeBase}/:team/:board/wake`, tenantWakeHandler)]),
  ];

  const channel = defineChannel<
    BoardChannelState,
    BoardChannelContext,
    BoardReceiveTarget,
    BoardChannelMetadata
  >({
    turnPolicy: options.turnPolicy,
    state: { channel: null, task: null, threadId: null },

    context(state, channel) {
      return {
        board: threadHandle(
          async () => boardClients(await selectSessionBoard(settings(), undefined, state)).model,
          state,
        ),
        state,
      };
    },

    metadata(state): BoardChannelMetadata {
      return {
        board: state.board ?? null,
        boardChannel: state.channel,
        boardTask:
          state.task == null
            ? null
            : {
                channel: state.taskChannel ?? state.channel,
                id: state.task.taskId,
                until: state.task.until,
              },
        boardThread: state.threadId,
        boardWatch: state.watch ?? null,
        ...(state.team != null && { boardTeam: state.team }),
        ...(state.profile != null && { boardProfile: state.profile }),
      };
    },

    async deliver(payload, ctx) {
      if (payload.state?.task !== undefined) {
        ctx.state.task = payload.state.task;
        ctx.state.taskChannel = payload.state.taskChannel ?? null;
      }
      if (payload.state?.releaseOnIdle !== undefined) {
        ctx.state.releaseOnIdle = payload.state.releaseOnIdle;
      }
      if (payload.state?.noSync !== undefined) ctx.state.noSync = payload.state.noSync;
      if (payload.state?.threadId != null) ctx.state.threadId = payload.state.threadId;
      const answering = ctx.state.shownPromptId;
      const cards = postedIn(ctx.state, "cards");
      const known = (interactionId: string) =>
        interactionId === answering || cards.get(interactionId) !== undefined;
      const answered: Record<string, boolean> = {};
      for (const [interactionId, boardOnly] of Object.entries(ctx.state.answeredNoSync ?? {})) {
        if (known(interactionId)) answered[interactionId] = boardOnly;
      }
      if (payload.answerText !== undefined && answering !== undefined) {
        answered[answering] = answered[answering] === true || ctx.state.noSync === true;
      }
      for (const [interactionId, boardOnly] of Object.entries(
        payload.state?.answeredNoSync ?? {},
      )) {
        if (known(interactionId)) {
          answered[interactionId] = answered[interactionId] === true || boardOnly;
        }
      }
      if (Object.keys(answered).length > 0) ctx.state.answeredNoSync = answered;
      else delete ctx.state.answeredNoSync;

      const incoming = payload.state?.incomingMessageId;
      delete ctx.state.incomingMessageId;
      const { threadId } = ctx.state;
      if (
        incoming === undefined ||
        limits === null ||
        threadId == null ||
        payload.message === undefined
      ) {
        return;
      }
      const cursor =
        ctx.state.lastDeliveredThreadId === threadId ? ctx.state.lastDeliveredMessageId : undefined;
      const { context, lost, seen } = await traceBoardSpan(
        "board.deliver.context",
        {
          "board.resumed": cursor != null,
          "board.thread_id": threadId,
        },
        async () => {
          const client = boardClients(
            await selectSessionBoard(settings(), undefined, ctx.state),
          ).model;
          return await threadContext({
            boardOnly: ctx.state.noSync === true,
            bounded: payload.state?.task === undefined,
            client,
            cursor,
            limits,
            threadId,
            trigger: incoming,
          });
        },
      );
      const latest =
        ctx.state.lastDeliveredThreadId === threadId ? ctx.state.lastDeliveredMessageId : undefined;
      ctx.state.lastDeliveredMessageId =
        lost && latest === cursor ? seen : laterMessageId(latest, seen);
      ctx.state.lastDeliveredThreadId = threadId;
      if (context === undefined) return;
      return {
        ...(payload.answers !== undefined && { answers: payload.answers }),
        context: [...(payload.context ?? []), context],
        message: payload.message,
        ...(payload.outputSchema !== undefined && { outputSchema: payload.outputSchema }),
      };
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
        from(boardSessionAddress(board.profile ?? "default", root, boardKey)),
        message,
        {
          ...send,
          state: {
            ...(boardKey !== undefined && { board: boardKey }),
            channel: root.channel,
            incomingMessageId: root.id,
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
          const state = context?.state ?? { board: sessionBoard };
          if (boardKey !== undefined && set.shorthand && !isTenantSession(state)) return undefined;
          let target: ResolvedBoardConfig;
          try {
            target = await selectSessionBoard(current, boardKey, state, { verify: true });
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
      committed: showNextPrompt,
      async "turn.started"(event, ctx) {
        await keepClaim(ctx.channel.state);
        await liveTyping.turnStarted(ctx, startsReplyTurn(event, ctx.view));
      },
      async "content.delta"(event, ctx) {
        await liveTyping.delta(ctx, event.data, event.scope?.runId);
      },
      async "content.completed"(event, ctx) {
        await liveTyping.completed(ctx, event.data);
        await surface["content.completed"]?.(event, ctx);
      },
      async "call.requested"(event, ctx) {
        await keepClaim(ctx.channel.state);
        const { capability, owner } = event.data;
        if ("callId" in owner) return await liveTyping.refresh(ctx);
        await liveTyping.show(ctx, {
          text: capability.hidden === true ? undefined : capability.label,
        });
      },
      async "call.progress"(event, ctx) {
        await liveTyping.progress(ctx, ctx.view, event.data);
      },
      async "call.started"(event, ctx) {
        await liveTyping.refresh(ctx);
        if (event.data.taskId === undefined) {
          if ((await heldBoardClient(settings(), ctx.channel.state)) === null) return;
          renewDuringCall(
            () => heldTaskClient(settings(), heldTaskRef(ctx.channel.state)),
            ctx.channel.state,
            event.data.callId,
          );
        } else if (ctx.channel.state.task != null) {
          const client = await heldBoardClient(settings(), ctx.channel.state);
          if (client !== null) await renewClaimInSlot(client, stateSlot(ctx.channel.state));
        }
      },
      async "call.settled"(event, ctx) {
        await liveTyping.refresh(ctx);
        endRenewal(ctx.channel.state, event.data.callId);
        if (ctx.channel.state.task == null) return;
        if (clearVerifiedCanceledClaim(ctx.channel.state, event.data)) return;
        const client = await heldBoardClient(settings(), ctx.channel.state);
        if (client !== null) await settleAfterCall(client, ctx.channel, ctx.view, event.data);
      },
      async "turn.settled"(event, ctx) {
        await liveTyping.clear(ctx);
        endRenewal(ctx.channel.state);
        await bestEffort("idle claim release", () =>
          releaseIdleClaim(() => heldBoardClient(settings(), ctx.channel.state), ctx.channel.state),
        );
        await surface["turn.settled"](event, ctx);
      },
    },
  });

  return channel;
}

const TYPING_LEASE_SECONDS = 60;
const TYPING_CLEAR_LEASE_SECONDS = 1;
const TYPING_REFRESH_MS = 30_000;
const WAKE_TYPING_LEASE_SECONDS = 8;
const TYPING_STATUS_MAX_LENGTH = 50;

interface TypingSession {
  readonly live: InstanceType<typeof LiveTurnStatus>;
  text: string | undefined;
  sentAtMs: number | null;
  channel: BoardChannelContext;
  tail: Promise<void>;
}

export interface TypingContext {
  readonly channel: BoardChannelContext;
}

const typingSessions = new WeakMap<BoardChannelState, TypingSession>();

function typingSessionOf({ channel }: TypingContext): TypingSession {
  let typing = typingSessions.get(channel.state);
  if (typing === undefined) {
    typing = {
      channel,
      live: new LiveTurnStatus({ maxLength: TYPING_STATUS_MAX_LENGTH, now: () => Date.now() }),
      sentAtMs: null,
      tail: Promise.resolve(),
      text: undefined,
    };
    typingSessions.set(channel.state, typing);
  }
  typing.channel = channel;
  return typing;
}

function writeTyping(
  typing: TypingSession,
  status: string | undefined,
  lease: number,
): Promise<void> {
  const next = typing.tail.then(async () => {
    const sentAtMs = Date.now();
    const sent = await sendTyping(typing.channel, status, lease);
    typing.sentAtMs = sent ? sentAtMs : null;
  });
  typing.tail = next;
  return next;
}

export const liveTyping = {
  async turnStarted(ctx: TypingContext, replyTurn: boolean): Promise<void> {
    const typing = typingSessionOf(ctx);
    typing.live.reset();
    typing.text = undefined;
    typing.sentAtMs = null;
    if (!replyTurn) await liveTyping.show(ctx, { text: THINKING_STATUS });
  },

  async delta(
    ctx: TypingContext,
    data: { readonly partId: string; readonly kind?: string; readonly delta: string },
    runId: string | undefined,
  ): Promise<void> {
    const typing = typingSessionOf(ctx);
    const live = typing.live.delta(data, runId, { alreadyShown: (piece) => piece === typing.text });
    if (live?.status === undefined) return await liveTyping.refresh(ctx);
    await liveTyping.show(ctx, { text: live.status });
  },

  async completed(
    ctx: TypingContext,
    data: { readonly kind: string; readonly runId?: string; readonly value?: unknown },
  ): Promise<void> {
    const typing = typingSessionOf(ctx);
    const status =
      data.kind === "reasoning"
        ? typing.live.reasoningCompleted(data.runId, data.value, {
            alreadyShown: (piece) => piece === typing.text,
          })
        : undefined;
    if (status === undefined) return await liveTyping.refresh(ctx);
    await liveTyping.show(ctx, { text: status });
  },

  async show(ctx: TypingContext, update: { readonly text: string | undefined }): Promise<void> {
    const typing = typingSessionOf(ctx);
    if (update.text === typing.text && typingFresh(typing, Date.now())) return;
    typing.text = update.text;
    await writeTyping(typing, typing.text, TYPING_LEASE_SECONDS);
  },

  async refresh(ctx: TypingContext): Promise<void> {
    const typing = typingSessions.get(ctx.channel.state);
    if (typing === undefined) return;
    typing.channel = ctx.channel;
    if (typing.text === undefined && typing.sentAtMs === null) return;
    if (typingFresh(typing, Date.now())) return;
    await writeTyping(typing, typing.text, TYPING_LEASE_SECONDS);
  },

  async progress(
    ctx: TypingContext,
    view: SessionView,
    progress: { readonly callId: string; readonly label?: string },
  ): Promise<void> {
    if (callOf(view, progress.callId)?.parentCallId !== undefined) return;
    if (!progress.label) return await liveTyping.refresh(ctx);
    if (heldWithin(typingSessions.get(ctx.channel.state)?.sentAtMs, Date.now())) return;
    await liveTyping.show(ctx, { text: progress.label });
  },

  async clear(ctx: TypingContext): Promise<void> {
    const typing = typingSessions.get(ctx.channel.state);
    if (typing === undefined) {
      await sendTyping(ctx.channel, undefined, TYPING_CLEAR_LEASE_SECONDS);
      return;
    }
    typingSessions.delete(ctx.channel.state);
    typing.channel = ctx.channel;
    await writeTyping(typing, undefined, TYPING_CLEAR_LEASE_SECONDS);
  },
};

function typingFresh(typing: TypingSession, now: number): boolean {
  return typing.sentAtMs !== null && now - typing.sentAtMs < TYPING_REFRESH_MS;
}

async function sendTyping(
  channel: BoardChannelContext,
  status: string | undefined,
  lease: number,
): Promise<boolean> {
  try {
    await channel.board.typing(status, { lease });
    return true;
  } catch (error) {
    logError("board.typing.error", error, { thread: channel.state.threadId });
    return false;
  }
}

interface SessionGrants {
  readonly can: BoardCan | undefined;
  readonly model: BoardClient;
}

interface Wake {
  readonly omitReply: boolean;
  readonly boardKey: string | undefined;
  readonly can?: BoardCan;
  readonly deployment: BoardClient;
  readonly key: string;
  readonly model: BoardClient;
  readonly sessionFor: (target: {
    readonly profile: string;
    readonly can?: BoardCan;
  }) => Promise<SessionGrants | null>;
  readonly revoked: boolean;
  readonly from: ChannelFrom<BoardChannelState>;
  readonly name: string | undefined;
  readonly profile: string;
  readonly resolve: BoardTargetResolver | undefined;
  readonly scoped: boolean;
  readonly team: string | undefined;
  readonly tenant: BoardTenant;
  readonly self: { readonly actor: string };
  readonly shorthand: boolean;
  readonly wakeContext: BoardChannelConfig["wakeContext"];
  readonly watchChannel: string;
  preSendStart: number;
  recordOf(id: string): Promise<BoardWatchRecord>;
}

export async function drainMatches(
  options:
    | {
        readonly omitReply?: boolean;
        readonly board: ResolvedBoardConfig;
        readonly from: ChannelFrom<BoardChannelState>;
        readonly wait?: number;
        readonly resolve?: BoardTargetResolver;
        readonly session?: BoardSessionResolver;
        readonly wakeContext?: BoardChannelConfig["wakeContext"];
      }
    | {
        readonly omitReply?: boolean;
        readonly settings: BoardSettings;
        readonly board?: string;
        readonly from: ChannelFrom<BoardChannelState>;
        readonly wait?: number;
        readonly resolve?: BoardTargetResolver;
        readonly session?: BoardSessionResolver;
        readonly wakeContext?: BoardChannelConfig["wakeContext"];
      },
): Promise<number> {
  const drainStart = performance.now();
  const target =
    "settings" in options
      ? await selectBoardAsync(options.settings, options.board, undefined)
      : options.board;
  const { deployment, model, watchChannel } = boardClients(target);
  const wait = options.wait ?? 0;
  const session =
    options.session ?? ("settings" in options ? options.settings.multiTenant?.session : undefined);
  const resolve =
    options.resolve ?? ("settings" in options ? options.settings.multiTenant?.resolve : undefined);
  const tenant = boardTenant(target);
  const sessionFor = async (resolved: {
    readonly profile: string;
    readonly can?: BoardCan;
  }): Promise<SessionGrants | null> => {
    if (session === undefined) {
      const can = narrowBoardCan(target.can, resolved.can);
      return { can, model: boardClients({ ...target, can, profile: resolved.profile }).model };
    }
    const granted = await session({
      board: tenant.board,
      profile: resolved.profile,
      team: tenant.team,
    });
    if (
      granted == null ||
      !sameBoardProfile(granted.profile, resolved.profile) ||
      (granted.team != null && granted.team !== tenant.team) ||
      (granted.board != null && granted.board !== tenant.board)
    ) {
      return null;
    }
    const can = narrowBoardCan(narrowBoardCan(target.can, resolved.can), granted.can);
    return {
      can,
      model: boardClients({
        ...target,
        can,
        profile: granted.profile,
        ...(granted.outgoing !== undefined && { outgoing: granted.outgoing }),
      }).model,
    };
  };
  const watchProfile = target.profile ?? DEFAULT_BOARD_PROFILE;
  const pullMatches = () =>
    deployment.matches({ limit: MATCHES_PER_PULL, wait }).catch((error: unknown) => {
      if (boardErrorCode(error) === "no_registration") return [];
      throw error;
    });
  const [grantsResult, selfResult] = await Promise.allSettled([
    session !== undefined && resolve === undefined
      ? traceBoardSpan("board.wake.grants", { "board.key": target.key, "board.targets": 1 }, () =>
          sessionFor({ profile: watchProfile, can: target.can }),
        )
      : Promise.resolve(undefined),
    deployment.me(),
  ]);
  if (grantsResult.status === "rejected") throw grantsResult.reason;
  if (selfResult.status === "rejected") throw selfResult.reason;
  const watchGrants = grantsResult.value;
  const self = selfResult.value;
  const firstPull = await traceBoardSpan(
    "board.wake.pull",
    { "board.key": target.key },
    pullMatches,
  );
  const records = new Map<string, Promise<BoardWatchRecord>>();
  const wake: Wake = {
    omitReply: options.omitReply ?? false,
    boardKey: target.shorthand ? undefined : target.key,
    can: watchGrants?.can ?? target.can,
    deployment,
    from: options.from,
    key: target.key,
    model: watchGrants?.model ?? model,
    sessionFor,
    revoked: watchGrants === null,
    name: target.name,
    profile: watchProfile,
    resolve,
    scoped: target.tenant !== undefined || session !== undefined,
    team: target.tenant?.team ?? undefined,
    tenant,
    recordOf(id) {
      let record = records.get(id);
      if (record === undefined) {
        record = findWatchRecord({ client: deployment, id, self, watchChannel });
        records.set(id, record);
      }
      return record;
    },
    preSendStart: drainStart,
    self,
    shorthand: target.shorthand,
    wakeContext: options.wakeContext,
    watchChannel,
  };
  let dispatched = 0;
  let matches = firstPull;
  for (let pull = 0; pull < MAX_PULLS_PER_WAKE; pull += 1) {
    if (pull > 0) {
      wake.preSendStart = performance.now();
      matches = await traceBoardSpan("board.wake.pull", { "board.key": target.key }, pullMatches);
    }
    let isFirstInPull = true;
    for (const match of matches) {
      if (!isFirstInPull) wake.preSendStart = performance.now();
      isFirstInPull = false;
      if (await handleMatch(wake, match)) dispatched += 1;
    }
    if (wait > 0 || matches.length === 0) break;
  }
  return dispatched;
}

const MAX_CONCURRENT_GRANT_CHECKS = 8;

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = Array.from<R>({ length: items.length });
  let next = 0;
  let failed = false;
  let failure: unknown;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (!failed && next < items.length) {
      const index = next;
      next += 1;
      try {
        results[index] = await fn(items[index]!);
      } catch (error) {
        if (!failed) failure = error;
        failed = true;
      }
    }
  });
  await Promise.all(workers);
  if (failed) throw failure;
  return results;
}

async function handleMatch(wake: Wake, match: BoardMatch): Promise<boolean> {
  const { deployment } = wake;
  try {
    const delivered = await deliverMatch(wake, match);
    await deployment.ack(match, delivered ? undefined : { skip: true });
    return delivered;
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

interface Delivery {
  readonly address: string;
  readonly can: BoardCan | undefined;
  readonly context: readonly string[];
  readonly idempotencyKey: string;
  readonly reply: boolean;
  readonly profile?: string;
  readonly watch?: string;
  readonly task?: BoardClaim;
  readonly releaseOnIdle?: boolean;
  readonly attributes?: Readonly<Record<string, string>>;
  readonly text?: string;
  readonly answerText?: string;
  readonly typing?: BoardClient;
}

async function deliverMatch(wake: Wake, match: BoardMatch): Promise<boolean> {
  const { event } = match;
  if (event.message !== undefined && coversChannel(wake.watchChannel, event.message.channel)) {
    return false;
  }
  if (wake.revoked) {
    log.warn("this tenant session may no longer act on this board; skipped the match", {
      profile: wake.profile,
    });
    return false;
  }
  if (event.type !== "message.posted") {
    return wake.resolve === undefined
      ? await claimTask(wake, match)
      : await resolvedTaskDelivery(wake, wake.resolve, match);
  }
  const posted = event.message;
  if (posted === undefined || posted.deleted) return false;
  if (
    wake.resolve === undefined &&
    posted.by.actor === wake.self.actor &&
    posted.schedule === undefined
  ) {
    return false;
  }
  const deliveries =
    wake.resolve === undefined
      ? await watchDeliveries(wake, match, posted)
      : await resolvedDeliveries(wake, wake.resolve, match, posted);
  let delivered = false;
  for (const delivery of deliveries) {
    if (delivered) wake.preSendStart = performance.now();
    if (await deliver(wake, posted, delivery)) delivered = true;
  }
  return delivered;
}

function keyPrefix(wake: Wake): string {
  return wake.boardKey === undefined ? "board" : `board:${wake.boardKey}`;
}

async function watchOf(wake: Wake, match: BoardMatch): Promise<BoardWatchRecord | undefined> {
  const record = await wake.recordOf(match.watcher);
  if (record.retired) return undefined;
  if (record.action.type === "claim") {
    try {
      checkQueueScope(record.action.queue, wake);
    } catch (error) {
      throw new BoardWatchConfigError(
        `Board watch ${record.id} claims outside this agent's scope: ${(error as Error).message}`,
      );
    }
  }
  return record;
}

function watchDelivery(
  wake: Wake,
  record: BoardWatchRecord,
  message: BoardMessage,
  context: string,
  idempotencyKey: string,
  extra: { readonly reply: boolean; readonly task?: BoardClaim },
): Delivery {
  return {
    address: boardSessionAddress(record.id, message, wake.boardKey),
    can: wake.can,
    context: [formatWatchContext(record, wake.boardKey), context],
    idempotencyKey,
    ...(wake.scoped && { profile: wake.profile }),
    watch: record.id,
    typing: wake.model,
    ...extra,
  };
}

async function watchDeliveries(
  wake: Wake,
  match: BoardMatch,
  posted: BoardMessage,
): Promise<readonly Delivery[]> {
  const { boardKey } = wake;
  const record = await watchOf(wake, match);
  if (record === undefined) return [];
  const key = `${keyPrefix(wake)}:${match.id}`;
  if (record.action.type !== "claim") {
    return [
      watchDelivery(
        wake,
        record,
        posted,
        formatBoardContext(posted, boardKey, { omitReply: wake.omitReply }),
        key,
        {
          reply: true,
        },
      ),
    ];
  }
  if (posted.re === null) return [];
  const root = (await wake.deployment.thread(posted.re)).message;
  const held = root.task?.claim;
  if (held?.actor !== wake.self.actor || Date.parse(held.until) <= Date.now()) return [];
  if (root.labels[CLAIM_WATCH_LABEL] !== record.id) return [];
  return [
    watchDelivery(wake, record, posted, formatTaskFollowUpContext(posted, boardKey), key, {
      reply: true,
    }),
  ];
}

function profileActor(self: { readonly actor: string }, profile: string): string {
  const base = self.actor.includes("+")
    ? self.actor.slice(0, self.actor.lastIndexOf("+"))
    : self.actor;
  return `${base}+${boardProfileName(profile)}`;
}

async function resolvedDeliveries(
  wake: Wake,
  resolve: BoardTargetResolver,
  match: BoardMatch,
  posted: BoardMessage,
): Promise<readonly Delivery[]> {
  let root: Promise<BoardMessage> | undefined;
  const targets = await resolve({
    kind: "message",
    matchId: match.id,
    mentions: mentionedActors(posted.text),
    message: posted,
    self: wake.self,
    tenant: wake.tenant,
    thread: () =>
      (root ??= wake.deployment
        .thread(posted.re ?? posted.id, { limit: 1 })
        .then((thread) => thread.message)),
    watcher: match.watcher,
  });
  const eligible = targets.filter(
    (target) =>
      !(
        posted.schedule === undefined && posted.by.actor === profileActor(wake.self, target.profile)
      ),
  );
  if (eligible.length === 0) return [];
  const resolved = await traceBoardSpan(
    "board.wake.grants",
    {
      "board.key": wake.key,
      "board.message_id": posted.id,
      "board.targets": eligible.length,
    },
    () =>
      mapWithConcurrency(eligible, MAX_CONCURRENT_GRANT_CHECKS, async (target) => ({
        grants: await wake.sessionFor(target),
        target,
      })),
  );
  const deliveries: Delivery[] = [];
  for (const { grants, target } of resolved) {
    if (grants === null) {
      log.warn("a resolved session may no longer act on this board; skipped it", {
        profile: target.profile,
      });
      continue;
    }
    deliveries.push({
      address: sessionAddress(wake, target.sessionAddress),
      can: grants.can,
      context: [formatBoardContext(posted, wake.boardKey, { omitReply: wake.omitReply })],
      idempotencyKey: `${keyPrefix(wake)}:${posted.id}:${target.profile}`,
      profile: target.profile,
      reply: true,
      typing: grants.model,
      ...(target.authAttributes !== undefined && { attributes: target.authAttributes }),
      ...(target.text !== undefined && { text: target.text }),
      ...(target.answerText !== undefined && { answerText: target.answerText }),
    });
  }
  return deliveries;
}

function sessionAddress(wake: Pick<Wake, "tenant">, address: string): string {
  const { board, team } = wake.tenant;
  return team === null ? `/${board}/${address}` : `${team}/${board}/${address}`;
}

const CLAIM_MISSES = new Set([
  "task_assigned",
  "task_blocked",
  "task_claimed",
  "task_finished",
  "task_waiting",
]);

async function resolvedTaskDelivery(
  wake: Wake,
  resolve: BoardTargetResolver,
  match: BoardMatch,
): Promise<boolean> {
  const { event } = match;
  const task = event.message;
  if (!CLAIM_EVENTS.has(event.type) || task === undefined || task.deleted) return false;
  const targets = await resolve({
    eventType: event.type,
    kind: "task",
    matchId: match.id,
    self: wake.self,
    task,
    tenant: wake.tenant,
    watcher: match.watcher,
  });
  const retaking = event.type === "task.released" || event.type === "task.expired";
  for (const target of targets) {
    if (retaking && task.labels[releasedByLabel(target.profile)] !== undefined) {
      log.warn("this profile already handed the task back unfinished; left it for another", {
        profile: target.profile,
        task: task.id,
      });
      continue;
    }
    if (await claimAndDeliver(wake, task, target)) return true;
  }
  return false;
}

async function claimAndDeliver(
  wake: Wake,
  task: BoardMessage,
  target: BoardTarget,
): Promise<boolean> {
  const grants = await traceBoardSpan(
    "board.wake.grants",
    {
      "board.key": wake.key,
      "board.kind": "task",
      "board.message_id": task.id,
      "board.targets": 1,
    },
    () => wake.sessionFor(target),
  );
  if (grants === null) {
    log.warn("a resolved session may no longer act on this board; skipped it", {
      profile: target.profile,
      task: task.id,
    });
    return false;
  }
  if (
    !boardAllows(grants.can, task.channel, "read") ||
    !boardAllows(grants.can, task.channel, "label")
  ) {
    log.warn("board task is outside the resolved session's scope; skipped it", {
      ...(wake.boardKey !== undefined && { board: wake.boardKey }),
      profile: target.profile,
      task: task.id,
    });
    return false;
  }
  const client = grants.model;
  let claimed: BoardClaimedTask;
  try {
    claimed = await client.claim(task.id, CLAIM_LEASE_SECONDS);
  } catch (error) {
    if (CLAIM_MISSES.has(boardErrorCode(error) ?? "")) return false;
    throw error;
  }
  const { task: claimedTask, ...claim } = claimed;
  try {
    return await deliver(wake, claimedTask, {
      address: sessionAddress(wake, target.sessionAddress),
      can: grants.can,
      context: [formatTaskContext(claimed, wake.boardKey, { omitReply: wake.omitReply })],
      idempotencyKey: `${keyPrefix(wake)}:task:${task.id}:${claim.epoch}`,
      profile: target.profile,
      releaseOnIdle: target.releaseOnIdle ?? true,
      reply: false,
      task: claim,
      typing: client,
      ...(target.authAttributes !== undefined && { attributes: target.authAttributes }),
      ...(target.text !== undefined && { text: target.text }),
      ...(target.answerText !== undefined && { answerText: target.answerText }),
    });
  } catch (error) {
    await client
      .held(claim)
      .release()
      .catch((releaseError) =>
        logError("board task release failed", releaseError, { task: task.id }),
      );
    throw error;
  }
}

async function claimTask(wake: Wake, match: BoardMatch): Promise<boolean> {
  const { boardKey, can, deployment } = wake;
  const record = await watchOf(wake, match);
  if (
    record === undefined ||
    record.action.type !== "claim" ||
    !CLAIM_EVENTS.has(match.event.type)
  ) {
    return false;
  }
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
    return await deliver(
      wake,
      task,
      watchDelivery(
        wake,
        record,
        task,
        formatTaskContext(claimed, boardKey, { allowRelease: false, omitReply: wake.omitReply }),
        `${keyPrefix(wake)}:task:${task.id}:${claim.epoch}`,
        { reply: false, task: claim },
      ),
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
}

async function deliver(wake: Wake, message: BoardMessage, delivery: Delivery): Promise<boolean> {
  const { boardKey } = wake;
  if (!boardAllows(delivery.can, message.channel, "read")) {
    log.warn("board match is outside the session's read scope; skipped it", {
      ...(boardKey !== undefined && { board: boardKey }),
      channel: message.channel,
      ...(delivery.watch !== undefined && { watch: delivery.watch }),
      ...(delivery.profile !== undefined && { profile: delivery.profile }),
    });
    return false;
  }
  const recipient =
    delivery.profile === undefined ? wake.self.actor : profileActor(wake.self, delivery.profile);
  const selfSchedule =
    delivery.reply && message.by.actor === recipient && message.schedule !== undefined;
  const defaults = defaultBoardAuth(message, {
    key: wake.key,
    name: wake.name,
    selfSchedule,
    shorthand: wake.shorthand,
    ...(delivery.watch !== undefined && { watch: delivery.watch }),
  });
  const threadId = boardThreadId(message);
  const kind = delivery.task === undefined ? "message" : "task";
  const answer = delivery.reply && !selfSchedule ? parseInteractionAnswer(message.text) : undefined;
  const state: BoardChannelState = {
    ...(boardKey !== undefined && { board: boardKey }),
    channel: message.channel,
    incomingMessageId: message.id,
    noSync: message.noSync === true,
    ...(delivery.profile !== undefined && { profile: delivery.profile }),
    ...(wake.team !== undefined && { team: wake.team }),
    threadId,
    ...(delivery.watch !== undefined && { watch: delivery.watch }),
    ...(delivery.task !== undefined && { task: delivery.task, taskChannel: message.channel }),
    ...(delivery.releaseOnIdle !== undefined && { releaseOnIdle: delivery.releaseOnIdle }),
  };
  let typingMs: number | undefined;
  const typing =
    delivery.typing !== undefined && !selfSchedule && answer === undefined
      ? traceBoardSpan(
          "board.wake.typing",
          {
            "board.key": wake.key,
            "board.message_id": message.id,
            "board.thread_id": threadId,
          },
          async () => {
            const typingStart = performance.now();
            await delivery.typing!.typing(threadId, THINKING_STATUS, {
              lease: WAKE_TYPING_LEASE_SECONDS,
            });
            typingMs = Math.round(performance.now() - typingStart);
          },
        ).catch((error) => {
          logError("board.typing.error", error, { thread: threadId });
        })
      : undefined;
  let contextMs: number | undefined;
  let extra: string | undefined;
  try {
    extra =
      wake.wakeContext === undefined
        ? undefined
        : await traceBoardSpan(
            "board.wake.context",
            {
              "board.key": wake.key,
              "board.kind": kind,
              "board.message_id": message.id,
              "board.thread_id": threadId,
            },
            async () => {
              const contextStart = performance.now();
              const value = await wake.wakeContext!({
                kind,
                message,
                ...(delivery.profile !== undefined && { profile: delivery.profile }),
                state,
                tenant: wake.tenant,
                threadId,
              });
              contextMs = Math.round(performance.now() - contextStart);
              return value;
            },
          );
  } finally {
    await typing;
  }
  const dispatchTiming = await deliverToSession(wake.from(delivery.address), message, {
    answer,
    auth: {
      ...defaults,
      attributes: {
        ...withoutChannelAttributes(delivery.attributes),
        ...defaults.attributes,
      },
    },
    boardKey,
    context: extra === undefined || extra === "" ? delivery.context : [...delivery.context, extra],
    idempotencyKey: delivery.idempotencyKey,
    notice: delivery.typing ?? wake.model,
    preSendStart: wake.preSendStart,
    reply: delivery.reply,
    selfSchedule,
    spanAttributes: {
      "board.key": wake.key,
      "board.kind": kind,
      "board.message_id": message.id,
      "board.thread_id": threadId,
    },
    state,
    ...(delivery.text !== undefined && { text: delivery.text }),
    ...(delivery.answerText !== undefined && { answerText: delivery.answerText }),
  });
  log.debug("board.wake.dispatched", {
    action: dispatchTiming.action,
    board: wake.key,
    ...(contextMs !== undefined && { contextMs }),
    kind,
    messageId: message.id,
    preSendMs: dispatchTiming.preSendMs,
    sendMs: dispatchTiming.sendMs,
    sendStartedAt: dispatchTiming.sendStartedAt,
    threadId,
    ...(typingMs !== undefined && { typingMs }),
  });
  return true;
}

async function deliverToSession(
  source: ChannelSource<BoardChannelState>,
  message: BoardMessage,
  input: {
    readonly answer: InteractionAnswer | undefined;
    readonly auth: SessionAuthContext;
    readonly boardKey: string | undefined;
    readonly context: readonly string[];
    readonly idempotencyKey: string;
    readonly reply: boolean;
    readonly selfSchedule: boolean;
    readonly state: BoardChannelState;
    readonly text?: string;
    readonly answerText?: string;
    readonly notice: BoardClient;
    readonly preSendStart: number;
    readonly spanAttributes: ChannelSpanAttributes;
  },
): Promise<{
  readonly action: "respond" | "send";
  readonly preSendMs: number;
  readonly sendMs: number;
  readonly sendStartedAt: number;
}> {
  const { answer, auth, idempotencyKey, spanAttributes, state } = input;
  if (answer !== undefined) {
    const sendStartedAt = Date.now();
    const sendStart = performance.now();
    const preSendMs = Math.round(sendStart - input.preSendStart);
    const outcome = await traceBoardSpan("board.wake.respond", spanAttributes, () =>
      respondToPrompt(source, answer, {
        auth,
        idempotencyKey,
        state: { ...state, answeredNoSync: { [answer.interactionId]: message.noSync } },
      }),
    );
    const sendMs = Math.round(performance.now() - sendStart);
    if (outcome === "inactive") {
      await traceBoardSpan("board.wake.notice", spanAttributes, () =>
        input.notice.reply(boardThreadId(message), {
          noSync: message.noSync,
          text: STALE_PROMPT_NOTICE,
        }),
      );
    }
    return { action: "respond", preSendMs, sendMs, sendStartedAt };
  }
  const content = boardMessageContent(
    input.text === undefined ? message : { ...message, text: input.text },
    input.boardKey,
  );
  const preSendMs = Math.round(performance.now() - input.preSendStart);
  let sendMs = 0;
  let sendStartedAt = Date.now();
  await sendRecovering(
    source,
    content,
    {
      auth,
      context: [...input.context],
      idempotencyKey,
      state,
      ...(input.reply && { answerText: input.answerText ?? message.text }),
    },
    spanAttributes,
    (timing) => {
      sendMs = timing.sendMs;
      sendStartedAt = timing.sendStartedAt;
    },
  );
  return { action: "send", preSendMs, sendMs, sendStartedAt };
}

async function sendRecovering(
  source: ChannelSource<BoardChannelState>,
  message: MessageContent,
  options: ChannelSendOptions<BoardChannelState>,
  spanAttributes?: ChannelSpanAttributes,
  onSendTiming?: (timing: { readonly sendMs: number; readonly sendStartedAt: number }) => void,
) {
  const timedSend = async () => {
    const sendStartedAt = Date.now();
    const start = performance.now();
    const result =
      spanAttributes === undefined
        ? await source.send(message, options)
        : await traceBoardSpan("board.wake.send", spanAttributes, () =>
            source.send(message, options),
          );
    onSendTiming?.({ sendMs: Math.round(performance.now() - start), sendStartedAt });
    return result;
  };
  try {
    return await timedSend();
  } catch (error) {
    if (!SessionStrandedError.is(error)) throw error;
    log.warn("board thread's session was stranded by an eve upgrade; starting a new one", {
      error,
    });
    if (spanAttributes === undefined) {
      await source.end({ reason: "Stranded by an eve upgrade; the board thread starts over." });
    } else {
      await traceBoardSpan("board.wake.recovery", spanAttributes, () =>
        source.end({ reason: "Stranded by an eve upgrade; the board thread starts over." }),
      );
    }
    return await timedSend();
  }
}

async function respondToPrompt(
  source: ChannelSource<BoardChannelState>,
  answer: InteractionAnswer,
  options: ChannelRespondOptions<BoardChannelState>,
): Promise<"delivered" | "inactive"> {
  const { interactionId, optionId, text } = answer;
  try {
    if (optionId !== undefined && text !== undefined) {
      await source.respond([{ interactionId, optionId, text }], options);
    } else if (optionId !== undefined) {
      await source.respond([{ interactionId, optionId }], options);
    } else {
      await source.respond([{ interactionId, text: text ?? "" }], options);
    }
    return "delivered";
  } catch (error) {
    if (!SessionStrandedError.is(error) && !SessionNotActiveError.is(error)) throw error;
    log.warn("board prompt answered after its session ended", { error });
    return "inactive";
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

function heldTaskRef(state: BoardChannelState) {
  return { ...state, channel: state.taskChannel ?? state.channel };
}

export async function heldBoardClient(
  settings: BoardSettings,
  state: BoardChannelState,
): Promise<BoardClient | null> {
  try {
    return await heldTaskClient(settings, heldTaskRef(state));
  } catch (error) {
    if (keepsClaim(error)) {
      log.warn("couldn't resolve the held task's board; keeping the claim", { error });
      return null;
    }
    log.warn("the session's grants no longer cover its held task; clearing the claim", { error });
    if (state.task != null) stopClaimRenewal(state.task.token);
    state.task = null;
    return null;
  }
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

function clearVerifiedCanceledClaim(
  state: BoardChannelState,
  call: { readonly callId: string; readonly outcome: string },
): boolean {
  const claim = state.task;
  if (claim == null || call.outcome !== "completed") return false;
  if (!consumeVerifiedTaskCancel(call.callId, state.board, claim.taskId)) return false;
  state.task = null;
  stopClaimRenewal(claim.token);
  return true;
}

async function clearCanceledChannelClaim(
  client: BoardClient,
  state: BoardChannelState,
  view: SessionView | undefined,
  call: { readonly callId: string; readonly outcome: string; readonly output?: unknown },
): Promise<boolean> {
  const claim = state.task;
  if (claim == null || call.outcome !== "completed") return false;
  if (clearVerifiedCanceledClaim(state, call)) return true;
  if (view === undefined) return false;
  const observed = callOf(view, call.callId);
  if (observed === undefined || observed.kind !== "tool") return false;
  if (!looksLikeCancelResultFor(call.output, claim.taskId)) return false;
  try {
    const thread = await client.thread(claim.taskId, { limit: 1 });
    if (!isTerminalTaskState(thread.message.task?.state)) return false;
  } catch {
    return false;
  }
  state.task = null;
  stopClaimRenewal(claim.token);
  return true;
}

export async function settleAfterCall(
  client: BoardClient,
  channel: Pick<BoardEventContext, "board" | "state">,
  view: SessionView | undefined,
  call: { readonly callId: string; readonly outcome: string; readonly output?: unknown },
): Promise<void> {
  const { state } = channel;
  if (await clearCanceledChannelClaim(client, state, view, call)) return;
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
  const { problem } = await settleClaim(client, claim, settlement, state.profile);
  state.task = null;
  stopClaimRenewal(claim.token);
  if (problem !== undefined) {
    await bestEffort(
      "note",
      async () => void (await channel.board.reply({ noSync: true, text: problem })),
    );
  }
}

export async function releaseIdleClaim(
  client: () => Promise<BoardClient | null>,
  state: BoardChannelState,
): Promise<void> {
  const claim = state.task;
  if (claim == null || state.releaseOnIdle !== true) return;
  const holder = await client();
  if (holder === null) return;
  stopClaimRenewal(claim.token);
  const { claimLost, problem } = await settleClaim(
    holder,
    claim,
    { settled: "released", task: claim.taskId },
    state.profile,
  );
  if (problem !== undefined) {
    if (claimLost) state.task = null;
    log.warn(problem, { task: claim.taskId });
    return;
  }
  state.task = null;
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
    post: async (channel, post) => await (await client()).post(channel, post),
    edit: async (messageId, text) => await (await client()).edit(messageId, text),
    read: async (messageId) => {
      const { message, replies } = await (await client()).thread(threadId);
      const found = [message, ...replies].find((entry) => entry.id === messageId);
      if (found === undefined) throw new Error(`message ${messageId} is not in thread ${threadId}`);
      return found;
    },
    handleOf: async (actor) =>
      (await (await client()).actors()).find((entry) => entry.id === actor)?.handle,
    typing: async (status, opts) => await (await client()).typing(threadId, status, opts),
  };
}

function cardOf(request: Interaction): InteractionCard {
  const { allowFreeform, options, prompt, title } = request.request;
  const [first = "", ...rest] = prompt.split("\n");
  const heading = title ?? first;
  const description = title === undefined ? rest.join("\n").trim() : prompt;
  return {
    interactionId: request.interactionId,
    kind: request.request.kind,
    status: "open",
    title: heading.length > 0 ? heading : "Input needed",
    ...(description.length > 0 && { description }),
    ...(allowFreeform === true && { allowFreeform }),
    ...(options !== undefined && options.length > 0 && { options }),
  };
}

const SIGN_IN_PRIVATE_NEXT = "I sent you the sign-in link privately.";
const SIGN_IN_UNDELIVERED = "I couldn't send the sign-in link privately.";
const SIGN_IN_DIRECT_MESSAGE = " Continue in a direct message with this agent.";
const SIGN_IN_CONTINUATION_ENDED = "(sign-in link removed)";
const STALE_PROMPT_NOTICE = "That prompt is no longer open. Send a new message to start again.";

function signInCard(
  signIn: SignIn,
  where:
    | { readonly private: true }
    | {
        readonly private: false;
        readonly privateChannel?: string;
        readonly directMessage?: boolean;
      } = {
    private: false,
  },
): InteractionCard {
  const challenge = where.private
    ? {
        ...(signIn.instructions !== undefined && { description: signIn.instructions }),
        signIn: {
          provider: signIn.name,
          ...(signIn.url !== undefined && { url: signIn.url }),
          ...(signIn.userCode !== undefined && { userCode: signIn.userCode }),
        },
      }
    : {
        description:
          where.privateChannel !== undefined
            ? SIGN_IN_PRIVATE_NEXT
            : where.directMessage === false
              ? SIGN_IN_UNDELIVERED
              : `${SIGN_IN_UNDELIVERED}${SIGN_IN_DIRECT_MESSAGE}`,
        signIn: {
          provider: signIn.name,
          ...(where.privateChannel !== undefined && { privateChannel: where.privateChannel }),
        },
      };
  return {
    interactionId: signIn.interactionId,
    kind: "sign-in",
    status: "open",
    title: `Authorization required for ${signIn.displayName}`,
    ...(signIn.principalId !== undefined && { forPrincipal: signIn.principalId }),
    ...challenge,
  };
}

const cardId = (posted: BoardPostedCard) => (posted.typed ? posted.ids[0] : undefined);

async function postCard(
  send: (text: string) => Promise<BoardMessage>,
  card: InteractionCard,
): Promise<BoardPostedCard> {
  const plainText = async () => {
    const ids: string[] = [];
    for (const chunk of splitBoardText(renderInteractionFallback(card))) {
      ids.push((await send(chunk)).id);
    }
    return { ids, typed: false };
  };
  if (!fitsCard(card, BOARD_TEXT_LIMIT)) return await plainText();
  try {
    return { ids: [(await send(renderInteractionMessage(card))).id], typed: true };
  } catch (error) {
    if (boardErrorCode(error) !== "schema_not_found") throw error;
    log.warn("board has no eve-interaction schema; posted the prompt as plain text", {
      interactionId: card.interactionId,
    });
    return await plainText();
  }
}

export async function showCard(channel: BoardEventContext, request: Interaction): Promise<boolean> {
  const cards = postedIn(channel.state, "cards");
  if (cards.get(request.interactionId) !== undefined) return true;
  const noSync = channel.state.noSync === true;
  const id = cardId(
    await postCard((text) => channel.board.reply({ noSync, text }), cardOf(request)),
  );
  if (id !== undefined) cards.set(request.interactionId, id);
  return id !== undefined;
}

export async function showRequest(channel: BoardEventContext, request: Interaction): Promise<void> {
  if (channel.state.shownPromptId !== undefined) return;
  await showCard(channel, request);
  channel.state.shownPromptId = request.interactionId;
}

export async function showNextPrompt(
  _line: unknown,
  { channel, view }: { readonly channel: BoardEventContext; readonly view: SessionView },
): Promise<void> {
  const head = nextPrompt(view);
  if (head === undefined) {
    delete channel.state.shownPromptId;
    return;
  }
  if (head.interactionId === channel.state.shownPromptId) return;
  await showCard(channel, head);
  channel.state.shownPromptId = head.interactionId;
}

function outcomeOf(kind: InteractionCard["kind"], outcome: string): InteractionCardOutcome {
  if (outcome === "expired") return "expired";
  if (outcome === "accepted") {
    return kind === "approval" ? "approved" : kind === "sign-in" ? "completed" : "answered";
  }
  if (outcome === "declined" && kind === "approval") return "denied";
  return "cancelled";
}

export async function settleCard(
  channel: BoardEventContext,
  settlement: {
    readonly interactionId: string;
    readonly outcome: string;
    readonly answer?: { readonly optionId?: string; readonly text?: string };
    readonly responder?: { readonly id: string };
  },
): Promise<void> {
  const answeredNoSync = channel.state.answeredNoSync?.[settlement.interactionId];
  if (channel.state.answeredNoSync !== undefined) {
    delete channel.state.answeredNoSync[settlement.interactionId];
  }
  const cards = postedIn(channel.state, "cards");
  const id = cards.get(settlement.interactionId);
  if (id === undefined) return;
  cards.set(settlement.interactionId, undefined);
  await bestEffort("card edit", async () => {
    const message = await channel.board.read(id);
    const card = parseInteractionCard(message.text);
    if (card === undefined) return;
    const redacted = !message.noSync && answeredNoSync !== false;
    const answer = redacted ? undefined : settlement.answer;
    const label = card.options?.find((option) => option.id === answer?.optionId)?.label;
    const answeredBy =
      redacted || settlement.responder === undefined
        ? undefined
        : ((await channel.board.handleOf(settlement.responder.id).catch(() => undefined)) ??
          settlement.responder.id);
    const settled: InteractionCardSettlement = {
      outcome: outcomeOf(card.kind, settlement.outcome),
      ...(answer?.optionId !== undefined && { optionId: answer.optionId }),
      ...(label !== undefined && { label }),
      ...(answer?.text !== undefined && { text: answer.text }),
      ...(answeredBy !== undefined && { answeredBy }),
      settledAt: new Date().toISOString(),
    };
    const full = renderInteractionMessage(settleInteractionCard(card, settled));
    const { text: _answer, ...compact } = settled;
    await channel.board.edit(
      id,
      full.length <= BOARD_TEXT_LIMIT
        ? full
        : renderInteractionMessage(settleInteractionCard(card, compact)),
    );
  });
}

export function boardSignIns(
  channel: BoardEventContext,
  privateChannelFor: BoardChannelConfig["privateChannelFor"],
): SignInSurface {
  const privateChannelOf = async (signIn: SignIn) =>
    signIn.principalId === undefined
      ? undefined
      : await privateChannelFor?.(signIn.principalId, channel.state);
  const inPrivateChannel = async (signIn: SignIn) => {
    const target = await privateChannelOf(signIn);
    return target !== undefined && target === channel.state.channel;
  };
  const rememberPrivate = (interactionId: string, posted: BoardPostedCard | undefined) => {
    const { [interactionId]: _previous, ...rest } = channel.state.privateCards ?? {};
    channel.state.privateCards = posted === undefined ? rest : { ...rest, [interactionId]: posted };
  };
  const endedCard = (signIn: SignIn, data: { readonly outcome: string }) =>
    renderInteractionMessage(
      settleInteractionCard(signInCard(signIn), {
        outcome: outcomeOf("sign-in", data.outcome),
        settledAt: new Date().toISOString(),
      }),
    );
  return {
    post: async (text) => {
      const card = parseInteractionCard(text);
      return card === undefined
        ? (await channel.board.reply(text)).id
        : cardId(await postCard((rendered) => channel.board.reply(rendered), card));
    },
    postChallenge: async () => undefined,
    async deliverPrivately(signIn) {
      const target = await privateChannelOf(signIn);
      if (target === undefined || (await inPrivateChannel(signIn))) return false;
      try {
        const posted = await postCard(
          (text) => channel.board.post(target, { noSync: true, text }),
          signInCard(signIn, { private: true }),
        );
        rememberPrivate(signIn.interactionId, posted);
        return true;
      } catch (error) {
        logError("board sign-in delivery failed", error, { channel: target });
        return false;
      }
    },
    async postStatus(signIn, delivered, alreadyPosted) {
      if (alreadyPosted === true) return undefined;
      const here = await inPrivateChannel(signIn);
      const directMessage = privateChannelFor !== undefined;
      if (!here && !delivered && !directMessage) {
        log.warn(
          "board sign-in link can't be sent privately: set privateChannelFor on boardChannel to map a person to their private channel",
          { interactionId: signIn.interactionId },
        );
      }
      const card = signInCard(
        signIn,
        here
          ? { private: true }
          : {
              private: false,
              privateChannel: delivered ? await privateChannelOf(signIn) : undefined,
              directMessage,
            },
      );
      return cardId(
        await postCard(
          (text) => channel.board.reply({ noSync: here || channel.state.noSync === true, text }),
          card,
        ),
      );
    },
    async edit(messageId, text) {
      await bestEffort("sign-in edit", () => channel.board.edit(messageId, text));
    },
    formatEnded: endedCard,
    async settlePrivate(signIn, text) {
      const posted = channel.state.privateCards?.[signIn.interactionId];
      if (posted === undefined) return;
      rememberPrivate(signIn.interactionId, undefined);
      const ended = parseInteractionCard(text);
      const first = posted.typed || ended === undefined ? text : renderInteractionFallback(ended);
      for (const [index, id] of posted.ids.entries()) {
        await bestEffort("sign-in edit", () =>
          channel.board.edit(id, index === 0 ? first : SIGN_IN_CONTINUATION_ENDED),
        );
      }
    },
    posted: postedIn(channel.state, "pendingSignIns"),
    includeResponders: true,
    private: false,
  };
}

async function postChunks(channel: BoardEventContext, text: string): Promise<void> {
  for (const chunk of splitBoardText(text)) await channel.board.reply(chunk);
}

function splitBoardText(text: string, limit = BOARD_TEXT_LIMIT): string[] {
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    const newline = rest.lastIndexOf("\n", limit);
    const space = rest.lastIndexOf(" ", limit);
    const cut = newline > limit / 2 ? newline : space;
    let end = cut > limit / 2 ? cut : limit;
    const last = rest.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end -= 1;
    chunks.push(rest.slice(0, end));
    rest = rest.slice(end).replace(/^[\n ]/u, "");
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
