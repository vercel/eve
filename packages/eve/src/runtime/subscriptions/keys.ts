import { createHash } from "node:crypto";
import { canonicalJson } from "#definitions/memo-version.js";
import {
  canonicalizeSubscriptionFilter,
  type SubscriptionFilter,
} from "#runtime/subscriptions/filter.js";
import type { JsonObject } from "#shared/json.js";

function digest(value: Parameters<typeof canonicalJson>[0]): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

export function channelSubscriptionId(input: {
  readonly channelName: string;
  readonly key: string;
  readonly sessionId: string;
  readonly executionPrincipal: string;
  readonly filter?: SubscriptionFilter;
}): string {
  return digest([
    input.channelName,
    input.key,
    input.sessionId,
    input.executionPrincipal,
    ...filterPart(input.filter),
  ]);
}

function filterPart(filter: SubscriptionFilter | undefined): [JsonObject] | [] {
  return filter === undefined ? [] : [canonicalizeSubscriptionFilter(filter) as JsonObject];
}

export function connectionSubscriptionId(input: {
  readonly sessionId: string;
  readonly instanceId: string | undefined;
  readonly connectionName: string;
  readonly owner: string;
  readonly executionPrincipal: string;
  readonly event: string;
  readonly arguments: JsonObject;
  readonly filter?: SubscriptionFilter;
}): string {
  return digest([
    input.sessionId,
    input.instanceId ?? null,
    input.connectionName,
    input.owner,
    input.executionPrincipal,
    input.event,
    input.arguments,
    ...filterPart(input.filter),
  ]);
}

export function channelEventKey(event: string, input: JsonObject): string {
  return digest([event, input]);
}

export function openIdempotencyKey(bindingId: string, ownerRunId: string): string {
  return digest([bindingId, ownerRunId]);
}

export function deliveryIdempotencyKey(bindingId: string, eventId: string): string {
  return `eve:subscription:${digest([bindingId, eventId])}`;
}
