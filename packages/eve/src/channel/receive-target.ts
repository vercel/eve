import type { Delivery } from "#shared/delivery.js";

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
export type InferReceiveDelivery<TChannel> =
  TChannel extends TypedReceiveDelivery<infer TDelivery>
    ? unknown extends TDelivery
      ? Delivery
      : TDelivery
    : Delivery;
