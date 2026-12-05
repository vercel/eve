import { beforeEach, describe, expect, it, vi } from "vitest";

import { WorkflowRunNotFoundError } from "#compiled/@workflow/errors/index.js";
import { SessionNotActiveError } from "#channel/session-not-active-error.js";
import type { RouteHandlerArgs } from "#channel/routes.js";
import type { SessionAuthContext } from "#channel/types.js";
import { registerInProcessRun } from "#execution/hosts.js";
import {
  MAX_SESSION_GRANTS,
  SESSION_GRANTS_NAMESPACE,
  SESSION_MEMBERS_ATTRIBUTE,
  sessionMembersAttribute,
} from "#execution/session-members.js";
import { eveChannel } from "#eve-channel/index.js";
import { invocationOwnerKey } from "#internal/invocation/metadata.js";
import type { EveChannelConfig } from "#eve-channel/types.js";
import { localDev } from "#public/channels/auth.js";
import {
  EVE_DESCENDANT_STREAM_ROUTE_PATTERN,
  EVE_SESSION_CANCEL_ROUTE_PATTERN,
  EVE_SESSION_CLEAR_ROUTE_PATTERN,
  EVE_SESSION_COMPACT_ROUTE_PATTERN,
  EVE_SESSION_END_ROUTE_PATTERN,
  EVE_SESSION_RESET_ROUTE_PATTERN,
  EVE_SESSION_ROUTE_PATTERN,
  EVE_SESSION_STREAM_ROUTE_PATTERN,
  EVE_SESSION_STUBS_ROUTE_PATTERN,
  EVE_SUBAGENT_STREAM_ROUTE_PATTERN,
} from "#protocol/routes.js";
import { mockAgentRouteArgs } from "#internal/testing/mocks/mock-route-args.js";
import { mockChannelContext } from "#internal/testing/mocks/mock-channel-operations.js";

const world = vi.hoisted(() => ({
  get: vi.fn(),
  streams: new Map<string, string[]>(),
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
const deployment: SessionAuthContext = { ...router, principalType: "runtime" };

const STREAM = EVE_SESSION_STREAM_ROUTE_PATTERN;
const DESCENDANTS = EVE_DESCENDANT_STREAM_ROUTE_PATTERN;
const SUBAGENT = EVE_SUBAGENT_STREAM_ROUTE_PATTERN;
const MESSAGE = { message: "hello" };
const ANSWER = { answers: [{ interactionId: "approval", optionId: "approve" }] };

const SESSION_NOT_FOUND = { status: 404, body: { error: "Session not found.", ok: false } };
const SESSION_NOT_ACTIVE = { status: 409, body: { code: "session_not_active", ok: false } };

const ROUTES: readonly {
  readonly name: string;
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly body?: Record<string, unknown>;
  readonly unavailable: { readonly status: number; readonly body: Record<string, unknown> };
}[] = [
  { name: "stream", method: "GET", path: STREAM, unavailable: SESSION_NOT_FOUND },
  {
    name: "descendant stream",
    method: "GET",
    path: DESCENDANTS,
    unavailable: { status: 404, body: { code: "descendant_unavailable" } },
  },
  {
    name: "subagent stream",
    method: "GET",
    path: SUBAGENT,
    unavailable: { status: 404, body: { error: "Subagent stream not found." } },
  },
  {
    name: "stubs",
    method: "GET",
    path: EVE_SESSION_STUBS_ROUTE_PATTERN,
    unavailable: SESSION_NOT_FOUND,
  },
  {
    name: "send",
    method: "POST",
    path: EVE_SESSION_ROUTE_PATTERN,
    body: MESSAGE,
    unavailable: SESSION_NOT_ACTIVE,
  },
  {
    name: "answer",
    method: "POST",
    path: EVE_SESSION_ROUTE_PATTERN,
    body: ANSWER,
    unavailable: SESSION_NOT_ACTIVE,
  },
  {
    name: "prepare",
    method: "POST",
    path: EVE_SESSION_ROUTE_PATTERN,
    body: {},
    unavailable: { status: 200, body: { ok: true, status: "no_active_session" } },
  },
  ...[
    ["cancel", EVE_SESSION_CANCEL_ROUTE_PATTERN],
    ["compact", EVE_SESSION_COMPACT_ROUTE_PATTERN],
    ["clear", EVE_SESSION_CLEAR_ROUTE_PATTERN],
    ["end", EVE_SESSION_END_ROUTE_PATTERN],
    ["reset", EVE_SESSION_RESET_ROUTE_PATTERN],
  ].map(([name, path]) => ({
    name: name!,
    method: "POST" as const,
    path: path!,
    body: {},
    unavailable: SESSION_NOT_ACTIVE,
  })),
];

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

function createdBy(input: Parameters<typeof sessionMembersAttribute>[0]) {
  world.get.mockResolvedValue({
    attributes: { [SESSION_MEMBERS_ATTRIBUTE]: sessionMembersAttribute(input) },
  });
}

function grantedKeys(): readonly string[] {
  return world.streams.get(`session:${SESSION_GRANTS_NAMESPACE}`) ?? [];
}

beforeEach(() => {
  world.get.mockReset();
  world.streams.clear();
});

describe("session access", () => {
  it.each(ROUTES)(
    "answers $name from a non-member the way it answers an unknown session",
    async ({ method, path, body, unavailable }) => {
      createdBy({ auth: alice, audienceAuth: alice });
      const { response, attached, dispatched } = await request(
        { auth: () => ({ ...bob, allowToolStubs: true }) },
        method,
        path,
        body,
      );
      expect(response.status).toBe(unavailable.status);
      expect(await response.json()).toMatchObject(unavailable.body);
      expect(attached).toEqual([]);
      expect(dispatched).toEqual([]);
    },
  );

  it.each(ROUTES.filter((route) => route.name !== "stubs"))(
    "lets the creating principal use $name",
    async ({ method, path, body }) => {
      createdBy({ auth: alice, audienceAuth: alice });
      const { attached } = await request({ auth: () => alice }, method, path, body);
      expect(attached.length).toBeGreaterThan(0);
    },
  );

  it("lets a trusted forwarder and the user it created a session for use it", async () => {
    createdBy({ auth: alice, audienceAuth: router, initiatorAuth: alice });
    expect((await read(router)).attached).toEqual(["session"]);
    expect((await read(alice)).attached).toEqual(["session"]);
    expect((await read(bob)).response.status).toBe(404);
  });

  it("checks sessions hosted in this process", async () => {
    const unregister = registerInProcessRun("session", () => ({
      attributes: { [SESSION_MEMBERS_ATTRIBUTE]: sessionMembersAttribute({ auth: alice }) },
      createdAt: new Date(),
      runId: "session",
      sessionGrants: [],
      status: "running",
    }));
    try {
      expect((await read(alice)).attached).toEqual(["session"]);
      expect((await read(bob)).response.status).toBe(404);
      expect(world.get).not.toHaveBeenCalled();
    } finally {
      unregister();
    }
  });

  it("refuses every remote caller for a session recorded with no principal", async () => {
    createdBy({ auth: null });
    expect((await read(alice)).response.status).toBe(404);
    expect((await read(router)).response.status).toBe(404);
  });

  it.each([STREAM, DESCENDANTS, SUBAGENT])(
    "lets the deployment's own runtime principal read %s of any session",
    async (path) => {
      createdBy({ auth: alice, audienceAuth: alice });
      expect((await read(deployment, path)).attached.length).toBeGreaterThan(0);
      createdBy({ auth: null });
      expect((await read(deployment, path)).attached.length).toBeGreaterThan(0);
    },
  );

  it("treats runtime and local-dev principals from other authenticators as ordinary callers", async () => {
    createdBy({ auth: alice });
    for (const impostor of [
      { ...bob, authenticator: "custom", principalType: "runtime" },
      { ...bob, authenticator: "custom", principalType: "local-dev" },
    ]) {
      expect((await read(impostor)).response.status).toBe(404);
    }
  });

  it("lets local development use any session", async () => {
    vi.stubEnv("EVE_DEV", "1");
    try {
      createdBy({ auth: alice, audienceAuth: alice });
      expect((await request({ auth: localDev() }, "GET", STREAM)).attached).toEqual(["session"]);
      expect(
        (await request({ auth: localDev() }, "POST", EVE_SESSION_ROUTE_PATTERN, MESSAGE))
          .dispatched,
      ).toEqual(["send"]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("enforces the creators recorded in $eve.session_readers", async () => {
    world.get.mockResolvedValue({
      attributes: { "$eve.session_readers": invocationOwnerKey(alice) },
    });
    expect((await read(alice)).attached).toEqual(["session"]);
    expect((await read(bob)).response.status).toBe(404);
  });

  it("ignores principals that an earlier revision recorded for sending", async () => {
    createdBy({ auth: alice });
    world.streams.set("session:eve.session-readers", [invocationOwnerKey(bob)]);
    expect((await read(bob)).response.status).toBe(404);
    expect((await send(bob)).dispatched).toEqual([]);
  });

  it("keeps sessions started before members were recorded open without consulting sessionAccess", async () => {
    world.get.mockResolvedValue({ attributes: {} });
    const sessionAccess = vi.fn(() => false);
    expect((await read(bob, STREAM, { sessionAccess })).attached).toEqual(["session"]);
    expect((await send(bob, { sessionAccess })).dispatched).toEqual(["send"]);
    expect(sessionAccess).not.toHaveBeenCalled();
  });

  it("leaves an unknown session to the route's own not-found handling", async () => {
    world.get.mockRejectedValue(new WorkflowRunNotFoundError("session"));
    expect((await read(bob)).attached).toEqual(["session"]);
  });

  it("fails closed with a retryable 503 when access can't be checked", async () => {
    world.get.mockRejectedValue(new Error("backend down"));
    const { response, attached } = await read(alice);
    expect(response.status).toBe(503);
    expect(attached).toEqual([]);
  });
});

describe("sessionAccess", () => {
  it("admits a non-member the policy allows, per request", async () => {
    createdBy({ auth: alice, audienceAuth: alice });
    const sessionAccess = vi.fn<NonNullable<EveChannelConfig["sessionAccess"]>>(
      (caller) => caller.principalId === "bob",
    );
    expect((await read(bob, STREAM, { sessionAccess })).attached).toEqual(["session"]);
    expect((await send(bob, { sessionAccess })).dispatched).toEqual(["send"]);
    expect((await read(carol, STREAM, { sessionAccess })).response.status).toBe(404);
    expect(sessionAccess).toHaveBeenCalledWith(bob, {
      request: expect.any(Request),
      sessionId: "session",
    });
    expect((await read(bob)).response.status).toBe(404);
    expect(grantedKeys()).toEqual([]);
  });

  it("is not consulted for members", async () => {
    createdBy({ auth: alice });
    const sessionAccess = vi.fn(() => false);
    expect((await read(alice, STREAM, { sessionAccess })).attached).toEqual(["session"]);
    expect(sessionAccess).not.toHaveBeenCalled();
  });

  it("answers 500 when the policy throws", async () => {
    createdBy({ auth: alice });
    const sessionAccess = () => {
      throw new Error("policy down");
    };
    const { response, attached } = await read(bob, STREAM, { sessionAccess });
    expect(response.status).toBe(500);
    expect(attached).toEqual([]);
  });
});

describe("forwarded principals", () => {
  const trustedForwarders = () => true;

  it("lets a member forwarder admit the principal it forwards once the message is accepted", async () => {
    createdBy({ auth: alice, audienceAuth: router });
    const sent = await send(router, { forwardedPrincipal: { current: carol }, trustedForwarders });
    expect(sent.dispatched).toEqual(["send"]);
    expect((await read(carol)).attached).toEqual(["session"]);
    expect((await read(bob)).response.status).toBe(404);
  });

  it("lets a trusted forwarder speak for a member it isn't itself", async () => {
    createdBy({ auth: alice });
    const sent = await send(router, { forwardedPrincipal: { current: alice }, trustedForwarders });
    expect(sent.dispatched).toEqual(["send"]);
    expect((await read(router)).response.status).toBe(404);
    expect(grantedKeys()).toEqual([]);
  });

  it("refuses a non-member forwarder speaking for a non-member", async () => {
    createdBy({ auth: alice });
    const sent = await send(router, { forwardedPrincipal: { current: carol }, trustedForwarders });
    expect(sent.response.status).toBe(409);
    expect(sent.dispatched).toEqual([]);
  });

  it("records nothing when the session refuses the message", async () => {
    createdBy({ auth: alice, audienceAuth: router });
    const sent = await send(router, {
      forwardedPrincipal: { current: carol },
      trustedForwarders,
      sendError: new SessionNotActiveError(),
    });
    expect(sent.response.status).toBe(409);
    expect(grantedKeys()).toEqual([]);
    expect((await read(carol)).response.status).toBe(404);
  });

  it("records nothing for a forwarder admitted only by sessionAccess", async () => {
    createdBy({ auth: alice });
    const sent = await send(router, {
      forwardedPrincipal: { current: carol },
      sessionAccess: () => true,
      trustedForwarders,
    });
    expect(sent.dispatched).toEqual(["send"]);
    expect(grantedKeys()).toEqual([]);
  });

  it("counts one principal once however many times it is admitted", async () => {
    createdBy({ auth: alice, audienceAuth: router });
    world.streams.set(
      `session:${SESSION_GRANTS_NAMESPACE}`,
      Array.from({ length: MAX_SESSION_GRANTS - 2 }, (_, index) => `key-${index}`),
    );
    const forward = (current: SessionAuthContext) =>
      send(router, { forwardedPrincipal: { current }, trustedForwarders });
    const sends = await Promise.all([forward(carol), forward(carol), forward(carol)]);
    expect(sends.map((sent) => sent.dispatched)).toEqual([["send"], ["send"], ["send"]]);
    expect((await read(carol)).attached).toEqual(["session"]);

    expect((await forward(bob)).dispatched).toEqual(["send"]);
    expect((await read(bob)).attached).toEqual(["session"]);
    expect((await forward(carol)).dispatched).toEqual(["send"]);

    const full = await forward(user("dave"));
    expect(full.response.status).toBe(409);
    expect(await full.response.json()).toMatchObject({ code: "session_members_full" });
    expect(full.dispatched).toEqual([]);
  });

  it("records only one of two new principals that race for the last place", async () => {
    createdBy({ auth: alice, audienceAuth: router });
    world.streams.set(
      `session:${SESSION_GRANTS_NAMESPACE}`,
      Array.from({ length: MAX_SESSION_GRANTS - 1 }, (_, index) => `key-${index}`),
    );
    await Promise.all(
      [bob, carol].map((current) =>
        send(router, { forwardedPrincipal: { current }, trustedForwarders }),
      ),
    );
    const readable = await Promise.all(
      [bob, carol].map(async (caller) => (await read(caller)).attached.length > 0),
    );
    expect(readable.filter(Boolean)).toHaveLength(1);
  });
});

async function read(
  caller: SessionAuthContext,
  path = STREAM,
  config: Omit<EveChannelConfig, "auth"> = {},
) {
  return await request({ ...config, auth: () => caller }, "GET", path);
}

async function send(
  caller: SessionAuthContext,
  options: Omit<EveChannelConfig, "auth"> & {
    readonly forwardedPrincipal?: unknown;
    readonly sendError?: Error;
  } = {},
) {
  const { forwardedPrincipal, sendError, ...config } = options;
  return await request(
    { ...config, auth: () => caller },
    "POST",
    EVE_SESSION_ROUTE_PATTERN,
    { ...MESSAGE, ...(forwardedPrincipal !== undefined && { forwardedPrincipal }) },
    sendError,
  );
}

async function request(
  config: EveChannelConfig,
  method: "GET" | "POST",
  path: string,
  body?: Record<string, unknown>,
  sendError?: Error,
): Promise<{
  readonly attached: string[];
  readonly dispatched: string[];
  readonly response: Response;
}> {
  const route = eveChannel(config).routes!.find(
    (candidate) => candidate.method === method && candidate.path === path,
  )!;
  const attached: string[] = [];
  const dispatched: string[] = [];
  const receipt = (operation: string) => async () => {
    if (operation === "send" && sendError !== undefined) throw sendError;
    dispatched.push(operation);
    return operation === "prewarm"
      ? { status: "ready" }
      : { deliveryId: "delivery", sessionId: "session", status: "accepted" };
  };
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
        ...Object.fromEntries(
          ["send", "respond", "prewarm", "cancel", "compact", "clear", "end"].map((operation) => [
            operation,
            receipt(operation),
          ]),
        ),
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
  return { attached, dispatched, response };
}
