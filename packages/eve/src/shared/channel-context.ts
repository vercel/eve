import type { SessionInfo } from "#context/session-context.js";
import type { Delivery } from "#shared/delivery.js";
import type { MessageContent } from "#shared/message-content.js";
import type { SessionSendOptions } from "#shared/session-types.js";

export const CHANNEL_SENTINEL = "eve:channel" as const;

declare const receiveTargetMarker: unique symbol;
declare const receiveDeliveryMarker: unique symbol;

/**
 * Structural marker that channel factories (e.g. `slackChannel`,
 * `twilioChannel`) add to declare the target type their `receive()` accepts.
 * `ctx.to(channel, target)` helpers read this marker to infer typed targets
 * from a plain channel import.
 */
export interface TypedReceiveTarget<TTarget = Record<string, unknown>> {
  readonly [receiveTargetMarker]?: TTarget;
}

/**
 * Extracts the receive-target type from a channel value, falling back to
 * `Record<string, unknown>` when the channel declares no marker.
 */
export type InferReceiveTarget<TChannel> =
  TChannel extends TypedReceiveTarget<infer TTarget> ? TTarget : Record<string, unknown>;

/**
 * Structural marker that channel factories add to declare what their
 * `receive()` resolves to when it returns more than a {@link Delivery}, such as
 * the Slack channel id. `ctx.to(channel, target).send()` reads it to type its
 * result.
 */
export interface TypedReceiveDelivery<TDelivery extends Delivery = Delivery> {
  readonly [receiveDeliveryMarker]?: TDelivery;
}

/**
 * Extracts the delivery type a channel's `receive()` resolves to, falling back
 * to {@link Delivery} when the channel declares no marker.
 */
export type InferReceiveDelivery<TChannel> = [TChannel] extends [never]
  ? Delivery
  : TChannel extends TypedReceiveDelivery<infer TDelivery>
    ? 0 extends 1 & TDelivery
      ? any
      : unknown extends TDelivery
        ? Delivery
        : TDelivery
    : Delivery;

/** Structural identity shared by public authored channels and compiled channels. */
export interface ChannelReference<
  TReceiveTarget = Record<string, unknown>,
> extends TypedReceiveTarget<TReceiveTarget> {
  readonly __kind: typeof CHANNEL_SENTINEL;
}

/** Message delivery bound to one channel-specific proactive target. */
export interface CrossChannelTargetHandle<TDelivery extends Delivery = Delivery> {
  /**
   * Starts a session at the target, or continues the one that owns it. The
   * channel's `receive()` hook gets `options` with the message and target, and
   * its result comes back typed for that channel.
   */
  send(message: MessageContent, options: SessionSendOptions): Promise<TDelivery>;
}

/** Selects another authored channel and one of its proactive targets. */
export type CrossChannelToFn = <
  TChannel extends ChannelReference<unknown> & TypedReceiveDelivery<any>,
>(
  channel: TChannel,
  target: InferReceiveTarget<TChannel>,
) => CrossChannelTargetHandle<InferReceiveDelivery<TChannel>>;

/** Channel routing authority; changing an address does not send input or control a session. */
export interface ChannelContinuationOps {
  readonly continuation?: {
    readonly token: string;
    alias(token: string): void;
  };
}

/** Live inputs to a channel's context factory, separate from operable session handles. */
export interface ChannelContext extends ChannelContinuationOps {
  readonly session: Pick<SessionInfo, "id" | "auth">;
}

export interface ChannelInstrumentationProjection {
  readonly channelType?: string;
  readonly kind: string;
  readonly metadata: Readonly<Record<string, unknown>>;
}
