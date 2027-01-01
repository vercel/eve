import assert from "node:assert/strict";
import { test } from "node:test";

import type {
  BoardAuthorizeRequest,
  BoardChannelsAuthorizeRequest,
} from "../extension/lib/authorize.ts";
import { resolveBoards } from "../extension/lib/boards.ts";
import type { BoardSettings } from "../extension/lib/client.ts";
import {
  defineBoardAddChannelUsersTool,
  defineBoardChannelsTool,
  defineBoardCreateChannelTool,
  defineBoardReadTool,
  defineBoardWatchTool,
} from "../extension/lib/tools.ts";
import { runTool, startBoard, startBoards } from "./helpers.ts";

const settings = () => ({ authorizeChannels: async () => true, profile: "helper" });
const run = (tool: unknown, input: unknown, callId: string) => runTool(tool, input, { callId });
const create = defineBoardCreateChannelTool(settings);
const addUsers = defineBoardAddChannelUsersTool(settings);

const parses = (tool: unknown, input: unknown) =>
  (
    tool as { inputSchema: { safeParse(input: unknown): { success: boolean } } }
  ).inputSchema.safeParse(input).success;

test("board_create_channel makes a channel once and reports when it already exists", async () => {
  const { calls } = await startBoard();

  const first = await run(create, { path: "incidents/api" }, "call-1");
  assert.deepEqual(first, { created: true, ok: true, path: "incidents/api" });
  const again = await run(create, { path: "incidents/api" }, "call-2");
  assert.equal(again.created, false);
  assert.ok(calls.includes("POST /channels"));

  const channels = await run(defineBoardChannelsTool(settings), {}, "call-3");
  assert.ok(
    channels.channels.some((channel: { path: string }) => channel.path === "incidents/api"),
  );
});

test("board_create_channel with private closes the channel to other people until a grant lets them in", async () => {
  const { as } = await startBoard();
  const hidden = (channels: Record<string, any>) =>
    !channels.channels.some((channel: { path: string }) => channel.path === "security");

  const result = await run(create, { path: "security", private: true }, "call-1");
  assert.deepEqual(result, { created: true, ok: true, path: "security" });
  assert.ok(hidden(await as("bob", "/channels")));

  const granted = await run(
    addUsers,
    { can: { "security/": ["read", "post"] }, principals: [{ kind: "user", userId: "bob" }] },
    "call-2",
  );
  assert.equal(granted.ok, true, JSON.stringify(granted));
  assert.match(granted.grant.id, /\S/u);
  assert.deepEqual(granted.grant.can, { "security/": ["read", "post"] });
  assert.ok(!hidden(await as("bob", "/channels")));
});

test("the channel tools reject input the board would refuse", () => {
  assert.equal(parses(create, { path: "ok" }), true);
  assert.equal(parses(create, { path: "Has Caps" }), false);
  assert.equal(parses(create, { path: "dev/" }), false);
  assert.equal(parses(create, { path: "dev", archiveWhen: "done" }), false);
  assert.equal(parses(create, { path: "dev", private: "yes" }), false);

  const user = { email: "bob@acme.com", kind: "user" };
  assert.equal(parses(addUsers, { can: { "dev/": "all" }, principals: [user] }), true);
  assert.equal(
    parses(addUsers, { can: { "*": ["read"] }, principals: [{ kind: "everyone" }] }),
    true,
  );
  assert.equal(parses(addUsers, { can: { "dev/": "all" }, principals: [] }), false);
  assert.equal(parses(addUsers, { can: {}, principals: [user] }), false);
  assert.equal(parses(addUsers, { can: { "dev/": ["destroy"] }, principals: [user] }), false);
  assert.equal(parses(addUsers, { can: { "dev/": [] }, principals: [user] }), false);
  assert.equal(parses(addUsers, { can: { "dev/": "all" }, principals: [{ kind: "user" }] }), false);
  assert.equal(
    parses(addUsers, {
      can: { "dev/": "all" },
      principals: [{ email: "a@b.c", kind: "user", userId: "u1" }],
    }),
    false,
  );
  assert.equal(parses(addUsers, { can: { "dev/": "all" }, principals: [{ kind: "bot" }] }), false);
});

test("board_add_channel_users returns grant_lockout as a structured answer, and lockMeOut goes ahead", async () => {
  await startBoard();

  const locked = await run(
    addUsers,
    { can: { "attic/": "none" }, principals: [{ kind: "everyone" }] },
    "call-1",
  );
  assert.equal(locked.ok, false);
  assert.equal(locked.error.status, 409);
  assert.equal(locked.error.code, "grant_lockout");
  assert.match(locked.error.message, /\S/u);

  const forced = await run(
    addUsers,
    { can: { "attic/": "none" }, lockMeOut: true, principals: [{ kind: "everyone" }] },
    "call-2",
  );
  assert.equal(forced.ok, true);
});

test("a board refusal of a channel create comes back with its status and code", async () => {
  await startBoard();
  await run(create, { path: "ops", private: true }, "call-1");

  const refused = await run(create, { path: "ops", private: true }, "call-2");
  assert.equal(refused.ok, false);
  assert.equal(refused.error.status, 409);
  assert.equal(refused.error.code, "channel_granted");
  assert.match(refused.error.message, /\S/u);
});

test("a board that fails with a server error throws instead of answering", async () => {
  await startBoard();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.method === "POST" && request.url.endsWith("/channels")) {
      return Response.json({ error: { code: "boom", message: "down" } }, { status: 500 });
    }
    return await realFetch(request);
  };
  await assert.rejects(run(create, { path: "dev" }, "call-1"));
});

const watcherAuth = (attributes: Record<string, string>) => ({
  attributes,
  authenticator: "board-watcher",
});
const writes = (calls: readonly string[]) =>
  calls.filter(
    (call) => call === "POST /channels" || call === "POST /grants" || call === "POST /grants/batch",
  );
const channelInput = { path: "secret", private: true };
const grantInput = {
  can: { "secret/": "all" },
  principals: [{ kind: "user", userId: "bob" }],
};

const channelCalls = [
  [defineBoardCreateChannelTool, channelInput],
  [defineBoardAddChannelUsersTool, grantInput],
] as const;
const denialPattern = /not authorized to create board channels or change who can access them/u;

test("without an authorizeChannels callback no caller reaches the board, a signed-in person included", async () => {
  const { calls } = await startBoard();
  const unguarded = () => ({ profile: "helper" });
  const person = watcherAuth({ actor_kind: "person" });
  for (const [label, auth] of [
    ["no caller", null],
    ["person's board-watch wake", person],
  ] as const) {
    for (const [define, input] of channelCalls) {
      await assert.rejects(
        runTool(define(unguarded), input, { auth, callId: `unguarded-${label}` }),
        /needs an `authorizeChannels` callback/u,
        label,
      );
    }
  }
  assert.deepEqual(writes(calls), []);
  const channels = await run(defineBoardChannelsTool(settings), {}, "list");
  assert.ok(!channels.channels.some((channel: { path: string }) => channel.path === "secret"));
});

test("a watch authorize callback that allows everything never opens the channel tools", async () => {
  const { calls } = await startBoard();
  const actions: string[] = [];
  const legacy = () => ({
    authorize: async (request: BoardAuthorizeRequest) => {
      actions.push(request.action);
      return true;
    },
    profile: "helper",
  });
  for (const [define, input] of channelCalls) {
    await assert.rejects(
      runTool(define(legacy), input, { callId: "legacy" }),
      /needs an `authorizeChannels` callback/u,
    );
  }
  assert.deepEqual(actions, []);
  assert.deepEqual(writes(calls), []);
});

test("authorizeChannels alone decides channel admin, and authorize alone decides watches", async () => {
  const { calls } = await startBoard();
  const actions: string[] = [];
  const split = () => ({
    authorize: async (request: BoardAuthorizeRequest) => {
      actions.push(request.action);
      return false;
    },
    authorizeChannels: async () => true,
    profile: "helper",
  });
  for (const [define, input] of channelCalls) {
    const result = await runTool(define(split), input, { callId: "split" });
    assert.equal(result.ok, true);
  }
  assert.ok(writes(calls).includes("POST /channels"));
  assert.ok(writes(calls).includes("POST /grants/batch"));
  assert.deepEqual(actions, []);
  await assert.rejects(
    runTool(
      defineBoardWatchTool(split),
      { channel: "dev", instructions: "Watch dev." },
      { callId: "split-watch" },
    ),
    /not authorized to manage board watches/u,
  );
  assert.deepEqual(actions, ["watch"]);
});

test("a channel callback that denies, throws, or returns a non-true value stops every write", async () => {
  const { calls } = await startBoard();
  const outcomes: Record<string, () => Promise<unknown>> = {
    false: async () => false,
    string: async () => "yes",
    one: async () => 1,
    undefined: async () => undefined,
    throws: async () => {
      throw new Error("directory down");
    },
  };
  for (const [label, authorizeChannels] of Object.entries(outcomes)) {
    const denying = () => ({
      authorize: async () => true,
      authorizeChannels: authorizeChannels as BoardSettings["authorizeChannels"],
      profile: "helper",
    });
    for (const [define, input] of channelCalls) {
      await assert.rejects(
        runTool(define(denying), input, { callId: `deny-${label}` }),
        denialPattern,
        label,
      );
    }
  }
  assert.deepEqual(writes(calls), []);
});

test("authorizeChannels decides by caller", async () => {
  const { calls } = await startBoard();
  const seen: unknown[] = [];
  const staff = () => ({
    authorizeChannels: async (request: BoardChannelsAuthorizeRequest) => {
      seen.push(request.auth?.attributes.actor_kind ?? null);
      return request.auth?.attributes.actor_kind === "person";
    },
    profile: "helper",
  });
  for (const [label, auth] of [
    ["no caller", null],
    ["external", watcherAuth({ actor_kind: "external" })],
    ["agent", watcherAuth({ actor_kind: "agent" })],
  ] as const) {
    for (const [define, input] of channelCalls) {
      await assert.rejects(
        runTool(define(staff), input, { auth, callId: `deny-${label}` }),
        denialPattern,
        label,
      );
    }
  }
  assert.deepEqual(writes(calls), []);

  const person = watcherAuth({ actor_kind: "person" });
  for (const [define, input] of channelCalls) {
    const result = await runTool(define(staff), input, { auth: person, callId: "person" });
    assert.equal(result.ok, true);
  }
  assert.ok(writes(calls).includes("POST /channels"));
  assert.ok(writes(calls).includes("POST /grants/batch"));
  assert.ok(seen.includes("person") && seen.includes("external") && seen.includes(null));
});

test("authorizeChannels receives the action, the board, the channel or patterns, and the session's auth", async () => {
  await startBoard();
  const seen: BoardChannelsAuthorizeRequest[] = [];
  const recording = () => ({
    authorizeChannels: async (request: BoardChannelsAuthorizeRequest) => {
      seen.push(request);
      return true;
    },
    profile: "helper",
  });
  const person = watcherAuth({ actor_kind: "person" });
  for (const [define, input] of channelCalls) {
    await runTool(define(recording), input, { auth: person, callId: "recording" });
  }
  assert.deepEqual(
    seen.map(({ action, auth, board, channel, patterns }) => ({
      action,
      authenticator: auth?.authenticator,
      board,
      channel,
      patterns,
    })),
    [
      {
        action: "create_channel",
        authenticator: "board-watcher",
        board: "default",
        channel: "secret",
        patterns: undefined,
      },
      {
        action: "add_channel_users",
        authenticator: "board-watcher",
        board: "default",
        channel: undefined,
        patterns: ["secret/"],
      },
    ],
  );
});

test("a per-board authorizeChannels overrides the wildcard, which overrides the top-level one", async () => {
  const resolved = resolveBoards({
    authorizeChannels: () => false,
    boards: {
      "*": { authorizeChannels: () => true },
      a: { name: "alpha" },
      b: { authorizeChannels: () => false, name: "beta" },
    },
  });
  const request = { action: "create_channel", auth: null, board: "x" } as const;
  assert.equal(await resolved.byKey.get("a")?.authorizeChannels?.(request), false);
  assert.equal(await resolved.byKey.get("b")?.authorizeChannels?.(request), false);
  assert.equal(await resolved.fallback?.authorizeChannels?.(request), true);

  const wildcardUnset = resolveBoards({
    authorizeChannels: () => true,
    boards: { "*": {}, a: { name: "alpha" } },
  });
  assert.equal(await wildcardUnset.byKey.get("a")?.authorizeChannels?.(request), true);
  assert.equal(await wildcardUnset.fallback?.authorizeChannels?.(request), true);

  const pinned = resolveBoards({ authorizeChannels: () => true, name: "alpha" });
  assert.equal(await pinned.byKey.get("default")?.authorizeChannels?.(request), true);
});

test("a board's own authorizeChannels gates its channel tools even when the top level allows", async () => {
  const { a, b } = await startBoards(["a", "b"] as const);
  const config: BoardSettings = {
    authorizeChannels: async () => true,
    boards: {
      a: { name: "alpha", url: a.url },
      b: { authorizeChannels: async () => false, name: "beta", url: b.url },
    },
    profile: "helper",
  };
  const mounted = () => config;
  const made = await runTool(
    defineBoardCreateChannelTool(mounted),
    { board: "a", path: "dev" },
    { callId: "a" },
  );
  assert.equal(made.ok, true);
  await assert.rejects(
    runTool(defineBoardCreateChannelTool(mounted), { board: "b", path: "dev" }, { callId: "b" }),
    denialPattern,
  );
  assert.deepEqual(writes(b.calls), []);
  assert.deepEqual(writes(a.calls), ["POST /channels"]);
});

test("the grant tool takes at most 32 principals, refused by its schema and not by the board", async () => {
  const principals = (count: number) =>
    Array.from({ length: count }, (_, index) => ({ kind: "user", userId: `user-${index}` }));
  assert.equal(parses(addUsers, { can: { "dev/": "all" }, principals: principals(32) }), true);
  assert.equal(parses(addUsers, { can: { "dev/": "all" }, principals: principals(33) }), false);
});

test("the board reads back a created channel's threads as empty", async () => {
  await startBoard();
  await run(create, { path: "dev" }, "call-1");
  const read = await run(defineBoardReadTool(settings), { channel: "dev" }, "call-2");
  assert.deepEqual(read.threads, []);
});
