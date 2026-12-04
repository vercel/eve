import { createServer, type Server } from "node:http";
import { parse as parseUrl } from "node:url";

import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { startInProcessHttpServer } from "#cli/dev/in-process-http.js";
import { createAgent } from "#embed/create-agent.js";
import {
  DEVELOPMENT_CLIENT_ADDRESS_HEADER,
  DEVELOPMENT_CLIENT_ADDRESS_SIGNATURE_HEADER,
} from "#internal/nitro/dev-client-address.js";
import {
  DEVELOPMENT_PROXY_CLIENT_ADDRESS_HEADER,
  DEVELOPMENT_PROXY_CLIENT_ADDRESS_SIGNATURE_HEADER,
  DEVELOPMENT_PROXY_SECRET_ENV,
  installDevelopmentProxyProvenance,
} from "#internal/nitro/dev-proxy-provenance.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { textStreamResult } from "#internal/testing/approval-resume.js";
import { EVE_DEV_RUNTIME_ARTIFACTS_ROUTE_PATH } from "#protocol/routes.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";

const PROXY_SECRET = "scenario-next-proxy-secret";
const REBUILD_PATH = `${EVE_DEV_RUNTIME_ARTIFACTS_ROUTE_PATH}/rebuild`;

async function startDevServer(): Promise<string> {
  vi.stubEnv("EVE_DEV", "1");
  vi.stubEnv(DEVELOPMENT_PROXY_SECRET_ENV, PROXY_SECRET);
  onTestFinished(() => void vi.unstubAllEnvs());
  const agent = await createAgent({
    model: markMockModel(
      new MockLanguageModelV4({
        doStream: async () => textStreamResult("ok"),
        modelId: "next-rewrite-scenario",
        provider: "eve-test",
      }),
    ),
    modelContextWindowTokens: 200_000,
    name: "next-rewrite-agent",
    sandbox: JustBashSandbox.environment(),
  });
  const server = await startInProcessHttpServer({ agent });
  onTestFinished(async () => await server.close());
  return server.url;
}

async function startNextRewriteFront(target: string, peer?: string): Promise<string> {
  const { proxyRequest } = (await import("next/dist/server/lib/router-utils/proxy-request.js")) as {
    proxyRequest: (...args: unknown[]) => Promise<unknown>;
  };
  const server: Server = createServer((request, response) => {
    void proxyRequest(request, response, parseUrl(`${target}${REBUILD_PATH}`, true));
  });
  if (peer !== undefined) {
    server.prependListener("connection", (socket) => {
      Object.defineProperty(socket, "remoteAddress", { value: peer });
    });
  }
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(
    async () =>
      await new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("No front address.");
  return `http://127.0.0.1:${String(address.port)}${REBUILD_PATH}`;
}

async function statusThroughNextRewrite(input: {
  readonly frontPeer?: string;
  readonly frontSigns: boolean;
  readonly headers?: Record<string, string>;
}): Promise<number> {
  const target = await startDevServer();
  if (input.frontSigns) onTestFinished(installDevelopmentProxyProvenance(PROXY_SECRET));
  const front = await startNextRewriteFront(target, input.frontPeer);
  const response = await fetch(front, { headers: input.headers, method: "POST" });
  await response.body?.cancel();
  return response.status;
}

describe("in-process dev server behind a Next.js rewrite", () => {
  it("admits a local browser forwarded by the rewrite", async () => {
    expect(await statusThroughNextRewrite({ frontSigns: true })).toBe(200);
  });

  it("classifies a LAN client forwarded by the rewrite as remote", async () => {
    expect(await statusThroughNextRewrite({ frontPeer: "192.0.2.10", frontSigns: true })).toBe(403);
  });

  it("ignores client address headers a LAN client sets itself", async () => {
    expect(
      await statusThroughNextRewrite({
        frontPeer: "192.0.2.10",
        frontSigns: true,
        headers: {
          [DEVELOPMENT_CLIENT_ADDRESS_HEADER]: "127.0.0.1",
          [DEVELOPMENT_CLIENT_ADDRESS_SIGNATURE_HEADER]: "unsigned",
          [DEVELOPMENT_PROXY_CLIENT_ADDRESS_HEADER]: "127.0.0.1",
          [DEVELOPMENT_PROXY_CLIENT_ADDRESS_SIGNATURE_HEADER]: "unsigned",
          "x-forwarded-for": "127.0.0.1",
        },
      }),
    ).toBe(403);
  });

  it("classifies a rewrite hop without a signed client address as remote", async () => {
    expect(await statusThroughNextRewrite({ frontSigns: false })).toBe(403);
  });

  it("admits direct loopback callers", async () => {
    const target = await startDevServer();
    const response = await fetch(`${target}${REBUILD_PATH}`, { method: "POST" });
    await response.body?.cancel();
    expect(response.status).toBe(200);
  });
});
