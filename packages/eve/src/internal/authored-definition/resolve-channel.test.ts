import { describe, expect, it } from "vitest";

import { defineChannel, GET, POST } from "#definitions/authoring/channel.js";
import { resolveBundledRootChannels } from "#internal/authored-definition/resolve-channel.js";

describe("resolveBundledRootChannels", () => {
  it("resolves effective routes while ignoring disabled, shadowed, and route-less channel resources omitted from modules", async () => {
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
      resources: [
        {
          kind: "channel",
          source: {
            logicalPath: "channels/alpha.ts",
            sourceId: "channels/alpha.ts",
            sourceKind: "module",
          },
        },
        {
          kind: "channel",
          source: {
            logicalPath: "channels/disabled.ts",
            sourceId: "channels/disabled.ts",
            sourceKind: "module",
          },
        },
        {
          kind: "channel",
          source: {
            logicalPath: "channels/shadowed.ts",
            sourceId: "channels/shadowed.ts",
            sourceKind: "module",
          },
        },
        {
          kind: "channel",
          source: {
            logicalPath: "channels/receive-only.ts",
            sourceId: "channels/receive-only.ts",
            sourceKind: "module",
          },
        },
      ],
    });

    expect(channels.map((channel) => `${channel.method} ${channel.urlPath}`)).toEqual([
      "GET /alpha",
      "POST /alpha/events",
    ]);
  });

  it("resolves effective routes when resources is omitted", async () => {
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
