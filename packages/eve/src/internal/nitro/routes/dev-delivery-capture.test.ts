import { describe, expect, it } from "vitest";

import type { ChannelSource } from "#channel/channel-operations.js";
import type { RouteHandlerArgs } from "#channel/routes.js";
import type { Delivery } from "#shared/delivery.js";
import { devDeliveryCapture } from "#internal/nitro/routes/dev-delivery-capture.js";

const asking = new Request("http://127.0.0.1/eve/v1/slack", {
  headers: { "x-eve-dev-await-deliveries": "1" },
  method: "POST",
});

describe("devDeliveryCapture", () => {
  it("is off outside development and for requests that do not ask", () => {
    expect(devDeliveryCapture(false, asking)).toBeUndefined();
    expect(
      devDeliveryCapture(true, new Request("http://127.0.0.1/eve/v1/slack", { method: "POST" })),
    ).toBeUndefined();
  });

  it("answers after background work with the deliveries it made", async () => {
    const capture = devDeliveryCapture(true, asking)!;
    const delivery = { deliveryId: "d1", sessionId: "s1" } as Delivery;
    const source = { send: async () => delivery } as Partial<ChannelSource> as ChannelSource;
    const args = capture.routeArgs({
      from: () => source,
    } as Partial<RouteHandlerArgs> as RouteHandlerArgs);
    const forwarded: Promise<unknown>[] = [];
    const waitUntil = capture.waitUntil((task) => forwarded.push(task));

    waitUntil(
      (async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        await args.from("C1:1.0").send("hi", { auth: null });
      })(),
    );
    const response = await capture.respond(new Response("ok"));

    expect(forwarded).toHaveLength(1);
    expect(JSON.parse(response.headers.get("x-eve-dev-deliveries")!)).toEqual([
      { deliveryId: "d1", sessionId: "s1" },
    ]);
    expect(await response.text()).toBe("ok");
  });
});
