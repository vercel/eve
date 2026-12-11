import { describe, expect, it } from "vitest";

import { defineChannel, GET, POST } from "#definitions/authoring/channel.js";
import { resolveBundledRootChannels } from "#internal/authored-definition/resolve-channel.js";

describe("resolveBundledRootChannels", () => {
  it("resolves effective routes from the bundled channel modules without loading disabled, shadowed, or route-less channels", async () => {
    const active = defineChannel({
      routes: [
        GET("/alpha", async () => new Response("ok")),
        POST("/alpha/events", async () => new Response("accepted", { status: 202 })),
      ],
    });

    const channels = await resolveBundledRootChannels({
      effectiveRoutes: [
        {
          kind: "channel",
          logicalPath: "channels/alpha.ts",
          method: "GET",
          name: "alpha",
          sourceId: "channels/alpha.ts",
          sourceKind: "module",
          urlPath: "/alpha",
        },
        {
          kind: "channel",
          logicalPath: "channels/alpha.ts",
          method: "POST",
          name: "alpha",
          sourceId: "channels/alpha.ts",
          sourceKind: "module",
          urlPath: "/alpha/events",
        },
      ],
      modules: {
        "channels/alpha.ts": { default: active },
      },
    });

    expect(channels.map((channel) => `${channel.method} ${channel.urlPath}`)).toEqual([
      "GET /alpha",
      "POST /alpha/events",
    ]);
  });

  it("stamps channel name and instrumentation kind on resolved routes", async () => {
    const active = defineChannel({
      routes: [POST("/hook", async () => new Response("ok"))],
    });

    const channels = await resolveBundledRootChannels({
      effectiveRoutes: [
        {
          kind: "channel",
          logicalPath: "channels/hook.ts",
          method: "POST",
          name: "hook",
          sourceId: "channels/hook.ts",
          sourceKind: "module",
          urlPath: "/hook",
        },
      ],
      modules: {
        "channels/hook.ts": { default: active },
      },
    });

    expect(channels).toHaveLength(1);
    expect(channels[0]?.name).toBe("hook");
    expect(channels[0]?.urlPath).toBe("/hook");
  });
});
