import { beforeEach, describe, expect, it, vi } from "vitest";

import { RunExpiredError, WorkflowRunNotFoundError, WorkflowWorldError } from "@workflow/errors";
import type { RouteHandlerArgs } from "#channel/routes.js";
import type { SessionAuthContext } from "#channel/types.js";
import { EVE_TYPE_ATTRIBUTE, EVE_VERSION_ATTRIBUTE } from "#execution/eve-workflow-attributes.js";
import { registerInProcessRun, registerSessionLineStore } from "#execution/hosts.js";
import { linesOf } from "#protocol/session-lines.js";
import { SESSION_AGENT_ATTRIBUTE, bindRequestToAgent } from "#execution/request-agent.js";
import {
  SESSION_MEMBERS_ATTRIBUTE,
  sessionAddressAttributes,
  sessionMembersAttribute,
} from "#execution/session-members.js";
import { eveChannel } from "#eve-channel/index.js";
import type { EveChannelConfig } from "#eve-channel/types.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import { localDev } from "#channels/auth.js";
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
import { mockAgentRouteArgs } from "#testing/mocks/mock-route-args.js";
import { mockChannelContext } from "#testing/mocks/mock-channel-operations.js";

const world = vi.hoisted(() => ({
  get: vi.fn(),
}));
vi.mock("#hosts/workflow/runtime/runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#hosts/workflow/runtime/runtime.js")>()),
  getWorld: async () => ({ runs: { get: world.get } }),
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

function createdBy(
  input: Parameters<typeof sessionMembersAttribute>[0],
  agent?: string,
  continuationToken?: string,
) {
  world.get.mockResolvedValue({
    attributes: {
      [SESSION_MEMBERS_ATTRIBUTE]: sessionMembersAttribute(input),
      ...sessionAddressAttributes(continuationToken),
      ...(agent !== undefined && { [SESSION_AGENT_ATTRIBUTE]: agent }),
    },
  });
}

function servedBy(agent: string | undefined) {
  return (request: Request) => bindRequestToAgent(request, agent);
}

beforeEach(() => {
  world.get.mockReset();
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

  it.each(["session", "subagent"] as const)(
    "keeps positively old pre-release %s runs open without consulting sessionAccess",
    async (type) => {
      world.get.mockResolvedValue({
        attributes: { [EVE_TYPE_ATTRIBUTE]: type, [EVE_VERSION_ATTRIBUTE]: "1.8.0" },
      });
      const sessionAccess = vi.fn(() => false);
      expect((await read(bob, STREAM, { sessionAccess })).attached).toEqual(["session"]);
      expect((await send(bob, { sessionAccess })).dispatched).toEqual(["send"]);
      expect(sessionAccess).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      "current version missing the attribute",
      {
        attributes: {
          [EVE_TYPE_ATTRIBUTE]: "session",
          [EVE_VERSION_ATTRIBUTE]: resolveInstalledPackageInfo().version,
        },
      },
    ],
    [
      "release version missing the attribute",
      {
        attributes: {
          [EVE_TYPE_ATTRIBUTE]: "session",
          [EVE_VERSION_ATTRIBUTE]: "1.10.0",
        },
      },
    ],
    [
      "prerelease of the members release missing the attribute",
      {
        attributes: {
          [EVE_TYPE_ATTRIBUTE]: "session",
          [EVE_VERSION_ATTRIBUTE]: "1.10.0-canary.1",
        },
      },
    ],
    [
      "future version missing the attribute",
      {
        attributes: {
          [EVE_TYPE_ATTRIBUTE]: "session",
          [EVE_VERSION_ATTRIBUTE]: "2.0.0",
        },
      },
    ],
    ["missing version attribute", { attributes: { [EVE_TYPE_ATTRIBUTE]: "session" } }],
    [
      "unrecognized version attribute",
      { attributes: { [EVE_TYPE_ATTRIBUTE]: "session", [EVE_VERSION_ATTRIBUTE]: "unknown" } },
    ],
    ["empty attributes", { attributes: {} }],
    [
      "non-session workflow with an old version",
      { attributes: { [EVE_TYPE_ATTRIBUTE]: "timeout", [EVE_VERSION_ATTRIBUTE]: "1.8.0" } },
    ],
    [
      "expired pre-release session",
      {
        attributes: { [EVE_TYPE_ATTRIBUTE]: "session", [EVE_VERSION_ATTRIBUTE]: "1.8.0" },
        expiredAt: new Date(Date.now() - 1_000),
      },
    ],
  ])("denies %s instead of treating it as legacy", async (_label, run) => {
    world.get.mockResolvedValue(run);
    const sessionAccess = vi.fn(() => true);
    const readResult = await read(bob, STREAM, { sessionAccess });
    expect(readResult.response.status).toBe(404);
    expect(readResult.attached).toEqual([]);
    const sendResult = await send(bob, { sessionAccess });
    expect(sendResult.response.status).toBe(409);
    expect(sendResult.dispatched).toEqual([]);
    expect(sessionAccess).not.toHaveBeenCalled();
  });

  it("denies an in-process run that is missing the members attribute", async () => {
    const unregister = registerInProcessRun("session", () => ({
      attributes: { [EVE_TYPE_ATTRIBUTE]: "session", [EVE_VERSION_ATTRIBUTE]: "1.8.0" },
      createdAt: new Date(),
      runId: "session",
      status: "running",
    }));
    try {
      const { response, attached } = await read(bob);
      expect(response.status).toBe(404);
      expect(attached).toEqual([]);
    } finally {
      unregister();
    }
  });

  it.each([
    ["not found", new WorkflowRunNotFoundError("session")],
    ["expired", new RunExpiredError("session")],
    ["unsafe entity id", Object.assign(new Error("unsafe"), { name: "UnsafeEntityIdError" })],
    ["bad request", new WorkflowWorldError("bad id", { status: 400 })],
  ])("denies when the run lookup reports %s", async (_label, error) => {
    world.get.mockRejectedValue(error);
    const sessionAccess = vi.fn(() => true);
    const readResult = await read(bob, STREAM, { sessionAccess });
    expect(readResult.response.status).toBe(404);
    expect(readResult.attached).toEqual([]);
    const sendResult = await send(bob, { sessionAccess });
    expect(sendResult.response.status).toBe(409);
    expect(sendResult.dispatched).toEqual([]);
    expect(sessionAccess).not.toHaveBeenCalled();
  });

  it("fails closed with a retryable 503 when access can't be checked", async () => {
    world.get.mockRejectedValue(new Error("backend down"));
    const { response, attached } = await read(alice);
    expect(response.status).toBe(503);
    expect(attached).toEqual([]);
  });
});

describe("sessions of agents served by one deployment", () => {
  it.each(ROUTES.filter((route) => route.name !== "stubs"))(
    "answers $name for another served agent's session the way it answers an unknown session",
    async ({ method, path, body, unavailable }) => {
      createdBy({ auth: alice, audienceAuth: alice }, "ref:private");
      const sessionAccess = vi.fn(() => true);
      const { response, attached, dispatched } = await request(
        { auth: () => alice, sessionAccess },
        method,
        path,
        body,
        servedBy("ref:shared"),
      );
      expect(response.status).toBe(unavailable.status);
      expect(await response.json()).toMatchObject(unavailable.body);
      expect(attached).toEqual([]);
      expect(dispatched).toEqual([]);
      expect(sessionAccess).not.toHaveBeenCalled();
    },
  );

  it("lets a served agent use its own sessions", async () => {
    createdBy({ auth: alice }, "ref:shared");
    const { attached } = await request(
      { auth: () => alice },
      "GET",
      STREAM,
      undefined,
      servedBy("ref:shared"),
    );
    expect(attached).toEqual(["session"]);
  });

  it("keeps a served agent out of sessions recorded before agents were tracked", async () => {
    createdBy({ auth: alice });
    const { response } = await request(
      { auth: () => alice },
      "GET",
      STREAM,
      undefined,
      servedBy("ref:shared"),
    );
    expect(response.status).toBe(404);
  });

  it("lets the deployment's own agent use sessions recorded before agents were tracked", async () => {
    createdBy({ auth: alice });
    const { attached } = await request(
      { auth: () => alice },
      "GET",
      STREAM,
      undefined,
      servedBy(undefined),
    );
    expect(attached).toEqual(["session"]);
  });

  it("keeps the deployment's own agent out of a served agent's sessions", async () => {
    createdBy({ auth: alice }, "ref:private");
    const { response } = await request(
      { auth: () => alice },
      "GET",
      STREAM,
      undefined,
      servedBy(undefined),
    );
    expect(response.status).toBe(404);
  });

  it("keeps pre-1.28 unstamped sessions reachable for their hosted agent while isolating other agents and overrides", async () => {
    const encoded = linesOf(
      [
        {
          data: {
            runtime: { agentId: "alpha", agentName: "alpha", eveVersion: "1.27.0" },
          },
          type: "session.started",
        },
      ],
      "2026-12-24T00:00:00.000Z",
    ).map((line) => new TextEncoder().encode(`${JSON.stringify(line)}\n`));
    const unregister = registerSessionLineStore("session", {
      assertReadable: async () => {},
      readable: (_id, startIndex = 0) =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (const chunk of encoded.slice(startIndex)) controller.enqueue(chunk);
            controller.close();
          },
        }),
      tail: async () => encoded.length - 1,
    });
    const hostedBy = (agent: string, agentNames: readonly string[]) => (req: Request) =>
      bindRequestToAgent(req, agent, { legacyHosted: { agentNames } });
    try {
      world.get.mockResolvedValue({
        attributes: {
          [EVE_TYPE_ATTRIBUTE]: "session",
          [EVE_VERSION_ATTRIBUTE]: "1.27.0",
          [SESSION_MEMBERS_ATTRIBUTE]: sessionMembersAttribute({ auth: alice }),
        },
      });

      expect(
        (
          await request(
            { auth: () => alice },
            "GET",
            STREAM,
            undefined,
            hostedBy("route:/eve/alpha", ["alpha"]),
          )
        ).attached,
      ).toEqual(["session"]);
      expect(
        (
          await request(
            { auth: () => alice },
            "POST",
            EVE_SESSION_ROUTE_PATTERN,
            MESSAGE,
            hostedBy("route:/eve/alpha", ["alpha"]),
          )
        ).dispatched,
      ).toEqual(["send"]);
      expect(
        (
          await request(
            { auth: () => bob },
            "GET",
            STREAM,
            undefined,
            hostedBy("route:/eve/alpha", ["alpha"]),
          )
        ).response.status,
      ).toBe(404);
      expect(
        (
          await request(
            { auth: () => alice },
            "GET",
            STREAM,
            undefined,
            hostedBy("route:/eve/beta", ["beta"]),
          )
        ).response.status,
      ).toBe(404);
      expect(
        (await request({ auth: () => alice }, "GET", STREAM, undefined, servedBy("ref:shared")))
          .response.status,
      ).toBe(404);

      world.get.mockResolvedValue({
        attributes: {
          [EVE_TYPE_ATTRIBUTE]: "session",
          [EVE_VERSION_ATTRIBUTE]: "1.28.0",
          [SESSION_MEMBERS_ATTRIBUTE]: sessionMembersAttribute({ auth: alice }),
        },
      });
      expect(
        (
          await request(
            { auth: () => alice },
            "GET",
            STREAM,
            undefined,
            hostedBy("route:/eve/alpha", ["alpha"]),
          )
        ).response.status,
      ).toBe(404);
    } finally {
      unregister();
    }
  });
});

describe("operators across sessions of agents served by one deployment", () => {
  it.each(ROUTES.filter((route) => route.name !== "stubs"))(
    "keeps the deployment's runtime principal out of another served agent's session on $name",
    async ({ method, path, body, unavailable }) => {
      createdBy({ auth: alice, audienceAuth: alice }, "ref:private");
      const { response, attached, dispatched } = await request(
        { auth: () => deployment },
        method,
        path,
        body,
        servedBy("ref:shared"),
      );
      expect(response.status).toBe(unavailable.status);
      expect(await response.json()).toMatchObject(unavailable.body);
      expect(attached).toEqual([]);
      expect(dispatched).toEqual([]);
    },
  );

  it("keeps local development out of another served agent's session", async () => {
    vi.stubEnv("EVE_DEV", "1");
    try {
      createdBy({ auth: alice }, "ref:private");
      const { response, attached } = await request(
        { auth: localDev() },
        "GET",
        STREAM,
        undefined,
        servedBy("ref:shared"),
      );
      expect(response.status).toBe(404);
      expect(attached).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("lets the runtime principal use any session of the agent it reaches", async () => {
    createdBy({ auth: alice, audienceAuth: alice }, "ref:shared");
    const { attached } = await request(
      { auth: () => deployment },
      "GET",
      STREAM,
      undefined,
      servedBy("ref:shared"),
    );
    expect(attached).toEqual(["session"]);
  });

  it("keeps the runtime principal out of a session whose agent is unknown or unreadable", async () => {
    createdBy({ auth: alice });
    expect(
      (await request({ auth: () => deployment }, "GET", STREAM, undefined, servedBy("ref:shared")))
        .response.status,
    ).toBe(404);
    world.get.mockRejectedValue(new WorkflowRunNotFoundError("session"));
    expect(
      (await request({ auth: () => deployment }, "GET", STREAM, undefined, servedBy("ref:shared")))
        .response.status,
    ).toBe(404);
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

describe("sessionAccess channel address", () => {
  const BOARD_ADDRESS = "board-1:agent-1:thread:thread-1";

  it("passes the address a channel started the session under", async () => {
    createdBy({ auth: alice }, undefined, `board:${BOARD_ADDRESS}`);
    const sessionAccess = vi.fn<NonNullable<EveChannelConfig["sessionAccess"]>>(() => true);
    expect((await read(bob, STREAM, { sessionAccess })).attached).toEqual(["session"]);
    expect(sessionAccess).toHaveBeenCalledWith(bob, {
      channelAddress: { address: BOARD_ADDRESS, channel: "board" },
      request: expect.any(Request),
      sessionId: "session",
    });
  });

  it("lets a rule admit the session whose address the caller owns and refuse another", async () => {
    const readable = new Set(["board-1:agent-1:thread:thread-1"]);
    const sessionAccess: NonNullable<EveChannelConfig["sessionAccess"]> = (_caller, context) =>
      context.channelAddress?.channel === "board" && readable.has(context.channelAddress.address);

    createdBy({ auth: alice }, undefined, `board:${BOARD_ADDRESS}`);
    expect((await read(bob, STREAM, { sessionAccess })).attached).toEqual(["session"]);

    createdBy({ auth: alice }, undefined, "board:board-1:agent-1:thread:thread-2");
    const other = await read(bob, STREAM, { sessionAccess });
    expect(other.response.status).toBe(404);
    expect(other.attached).toEqual([]);
    expect((await send(bob, { sessionAccess })).dispatched).toEqual([]);
  });

  it("passes no address for a session started without one", async () => {
    createdBy({ auth: alice });
    const sessionAccess = vi.fn<NonNullable<EveChannelConfig["sessionAccess"]>>(() => true);
    await read(bob, STREAM, { sessionAccess });
    expect(sessionAccess).toHaveBeenCalledWith(bob, {
      request: expect.any(Request),
      sessionId: "session",
    });
  });

  it.each([
    ["slack", "a token with no separator"],
    ["slack:", "an empty address"],
    [":x", "an empty channel"],
  ])("passes no address for the recorded token %j (%s)", async (token) => {
    createdBy({ auth: alice }, undefined, token);
    const sessionAccess = vi.fn<NonNullable<EveChannelConfig["sessionAccess"]>>(() => false);
    const { response } = await read(bob, STREAM, { sessionAccess });
    expect(response.status).toBe(404);
    expect(sessionAccess).toHaveBeenCalledTimes(1);
    expect(sessionAccess.mock.calls[0]?.[1]).not.toHaveProperty("channelAddress");
  });

  it("splits a recorded token at its first separator", async () => {
    createdBy({ auth: alice }, undefined, "board:b1:a1:thread:t1");
    const sessionAccess = vi.fn<NonNullable<EveChannelConfig["sessionAccess"]>>(() => true);
    await read(bob, STREAM, { sessionAccess });
    expect(sessionAccess.mock.calls[0]?.[1]).toMatchObject({
      channelAddress: { address: "b1:a1:thread:t1", channel: "board" },
    });
  });

  it("passes a scheduled send's placeholder as the session's address", async () => {
    const hash = "a".repeat(64);
    createdBy({ auth: alice }, undefined, `slack:eve-scheduled-send:${hash}`);
    const sessionAccess = vi.fn<NonNullable<EveChannelConfig["sessionAccess"]>>(() => true);
    await read(bob, STREAM, { sessionAccess });
    expect(sessionAccess.mock.calls[0]?.[1]).toMatchObject({
      channelAddress: { address: `eve-scheduled-send:${hash}`, channel: "slack" },
    });
  });

  it("does not consult the rule for a member of an addressed session", async () => {
    createdBy({ auth: alice }, undefined, `board:${BOARD_ADDRESS}`);
    const sessionAccess = vi.fn<NonNullable<EveChannelConfig["sessionAccess"]>>(() => false);
    expect((await read(alice, STREAM, { sessionAccess })).attached).toEqual(["session"]);
    expect(sessionAccess).not.toHaveBeenCalled();
  });

  it("refuses a non-member without consulting the rule when the address was too long to record", async () => {
    createdBy({ auth: alice }, undefined, `board:${"x".repeat(300)}`);
    const sessionAccess = vi.fn<NonNullable<EveChannelConfig["sessionAccess"]>>(() => true);
    const { response, attached } = await read(bob, STREAM, { sessionAccess });
    expect(response.status).toBe(404);
    expect(attached).toEqual([]);
    expect(sessionAccess).not.toHaveBeenCalled();
  });
});

describe("forwarded principals", () => {
  const trustedForwarders = () => true;

  it("does not grant membership to a principal forwarded after creation", async () => {
    createdBy({ auth: alice, audienceAuth: router });
    const sent = await send(router, { forwardedPrincipal: { current: carol }, trustedForwarders });
    expect(sent.dispatched).toEqual(["send"]);
    expect((await read(carol)).response.status).toBe(404);
    expect((await read(bob)).response.status).toBe(404);
  });

  it("lets a trusted forwarder speak for a member it isn't itself", async () => {
    createdBy({ auth: alice });
    const sent = await send(router, { forwardedPrincipal: { current: alice }, trustedForwarders });
    expect(sent.dispatched).toEqual(["send"]);
    expect((await read(router)).response.status).toBe(404);
  });

  it("refuses a non-member forwarder speaking for a non-member", async () => {
    createdBy({ auth: alice });
    const sent = await send(router, { forwardedPrincipal: { current: carol }, trustedForwarders });
    expect(sent.response.status).toBe(409);
    expect(sent.dispatched).toEqual([]);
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
  } = {},
) {
  const { forwardedPrincipal, ...config } = options;
  return await request({ ...config, auth: () => caller }, "POST", EVE_SESSION_ROUTE_PATTERN, {
    ...MESSAGE,
    ...(forwardedPrincipal !== undefined && { forwardedPrincipal }),
  });
}

async function request(
  config: EveChannelConfig,
  method: "GET" | "POST",
  path: string,
  body?: Record<string, unknown>,
  prepare?: (request: Request) => void,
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
  const incoming = new Request(url, init);
  prepare?.(incoming);
  const response = (await route.handler(incoming, args)) as Response;
  return { attached, dispatched, response };
}
