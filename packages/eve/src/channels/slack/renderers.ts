import type { Interaction } from "#channel/interaction-prompts.js";
import type { TaskCard } from "#channel/task-card.js";
import type { SessionView } from "#protocol/session-projection/session-view.js";
import type { ChannelAudience } from "#shared/channel-audience.js";
import { assertKnownEventKey } from "#definitions/authoring/removed-event-keys.js";
import type { ChannelEventContext, ChannelEventOf } from "#definitions/authoring/channel.js";
import type { BlockKitBlock } from "#channels/slack/blocks.js";
import type { SlackHitlRoute } from "#channels/slack/hitl.js";
import type { SlackMessage } from "#channels/slack/inbound.js";
import type { SlackSessionStatus } from "#channels/slack/session-status.js";
import type {
  SlackApprovalChannel,
  SlackAuthorizationEventContext,
  SlackChannelInternalEvents,
  SlackContext,
  SlackEventContext,
} from "#channels/slack/types.js";

/** The session events a Slack renderer can handle, in no particular order. */
const SLACK_RENDERED_EVENTS = [
  "call.input",
  "call.progress",
  "call.requested",
  "call.started",
  "call.settled",
  "content.completed",
  "content.delta",
  "delivery.settled",
  "interaction.opened",
  "interaction.settled",
  "model.settled",
  "model.started",
  "response.admitted",
  "response.settled",
  "session.ended",
  "task.ended",
  "task.started",
  "turn.paused",
  "turn.settled",
  "turn.started",
] as const;

const SLACK_RENDERED_EVENT_KEYS: ReadonlySet<string> = new Set(SLACK_RENDERED_EVENTS);

export type SlackRenderedEvent = (typeof SLACK_RENDERED_EVENTS)[number];
type SlackSessionEvent = Exclude<SlackRenderedEvent, "interaction.opened">;

/**
 * Runs the rest of the chain, ending with eve's default. Pass a changed event to
 * hand it on instead of this one; the rest of the chain runs at most once.
 * Await it, so the rest of the chain finishes before the event does.
 */
export type SlackRenderNext<T extends SlackRenderedEvent> = (
  event?: ChannelEventOf<T>,
) => Promise<void>;

/** Renders one session event, before, after, around, or instead of the rest of the chain. */
export type SlackRenderHandler<T extends SlackSessionEvent> = (
  event: ChannelEventOf<T>,
  ctx: ChannelEventContext<SlackEventContext>,
  next: SlackRenderNext<T>,
) => void | Promise<void>;

/**
 * Session event handlers of one {@link SlackRenderer}. For a sign-in, `interaction.opened`
 * receives only the private delivery surface as `ctx.channel`, because the challenge is a
 * credential; its `next` reaches eve's default, which posts the public, link-free status. Any
 * other `interaction.opened` receives the full channel context.
 */
export type SlackRendererEvents = {
  readonly [T in SlackSessionEvent]?: SlackRenderHandler<T>;
} & {
  readonly "interaction.opened"?: (
    event: ChannelEventOf<"interaction.opened">,
    ctx: ChannelEventContext<SlackEventContext | SlackAuthorizationEventContext>,
    next: SlackRenderNext<"interaction.opened">,
  ) => void | Promise<void>;
};

/**
 * One Slack message a renderer hook returns, such as a task card or an input request's controls:
 * Block Kit blocks and notification text.
 */
export interface SlackCardMessage {
  readonly blocks: readonly BlockKitBlock[];
  readonly text: string;
}

/** One input request as eve is about to post or update it. */
export interface SlackInteractionCard {
  /**
   * The request, read from the session: `status`, `outcome`, `call` (with `input`), and `answer`.
   * Once settled, `answer` is the answer that decided it. While open, it is the latest admitted
   * answer, if any; an answer still being checked, or one that was refused, doesn't count.
   */
  readonly interaction: Interaction;
  /**
   * Where eve posts it, as `approvalChannel` decided. In a code channel, `"thread"` means the code
   * channel itself.
   */
  readonly destination: SlackApprovalChannel;
  /**
   * Who reads the message. A direct-message or ephemeral request is always `private`; a thread
   * request has the thread's audience. Same meaning as `TaskCard.audience`.
   */
  readonly audience: ChannelAudience;
  /** The Slack user whose answer stands or decided the request, when known. */
  readonly answeredBy?: string;
  /** Session snapshot, for the `eve/events` selectors. */
  readonly view: SessionView;
  /**
   * Slack return route encoded into eve's control action IDs for direct-message,
   * ephemeral, code-channel, or custom-keyed sessions.
   */
  readonly route?: SlackHitlRoute;
}

/** The messages of one input request. */
export interface SlackInteractionCardParts {
  /** The message holding eve's controls. Slack echoes it back on every click, so keep it small. */
  readonly controls: SlackCardMessage;
  /**
   * Posted as a separate message before the controls, for any kind of request. Requests asked
   * together share one details message, which eve deletes once its last open request settles.
   */
  readonly details?: SlackCardMessage;
}

/** Lifecycle phase of a turn when eve resolves its Slack status. */
export type SlackStatusPhase = "working" | "paused" | "settled";

/** Turn snapshot handed to a renderer's `status` hook when eve resolves Slack status. */
export interface SlackStatusContext {
  /** Turn being rendered. */
  readonly turnId: string;
  /**
   * Lifecycle phase of the turn: `"working"` while active, `"paused"` while waiting on input,
   * and `"settled"` once finished.
   */
  readonly phase: SlackStatusPhase;
  /** Session snapshot, for the `eve/events` selectors (`calls`, `tasks`, `deliveries`, etc.). */
  readonly view: SessionView;
  /** Whether this session serves a Slack code channel. */
  readonly codeChannel: boolean;
  /**
   * Whether the turn is currently quiet, such as a deferred delivery or message edit before its
   * first visible tool call settles.
   */
  readonly quiet: boolean;
  /** Who reads the conversation, matching `TaskCard.audience`. */
  readonly audience: ChannelAudience;
}

/**
 * Slack status produced by a renderer's `status` hook, separating the thread typing indicator
 * (`assistant.threads.setStatus`) from the Agent Session lifecycle status
 * (`agents.sessions.setStatus`).
 */
export interface SlackStatus {
  /**
   * Thread typing text written via `assistant.threads.setStatus`, or `null` to show no typing
   * text (clearing any typing text previously shown in this turn). Ignored in code channels,
   * which have no thread typing surface.
   */
  readonly text: string | null;
  /**
   * Agent Session lifecycle status written via `agents.sessions.setStatus`, or `null` to leave
   * Agent Session status unset. eve never sends `"suspended"` or `"active"` when `"processing"`
   * was never sent in this turn, and always clears an opened session to `"active"` when the turn
   * settles.
   */
  readonly session: SlackSessionStatus | null;
}

/**
 * One link in a Slack channel's rendering chain. Every part is optional and
 * wraps the renderers after it, ending with eve's default renderer.
 */
export interface SlackRenderer {
  /**
   * Acknowledges a mention or DM as soon as it arrives, while the message hook
   * is still deciding, and another channel message once `onMessage`
   * dispatches it. A mention or DM's session starts without waiting for it, so
   * it has no ordering guarantee relative to the turn's output. eve's default
   * sets the `Thinking...` status. If the hook drops the message, or the
   * session ignores it while idle, eve clears the thread status.
   */
  readonly received?: (
    message: SlackMessage,
    channel: SlackContext,
    next: () => Promise<void>,
  ) => void | Promise<void>;
  /** Handlers for session events, such as posting replies and questions. */
  readonly events?: SlackRendererEvents;
  /**
   * Returns the message for one of a turn's task cards, or `null` for none. Runs
   * for every turn that calls a tool; the card holds the turn's calls as rows,
   * with the tables to read them by (`callState`, `callLabel`, `waiting` from
   * `eve/events`). Pure and synchronous: eve posts the card, updates it as the
   * turn changes, and handles Slack's rate limits. `next` returns eve's default
   * card, which is `null` for a card without tasks.
   */
  readonly taskCard?: (
    card: TaskCard,
    next: (card: TaskCard) => SlackCardMessage | null,
  ) => SlackCardMessage | null;
  /**
   * Returns the messages for one approval, question, or budget prompt. Runs when the request
   * opens, and again when an answer is admitted or refused and when it settles. Pure and
   * synchronous: eve keeps routing, batching, action IDs, and posting. While the request is open
   * and unanswered, `controls` must hold exactly the `eve_input:` controls `next` renders, each
   * once; once it is answered or settled, it must hold none. `details` never holds them, and each
   * message holds at most 50 blocks. A result that breaks these rules, or a hook that throws,
   * falls back to eve's default for that request.
   */
  readonly interactionCard?: (
    card: SlackInteractionCard,
    next: (card: SlackInteractionCard) => SlackInteractionCardParts,
  ) => SlackInteractionCardParts;
  /**
   * Returns the Slack status to show for a turn: its thread typing text (`text`) and Agent
   * Session lifecycle status (`session`), either of which may be `null`. Pure and synchronous:
   * eve evaluates the chain as the turn progresses, diffs writes, and owns queueing, keepalives,
   * rate-limit backoff, unsupported fallback, and cleanup. Call `next(status)` to compose with
   * inner renderers and eve's default. Pre-turn acknowledgements run in `received` separately,
   * before session state exists.
   */
  readonly status?: (
    status: SlackStatusContext,
    next: (status: SlackStatusContext) => SlackStatus,
  ) => SlackStatus;
}

/** Types a Slack renderer. */
export function defineSlackRenderer(renderer: SlackRenderer): SlackRenderer {
  for (const key of Object.keys(renderer.events ?? {})) {
    assertKnownEventKey(key, SLACK_RENDERED_EVENT_KEYS, "A Slack renderer");
  }
  return renderer;
}

export interface SlackRenderChain {
  readonly events: SlackChannelInternalEvents;
  readonly received: (message: SlackMessage, channel: SlackContext) => Promise<void>;
  readonly taskCard: (card: TaskCard) => SlackCardMessage | null;
}

type AnyHandler = (...args: unknown[]) => void | Promise<void>;

export function composeSlackRenderers(
  renderers: readonly SlackRenderer[],
  defaults: SlackRenderChain,
): SlackRenderChain {
  for (const renderer of renderers) defineSlackRenderer(renderer);
  return {
    events: composeEvents(renderers, defaults.events),
    received: (message, channel) => composeReceived(renderers, defaults, message, channel, 0),
    taskCard: (view) => composeTaskCard(renderers, defaults, view, 0),
  };
}

function composeEvents(
  renderers: readonly SlackRenderer[],
  defaults: SlackChannelInternalEvents,
): SlackChannelInternalEvents {
  const events: Record<string, AnyHandler> = {};
  for (const type of SLACK_RENDERED_EVENTS) {
    const fallback = defaults[type] as AnyHandler | undefined;
    const handlers = renderers.flatMap((renderer) => {
      const handler = renderer.events?.[type] as AnyHandler | undefined;
      return handler === undefined ? [] : [handler];
    });
    if (handlers.length === 0 && fallback === undefined) continue;
    events[type] = (event, ctx) =>
      runChain(
        handlers,
        event,
        (handler, value, next) =>
          handler(
            value,
            userContext(type, ctx as ChannelEventContext<SlackEventContext>, value),
            next,
          ),
        (value) => fallback?.(value, ctx),
      );
  }
  return events as SlackChannelInternalEvents;
}

async function runChain(
  handlers: readonly AnyHandler[],
  event: unknown,
  invoke: (
    handler: AnyHandler,
    value: unknown,
    next: (value?: unknown) => Promise<void>,
  ) => unknown,
  last: (value: unknown) => unknown,
): Promise<void> {
  const run = async (index: number, value: unknown): Promise<void> => {
    if (index === handlers.length) {
      await last(value);
      return;
    }
    let ran: Promise<void> | undefined;
    const next = (changed?: unknown): Promise<void> =>
      (ran ??= run(index + 1, changed === undefined ? value : changed));
    await invoke(handlers[index]!, value, next);
  };
  await run(0, event);
}

function userContext(
  type: SlackRenderedEvent,
  ctx: ChannelEventContext<SlackEventContext>,
  event: unknown,
): ChannelEventContext<SlackEventContext | SlackAuthorizationEventContext> {
  if (type !== "interaction.opened" || !isSignIn(event)) return ctx;
  const { channel } = ctx;
  const restricted: SlackAuthorizationEventContext = {
    postDirectMessage: (userId, message) => channel.thread.postDirectMessage(userId, message),
    postEphemeral: (userId, message) => channel.thread.postEphemeral(userId, message),
    state: channel.state,
  };
  return { ...ctx, channel: restricted };
}

function isSignIn(event: unknown): boolean {
  return (
    (event as Partial<ChannelEventOf<"interaction.opened">> | undefined)?.data?.request?.kind ===
    "sign-in"
  );
}

async function composeReceived(
  renderers: readonly SlackRenderer[],
  defaults: SlackRenderChain,
  message: SlackMessage,
  channel: SlackContext,
  index: number,
): Promise<void> {
  if (index === renderers.length) {
    await defaults.received(message, channel);
    return;
  }
  const received = renderers[index]!.received;
  if (received === undefined) {
    await composeReceived(renderers, defaults, message, channel, index + 1);
    return;
  }
  let ran: Promise<void> | undefined;
  await received(message, channel, () => {
    ran ??= composeReceived(renderers, defaults, message, channel, index + 1);
    return ran;
  });
}

type SyncChain<TIn, TOut> = (value: TIn, last: (value: TIn) => TOut) => TOut;

function composeSyncHook<TIn, TOut>(
  hooks: readonly ((value: TIn, next: (value: TIn) => TOut) => TOut)[],
  once = false,
): SyncChain<TIn, TOut> {
  return (value, last) => {
    const run = (index: number, current: TIn): TOut => {
      if (index === hooks.length) return last(current);
      let called = false;
      let result!: TOut;
      const next = (arg: TIn): TOut => {
        if (once && called) return result;
        called = true;
        result = run(index + 1, arg);
        return result;
      };
      return hooks[index]!(current, next);
    };
    return run(0, value);
  };
}

export type SlackInteractionCardChain = SyncChain<SlackInteractionCard, SlackInteractionCardParts>;

export function composeInteractionCards(
  renderers: readonly SlackRenderer[],
): SlackInteractionCardChain {
  return composeSyncHook(renderers.flatMap((renderer) => renderer.interactionCard ?? []));
}

export type SlackStatusChain = SyncChain<SlackStatusContext, SlackStatus>;

export function composeSlackStatus(renderers: readonly SlackRenderer[]): SlackStatusChain {
  return composeSyncHook(
    renderers.flatMap((renderer) => renderer.status ?? []),
    true,
  );
}

function composeTaskCard(
  renderers: readonly SlackRenderer[],
  defaults: SlackRenderChain,
  view: TaskCard,
  index: number,
): SlackCardMessage | null {
  if (index === renderers.length) return defaults.taskCard(view);
  const taskCard = renderers[index]!.taskCard;
  if (taskCard === undefined) return composeTaskCard(renderers, defaults, view, index + 1);
  return taskCard(view, (next) => composeTaskCard(renderers, defaults, next, index + 1));
}
