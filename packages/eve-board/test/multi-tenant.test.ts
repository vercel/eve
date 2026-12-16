import assert from "node:assert/strict";
import { test } from "node:test";

import { SessionNotActiveError } from "eve/sessions";

import extension from "../extension/extension.ts";

import type { BoardChannelState } from "../extension/lib/board-channel.ts";
import { createBoardChannel, drainMatches } from "../extension/lib/board-channel.ts";
import { tenantBoardConfig } from "../extension/lib/boards.ts";
import { createBoardClaimsHook, readSessionClaim } from "../extension/lib/claims.ts";
import { createBoardClient, type BoardSettings } from "../extension/lib/client.ts";
import { ensureInteractionSchemas } from "../extension/lib/hitl.ts";
import type { BoardTarget, BoardTargetResolver } from "../extension/lib/tenancy.ts";
import {
  defineBoardBoardsTool,
  defineBoardPostTool,
  defineBoardReadTool,
} from "../extension/lib/tools/messages.ts";
import { createWatch, DEFAULT_WATCH_CHANNEL } from "../extension/lib/watches.ts";
import { defineBoardClaimTaskTool, defineBoardCompleteTaskTool } from "../extension/lib/tools.ts";
import {
  compiledChannel,
  fakeFrom,
  recorder,
  runTool,
  startBoard,
  startTeamBoards,
  triggerWake,
  type Delivery,
} from "./helpers.ts";

const TENANT_ROUTE = "/eve/v1/board/:team/:board/wake";
const SVC = { can: { "work/": "all" }, profile: "svc" } as const;
const AGENT = { can: { "work/": "all" }, profile: "julian-claude" } as const;

function tenantRoute(settings: BoardSettings) {
  return compiledChannel(createBoardChannel(() => settings)).routes.find(
    (route) => route.path === TENANT_ROUTE,
  )!;
}

async function watchWork(team: string, board: string) {
  await createBoardClient({ id: board, profile: "svc", team }).register({
    url: null,
    watch: { "r-work": { tail: "work/" } },
  });
}

async function wakeOnce(
  route: ReturnType<typeof tenantRoute>,
  params: { team: string; board: string },
  from: ReturnType<typeof recorder>["from"],
  deliveries: readonly unknown[],
) {
  await triggerWake(
    route,
    `https://agent.test/eve/v1/board/${params.team}/${params.board}/wake`,
    params,
    from,
    deliveries,
  );
}

test("a tenant wake route gives each (team, board) its own handle and refuses unknown or malformed params", async () => {
  const teams = await startTeamBoards([
    { id: "brd_a1", name: "A", team: "team_x" },
    { id: "brd_b1", name: "B", team: "team_y" },
  ]);
  await watchWork("team_x", "brd_a1");
  await watchWork("team_y", "brd_b1");
  const route = tenantRoute({
    multiTenant: { resolve: (wake) => [{ ...AGENT, sessionAddress: `s-${wake.message.id}` }] },
    profile: "svc",
  });
  const a = teams.byId.get("brd_a1")!;
  const b = teams.byId.get("brd_b1")!;
  await a.as("alice", "/messages", { channel: "work", text: "for A" });
  await b.as("bob", "/messages", { channel: "work", text: "for B" });

  const first = recorder();
  await wakeOnce(route, { board: "brd_a1", team: "team_x" }, first.from, first.deliveries);
  assert.equal(first.deliveries.length, 1);
  assert.equal(first.deliveries[0]!.message, "for A");
  assert.equal(first.deliveries[0]!.options.state?.board, "brd_a1");
  assert.equal(first.deliveries[0]!.options.state?.team, "team_x");
  assert.equal(
    a.calls.some((call) => call.includes("typing")),
    true,
    "the wake shows the agent's status before its session starts",
  );
  assert.equal(
    b.calls.some((call) => call.includes("/matches")),
    false,
  );

  const second = recorder();
  await wakeOnce(route, { board: "brd_b1", team: "team_y" }, second.from, second.deliveries);
  assert.equal(second.deliveries.length, 1);
  assert.equal(second.deliveries[0]!.message, "for B");
  assert.equal(second.deliveries[0]!.options.state?.team, "team_y");
  for (const call of teams.boardCalls.filter((c) => c.id !== undefined)) {
    assert.ok(
      (call.team === "team_x" && call.id === "brd_a1") ||
        (call.team === "team_y" && call.id === "brd_b1"),
      JSON.stringify(call),
    );
  }

  const { from } = recorder();
  const pending: Promise<unknown>[] = [];
  const waitUntil = (promise: Promise<unknown>) => void pending.push(promise);
  const before = a.calls.length + b.calls.length;
  for (const params of [
    { board: "brd_a1", team: "bad team" },
    { board: "../x", team: "team_x" },
    { board: "general", team: "team_x" },
  ]) {
    const response = await route.handler(
      new Request("https://agent.test/wake", { method: "POST" }),
      { from, params, waitUntil },
    );
    assert.equal(response.status, 404, JSON.stringify(params));
  }
  await Promise.allSettled(pending);
  assert.equal(a.calls.length + b.calls.length, before);

  const gated = tenantRoute({
    multiTenant: { accept: (tenant) => tenant.team === "team_x" },
    profile: "svc",
  });
  const refused = await gated.handler(new Request("https://agent.test/wake", { method: "POST" }), {
    from,
    params: { board: "brd_b1", team: "team_y" },
    waitUntil,
  });
  assert.equal(refused.status, 404);
});

test("the tenant route exists only when multiTenant is set", async () => {
  const channel = compiledChannel(createBoardChannel(() => ({ profile: "svc" })));
  assert.equal(
    channel.routes.some((route) => route.path === TENANT_ROUTE),
    false,
  );
});

test("a resolver skips a match with [], starts one session per target, and keeps its keys when a match is delivered again", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  await watchWork("team_x", "brd_a1");
  const seen: Array<{ author: string | undefined; mentions: readonly string[] }> = [];
  const resolve: BoardTargetResolver = (wake) => {
    seen.push({ author: wake.message.author?.kind, mentions: wake.mentions });
    if (wake.message.text.startsWith("skip")) return [];
    const targets: BoardTarget[] = [
      {
        ...AGENT,
        authAttributes: { agent: "julian-claude" },
        sessionAddress: `julian:${wake.message.thread}`,
      },
      {
        can: { "work/": ["read"] },
        profile: "malte-claude",
        authAttributes: { agent: "malte-claude" },
        sessionAddress: `malte:${wake.message.thread}`,
        text: "Only reply if asked.",
      },
    ];
    return targets;
  };
  const settings: BoardSettings = { multiTenant: { resolve }, profile: "svc" };
  const route = tenantRoute(settings);
  const a = teams.byId.get("brd_a1")!;
  await a.as("alice", "/messages", { channel: "work", text: "skip this" });

  const skipped = recorder();
  await wakeOnce(
    route,
    { board: "brd_a1", team: "team_x" },
    skipped.from,
    skipped.deliveries,
  ).catch(() => undefined);
  assert.equal(skipped.deliveries.length, 0);
  assert.deepEqual(
    await createBoardClient({ id: "brd_a1", profile: "svc", team: "team_x" }).matches({
      limit: 10,
      wait: 0,
    }),
    [],
  );
  assert.equal(seen[0]!.author, "person");

  await a.as("alice", "/messages", { channel: "work", text: "do this" });
  const log: Delivery[] = [];
  let failed = false;
  const attempts: string[] = [];
  const from = fakeFrom((address, message, options, via) => {
    attempts.push(options.idempotencyKey!);
    if (!failed) {
      failed = true;
      throw new Error("the session is busy");
    }
    log.push({ address, message, options, via });
  });
  for (let pull = 0; pull < 8 && log.length < 2; pull += 1) {
    await wakeOnce(route, { board: "brd_a1", team: "team_x" }, from, log).catch(() => undefined);
    if (log.length < 2) await new Promise((resolve) => setTimeout(resolve, 25));
  }

  assert.equal(log.length, 2);
  const [julian, malte] = log.sort((x, y) => x.address.localeCompare(y.address)) as [
    Delivery,
    Delivery,
  ];
  assert.match(julian.address, /^julian:/u);
  assert.match(malte.address, /^malte:/u);
  assert.equal(julian.message, "do this");
  assert.equal(malte.message, "Only reply if asked.");
  assert.equal(julian.options.state?.profile, "julian-claude");
  assert.equal(malte.options.state?.profile, "malte-claude");
  assert.equal(julian.options.auth?.attributes.agent, "julian-claude");
  assert.equal(malte.options.auth?.attributes.agent, "malte-claude");
  assert.equal(julian.options.auth?.principalId, malte.options.auth?.principalId);
  assert.equal(julian.options.auth?.principalId, "vercel:user:alice");
  assert.notEqual(julian.options.idempotencyKey, malte.options.idempotencyKey);
  assert.match(julian.options.idempotencyKey!, /^board:brd_a1:/u);
  assert.equal(attempts.length, 3);
  assert.equal(new Set(attempts).size, 2);
});

/** Records every ack the deployment sends the board, in order. */
function recordAcks() {
  const acks: Array<{ readonly skip?: boolean; readonly error?: string }> = [];
  const inner = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (new URL(request.url).pathname.endsWith("/ack")) acks.push(await request.clone().json());
    return await inner(request);
  };
  return acks;
}

const deployment = () => createBoardClient({ id: "brd_a1", profile: "svc", team: "team_x" });

test("a match reaches the resolver only for a post eve may answer, and each match is acked once as delivered or skipped", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  await watchWork("team_x", "brd_a1");
  const a = teams.byId.get("brd_a1")!;
  const acks = recordAcks();
  const seen: string[] = [];
  const settings: BoardSettings = {
    multiTenant: {
      resolve: (posted) => {
        seen.push(posted.message.text);
        return [{ ...AGENT, sessionAddress: `s-${posted.message.id}` }];
      },
    },
    profile: "svc",
  };
  const tenant = { board: "brd_a1", team: "team_x" };
  await a.as("alice", "/messages", { channel: "work", text: "ordinary" });
  await deployment().post("work", { text: "from the deployment itself" });
  const root = await deployment().post("work", { text: "scheduled root" });
  await deployment().schedule(
    { re: root.id },
    { at: new Date(Date.now() + 30).toISOString(), noSync: true, text: "self schedule" },
  );
  await a.as("alice", "/messages", { channel: "work", text: "last" });

  const { deliveries, from } = recorder();
  // The board fires a schedule while a pull waits, which a wake route's pull doesn't.
  for (
    let pull = 0;
    pull < 40 && !deliveries.some((d) => d.message === "self schedule");
    pull += 1
  ) {
    await drainMatches({
      board: tenantBoardConfig(settings, tenant, SVC),
      from,
      resolve: settings.multiTenant?.resolve,
      wait: 1,
    });
  }

  const delivered = deliveries.map((delivery) => delivery.message as string);
  assert.ok(
    delivered.includes("ordinary") &&
      delivered.includes("last") &&
      delivered.includes("self schedule"),
  );
  assert.equal(
    delivered.includes("from the deployment itself"),
    false,
    "a self-post wakes nothing",
  );
  assert.equal(delivered.includes("scheduled root"), false, "a self-post wakes nothing");
  assert.equal(
    seen.includes("from the deployment itself"),
    false,
    "the resolver never sees a self-post",
  );
  assert.equal(acks.filter((ack) => ack.error !== undefined).length, 0);
  assert.equal(
    acks.filter((ack) => ack.skip === true).length,
    acks.length - delivered.length,
    "every match not delivered is acked once as skipped, and every delivered one once without skip",
  );
  const schedule = deliveries.find((delivery) => delivery.message === "self schedule")!;
  assert.equal(schedule.options.auth?.attributes.self_schedule, "true");
  const typings = a.calls.filter((call) => call.includes("typing")).length;
  assert.equal(
    typings,
    delivered.length - 1,
    "a status shows before each session starts, except for the deployment's own schedule",
  );
});

test("two watchers matching one post give the same turn key per profile, so eve starts one turn", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  await watchWork("team_x", "brd_a1");
  await deployment().register({
    url: null,
    watch: { "r-work": { tail: "work/" }, "r-work-2": { tail: "work/" } },
  });
  const a = teams.byId.get("brd_a1")!;
  const acks = recordAcks();
  const matched: string[] = [];
  const route = tenantRoute({
    multiTenant: {
      resolve: (posted) => {
        matched.push(posted.watcher);
        return [
          { ...AGENT, sessionAddress: `julian:${posted.message.id}` },
          { ...AGENT, profile: "malte-claude", sessionAddress: `malte:${posted.message.id}` },
        ];
      },
    },
    profile: "svc",
  });
  await a.as("alice", "/messages", { channel: "work", text: "once please" });

  const turns = new Set<string>();
  let sends = 0;
  const from = fakeFrom((address, _message, options) => {
    sends += 1;
    turns.add(`${address}|${options.idempotencyKey}`);
  });
  for (let pull = 0; pull < 8 && acks.length < 2; pull += 1) {
    await wakeOnce(route, { board: "brd_a1", team: "team_x" }, from, []);
    if (acks.length < 2) await new Promise((resolve) => setTimeout(resolve, 25));
  }

  assert.equal(matched.length, 2, "both watchers' matches reach the resolver");
  assert.equal(new Set(matched).size, 2);
  assert.equal(sends, 4);
  assert.equal(turns.size, 2, "the repeated address and key pairs are one turn each, per profile");
  assert.equal(acks.length, 2);
  assert.ok(acks.every((ack) => ack.skip === undefined && ack.error === undefined));
});

test("a delivery that fails is acked once with an error and starts no turn twice when the board redelivers it", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  await watchWork("team_x", "brd_a1");
  const a = teams.byId.get("brd_a1")!;
  const acks = recordAcks();
  const route = tenantRoute({
    multiTenant: {
      resolve: (posted) => [{ ...AGENT, sessionAddress: `s-${posted.message.thread}` }],
    },
    profile: "svc",
  });
  await a.as("alice", "/messages", { channel: "work", text: "try me" });

  const keys: string[] = [];
  const from = fakeFrom((_address, _message, options) => {
    keys.push(options.idempotencyKey!);
    if (keys.length === 1) throw new Error("the session is busy");
  });
  for (let pull = 0; pull < 8 && keys.length < 2; pull += 1) {
    await wakeOnce(route, { board: "brd_a1", team: "team_x" }, from, []).catch(() => undefined);
    if (keys.length < 2) await new Promise((resolve) => setTimeout(resolve, 25));
  }

  assert.equal(keys.length, 2);
  assert.equal(
    keys[0],
    keys[1],
    "the retry carries the same key, so eve does not start a second turn",
  );
  assert.equal(acks.length, 2);
  assert.match(acks[0]!.error ?? "", /couldn't dispatch/u);
  assert.equal(acks[0]!.skip, undefined);
  assert.equal(acks[1]!.error, undefined);
  assert.equal(acks[1]!.skip, undefined);
});

test("a target's answerText is what a typed answer settles against, and the raw message text is used without it", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  await watchWork("team_x", "brd_a1");
  const resolve: BoardTargetResolver = (wake) => [
    {
      ...AGENT,
      sessionAddress: `with:${wake.message.thread}`,
      ...(wake.message.text.startsWith("@") && { answerText: "1" }),
    },
  ];
  const route = tenantRoute({ multiTenant: { resolve }, profile: "svc" });
  const a = teams.byId.get("brd_a1")!;
  await a.as("alice", "/messages", { channel: "work", text: "@julian 1" });
  await a.as("alice", "/messages", { channel: "work", text: "approve it" });

  const { deliveries, from } = recorder();
  for (let pull = 0; pull < 8 && deliveries.length < 2; pull += 1) {
    await wakeOnce(route, { board: "brd_a1", team: "team_x" }, from, deliveries);
  }

  const answers = new Map(
    deliveries.map((delivery) => [
      delivery.message,
      (delivery.options as { answerText?: string }).answerText,
    ]),
  );
  assert.equal(deliveries.length, 2);
  assert.equal(answers.get("@julian 1"), "1");
  assert.equal(answers.get("approve it"), "approve it");
});

test("a click answer on a resolved session that ended posts the stale-prompt notice in the thread", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  await watchWork("team_x", "brd_a1");
  const route = tenantRoute({
    multiTenant: { resolve: (wake) => [{ ...AGENT, sessionAddress: `s-${wake.message.thread}` }] },
    profile: "svc",
  });
  const a = teams.byId.get("brd_a1")!;
  await ensureInteractionSchemas({ createSchema: (input) => a.as("alice", "/schemas", input) });
  const root = (await a.as("alice", "/messages", { channel: "work", text: "Deploy it." })).message;
  const click =
    '```json#eve-interaction-answer@1\n{"interactionId":"int-1","optionId":"approve"}\n```';
  await a.as("bob", "/messages", { re: root.id, text: `Approve\n\n${click}` });

  const { deliveries, from } = recorder(new SessionNotActiveError());
  for (let pull = 0; pull < 8 && deliveries.length < 2; pull += 1) {
    await wakeOnce(route, { board: "brd_a1", team: "team_x" }, from, deliveries);
  }

  assert.deepEqual(
    deliveries.map((delivery) => delivery.via),
    ["send", "respond"],
  );
  const { replies } = await createBoardClient({
    id: "brd_a1",
    profile: "svc",
    team: "team_x",
  }).thread(root.id);
  assert.ok(replies.some((reply) => /no longer open/u.test(reply.text)));
});

test("a target whose grants don't cover the message's channel is skipped", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  await watchWork("team_x", "brd_a1");
  const route = tenantRoute({
    multiTenant: {
      resolve: (wake) => [
        {
          can: { "other/": "all" },
          profile: "julian-claude",
          sessionAddress: `s:${wake.message.id}`,
        },
      ],
    },
    profile: "svc",
  });
  await teams.byId.get("brd_a1")!.as("alice", "/messages", { channel: "work", text: "hi" });
  const { deliveries, from } = recorder();
  await wakeOnce(route, { board: "brd_a1", team: "team_x" }, from, deliveries).catch(
    () => undefined,
  );
  assert.equal(deliveries.length, 0);
});

test("a session acts as its own profile, only with that profile's grants, and only on its own board", async () => {
  const teams = await startTeamBoards([
    { id: "brd_a1", name: "A", team: "team_x" },
    { id: "brd_b1", name: "B", team: "team_y" },
  ]);
  await teams.byId
    .get("brd_a1")!
    .as("alice", "/messages", { channel: "elsewhere", text: "private" });
  const asked: unknown[] = [];
  const settings: BoardSettings = {
    multiTenant: {
      session: (session) => {
        asked.push(session);
        if (session.profile === "julian-claude") {
          return { ...AGENT, board: "brd_a1", team: "team_x" };
        }
        if (session.profile === "wrong-tenant")
          return { ...AGENT, profile: "wrong-tenant", team: "team_y" };
        return null;
      },
    },
    profile: "svc",
  };
  const channel = compiledChannel(createBoardChannel(() => settings));
  const state: BoardChannelState = {
    board: "brd_a1",
    channel: "work",
    profile: "julian-claude",
    team: "team_x",
    threadId: null,
  };
  const { board } = channel.adapter.createAdapterContext({ session: {}, state });

  const posted = await board.post("work/one", { text: "in scope" });
  assert.equal(posted.by.profile, "julian-claude");
  await assert.rejects(board.post("elsewhere", { text: "out of scope" }), /./u);
  assert.equal(
    teams.byId.get("brd_b1")!.calls.some((call) => call.startsWith("POST /messages")),
    false,
  );
  assert.deepEqual(asked[0], { board: "brd_a1", profile: "julian-claude", team: "team_x" });

  const metadata = channel.adapter.instrumentation.metadata(state);
  assert.equal(metadata.boardProfile, "julian-claude");
  assert.equal(metadata.boardTeam, "team_x");
  const tool = { callId: "c1", metadata: { ...metadata, boardThread: posted.id } };
  assert.ok(
    (
      await runTool(
        defineBoardPostTool(() => settings),
        { channel: "work/two", text: "tool" },
        tool,
      )
    ).id,
  );
  await assert.rejects(
    runTool(
      defineBoardPostTool(() => settings),
      { channel: "elsewhere", text: "no" },
      { ...tool, callId: "c2" },
    ),
    /./u,
  );
  const read = await runTool(
    defineBoardReadTool(() => settings),
    { channel: "elsewhere" },
    { ...tool, callId: "c3" },
  );
  assert.deepEqual(read.threads ?? [], []);
  await assert.rejects(
    runTool(
      defineBoardPostTool(() => settings),
      { board: "brd_b1", channel: "work/x", text: "other tenant" },
      { ...tool, callId: "c4" },
    ),
    /only board "brd_a1"/u,
  );

  const mismatched = { ...state, profile: "wrong-tenant" };
  await assert.rejects(
    channel.adapter
      .createAdapterContext({ session: {}, state: mismatched })
      .board.post("work/one", { text: "x" }),
    /different profile or board/u,
  );
  await assert.rejects(
    channel.adapter
      .createAdapterContext({ session: {}, state: { ...state, profile: "revoked" } })
      .board.post("work/one", { text: "x" }),
    /may no longer act/u,
  );
});

test("a session's outgoing hook vets every post and reply it writes, in tools and in the turn's own replies, and names the channel of a reply's thread", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  const seen: unknown[] = [];
  const settings: BoardSettings = {
    multiTenant: {
      session: () => ({
        ...AGENT,
        board: "brd_a1",
        outgoing: (post) => {
          seen.push(post);
          return post.channel === "work/human" ? "Only V can post in work/human." : undefined;
        },
        team: "team_x",
      }),
    },
    profile: "svc",
  };
  const channel = compiledChannel(createBoardChannel(() => settings));
  const state: BoardChannelState = {
    board: "brd_a1",
    channel: "work",
    profile: "julian-claude",
    team: "team_x",
    threadId: null,
  };
  const { board } = channel.adapter.createAdapterContext({ session: {}, state });

  const allowed = await board.post("work/one", { text: "hi @[user:1]" });
  assert.deepEqual(seen[0], {
    channel: "work/one",
    mentions: ["user:1"],
    reply: false,
    text: "hi @[user:1]",
  });
  await assert.rejects(board.post("work/human", { text: "x" }), /Only V can post in work\/human/u);
  const metadata = channel.adapter.instrumentation.metadata(state);
  const tool = { callId: "c1", metadata: { ...metadata, boardThread: allowed.id } };
  await assert.rejects(
    runTool(
      defineBoardPostTool(() => settings),
      { channel: "work/human", text: "tool" },
      tool,
    ),
    /Only V can post in work\/human/u,
  );
  assert.equal(
    teams.byId.get("brd_a1")!.calls.filter((call) => call.startsWith("POST /messages")).length,
    1,
  );
  await teams.byId
    .get("brd_a1")!
    .as("alice", "/messages", { channel: "work/human", text: "person" });
  const human = (
    await createBoardClient(
      { id: "brd_a1", profile: "julian-claude", team: "team_x" },
      { "work/": "all" },
    ).threads({ channel: "work/human" })
  )[0]!;
  const inHuman = channel.adapter.createAdapterContext({
    session: {},
    state: { ...state, threadId: human.message.id },
  }).board;
  await assert.rejects(inHuman.reply("answer"), /Only V can post in work\/human/u);
  assert.equal(seen.at(-1) && (seen.at(-1) as { reply: boolean }).reply, true);
});

test("outgoing also vets tasks, schedules, and edits, so no write path reaches a channel around it", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  const seen: string[] = [];
  const client = createBoardClient(
    { id: "brd_a1", profile: "julian-claude", team: "team_x" },
    { "work/": "all" },
    (post) => {
      seen.push(`${post.channel}:${post.reply}:${post.text}`);
      return post.channel === "work/human" ? "Only V can write in work/human." : undefined;
    },
  );
  await assert.rejects(client.createTask("work/human", { text: "task" }), /Only V can write/u);
  await assert.rejects(
    client.schedule({ channel: "work/human" }, { in: "1h", text: "later" }),
    /Only V can write/u,
  );
  const ok = await client.post("work/one", { text: "hello" });
  await client.createTask("work/one", { text: "do it" });
  await client.schedule({ channel: "work/one" }, { in: "1h", text: "tick" });
  await client.edit(ok.id, "hello again");
  await client.schedule({ re: ok.id }, { in: "1h", text: "remind" });
  assert.deepEqual(seen, [
    "work/human:false:task",
    "work/human:false:later",
    "work/one:false:hello",
    "work/one:false:do it",
    "work/one:false:tick",
    "work/one:false:hello again",
    "work/one:true:remind",
  ]);
  const calls = teams.byId.get("brd_a1")!.calls;
  assert.equal(calls.filter((call) => call.includes("work/human")).length, 0);
});

test("multiTenant can't be combined with per-board settings, which tenant sessions would skip", () => {
  const parses = (input: unknown) =>
    (extension.schema as { safeParse(input: unknown): { success: boolean } }).safeParse(input)
      .success;
  assert.equal(parses({ multiTenant: {}, profile: "svc" }), true);
  assert.equal(parses({ boards: { a: { can: ["read"], name: "alpha" } } }), true);
  assert.equal(parses({ boards: { a: { can: ["read"], name: "alpha" } }, multiTenant: {} }), false);
  assert.equal(parses({ boards: { "*": true }, multiTenant: {} }), false);
});

test("the boards tool tells a tenant session about its own board only", async () => {
  await startTeamBoards([
    { id: "brd_a1", name: "A", team: "team_x" },
    { id: "brd_b1", name: "B", team: "team_x" },
  ]);
  const settings: BoardSettings = {
    can: { "work/": "all" },
    multiTenant: { session: () => ({ ...SVC, board: "brd_a1", team: "team_x" }) },
    profile: "svc",
  };
  const channel = compiledChannel(createBoardChannel(() => settings));
  const state: BoardChannelState = {
    board: "brd_a1",
    channel: "work",
    profile: "svc",
    team: "team_x",
    threadId: null,
  };
  const metadata = channel.adapter.instrumentation.metadata(state);
  const result = await runTool(
    defineBoardBoardsTool(() => settings),
    {},
    { callId: "c1", metadata },
  );
  assert.deepEqual(result, {
    boards: [{ board: "brd_a1", default: true, id: "brd_a1", team: "team_x" }],
    defaultBoardId: "brd_a1",
  });
});

test("a tenant session never inherits the deployment's grants: it acts only through multiTenant.session", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  const a = teams.byId.get("brd_a1")!;
  const root = (await a.as("alice", "/messages", { channel: "work", text: "hi" })).message;
  const state: BoardChannelState = {
    board: "brd_a1",
    channel: "work",
    profile: "svc",
    team: "team_x",
    threadId: root.id,
  };
  const contextFor = (settings: BoardSettings, session: BoardChannelState) =>
    compiledChannel(createBoardChannel(() => settings)).adapter.createAdapterContext({
      session: {},
      state: session,
    }).board;

  const unresolved: BoardSettings = {
    can: { "work/": "all" },
    multiTenant: { resolve: () => [] },
    profile: "svc",
  };
  await assert.rejects(
    contextFor(unresolved, state).reply("as the deployment"),
    /multiTenant\.session/u,
  );
  await assert.rejects(
    contextFor(unresolved, { ...state, profile: undefined }).reply("no profile"),
    /needs a profile/u,
  );

  const resolved: BoardSettings = {
    multiTenant: {
      resolve: () => [],
      session: (session) =>
        session.profile === "svc" ? { ...SVC, board: "brd_a1", team: "team_x" } : null,
    },
    profile: "svc",
  };
  const board = contextFor(resolved, state);
  const reply = await board.reply("in team_x");
  assert.equal(reply.by.profile, "svc");
  await board.typing("working");
  assert.ok(a.calls.some((call) => call.includes("typing")));
  assert.equal(teams.listCalls.length, 0);
  await assert.rejects(
    contextFor(resolved, { ...state, profile: "julian-claude" }).reply("as someone else"),
    /no longer act/u,
  );
});

test("a task claimed in a tenant session renews and settles under the session's team and profile", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  const a = teams.byId.get("brd_a1")!;
  const { task } = await a.as("alice", "/tasks", { channel: "work/a", text: "Fix the cache." });
  const asked: unknown[] = [];
  const settings: BoardSettings = {
    multiTenant: {
      session: (session) => {
        asked.push(session);
        return session.profile === "julian-claude"
          ? { ...AGENT, board: "brd_a1", team: "team_x" }
          : null;
      },
    },
    profile: "svc",
  };
  const metadata = {
    board: "brd_a1",
    boardProfile: "julian-claude",
    boardTeam: "team_x",
    boardThread: null,
  };
  const claimed = await runTool(
    defineBoardClaimTaskTool(() => settings),
    { id: String(task.id) },
    { callId: "cl1", channelKind: "channel:slack", metadata },
  );
  assert.equal(claimed.claimed, true);
  assert.equal(readSessionClaim()!.team, "team_x");
  assert.equal(readSessionClaim()!.profile, "julian-claude");

  const hook = createBoardClaimsHook(() => settings);
  const events = hook.events as Record<string, (event: unknown, ctx: unknown) => Promise<void>>;
  asked.length = 0;
  await events["turn.started"]!({}, {});
  await events["call.started"]!({ data: { callId: "c-1", taskId: "sub-1" } }, {});
  assert.notEqual(readSessionClaim(), null);
  assert.ok(asked.length >= 2);
  assert.deepEqual(asked[0], { board: "brd_a1", profile: "julian-claude", team: "team_x" });

  const done = await runTool(
    defineBoardCompleteTaskTool(() => settings),
    { result: "Fixed." },
    { callId: "cl2", channelKind: "channel:slack", metadata },
  );
  assert.equal(done.settled, "completed");
  assert.equal(readSessionClaim(), null);
  assert.equal(
    (await createBoardClient({ id: "brd_a1", profile: "svc", team: "team_x" }).thread(task.id))
      .message.task?.state,
    "completed",
  );
});

test("a tenant wake on the default watch path starts sessions in the wake's team, and they reply there", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  await createWatch({
    action: { type: "converse" },
    client: createBoardClient({ id: "brd_a1", team: "team_x" }),
    id: "w-work",
    instructions: "Answer it.",
    tail: "work/",
    watchChannel: DEFAULT_WATCH_CHANNEL,
  });
  const a = teams.byId.get("brd_a1")!;
  const settings: BoardSettings = {
    multiTenant: {
      session: () => ({ ...SVC, board: "brd_a1", profile: "eve", team: "team_x" }),
    },
  };
  const route = tenantRoute(settings);
  const root = (await a.as("alice", "/messages", { channel: "work", text: "hello" })).message;

  const { deliveries, from } = recorder();
  await wakeOnce(route, { board: "brd_a1", team: "team_x" }, from, deliveries);
  assert.equal(deliveries.length, 1);
  const state = deliveries[0]!.options.state!;
  assert.equal(state.team, "team_x");
  assert.equal(state.board, "brd_a1");

  const channel = compiledChannel(createBoardChannel(() => settings));
  const { board } = channel.adapter.createAdapterContext({
    session: {},
    state: { channel: "work", task: null, ...state, threadId: root.id } as BoardChannelState,
  });
  const reply = await board.reply("hi back");
  assert.equal(reply.re, root.id);
  assert.equal(teams.listCalls.length, 0);
});

test("a watch match is acked once too: plain when it started a session, skipped for the deployment's own post", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  await createWatch({
    action: { type: "converse" },
    client: createBoardClient({ id: "brd_a1", team: "team_x" }),
    id: "w-work",
    instructions: "Answer it.",
    tail: "work/",
    watchChannel: DEFAULT_WATCH_CHANNEL,
  });
  const a = teams.byId.get("brd_a1")!;
  const acks = recordAcks();
  const route = tenantRoute({
    multiTenant: { session: () => ({ ...SVC, board: "brd_a1", profile: "eve", team: "team_x" }) },
  });
  await createBoardClient({ id: "brd_a1", team: "team_x" }).post("work", {
    text: "from the deployment itself",
  });
  await a.as("alice", "/messages", { channel: "work", text: "ordinary" });

  const { deliveries, from } = recorder();
  for (let pull = 0; pull < 8 && acks.length < 2; pull += 1) {
    await wakeOnce(route, { board: "brd_a1", team: "team_x" }, from, deliveries);
    if (acks.length < 2) await new Promise((resolve) => setTimeout(resolve, 25));
  }

  assert.deepEqual(
    deliveries.map((delivery) => delivery.message),
    ["ordinary"],
  );
  assert.equal(acks.length, 2, "one ack for the deployment's post and one for the person's post");
  assert.equal(acks.filter((ack) => ack.skip !== true).length, 1);
  assert.ok(acks.every((ack) => ack.error === undefined));
});

test("typing passes a lease through and cuts the status to 50 characters", async () => {
  const { as } = await startBoard();
  const sent: unknown[] = [];
  const inner = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.url.includes("typing")) sent.push(await request.clone().json());
    return await inner(request);
  };
  const root = (await as("alice", "/messages", { channel: "work", text: "hi" })).message;
  const client = createBoardClient({ profile: "helper" });

  await client.typing(root.id, "x".repeat(80), { lease: 7 });
  await client.typing(root.id, "short");

  assert.deepEqual(sent[0], { lease: 7, status: "x".repeat(50) });
  assert.deepEqual(sent[1], { status: "short" });
});
