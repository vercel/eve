import { describe, expect, it } from "vitest";

import { getChannelInstrumentationKind } from "#channel/compiled-channel.js";
import { defineChannel, GET, POST } from "#definitions/authoring/channel.js";
import { resolveBundledRootChannels } from "#internal/authored-definition/resolve-channel.js";

describe("resolveBundledRootChannels", () => {
  it("resolves only effective routes, skips unreferenced modules, and stamps channel instrumentation kind", async () => {
    const active = defineChannel({
      routes: [
        GET("/alpha", async () => new Response("ok")),
        POST("/alpha/events", async () => new Response("accepted", { status: 202 })),
      ],
    });
    const modules: Record<string, { readonly default: unknown }> = {
      "channels/alpha.ts": { default: active },
    };
    for (const excluded of [
      "channels/disabled.ts",
      "channels/shadowed.ts",
      "channels/receive.ts",
    ]) {
      Object.defineProperty(modules, excluded, {
        enumerable: true,
        get() {
          throw new Error(`Should not access excluded channel module "${excluded}"`);
        },
      });
    }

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
      modules,
    });

    expect(channels.map((channel) => `${channel.method} ${channel.urlPath}`)).toEqual([
      "GET /alpha",
      "POST /alpha/events",
    ]);
    expect(channels[0]?.name).toBe("alpha");
    expect(getChannelInstrumentationKind(channels[0]?.definition)).toBe("channel:alpha");
  });

  it("throws when an effective route is missing from its resolved channel module", async () => {
    const active = defineChannel({
      routes: [GET("/alpha", async () => new Response("ok"))],
    });

    await expect(
      resolveBundledRootChannels({
        effectiveRoutes: [
          {
            kind: "channel",
            logicalPath: "channels/alpha.ts",
            method: "POST",
            name: "alpha",
            sourceId: "channels/alpha.ts",
            sourceKind: "module",
            urlPath: "/missing",
          },
        ],
        modules: { "channels/alpha.ts": { default: active } },
      }),
    ).rejects.toThrow('Missing resolved channel route POST /missing from "channels/alpha.ts".');
  });
});
