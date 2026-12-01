import {
  requestBatchOf,
  requestSettlementOf,
  type Interaction,
  type RequestBatch,
  type RequestSettlement,
} from "#channel/interaction-prompts.js";
import { sessionTables } from "#protocol/session-projection/session-view.js";
import { promptQueue, type PromptQueueState } from "#channel/prompt-queue.js";
import { settleSignIn, showSignIn, type SignInSurface } from "#channel/sign-in.js";
import type { SessionEvent } from "#protocol/session-event.js";
import type {
  ChannelEventContext,
  ChannelEventOf,
  CommittedLine,
} from "#public/definitions/channel.js";
import { failureNotice, replyTextOf } from "#public/channels/reply.js";

export interface ChannelSurface<TChannel> {
  typing?(channel: TChannel): Promise<void>;
  post(channel: TChannel, text: string): Promise<unknown>;
  readonly restart: string;
  readonly requests:
    | {
        show(channel: TChannel, request: Interaction, batch: RequestBatch): Promise<void>;
        settle(channel: TChannel, settlement: RequestSettlement): Promise<void>;
      }
    | { showOne(channel: TChannel, request: Interaction): Promise<boolean | void> };
  signIns(channel: TChannel): SignInSurface;
}

type Handler<T extends SessionEvent["type"], TChannel> = (
  event: ChannelEventOf<T>,
  ctx: ChannelEventContext<TChannel>,
) => Promise<void>;

export function surfaceEvents<TChannel extends { readonly state: object }>(
  surface: ChannelSurface<TChannel>,
): {
  readonly committed?: (line: CommittedLine, ctx: ChannelEventContext<TChannel>) => Promise<void>;
  readonly "turn.started"?: Handler<"turn.started", TChannel>;
  readonly "call.requested"?: Handler<"call.requested", TChannel>;
  readonly "interaction.opened": Handler<"interaction.opened", TChannel>;
  readonly "interaction.settled": Handler<"interaction.settled", TChannel>;
  readonly "content.completed": Handler<"content.completed", TChannel>;
  readonly "turn.settled": Handler<"turn.settled", TChannel>;
  readonly "session.ended": Handler<"session.ended", TChannel>;
} {
  const { requests, typing } = surface;
  const working = typing
    ? async (_event: unknown, { channel }: ChannelEventContext<TChannel>) => typing(channel)
    : undefined;
  const post = async (channel: TChannel, text: string | undefined) => {
    if (text !== undefined) await surface.post(channel, text);
  };
  return {
    ...(working && {
      "call.requested": async (event, ctx) => {
        if (!("callId" in event.data.owner)) await working(event, ctx);
      },
      "turn.started": working,
    }),
    ...("showOne" in requests && {
      committed: promptQueue<TChannel & { state: PromptQueueState }>(requests.showOne) as (
        line: CommittedLine,
        ctx: ChannelEventContext<TChannel>,
      ) => Promise<void>,
    }),
    async "interaction.opened"(event, ctx) {
      const view = sessionTables(ctx.view);
      if ("show" in requests) {
        const batch = requestBatchOf(view, event.data);
        for (const request of batch?.requests ?? [])
          await requests.show(ctx.channel, request, batch!);
      }
      await showSignIn(view, event.data.interactionId, surface.signIns(ctx.channel));
    },
    async "interaction.settled"(event, ctx) {
      const view = sessionTables(ctx.view);
      if ("settle" in requests) {
        const settlement = requestSettlementOf(view, event.data);
        if (settlement !== undefined) await requests.settle(ctx.channel, settlement);
      }
      await settleSignIn(view, event.data, surface.signIns(ctx.channel));
    },
    "content.completed": ({ data }, { channel }) => post(channel, replyTextOf(data)),
    "turn.settled": ({ data }, { channel }) => post(channel, failureNotice(data, "turn")),
    "session.ended": ({ data }, { channel }) =>
      post(channel, failureNotice(data, { restart: surface.restart })),
  };
}
