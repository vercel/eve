import { beforeEach, describe, expect, it, vi } from "vitest";

import { WorkflowRunNotFoundError } from "#compiled/@workflow/errors/index.js";
import type { RouteHandlerArgs } from "#channel/routes.js";
import type { SessionAuthContext } from "#channel/types.js";
import { registerInProcessRun } from "#execution/hosts.js";
import { SESSION_READERS_ATTRIBUTE, sessionReadersAttribute } from "#execution/session-readers.js";
import { eveChannel } from "#eve-channel/index.js";
import type { EveChannelConfig } from "#eve-channel/types.js";
import { localDev } from "#public/channels/auth.js";
import {
  EVE_DESCENDANT_STREAM_ROUTE_PATTERN,
  EVE_SESSION_STREAM_ROUTE_PATTERN,
  EVE_SUBAGENT_STREAM_ROUTE_PATTERN,
} from "#protocol/routes.js";
import { mockAgentRouteArgs } from "#internal/testing/mocks/mock-route-args.js";
import { mockChannelContext } from "#internal/testing/mocks/mock-channel-operations.js";

const world = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("#internal/workflow/runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#internal/workflow/runtime.js")>()),
  getWorld: async () => ({ runs: { get: world.get } }),
}));

const alice: SessionAuthContext = {
  attributes: {},
  authenticator: "oidc",
  issuer: "https://oidc.vercel.com/acme",
  principalId: "alice",
  principalType: "user",
  subject: "alice",
};
const bob: SessionAuthContext = { ...alice, principalId: "bob", subject: "bob" };
const router: SessionAuthContext = {
  attributes: {},
  authenticator: "oidc",
  issuer: "https://oidc.vercel.com/acme",
  principalId: "owner:acme:project:router:environment:production",
  principalType: "service",
};

const STREAM = EVE_SESSION_STREAM_ROUTE_PATTERN;
const DESCENDANTS = EVE_DESCENDANT_STREAM_ROUTE_PATTERN;
const SUBAGENT = EVE_SUBAGENT_STREAM_ROUTE_PATTERN;

function runRecordedFor(input: Parameters<typeof sessionReadersAttribute>[0]) {
  world.get.mockResolvedValue({
    attributes: { [SESSION_READERS_ATTRIBUTE]: sessionReadersAttribute(input) },
  });
}

beforeEach(() => {
  world.get.mockReset();
});

describe("session stream access", () => {
  it.each([STREAM, DESCENDANTS, SUBAGENT])(
    "answers %s as not found when another principal created the session",
    async (path) => {
      runRecordedFor({ auth: alice, audienceAuth: alice });
      const { response, attached } = await request({ auth: () => bob }, path);
      expect(response.status).toBe(404);
      expect(attached).toEqual([]);
    },
  );

  it.each([STREAM, DESCENDANTS, SUBAGENT])("lets the creating principal read %s", async (path) => {
    runRecordedFor({ auth: alice, audienceAuth: alice });
    const { attached } = await request({ auth: () => alice }, path);
    expect(attached.length).toBeGreaterThan(0);
  });

  it("lets a trusted forwarder read a session it created for a forwarded user", async () => {
    runRecordedFor({ auth: alice, audienceAuth: router, initiatorAuth: alice });
    expect((await request({ auth: () => router }, STREAM)).attached).toEqual(["session"]);
    expect((await request({ auth: () => alice }, STREAM)).attached).toEqual(["session"]);
    expect((await request({ auth: () => bob }, STREAM)).response.status).toBe(404);
  });

  it("checks sessions hosted in this process", async () => {
    const unregister = registerInProcessRun("session", () => ({
      attributes: { [SESSION_READERS_ATTRIBUTE]: sessionReadersAttribute({ auth: alice }) },
      createdAt: new Date(),
      runId: "session",
      status: "running",
    }));
    try {
      expect((await request({ auth: () => alice }, STREAM)).attached).toEqual(["session"]);
      expect((await request({ auth: () => bob }, STREAM)).response.status).toBe(404);
      expect(world.get).not.toHaveBeenCalled();
    } finally {
      unregister();
    }
  });

  it("refuses every remote caller for a session recorded with no principal", async () => {
    runRecordedFor({ auth: null });
    expect((await request({ auth: () => alice }, STREAM)).response.status).toBe(404);
  });

  it("keeps sessions started before readers were recorded readable", async () => {
    world.get.mockResolvedValue({ attributes: {} });
    expect((await request({ auth: () => bob }, STREAM)).attached).toEqual(["session"]);
  });

  it("leaves an unknown session to the stream's own not-found handling", async () => {
    world.get.mockRejectedValue(new WorkflowRunNotFoundError("session"));
    expect((await request({ auth: () => bob }, STREAM)).attached).toEqual(["session"]);
  });

  it("lets local development read any session", async () => {
    vi.stubEnv("EVE_DEV", "1");
    try {
      runRecordedFor({ auth: alice, audienceAuth: alice });
      expect((await request({ auth: localDev() }, STREAM)).attached).toEqual(["session"]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("fails closed with a retryable 503 when access can't be checked", async () => {
    world.get.mockRejectedValue(new Error("backend down"));
    const { response, attached } = await request({ auth: () => alice }, STREAM);
    expect(response.status).toBe(503);
    expect(attached).toEqual([]);
  });
});

async function request(
  config: EveChannelConfig,
  path: string,
): Promise<{ readonly attached: string[]; readonly response: Response }> {
  const route = eveChannel(config).routes!.find(
    (candidate) => candidate.method === "GET" && candidate.path === path,
  )!;
  const attached: string[] = [];
  const args = {
    ...mockAgentRouteArgs(),
    ...mockChannelContext(() => {
      throw new Error("Unexpected channel dispatch.");
    }),
    params: {
      sessionId: "session",
      parentSessionId: "session",
      callId: "call",
      childSessionId: "child",
    },
    waitUntil: () => undefined,
    requestIp: "127.0.0.1",
    attachSession: (id: string) => {
      attached.push(id);
      return {
        id,
        getLineStream: async () => new ReadableStream({ start: (c) => c.close() }),
        getStreamTailIndex: async () => -1,
      } as never;
    },
    to: () => {
      throw new Error("Unexpected remote dispatch.");
    },
  } satisfies RouteHandlerArgs;
  const url = new URL("http://localhost" + path);
  if (path === DESCENDANTS) {
    url.searchParams.set("children", JSON.stringify([{ position: 0, sessionId: "child" }]));
  }
  const response = (await route.handler(new Request(url), args)) as Response;
  return { attached, response };
}
