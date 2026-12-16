import assert from "node:assert/strict";
import { test } from "node:test";

import type { BoardAuthorizeRequest } from "../extension/lib/authorize.ts";
import {
  defineBoardAddChannelUsersTool,
  defineBoardChannelsTool,
  defineBoardCreateChannelTool,
  defineBoardReadTool,
} from "../extension/lib/tools.ts";
import { runTool, startBoard } from "./helpers.ts";

const settings = () => ({ authorize: async () => true, profile: "helper" });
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

test("without an authorize callback no caller reaches the board, a signed-in person included", async () => {
  const { calls } = await startBoard();
  const unguarded = () => ({ profile: "helper" });
  const person = watcherAuth({ actor_kind: "person" });
  for (const [label, auth] of [
    ["no caller", null],
    ["person's board-watch wake", person],
  ] as const) {
    for (const [tool, input] of [
      [defineBoardCreateChannelTool(unguarded), channelInput],
      [defineBoardAddChannelUsersTool(unguarded), grantInput],
    ] as const) {
      await assert.rejects(
        runTool(tool, input, { auth, callId: `unguarded-${label}` }),
        /needs an `authorize` callback/u,
        label,
      );
    }
  }
  assert.deepEqual(writes(calls), []);
  const channels = await run(defineBoardChannelsTool(settings), {}, "list");
  assert.ok(!channels.channels.some((channel: { path: string }) => channel.path === "secret"));
});

test("the authorize callback receives the caller and decides who writes", async () => {
  const { calls } = await startBoard();
  const seen: unknown[] = [];
  const staff = {
    authorize: async (request: BoardAuthorizeRequest) => {
      seen.push(request.auth?.attributes.actor_kind ?? null);
      return request.auth?.attributes.actor_kind === "person";
    },
    profile: "helper",
  };
  for (const [label, auth] of [
    ["no caller", null],
    ["external", watcherAuth({ actor_kind: "external" })],
    ["agent", watcherAuth({ actor_kind: "agent" })],
  ] as const) {
    for (const [tool, input] of [
      [defineBoardCreateChannelTool(() => staff), channelInput],
      [defineBoardAddChannelUsersTool(() => staff), grantInput],
    ] as const) {
      await assert.rejects(
        runTool(tool, input, { auth, callId: `deny-${label}` }),
        /not authorized to create board channels/u,
        label,
      );
    }
  }
  assert.deepEqual(writes(calls), []);

  const person = watcherAuth({ actor_kind: "person" });
  const created = await runTool(
    defineBoardCreateChannelTool(() => staff),
    channelInput,
    {
      auth: person,
      callId: "person-1",
    },
  );
  assert.equal(created.ok, true);
  const granted = await runTool(
    defineBoardAddChannelUsersTool(() => staff),
    grantInput,
    {
      auth: person,
      callId: "person-2",
    },
  );
  assert.equal(granted.ok, true);
  assert.ok(writes(calls).includes("POST /channels"));
  assert.ok(writes(calls).includes("POST /grants/batch"));
  assert.ok(seen.includes("person") && seen.includes("external") && seen.includes(null));
});

test("a host authorize callback sees the action and can deny before any write", async () => {
  const { calls } = await startBoard();
  const seen: unknown[] = [];
  const restricted = {
    authorize: async (request: {
      action: string;
      channel?: string;
      patterns?: readonly string[];
    }) => {
      seen.push({ action: request.action, channel: request.channel, patterns: request.patterns });
      return false;
    },
    profile: "helper",
  };
  await assert.rejects(
    run(
      defineBoardCreateChannelTool(() => restricted),
      channelInput,
      "host-1",
    ),
    /not authorized to create board channels or change who can access them/u,
  );
  await assert.rejects(
    run(
      defineBoardAddChannelUsersTool(() => restricted),
      grantInput,
      "host-2",
    ),
    /not authorized to create board channels or change who can access them/u,
  );
  assert.deepEqual(seen, [
    { action: "create_channel", channel: "secret", patterns: undefined },
    { action: "add_channel_users", channel: undefined, patterns: ["secret/"] },
  ]);
  assert.deepEqual(writes(calls), []);

  const allowing = { authorize: async () => true, profile: "helper" };
  const created = await run(
    defineBoardCreateChannelTool(() => allowing),
    channelInput,
    "host-3",
  );
  assert.equal(created.ok, true);
});

test("a host authorize callback that throws denies", async () => {
  const { calls } = await startBoard();
  const throwing = {
    authorize: async () => {
      throw new Error("directory down");
    },
    profile: "helper",
  };
  await assert.rejects(
    run(
      defineBoardCreateChannelTool(() => throwing),
      channelInput,
      "throw-1",
    ),
    /not authorized/u,
  );
  assert.deepEqual(writes(calls), []);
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
