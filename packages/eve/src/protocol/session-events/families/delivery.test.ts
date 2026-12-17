import { describe, expect, it } from "vitest";

import {
  CONNECTION_EVENT_CHANNEL_KIND,
  SUBSCRIPTION_CHANNEL_KIND,
} from "#channel/delivery-metadata.js";
import { isEventDelivery } from "#public/events/index.js";

describe("event delivery classification", () => {
  it("recognizes channel-subscription and MCP connection event deliveries and sources", () => {
    expect(isEventDelivery({ source: { channel: SUBSCRIPTION_CHANNEL_KIND } })).toBe(true);
    expect(isEventDelivery({ source: { channel: CONNECTION_EVENT_CHANNEL_KIND } })).toBe(true);
    expect(isEventDelivery({ channel: SUBSCRIPTION_CHANNEL_KIND })).toBe(true);
    expect(isEventDelivery({ channel: CONNECTION_EVENT_CHANNEL_KIND })).toBe(true);

    expect(isEventDelivery({ source: { channel: "channel:slack" } })).toBe(false);
    expect(isEventDelivery({ source: { channel: "http" } })).toBe(false);
    expect(isEventDelivery({ source: { control: "cancel" } })).toBe(false);
    expect(isEventDelivery({ source: { callback: "oauth" } })).toBe(false);
    expect(isEventDelivery({ source: undefined })).toBe(false);
    expect(isEventDelivery(undefined)).toBe(false);
  });
});
