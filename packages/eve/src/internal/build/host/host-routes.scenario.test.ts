import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import { buildApplication } from "#internal/build/host.js";
import { EVE_WORKFLOW_FLOW_ROUTE_PATH } from "#protocol/routes.js";
import { useTemporaryAppRoots } from "#testing/use-temporary-app-roots.js";

const createAppRoot = useTemporaryAppRoots();

interface HostedServer {
  fetch(
    request: Request,
    context: { waitUntil(promise: Promise<unknown>): void },
  ): Promise<Response>;
}

describe("channel routes", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("builds and serves file-extension paths, head: false 405s, explicit HEAD, and ws: true routes", async () => {
    const paths = ["/.well-known/agent-card.json", "/robots.txt", "/legacy.cjs", "/theme.css"];
    const { appRoot } = await createAppRoot("eve-channel-route-extension-", {
      files: {
        "agent/agent.ts": [
          'import { defineAgent } from "eve";',
          'export default defineAgent({ model: "openai/gpt-5.4-mini" });',
        ].join("\n"),
        "agent/instructions.md": "Reply briefly.\n",
        "agent/channels/files.ts": [
          'import { defineChannel, GET, HEAD, POST, WS } from "eve/channels";',
          "export default defineChannel({",
          "  cors: true,",
          "  routes: [",
          `    ...${JSON.stringify(paths)}.map((path) => GET(path, () => new Response(path))),`,
          '    GET("/stream", () => {',
          "      globalThis.__eveStreamGetRuns = (globalThis.__eveStreamGetRuns ?? 0) + 1;",
          '      return new Response("stream-get");',
          "    }),",
          '    POST("/stream", () => new Response("stream-post")),',
          '    GET("/health-check", () => new Response("health-get")),',
          '    HEAD("/health-check", () => new Response(null, { status: 204 })),',
          '    GET("/rooms/:id", (_req, args) => new Response(`room-http:${args.params.id}`)),',
          '    WS("/rooms/:id", async (_req, args) => {',
          "      globalThis.__eveRoomWsParam = args.params.id;",
          "      return { open() {} };",
          "    }),",
          '    WS("/voice", async () => ({ open() {} })),',
          "  ],",
          "});",
        ].join("\n"),
      },
    });

    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "");
    const outputDir = await buildApplication(appRoot, { skipSandboxPrewarm: true });
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_channel_route_extension");
    const server = (
      (await import(
        pathToFileURL(join(outputDir, "functions", "__server.func", "index.mjs")).href
      )) as { default: HostedServer }
    ).default;
    const send = (path: string, init?: RequestInit) =>
      server.fetch(new Request(`https://example.com${path}`, init), { waitUntil() {} });

    for (const path of paths) {
      const response = await send(path);
      expect(response.status, path).toBe(200);
      expect(await response.text()).toBe(path);
    }
    const preflight = await send(paths[0]!, {
      headers: { "access-control-request-method": "GET", origin: "https://client.example.com" },
      method: "OPTIONS",
    });
    expect(preflight.status).toBe(204);

    const globals = globalThis as { __eveRoomWsParam?: string; __eveStreamGetRuns?: number };
    globals.__eveStreamGetRuns = 0;
    globals.__eveRoomWsParam = undefined;
    try {
      const streamHead = await send("/stream", { method: "HEAD" });
      expect(streamHead.status).toBe(405);
      expect(streamHead.headers.get("allow")?.split(", ").sort()).toEqual([
        "GET",
        "OPTIONS",
        "POST",
      ]);
      expect(globals.__eveStreamGetRuns).toBe(0);

      const explicitHead = await send("/health-check", { method: "HEAD" });
      expect(explicitHead.status).toBe(204);

      const roomHttp = await send("/rooms/42");
      expect(roomHttp.status).toBe(200);
      expect(await roomHttp.text()).toBe("room-http:42");

      const roomHead = await send("/rooms/42", { method: "HEAD" });
      expect(roomHead.status).toBe(405);
      expect(roomHead.headers.get("allow")?.split(", ").sort()).toEqual(["GET", "OPTIONS"]);

      const roomUpgrade = await send("/rooms/42", { headers: { upgrade: "websocket" } });
      expect(roomUpgrade.status).toBe(426);
      expect(globals.__eveRoomWsParam).toBe("42");

      const voiceHttp = await send("/voice");
      expect(voiceHttp.status).toBe(404);
      const voiceHead = await send("/voice", { method: "HEAD" });
      expect(voiceHead.status).toBe(404);
      const voiceUpgrade = await send("/voice", { headers: { upgrade: "websocket" } });
      expect(voiceUpgrade.status).toBe(426);

      const queueHeaders = {
        "ce-type": "com.vercel.queue.v2beta",
        "ce-vqsconsumergroup": "default",
        "ce-vqsmessageid": "msg_unverified",
        "ce-vqsqueuename": "__eve_wkf_workflow_probe",
        "ce-vqsreceipthandle": "unverified",
        "content-type": "application/json",
      };
      for (const path of [
        EVE_WORKFLOW_FLOW_ROUTE_PATH,
        `/eve/v1/../..${EVE_WORKFLOW_FLOW_ROUTE_PATH}`,
        "/.well-known/workflow/v1/fl%6fw",
        "/%2ewell-known/workflow/v1/flow",
        "/.well-known/workflow/v1/flow/",
      ]) {
        const response = await send(path, {
          body: "{}",
          headers: queueHeaders,
          method: "POST",
        });
        expect(response.status, path).toBe(404);
      }
    } finally {
      delete globals.__eveStreamGetRuns;
      delete globals.__eveRoomWsParam;
    }
  }, 120_000);
});
