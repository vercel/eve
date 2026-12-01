import type { Interaction } from "#channel/interaction-prompts.js";
import type { TaskCard } from "#channel/task-card.js";
import type { SessionView } from "#protocol/session-projection/session-view.js";
import type { ChannelAudience } from "#shared/channel-audience.js";
import { removedEventKeyMessage } from "#public/definitions/removed-event-keys.js";
import type { ChannelEventContext, ChannelEventOf } from "#public/definitions/channel.js";
import type { BlockKitBlock } from "#public/channels/slack/blocks.js";
import type { SlackMessage } from "#public/channels/slack/inbound.js";
import type {
  SlackApprovalChannel,
  SlackAuthorizationEventContext,
  SlackChannelInternalEvents,
  SlackContext,
  SlackEventContext,
} from "#public/channels/slack/slackChannel.js";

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
   * sets the `Thinking...` status. If the hook drops the message, eve clears
   * the thread status.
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
}

/** Types a Slack renderer. */
export function defineSlackRenderer(renderer: SlackRenderer): SlackRenderer {
  for (const key of Object.keys(renderer.events ?? {})) {
    const removed = removedEventKeyMessage(key);
    if (removed !== undefined) throw new Error(`A Slack renderer handles ${removed}`);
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
  const events: Record<string, AnyHandler> = {};
  for (const type of SLACK_RENDERED_EVENTS) {
    const fallback = defaults.events[type] as AnyHandler | undefined;
    const handlers = renderers.flatMap((r) =>
      r.events?.[type] ? [r.events[type] as AnyHandler] : [],
    );
    if (!handlers.length && !fallback) continue;
    events[type] = async (event, ctx) => {
      const run = async (i: number, val: unknown): Promise<void> => {
        if (i === handlers.length) {
          await fallback?.(val, ctx);
          return;
        }
        let ran: Promise<void> | undefined;
        const c = ctx as ChannelEventContext<SlackEventContext>;
        const userCtx =
          type === "interaction.opened" &&
          (val as Partial<ChannelEventOf<"interaction.opened">> | undefined)?.data?.request
            ?.kind === "sign-in"
            ? {
                ...c,
                channel: {
                  postDirectMessage: (u, m) => c.channel.thread.postDirectMessage(u, m),
                  postEphemeral: (u, m) => c.channel.thread.postEphemeral(u, m),
                  state: c.channel.state,
                } satisfies SlackAuthorizationEventContext,
              }
            : c;
        await handlers[i]!(
          val,
          userCtx,
          (changed?: unknown) => (ran ??= run(i + 1, changed === undefined ? val : changed)),
        );
      };
      await run(0, event);
    };
  }
  const receivedHooks = renderers.flatMap((r) => (r.received ? [r.received] : []));
  const taskHooks = renderers.flatMap((r) => (r.taskCard ? [r.taskCard] : []));
  return {
    events: events as SlackChannelInternalEvents,
    received: (message, channel) => {
      const run = async (i: number): Promise<void> => {
        if (i === receivedHooks.length) return defaults.received(message, channel);
        let ran: Promise<void> | undefined;
        await receivedHooks[i]!(message, channel, () => (ran ??= run(i + 1)));
      };
      return run(0);
    },
    taskCard: (view) => {
      const run = (i: number, cur: TaskCard): SlackCardMessage | null =>
        i === taskHooks.length
          ? defaults.taskCard(cur)
          : taskHooks[i]!(cur, (next) => run(i + 1, next));
      return run(0, view);
    },
  };
}

export type SlackInteractionCardChain = (
  card: SlackInteractionCard,
  last: (card: SlackInteractionCard) => SlackInteractionCardParts,
) => SlackInteractionCardParts;

export function composeInteractionCards(
  renderers: readonly SlackRenderer[],
): SlackInteractionCardChain {
  const hooks = renderers.flatMap((r) => r.interactionCard ?? []);
  return (card, last) => {
    const run = (i: number, v: SlackInteractionCard): SlackInteractionCardParts =>
      i === hooks.length ? last(v) : hooks[i]!(v, (next) => run(i + 1, next));
    return run(0, card);
  };
}
