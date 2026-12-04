import { beforeEach, describe, expect, it, vi } from "vitest";

import { WorkflowRunNotFoundError } from "#compiled/@workflow/errors/index.js";
import { stampForwardedBy } from "#channel/forwarded-principal.js";
import type { RouteHandlerArgs } from "#channel/routes.js";
import type { SessionAuthContext } from "#channel/types.js";
import { registerInProcessRun } from "#execution/hosts.js";
import {
  MAX_JOINED_SESSION_READERS,
  SESSION_JOINED_READERS_NAMESPACE,
  SESSION_READERS_ATTRIBUTE,
  sessionReadersAttribute,
} from "#execution/session-readers.js";
import { eveChannel } from "#eve-channel/index.js";
import type { EveChannelConfig } from "#eve-channel/types.js";
import { localDev } from "#public/channels/auth.js";
import {
  EVE_DESCENDANT_STREAM_ROUTE_PATTERN,
  EVE_SESSION_ROUTE_PATTERN,
  EVE_SESSION_STREAM_ROUTE_PATTERN,
  EVE_SUBAGENT_STREAM_ROUTE_PATTERN,
} from "#protocol/routes.js";
import { mockAgentRouteArgs } from "#internal/testing/mocks/mock-route-args.js";
import { mockChannelContext } from "#internal/testing/mocks/mock-channel-operations.js";

const world = vi.hoisted(() => ({
  get: vi.fn(),
  streams: new Map<string, string[]>(),
  writes: 0,
}));
vi.mock("#internal/workflow/runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#internal/workflow/runtime.js")>()),
  getWorld: async () => ({ runs: { get: world.get } }),
  getRun: (runId: string) => ({
    getReadable: ({ namespace }: { namespace: string }) => {
      const chunks = [...(world.streams.get(`${runId}:${namespace}`) ?? [])];
      return Object.assign(
        new ReadableStream<string>({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(chunk);
          },
        }),
        { getTailIndex: async () => chunks.length - 1 },
      );
    },
    getWritable: ({ namespace }: { namespace: string }) =>
      new WritableStream<string>({
        async write(chunk) {
          await Promise.resolve();
          world.writes += 1;
          const name = `${runId}:${namespace}`;
          world.streams.set(name, [...(world.streams.get(name) ?? []), chunk]);
        },
      }),
  }),
}));

const alice = user("alice");
const bob = user("bob");
const carol = user("carol");
const router: SessionAuthContext = {
  attributes: {},
  authenticator: "oidc",
  issuer: "https://oidc.vercel.com/acme",
  principalId: "owner:acme:project:router:environment:production",
  principalType: "service",
};

const deployment: SessionAuthContext = {
  attributes: {},
  authenticator: "oidc",
  issuer: "https://oidc.vercel.com/acme",
  principalId: "owner:acme:project:agent:environment:production",
  principalType: "runtime",
};

const STREAM = EVE_SESSION_STREAM_ROUTE_PATTERN;
const DESCENDANTS = EVE_DESCENDANT_STREAM_ROUTE_PATTERN;
const SUBAGENT = EVE_SUBAGENT_STREAM_ROUTE_PATTERN;

function user(name: string): SessionAuthContext {
  return {
    attributes: {},
    authenticator: "oidc",
    issuer: "https://oidc.vercel.com/acme",
    principalId: name,
    principalType: "user",
    subject: name,
  };
}

function runRecordedFor(input: Parameters<typeof sessionReadersAttribute>[0]) {
  world.get.mockResolvedValue({
    attributes: { [SESSION_READERS_ATTRIBUTE]: sessionReadersAttribute(input) },
  });
}

function joinedReaders(): readonly string[] {
  return world.streams.get(`session:${SESSION_JOINED_READERS_NAMESPACE}`) ?? [];
}

beforeEach(() => {
  world.get.mockReset();
  world.streams.clear();
  world.writes = 0;
});

describe("session stream access", () => {
  it.each([STREAM, DESCENDANTS, SUBAGENT])(
    "answers %s as not found when another principal created the session",
    async (path) => {
      runRecordedFor({ auth: alice, audienceAuth: alice });
      const { response, attached } = await read(bob, path);
      expect(response.status).toBe(404);
      expect(attached).toEqual([]);
    },
  );

  it.each([STREAM, DESCENDANTS, SUBAGENT])("lets the creating principal read %s", async (path) => {
    runRecordedFor({ auth: alice, audienceAuth: alice });
    const { attached } = await read(alice, path);
    expect(attached.length).toBeGreaterThan(0);
  });

  it("lets a trusted forwarder read a session it created for a forwarded user", async () => {
    runRecordedFor({ auth: alice, audienceAuth: router, initiatorAuth: alice });
    expect((await read(router, STREAM)).attached).toEqual(["session"]);
    expect((await read(alice, STREAM)).attached).toEqual(["session"]);
    expect((await read(bob, STREAM)).response.status).toBe(404);
  });

  it("checks sessions hosted in this process", async () => {
    const unregister = registerInProcessRun("session", () => ({
      attributes: { [SESSION_READERS_ATTRIBUTE]: sessionReadersAttribute({ auth: alice }) },
      createdAt: new Date(),
      joinedReaders: [],
      runId: "session",
      status: "running",
    }));
    try {
      expect((await read(alice, STREAM)).attached).toEqual(["session"]);
      expect((await read(bob, STREAM)).response.status).toBe(404);
      expect(world.get).not.toHaveBeenCalled();
    } finally {
      unregister();
    }
  });

  it("refuses every remote caller for a session recorded with no principal", async () => {
    runRecordedFor({ auth: null });
    expect((await read(alice, STREAM)).response.status).toBe(404);
    expect((await read(router, STREAM)).response.status).toBe(404);
  });

  it.each([STREAM, DESCENDANTS, SUBAGENT])(
    "lets the deployment's own runtime principal read %s of any session",
    async (path) => {
      runRecordedFor({ auth: alice, audienceAuth: alice });
      expect((await read(deployment, path)).attached.length).toBeGreaterThan(0);
      expect((await read(router, path)).response.status).toBe(404);
      runRecordedFor({ auth: null });
      expect((await read(deployment, path)).attached.length).toBeGreaterThan(0);
    },
  );

  it("keeps sessions started before readers were recorded readable", async () => {
    world.get.mockResolvedValue({ attributes: {} });
    expect((await read(bob, STREAM)).attached).toEqual(["session"]);
  });

  it("leaves an unknown session to the stream's own not-found handling", async () => {
    world.get.mockRejectedValue(new WorkflowRunNotFoundError("session"));
    expect((await read(bob, STREAM)).attached).toEqual(["session"]);
  });

  it("lets local development read any session", async () => {
    vi.stubEnv("EVE_DEV", "1");
    try {
      runRecordedFor({ auth: alice, audienceAuth: alice });
      expect((await request({ auth: localDev() }, "GET", STREAM)).attached).toEqual(["session"]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("fails closed with a retryable 503 when access can't be checked", async () => {
    world.get.mockRejectedValue(new Error("backend down"));
    const { response, attached } = await read(alice, STREAM);
    expect(response.status).toBe(503);
    expect(attached).toEqual([]);
  });
});

describe("principals who join a session", () => {
  it.each([STREAM, DESCENDANTS, SUBAGENT])(
    "lets a principal who sends to the session read %s afterwards",
    async (path) => {
      runRecordedFor({ auth: alice, audienceAuth: alice });
      expect((await read(bob, path)).response.status).toBe(404);
      expect((await send(bob)).response.status).toBe(202);
      expect((await read(bob, path)).attached.length).toBeGreaterThan(0);
      expect((await read(carol, path)).response.status).toBe(404);
    },
  );

  it("records each joining principal once and never the creators", async () => {
    runRecordedFor({ auth: alice, audienceAuth: alice });
    await send(alice);
    await send(bob);
    await send(bob);
    expect(world.writes).toBe(1);
    expect(joinedReaders()).toHaveLength(1);
  });

  it("does not make a principal a reader when it only answers", async () => {
    runRecordedFor({ auth: alice, audienceAuth: alice });
    const answered = await request({ auth: () => bob }, "POST", EVE_SESSION_ROUTE_PATTERN, {
      answers: [{ interactionId: "made-up", optionId: "approve" }],
    });
    expect(answered.response.ok).toBe(true);
    expect(world.writes).toBe(0);
    expect((await read(bob, STREAM)).response.status).toBe(404);
  });

  it("does not record the deployment's own runtime principal when it sends", async () => {
    runRecordedFor({ auth: alice, audienceAuth: alice });
    await send(deployment);
    expect(world.writes).toBe(0);
  });

  it("lets the forwarder and the forwarded principal read after a forwarded send", async () => {
    runRecordedFor({ auth: alice, audienceAuth: alice });
    const forwardedPrincipal = { current: carol };
    const sent = await send(router, { forwardedPrincipal, trustedForwarders: () => true });
    expect(sent.response.status).toBe(202);
    expect((await read(router, STREAM)).attached).toEqual(["session"]);
    const forwardedCarol = stampForwardedBy(carol, router.principalId);
    expect((await read(forwardedCarol, STREAM)).attached).toEqual(["session"]);
  });

  it("lets a late joiner read a session hosted in this process", async () => {
    const joined: string[] = [];
    const unregister = registerInProcessRun("session", () => ({
      attributes: { [SESSION_READERS_ATTRIBUTE]: sessionReadersAttribute({ auth: alice }) },
      createdAt: new Date(),
      joinedReaders: joined,
      runId: "session",
      status: "running",
    }));
    try {
      expect((await send(bob)).response.status).toBe(202);
      expect((await read(bob, STREAM)).attached).toEqual(["session"]);
      expect(joined).toHaveLength(1);
    } finally {
      unregister();
    }
  });

  it("admits many joining principals up to the limit and rejects the next one", async () => {
    runRecordedFor({ auth: alice, audienceAuth: alice });
    const joiners = Array.from({ length: MAX_JOINED_SESSION_READERS }, (_, index) =>
      user(`member-${index}`),
    );
    for (const joiner of joiners) expect((await send(joiner)).response.status).toBe(202);
    for (const joiner of [alice, joiners[0]!, joiners.at(-1)!]) {
      expect((await read(joiner, STREAM)).attached).toEqual(["session"]);
    }

    const late = await send(carol);
    expect(late.response.status).toBe(409);
    expect(await late.response.json()).toMatchObject({ code: "session_readers_full" });
    expect(late.sent).toEqual([]);
    expect((await read(carol, STREAM)).response.status).toBe(404);
    expect((await send(joiners[3]!)).response.status).toBe(202);
    expect((await send(alice)).response.status).toBe(202);
  });

  it("rejects a principal whose concurrent join landed past the limit", async () => {
    runRecordedFor({ auth: alice });
    world.streams.set(
      `session:${SESSION_JOINED_READERS_NAMESPACE}`,
      Array.from({ length: MAX_JOINED_SESSION_READERS - 1 }, (_, index) => `key-${index}`),
    );
    const [first, second] = await Promise.all([send(bob), send(carol)]);
    expect([first.response.status, second.response.status].sort()).toEqual([202, 409]);
    const admitted = first.response.status === 202 ? bob : carol;
    const refused = admitted === bob ? carol : bob;
    expect((await read(admitted, STREAM)).attached).toEqual(["session"]);
    expect((await read(refused, STREAM)).response.status).toBe(404);
  });

  it("fails the send with a retryable 503 when the join can't be recorded", async () => {
    world.get.mockRejectedValue(new Error("backend down"));
    const { response, sent } = await send(bob);
    expect(response.status).toBe(503);
    expect(sent).toEqual([]);
  });
});

async function read(caller: SessionAuthContext, path: string) {
  return await request({ auth: () => caller }, "GET", path);
}

async function send(
  caller: SessionAuthContext,
  options: {
    readonly forwardedPrincipal?: unknown;
    readonly trustedForwarders?: EveChannelConfig["trustedForwarders"];
  } = {},
) {
  return await request(
    { auth: () => caller, trustedForwarders: options.trustedForwarders },
    "POST",
    EVE_SESSION_ROUTE_PATTERN,
    {
      message: "hello",
      ...(options.forwardedPrincipal !== undefined && {
        forwardedPrincipal: options.forwardedPrincipal,
      }),
    },
  );
}

async function request(
  config: EveChannelConfig,
  method: "GET" | "POST",
  path: string,
  body?: Record<string, unknown>,
): Promise<{
  readonly attached: string[];
  readonly response: Response;
  readonly sent: string[];
}> {
  const route = eveChannel(config).routes!.find(
    (candidate) => candidate.method === method && candidate.path === path,
  )!;
  const attached: string[] = [];
  const sent: string[] = [];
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
        send: async () => {
          sent.push(id);
          return { deliveryId: "delivery", sessionId: id, status: "accepted" };
        },
        respond: async () => ({ deliveryId: "delivery", sessionId: id, status: "accepted" }),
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
  const init =
    body === undefined
      ? { method }
      : { body: JSON.stringify(body), headers: { "content-type": "application/json" }, method };
  const response = (await route.handler(new Request(url, init), args)) as Response;
  return { attached, response, sent };
}
