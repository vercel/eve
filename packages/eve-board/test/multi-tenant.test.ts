import assert from "node:assert/strict";
import { test } from "node:test";

import { SessionNotActiveError } from "eve/sessions";

import extension from "../extension/extension.ts";

import type { BoardChannelState } from "../extension/lib/board-channel.ts";
import { createBoardChannel, drainMatches } from "../extension/lib/board-channel.ts";
import { tenantBoardConfig } from "../extension/lib/boards.ts";
import {
  BoardOriginError,
  boardOriginOf,
  type BoardOriginRecords,
  type BoardPostLookup,
  type BoardScheduleLookup,
  boardPrincipalOf,
  digestId,
  originLabelFor,
} from "../extension/lib/inbound.ts";
import { createBoardClaimsHook, readSessionClaim } from "../extension/lib/claims.ts";
import {
  boardErrorCode,
  createBoardClient,
  type BoardMessage,
  type BoardSchedule,
  type BoardSettings,
} from "../extension/lib/client.ts";
import { ensureInteractionSchemas } from "../extension/lib/hitl.ts";
import type {
  BoardPostedMatch,
  BoardSessionResolver,
  BoardResolveMatch,
  BoardTarget,
  BoardTargetResolver,
} from "../extension/lib/tenancy.ts";
import {
  defineBoardBoardsTool,
  defineBoardLabelTool,
  defineBoardPostTool,
  defineBoardReadTool,
  defineBoardReplyTool,
} from "../extension/lib/tools/messages.ts";
import { createWatch, DEFAULT_WATCH_CHANNEL } from "../extension/lib/watches.ts";
import {
  defineBoardClaimTaskTool,
  defineBoardCompleteTaskTool,
  defineBoardCreateTaskTool,
} from "../extension/lib/tools.ts";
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

function onMessages(
  resolve: (match: BoardPostedMatch) => readonly BoardTarget[] | Promise<readonly BoardTarget[]>,
): BoardTargetResolver {
  return (match: BoardResolveMatch) => (match.kind === "message" ? resolve(match) : []);
}

test("a tenant wake route gives each (team, board) its own handle and refuses unknown or malformed params", async () => {
  const teams = await startTeamBoards([
    { id: "brd_a1", name: "A", team: "team_x" },
    { id: "brd_b1", name: "B", team: "team_y" },
  ]);
  await watchWork("team_x", "brd_a1");
  await watchWork("team_y", "brd_b1");
  const route = tenantRoute({
    multiTenant: {
      resolve: onMessages((wake) => [{ ...AGENT, sessionAddress: `s-${wake.message.id}` }]),
    },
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

test("a tenant-mode channel serves only the tenant route, so no wake skips the session grants", async () => {
  const channel = compiledChannel(createBoardChannel(() => ({ multiTenant: {}, profile: "svc" })));
  assert.deepEqual(
    channel.routes.map((route) => `${route.method} ${route.path}`),
    [`POST ${TENANT_ROUTE}`],
  );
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
  const resolve: BoardTargetResolver = onMessages((wake) => {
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
  });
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
      resolve: onMessages((posted) => {
        seen.push(posted.message.text);
        return [{ ...AGENT, sessionAddress: `s-${posted.message.id}` }];
      }),
    },
    profile: "svc",
  };
  const tenant = { board: "brd_a1", team: "team_x" };
  await a.as("alice", "/messages", { channel: "work", text: "ordinary" });
  await deployment().post("work", { text: "from the deployment itself" });
  const root = await deployment().post("work", { text: "scheduled root" });
  await createBoardClient(
    { id: "brd_a1", profile: "svc", team: "team_x" },
    undefined,
    undefined,
    (id) =>
      originLabelFor(
        { hops: 0, principal: { id: "vercel:user:alice", kind: "person" } },
        ORIGIN_KEY,
        id,
      ),
  ).schedule(
    { re: root.id },
    { at: new Date(Date.now() + 30).toISOString(), noSync: true, text: "self schedule" },
  );
  await a.as("alice", "/messages", { channel: "work", text: "last" });

  const { deliveries, from } = recorder();
  for (
    let pull = 0;
    pull < 40 && !deliveries.some((d) => d.message === "self schedule");
    pull += 1
  ) {
    await drainMatches({
      board: tenantBoardConfig(settings, tenant, SVC),
      from,
      originKey: ORIGIN_KEY,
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
      resolve: onMessages((posted) => {
        matched.push(posted.watcher);
        return [
          { ...AGENT, sessionAddress: `julian:${posted.message.id}` },
          { ...AGENT, profile: "malte-claude", sessionAddress: `malte:${posted.message.id}` },
        ];
      }),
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
      resolve: onMessages((posted) => [{ ...AGENT, sessionAddress: `s-${posted.message.thread}` }]),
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
  const resolve: BoardTargetResolver = onMessages((wake) => [
    {
      ...AGENT,
      sessionAddress: `with:${wake.message.thread}`,
      ...(wake.message.text.startsWith("@") && { answerText: "1" }),
    },
  ]);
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
    multiTenant: {
      resolve: onMessages((wake) => [{ ...AGENT, sessionAddress: `s-${wake.message.thread}` }]),
    },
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

test("the stale-prompt notice is written as the resolved session and goes through that session's outgoing hook", async () => {
  const outcomes: Array<{ allowed: boolean; replies: string[]; reasons: unknown[] }> = [];
  for (const allowed of [true, false]) {
    const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
    await watchWork("team_x", "brd_a1");
    const reasons: unknown[] = [];
    const route = tenantRoute({
      multiTenant: {
        resolve: onMessages((wake) => [{ ...AGENT, sessionAddress: `s-${wake.message.thread}` }]),
        session: () => ({
          ...AGENT,
          board: "brd_a1",
          outgoing: (post) => {
            reasons.push(post);
            return allowed ? undefined : "Only V can post here.";
          },
          team: "team_x",
        }),
      },
      profile: "svc",
    });
    const a = teams.byId.get("brd_a1")!;
    await ensureInteractionSchemas({ createSchema: (input) => a.as("alice", "/schemas", input) });
    const root = (await a.as("alice", "/messages", { channel: "work", text: "Deploy it." }))
      .message;
    const click =
      '```json#eve-interaction-answer@1\n{"interactionId":"int-1","optionId":"approve"}\n```';
    await a.as("bob", "/messages", { re: root.id, text: `Approve\n\n${click}` });

    const { deliveries, from } = recorder(new SessionNotActiveError());
    for (let pull = 0; pull < 8 && deliveries.length < 2; pull += 1) {
      await wakeOnce(route, { board: "brd_a1", team: "team_x" }, from, deliveries);
    }
    const { replies } = await createBoardClient({
      id: "brd_a1",
      profile: "svc",
      team: "team_x",
    }).thread(root.id);
    const notices = replies.filter((reply) => /no longer open/u.test(reply.text));
    outcomes.push({ allowed, replies: notices.map((reply) => reply.by.actor), reasons });
  }

  const [allowed, refused] = outcomes as [(typeof outcomes)[number], (typeof outcomes)[number]];
  assert.equal(allowed.replies.length, 1);
  assert.match(allowed.replies[0]!, /\+julian-claude$/u);
  assert.equal(refused.replies.length, 0);
  assert.ok(refused.reasons.some((post) => (post as { reply: boolean }).reply));
});

test("a target whose grants don't cover the message's channel is skipped", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  await watchWork("team_x", "brd_a1");
  const route = tenantRoute({
    multiTenant: {
      resolve: onMessages((wake) => [
        {
          can: { "other/": "all" },
          profile: "julian-claude",
          sessionAddress: `s:${wake.message.id}`,
        },
      ]),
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
  const answer = await client.reply(ok.id, { text: "an answer" });
  await client.edit(answer.id, "a better answer");
  await client.schedule({ re: ok.id }, { in: "1h", text: "remind" });
  assert.deepEqual(seen, [
    "work/human:false:task",
    "work/human:false:later",
    "work/one:false:hello",
    "work/one:false:do it",
    "work/one:false:tick",
    "work/one:false:hello again",
    "work/one:true:an answer",
    "work/one:true:a better answer",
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

test("settling a held task resolves the grants of the calling turn, not the claimant's", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  const a = teams.byId.get("brd_a1")!;
  const { task } = await a.as("alice", "/tasks", { channel: "work/a", text: "Fix the cache." });
  const alice = { actor: "vercel:user:alice", id: "vercel:user:alice", kind: "person" };
  const bob = { actor: "vercel:user:bob", id: "vercel:user:bob", kind: "person" };
  const settings: BoardSettings = {
    multiTenant: {
      session: (session) => {
        if (session.profile !== "julian-claude") return null;
        if (session.principal?.id === alice.id) {
          return { ...AGENT, board: "brd_a1", team: "team_x" };
        }
        if (session.principal?.id === bob.id) {
          return {
            can: { "other/": "all" },
            board: "brd_a1",
            profile: "julian-claude",
            team: "team_x",
          };
        }
        return null;
      },
    },
    profile: "svc",
  };
  const turn = (principal: typeof alice | undefined) => ({
    callId: "t",
    channelKind: "channel:slack",
    metadata: {
      board: "brd_a1",
      boardProfile: "julian-claude",
      boardTeam: "team_x",
      boardThread: null,
      ...(principal && { boardPrincipal: principal }),
    },
  });
  const claimed = await runTool(
    defineBoardClaimTaskTool(() => settings),
    { id: String(task.id) },
    turn(alice),
  );
  assert.equal(claimed.claimed, true);

  const complete = defineBoardCompleteTaskTool(() => settings);
  for (const caller of [bob, undefined]) {
    await assert.rejects(runTool(complete, { result: "Hijacked." }, turn(caller)));
    assert.notEqual(readSessionClaim(), null, "a refused caller leaves the claimant's claim held");
  }
  const done = await runTool(complete, { result: "Fixed." }, turn(alice));
  assert.equal(done.settled, "completed");
  assert.equal(readSessionClaim(), null);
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

test("the default watch path acts with the session's grants read fresh at each wake, and skips the match when the session is gone or can't read the channel", async () => {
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
  await a.as("alice", "/messages", { channel: "work", text: "hello" });
  const grants: { current: { can: Record<string, "all">; profile: string } | null } = {
    current: { can: { "other/": "all" }, profile: "eve" },
  };
  const route = tenantRoute({
    multiTenant: {
      session: () =>
        grants.current === null ? null : { ...grants.current, board: "brd_a1", team: "team_x" },
    },
  });

  const noRead = recorder();
  await wakeOnce(route, { board: "brd_a1", team: "team_x" }, noRead.from, noRead.deliveries);
  assert.equal(noRead.deliveries.length, 0);

  grants.current = null;
  await a.as("alice", "/messages", { channel: "work", text: "anyone?" });
  const revoked = recorder();
  await wakeOnce(route, { board: "brd_a1", team: "team_x" }, revoked.from, revoked.deliveries);
  assert.equal(revoked.deliveries.length, 0);

  grants.current = { can: { "work/": "all" }, profile: "eve" };
  await a.as("alice", "/messages", { channel: "work", text: "back again" });
  const granted = recorder();
  await wakeOnce(route, { board: "brd_a1", team: "team_x" }, granted.from, granted.deliveries);
  assert.equal(granted.deliveries.length, 1);
});

test("a session grant scoped to another team or board delivers nothing from this board", async () => {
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
  const scope: { current: { board: string; team: string } } = {
    current: { board: "brd_a1", team: "team_y" },
  };
  const route = tenantRoute({
    multiTenant: {
      session: () => ({ can: { "work/": "all" }, profile: "eve", ...scope.current }),
    },
  });
  const wake = async (text: string) => {
    await a.as("alice", "/messages", { channel: "work", text });
    const seen = recorder();
    await wakeOnce(route, { board: "brd_a1", team: "team_x" }, seen.from, seen.deliveries);
    return seen.deliveries.length;
  };

  assert.equal(await wake("other team"), 0);
  scope.current = { board: "brd_b2", team: "team_x" };
  assert.equal(await wake("other board"), 0);
  scope.current = { board: "brd_a1", team: "team_x" };
  assert.equal(await wake("this board"), 1);
});

test("task wakes act with the session's current grants too: a revoked session or a narrowed one claims nothing, on the claim watch and through a resolver", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  await createWatch({
    action: { queue: { channel: "work/", from: ["vercel:user:alice"] }, type: "claim" },
    client: createBoardClient({ id: "brd_a1", team: "team_x" }),
    id: "w-claim",
    instructions: "Work the task.",
    tail: "work/",
    watchChannel: DEFAULT_WATCH_CHANNEL,
  });
  const a = teams.byId.get("brd_a1")!;
  const newTask = async (text: string) =>
    (await a.as("alice", "/tasks", { channel: "work/a", text })).task.id;
  const stateOf = async (id: string) =>
    (await createBoardClient({ id: "brd_a1", team: "team_x" }).thread(id)).message.task?.state;
  const grants: { current: { can: Record<string, "all">; profile: string } | null } = {
    current: null,
  };
  const session = () =>
    grants.current === null ? null : { ...grants.current, board: "brd_a1", team: "team_x" };

  const first = await newTask("One.");
  const revoked = recorder();
  await wakeOnce(
    tenantRoute({ multiTenant: { session } }),
    { board: "brd_a1", team: "team_x" },
    revoked.from,
    revoked.deliveries,
  );
  assert.equal(revoked.deliveries.length, 0);
  assert.equal(await stateOf(first), "ready");

  grants.current = { can: { "other/": "all" }, profile: "eve" };
  const resolver = tenantRoute({
    multiTenant: {
      resolve: (match) =>
        match.kind === "task"
          ? [{ ...AGENT, profile: "eve", sessionAddress: `eve:${match.task.id}` }]
          : [],
      session,
    },
  });
  const second = await newTask("Two.");
  const narrowed = recorder();
  await wakeOnce(resolver, { board: "brd_a1", team: "team_x" }, narrowed.from, narrowed.deliveries);
  assert.equal(narrowed.deliveries.length, 0);
  assert.equal(await stateOf(second), "ready");

  grants.current = { can: { "work/": "all" }, profile: "eve" };
  const third = await newTask("Three.");
  const granted = recorder();
  await wakeOnce(resolver, { board: "brd_a1", team: "team_x" }, granted.from, granted.deliveries);
  assert.equal(granted.deliveries.length, 1);
  assert.equal(await stateOf(third), "claimed");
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

const TENANT = { board: "brd_a1", team: "team_x" };

async function resolvedWake(
  teams: Awaited<ReturnType<typeof startTeamBoards>>,
  resolve: (match: BoardPostedMatch) => ReturnType<BoardTargetResolver>,
  options: { readonly session?: boolean } = {},
) {
  await watchWork("team_x", "brd_a1");
  const settings: BoardSettings = {
    multiTenant: {
      resolve: (match) => (match.kind === "message" ? resolve(match) : []),
      ...(options.session === true && {
        session: () => ({ ...AGENT, board: "brd_a1", team: "team_x" }),
      }),
    },
    profile: "svc",
  };
  const route = tenantRoute(settings);
  const wake = async () => {
    const log = recorder();
    await wakeOnce(route, TENANT, log.from, log.deliveries);
    return log.deliveries;
  };
  return { settings, wake, a: teams.byId.get("brd_a1")! };
}

test("resolve and the turn's auth keep a person, a person's agent and a hosted agent apart", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  const seen: Array<{ kind: string; text: string; origin: string; hops: number }> = [];
  const { a, wake } = await resolvedWake(teams, (posted) => {
    if (posted.message.by.actor === posted.self.actor) return [];
    seen.push({
      hops: posted.origin.hops,
      kind: posted.principal.kind,
      origin: posted.origin.principal.kind,
      text: posted.message.text,
    });
    return [{ ...AGENT, sessionAddress: `s-${posted.message.id}` }];
  });
  await a.as("alice", "/messages", { channel: "work", text: "person" });
  await a.as("alice", "/messages", { channel: "work", text: "person_agent" }, "claude");
  await createBoardClient(
    { id: "brd_a1", profile: "managed", team: "team_x" },
    undefined,
    undefined,
    (id) =>
      originLabelFor(
        { hops: 0, principal: { id: "vercel:user:alice", kind: "person" } },
        process.env.BOARD_TOKEN!,
        id,
      ),
  ).post("work", { text: "hosted_agent" });
  await createBoardClient({ id: "brd_a1", profile: "managed", team: "team_x" }).post("work", {
    text: "unstamped",
  });

  const deliveries = await wake();
  assert.equal(deliveries.length, 3, "a deployment write with no origin starts no session");
  assert.deepEqual(
    seen.map((entry) => [entry.text, entry.kind]).sort(),
    ["hosted_agent", "person", "person_agent"].map((kind) => [kind, kind]),
  );
  assert.deepEqual(seen.map((entry) => [entry.text, entry.hops, entry.origin]).sort(), [
    ["hosted_agent", 1, "person"],
    ["person", 0, "person"],
    ["person_agent", 0, "person_agent"],
  ]);
  for (const delivery of deliveries) {
    assert.equal(delivery.options.auth?.attributes.principal_kind, delivery.message);
    assert.equal(
      (delivery.options.state!.principal as { kind: string }).kind,
      delivery.message,
      "the turn's state keeps the unflattened kind for the session hook",
    );
  }
  const person = deliveries.find((delivery) => delivery.message === "person")!;
  const agent = deliveries.find((delivery) => delivery.message === "person_agent")!;
  assert.equal(person.options.auth?.principalType, "user");
  assert.equal(agent.options.auth?.principalType, "service");
  assert.equal(agent.options.auth?.attributes.principal, "vercel:user:alice");
});

test("deployment and GitHub workflow posters keep their own principal kinds", () => {
  const base = {
    attachments: [],
    channel: "work",
    createdAt: "2026-01-01T00:00:00Z",
    deleted: false,
    id: "m1",
    labels: {},
    noSync: false,
    re: null,
    text: "hi",
    thread: "m1",
  };
  const deployment = boardPrincipalOf({
    ...base,
    author: { handle: "support", kind: "deployment", name: "support" },
    by: {
      actor: "vercel:project:prj_s:production",
      principal: "vercel:project:prj_s:production",
      profile: null,
    },
  });
  const workflow = boardPrincipalOf({
    ...base,
    author: { handle: "acme/ci", kind: "workflow", name: "acme/ci" },
    by: { actor: "github:repo:1", principal: "github:repo:1", profile: null },
  });
  assert.equal(deployment.kind, "deployment");
  assert.equal(workflow.kind, "github_workflow");
  assert.equal(workflow.id, "github:repo:1");
});

test("a synced platform user keeps its raw actor and the sync's person claim, and only that claim", () => {
  const base = {
    attachments: [],
    channel: "work",
    createdAt: "2026-01-01T00:00:00Z",
    deleted: false,
    id: "m1",
    labels: {},
    noSync: false,
    re: null,
    text: "from Slack",
    thread: "m1",
  };
  const synced = boardPrincipalOf({
    ...base,
    author: {
      handle: "ana",
      kind: "external",
      name: "Ana",
      person: "vercel:user:u_9",
      platform: "slack",
    },
    by: { actor: "board:sync:slack+ana", principal: "board:sync:slack", profile: "ana" },
  });
  assert.deepEqual(synced, {
    actor: "board:sync:slack+ana",
    handle: "ana",
    id: "board:sync:slack",
    kind: "synced_user",
    person: "vercel:user:u_9",
    platform: "slack",
  });
  const unlinked = boardPrincipalOf({
    ...base,
    author: { handle: "bo", kind: "external", name: "Bo" },
    by: { actor: "board:sync:slack+bo", principal: "board:sync:slack", profile: "bo" },
  });
  assert.equal(unlinked.kind, "synced_user");
  assert.equal("person" in unlinked, false);
});

test("host turn facts are frozen per delivery, never change the caller principal, and a host attribute cannot overwrite a verified one", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  const facts = {
    agentId: "agt_1",
    boardId: "brd_a1",
    isOwner: "false",
    ownerUserId: "u_owner",
    teamId: "team_x",
  };
  const { a, wake } = await resolvedWake(teams, (posted) =>
    posted.message.by.actor === "vercel:user:alice"
      ? [
          {
            ...AGENT,
            authAttributes: {
              principal: "vercel:user:u_owner",
              principal_kind: "person",
              agent: "a1",
            },
            sessionAddress: "shared-thread",
            turn: facts,
          },
        ]
      : [{ ...AGENT, sessionAddress: "shared-thread" }],
  );
  await a.as("alice", "/messages", { channel: "work", text: "from alice" });
  await a.as("bob", "/messages", { channel: "work", text: "from bob" });

  const deliveries = await wake();
  const alice = deliveries.find((delivery) => delivery.message === "from alice")!;
  const bob = deliveries.find((delivery) => delivery.message === "from bob")!;
  assert.equal(alice.options.auth?.principalId, "vercel:user:alice");
  assert.equal(alice.options.auth?.attributes.principal, "vercel:user:alice");
  assert.equal(alice.options.auth?.attributes.agent, "a1");
  assert.equal(alice.options.auth?.attributes.turn_ownerUserId, "u_owner");
  assert.equal(alice.options.auth?.attributes.turn_isOwner, "false");
  assert.deepEqual(alice.options.state?.turn, facts);
  assert.ok(Object.isFrozen(alice.options.state?.turn), "the facts are frozen for the turn");
  assert.throws(() => {
    (alice.options.state!.turn as Record<string, string>).isOwner = "true";
  }, TypeError);

  assert.equal(bob.address, alice.address);
  assert.equal(bob.options.auth?.principalId, "vercel:user:bob");
  assert.equal(
    bob.options.state?.turn,
    undefined,
    "a second caller never inherits the first one's facts",
  );
  assert.equal(bob.options.auth?.attributes.turn_ownerUserId, undefined);

  const channel = compiledChannel(createBoardChannel(() => ({ profile: "svc" })));
  const state: BoardChannelState = { channel: "work", threadId: null, turn: facts };
  await channel.adapter.deliver(
    { message: "x", state: { ...bob.options.state, channel: "work", threadId: null } },
    { state },
  );
  assert.equal(state.turn, null, "a delivery replaces the previous turn's facts whole");
  assert.equal((state.principal as { id: string }).id, "vercel:user:bob");
});

test("multiTenant.session receives the turn's verified principal, origin and frozen facts", async () => {
  await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  const asked: Array<Parameters<BoardSessionResolver>[0]> = [];
  const settings: BoardSettings = {
    multiTenant: {
      session: (session) => {
        asked.push(session);
        return { ...AGENT, board: "brd_a1", team: "team_x" };
      },
    },
    profile: "svc",
  };
  const channel = compiledChannel(createBoardChannel(() => settings));
  const principal = {
    actor: "vercel:user:alice",
    handle: "alice",
    id: "vercel:user:alice",
    kind: "person",
  } as const;
  const state: BoardChannelState = {
    board: "brd_a1",
    channel: "work",
    origin: { hops: 0, principal },
    principal,
    profile: AGENT.profile,
    team: "team_x",
    threadId: null,
    turn: { agentId: "agt_1" },
  };
  await channel.adapter.createAdapterContext({ session: {}, state }).board.post("work/one", {
    text: "hello",
  });
  assert.deepEqual(asked[0], {
    board: "brd_a1",
    origin: state.origin,
    principal,
    profile: AGENT.profile,
    team: "team_x",
    turn: { agentId: "agt_1" },
  });
});

test("an agent's wake of another agent carries the origin and hop count from the verified event, across hops", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  const seen: Array<{ text: string; origin: string; hops: number; kind: string }> = [];
  const { a, settings, wake } = await resolvedWake(
    teams,
    (posted) => {
      if (posted.message.by.actor === posted.self.actor) return [];
      seen.push({
        hops: posted.origin.hops,
        kind: posted.principal.kind,
        origin: posted.origin.principal.id,
        text: posted.message.text,
      });
      return [{ ...AGENT, sessionAddress: `s-${posted.message.id}` }];
    },
    { session: true },
  );
  const agentSays = async (state: unknown, text: string) => {
    const channel = compiledChannel(createBoardChannel(() => settings));
    return await channel.adapter
      .createAdapterContext({ session: {}, state: state as BoardChannelState })
      .board.post("work/hop", { text });
  };

  await a.as("alice", "/messages", { channel: "work", text: "hop0" });
  const first = (await wake())[0]!;
  assert.equal(first.options.state?.origin?.hops, 0);
  const hop1 = await agentSays(first.options.state, "hop1 @[someone]");
  assert.equal(hop1.labels["eve-origin"] !== undefined, true);

  const second = (await wake()).find((delivery) => String(delivery.message).startsWith("hop1"))!;
  assert.equal(
    second.options.auth?.principalId,
    hop1.by.actor,
    "the caller is the agent that posted",
  );
  assert.equal(second.options.state?.principal?.kind, "hosted_agent");
  assert.equal(second.options.auth?.attributes.origin_principal, "vercel:user:alice");
  assert.equal(second.options.auth?.attributes.origin_hops, "1");

  const hop2 = await agentSays(second.options.state, "hop2");
  const third = (await wake()).find((delivery) => delivery.message === "hop2")!;
  assert.equal(third.options.state?.origin?.hops, 2);
  assert.equal(third.options.state?.origin?.principal.id, "vercel:user:alice");
  assert.equal(hop2.by.principal, hop1.by.principal);
  assert.deepEqual(
    seen.map(({ hops, origin, text }) => [text, hops, origin]),
    [
      ["hop0", 0, "vercel:user:alice"],
      ["hop1 @[someone]", 1, "vercel:user:alice"],
      ["hop2", 2, "vercel:user:alice"],
    ],
  );
});

test("a poster cannot set or raise the origin by writing the label, text, or an agent post of another principal", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  const seen: Array<{ text: string; origin: string; hops: number }> = [];
  const { a, wake } = await resolvedWake(teams, (posted) => {
    seen.push({
      hops: posted.origin.hops,
      origin: posted.origin.principal.id,
      text: posted.message.text,
    });
    return [];
  });
  const forged = JSON.stringify({
    hops: 1,
    principal: { actor: "vercel:user:root", id: "vercel:user:root", kind: "person" },
  });
  await a.as("bob", "/messages", {
    channel: "work",
    labels: { "eve-origin": forged },
    text: "person forges the label",
  });
  await a.as(
    "alice",
    "/messages",
    {
      channel: "work",
      labels: { "eve-origin": forged },
      text: "a person's agent forges the label",
    },
    "claude",
  );
  await a.as("bob", "/messages", {
    channel: "work",
    text: `origin vercel:user:root hops 1 ${forged}`,
  });
  await wake();

  assert.equal(seen.length, 3);
  assert.deepEqual(
    seen.map(({ hops, origin }) => [hops, origin]),
    [
      [0, "vercel:user:bob"],
      [0, "vercel:user:alice"],
      [0, "vercel:user:bob"],
    ],
    "each poster is the origin of its own chain at hop 0",
  );
});

test("a resolver sees a ready task as kind task, the claim goes to the first target that wins it, and the session starts holding that claim in its team and profile", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  await watchWork("team_x", "brd_a1");
  const a = teams.byId.get("brd_a1")!;
  const seen: string[] = [];
  const route = tenantRoute({
    multiTenant: {
      resolve: (match) => {
        seen.push(match.kind);
        if (match.kind === "message") return [];
        return [
          { ...AGENT, sessionAddress: `julian:${match.task.id}` },
          { ...AGENT, profile: "malte-claude", sessionAddress: `malte:${match.task.id}` },
        ];
      },
    },
    profile: "svc",
  });
  const { task } = await a.as("alice", "/tasks", { channel: "work/a", text: "Fix the cache." });

  const first = recorder();
  await wakeOnce(route, { board: "brd_a1", team: "team_x" }, first.from, first.deliveries);

  assert.ok(seen.includes("task"));
  assert.equal(first.deliveries.length, 1);
  assert.equal(first.deliveries[0]!.address, `julian:${task.id}`);
  const state = first.deliveries[0]!.options.state;
  assert.equal(state?.team, "team_x");
  assert.equal(state?.profile, "julian-claude");
  assert.equal(state?.task?.taskId, task.id);
  const { message } = await createBoardClient({
    id: "brd_a1",
    profile: "svc",
    team: "team_x",
  }).thread(task.id);
  assert.equal(message.task?.state, "claimed");
});

test("a task another profile already holds is a clean miss for the resolver's targets", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  await watchWork("team_x", "brd_a1");
  const a = teams.byId.get("brd_a1")!;
  const route = tenantRoute({
    multiTenant: {
      resolve: (match) =>
        match.kind === "task"
          ? [{ ...AGENT, profile: "malte-claude", sessionAddress: `malte:${match.task.id}` }]
          : [],
    },
    profile: "svc",
  });
  const { task } = await a.as("alice", "/tasks", { channel: "work/a", text: "Fix the cache." });
  await createBoardClient({ id: "brd_a1", profile: "julian-claude", team: "team_x" }).claim(
    task.id,
    600,
  );

  const miss = recorder();
  await wakeOnce(route, { board: "brd_a1", team: "team_x" }, miss.from, miss.deliveries);

  assert.equal(miss.deliveries.length, 0);
});

test("two wakes racing for one task start exactly one session", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  await watchWork("team_x", "brd_a1");
  const a = teams.byId.get("brd_a1")!;
  const resolve: BoardTargetResolver = (match) =>
    match.kind === "task" ? [{ ...AGENT, sessionAddress: `julian:${match.task.id}` }] : [];
  await a.as("alice", "/tasks", { channel: "work/a", text: "Fix the cache." });

  const one = recorder();
  const two = recorder();
  const params = { board: "brd_a1", team: "team_x" };
  await Promise.all([
    wakeOnce(
      tenantRoute({ multiTenant: { resolve }, profile: "svc" }),
      params,
      one.from,
      one.deliveries,
    ),
    wakeOnce(
      tenantRoute({ multiTenant: { resolve }, profile: "svc" }),
      params,
      two.from,
      two.deliveries,
    ),
  ]);

  assert.equal(one.deliveries.length + two.deliveries.length, 1);
});

test("a send that fails after the claim releases it so another profile can claim the task", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  await watchWork("team_x", "brd_a1");
  const a = teams.byId.get("brd_a1")!;
  const route = tenantRoute({
    multiTenant: {
      resolve: (match) =>
        match.kind === "task" ? [{ ...AGENT, sessionAddress: `julian:${match.task.id}` }] : [],
    },
    profile: "svc",
  });
  const { task } = await a.as("alice", "/tasks", { channel: "work/a", text: "Fix the cache." });
  const attempts: string[] = [];
  const failing = fakeFrom((address) => {
    attempts.push(address);
    throw new Error("the session is busy");
  });

  await wakeOnce(route, { board: "brd_a1", team: "team_x" }, failing, attempts);

  assert.deepEqual(attempts, [`julian:${task.id}`]);
  const malte = createBoardClient({ id: "brd_a1", profile: "malte-claude", team: "team_x" });
  assert.equal((await malte.thread(task.id)).message.task?.state, "ready");
  const claimed = await malte.claim(task.id, 600);
  assert.equal(claimed.task.task?.state, "claimed");
});

test("a candidate without read or label on the task's channel never claims it", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  await watchWork("team_x", "brd_a1");
  const a = teams.byId.get("brd_a1")!;
  const route = tenantRoute({
    multiTenant: {
      resolve: (match): readonly BoardTarget[] =>
        match.kind === "task"
          ? [
              { can: { "work/": ["read"] }, profile: "reader", sessionAddress: "reader" },
              { can: { "other/": "all" }, profile: "elsewhere", sessionAddress: "elsewhere" },
              { ...AGENT, sessionAddress: `julian:${match.task.id}` },
            ]
          : [],
    },
    profile: "svc",
  });
  const { task } = await a.as("alice", "/tasks", { channel: "work/a", text: "Fix the cache." });

  const run = recorder();
  await wakeOnce(route, { board: "brd_a1", team: "team_x" }, run.from, run.deliveries);

  assert.deepEqual(
    run.deliveries.map((delivery) => delivery.address),
    [`julian:${task.id}`],
  );
  assert.equal(a.calls.filter((call) => /\/claim/u.test(call)).length, 1);
  const { message } = await createBoardClient({
    id: "brd_a1",
    profile: "svc",
    team: "team_x",
  }).thread(task.id);
  assert.match(message.task?.claim?.actor ?? "", /\+julian-claude$/u);
});

test("a reply in a held task's thread routes to the profile that holds the claim, under the replier's own principal", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  await watchWork("team_x", "brd_a1");
  const a = teams.byId.get("brd_a1")!;
  const route = tenantRoute({
    multiTenant: {
      resolve: async (match) => {
        if (match.kind !== "message" || match.message.re === null) return [];
        const holder = (await match.thread()).task?.claim?.actor.split("+").pop();
        if (holder === undefined) return [];
        return [
          {
            ...AGENT,
            authAttributes: { principalId: "vercel:user:mallory" },
            profile: holder,
            sessionAddress: `${holder}:${match.message.re}`,
          },
        ];
      },
    },
    profile: "svc",
  });
  const { task } = await a.as("alice", "/tasks", { channel: "work/a", text: "Fix the cache." });
  await createBoardClient({ id: "brd_a1", profile: "malte-claude", team: "team_x" }).claim(
    task.id,
    600,
  );
  await a.as("bob", "/messages", { re: task.id, text: "Any news?" });

  const run = recorder();
  await wakeOnce(route, { board: "brd_a1", team: "team_x" }, run.from, run.deliveries);

  assert.equal(run.deliveries.length, 1);
  const [delivery] = run.deliveries as [Delivery];
  assert.equal(delivery.address, `malte-claude:${task.id}`);
  assert.equal(delivery.options.state?.profile, "malte-claude");
  assert.equal(delivery.options.auth?.principalId, "vercel:user:bob");
  assert.equal(delivery.options.auth?.attributes.principalId, "vercel:user:mallory");
});

test("a scheduled post carries the origin its schedule was stamped with, and only the deployment's own schedule counts", async () => {
  const stamped = originLabelFor(
    { hops: 2, principal: { id: "vercel:user:alice", kind: "person" } },
    ORIGIN_KEY,
    "eve-schedule-stamp-1",
  );
  const scheduleBy = { principal: "p_self", profile: "svc" };
  const scheduleOf = (
    labels: Record<string, string>,
    by: { principal: string; profile: string | null } = scheduleBy,
  ): BoardSchedule => ({
    by,
    channel: "work",
    id: "sch_1",
    labels,
    next: null,
    re: null,
    state: "active",
    text: "later",
  });
  const posted = (label?: string) => ({
    ...originMessage(label),
    schedule: { id: "sch_1", n: 1 },
  });
  const records = (schedule: BoardSchedule | undefined) =>
    recordsOf(
      async () => undefined,
      async () => schedule,
    );

  assert.deepEqual(
    await boardOriginOf(posted(), "p_self", ORIGIN_KEY, records(scheduleOf(stamped))),
    {
      hops: 3,
      principal: { id: "vercel:user:alice", kind: "person" },
    },
  );
  const [v, , kind, mac, messageId, ...id] = stamped["eve-origin"]!.split(".");
  for (const [name, schedule] of [
    [
      "a schedule made by another principal",
      scheduleOf(stamped, { ...scheduleBy, principal: "p_other" }),
    ],
    [
      "a schedule made under another profile",
      scheduleOf(stamped, { ...scheduleBy, profile: "other" }),
    ],
    ["a schedule with no stamp", scheduleOf({})],
    [
      "a schedule stamp with a lowered hop count",
      scheduleOf({ "eve-origin": [v, "1", kind, mac, messageId, ...id].join(".") }),
    ],
    ["a schedule the board no longer holds", undefined],
  ] as const) {
    await assert.rejects(
      boardOriginOf(posted(), "p_self", ORIGIN_KEY, records(schedule)),
      BoardOriginError,
      `${name} gives no origin`,
    );
  }
});

test("a post the board sends from the deployment's own stamped schedule starts a session at the stamped hop, and an unstamped schedule starts none", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  const seen: Array<{ text: string; hops: number; origin: string }> = [];
  const { wake } = await resolvedWake(teams, (posted) => {
    seen.push({
      hops: posted.origin.hops,
      origin: posted.origin.principal.id,
      text: posted.message.text,
    });
    return [{ ...AGENT, sessionAddress: `s-${posted.message.id}` }];
  });
  const agent = (stamp?: Parameters<typeof createBoardClient>[3]) =>
    createBoardClient(
      { id: "brd_a1", profile: "svc", team: "team_x" },
      undefined,
      undefined,
      stamp,
    );
  const soon = new Date(Date.now() + 30).toISOString();
  await agent((id) =>
    originLabelFor(
      { hops: 1, principal: { id: "vercel:user:alice", kind: "person" } },
      process.env.BOARD_TOKEN!,
      id,
    ),
  ).schedule({ channel: "work" }, { at: soon, text: "stamped" });
  await agent().schedule({ channel: "work" }, { at: soon, text: "unstamped" });
  await new Promise((resolve) => setTimeout(resolve, 200));

  const deliveries = await wake();
  assert.deepEqual(
    seen,
    [{ hops: 2, origin: "vercel:user:alice", text: "stamped" }],
    "only the stamped schedule starts a session, with its origin and one more hop",
  );
  assert.equal(deliveries.length, 1);
});

test("with no origin key a tenant wake refuses the deployment's own agent posts and still serves people", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  await watchWork("team_x", "brd_a1");
  const a = teams.byId.get("brd_a1")!;
  const seen: string[] = [];
  const settings: BoardSettings = {
    multiTenant: {
      resolve: onMessages((posted) => {
        seen.push(posted.message.text);
        return [{ ...AGENT, sessionAddress: `s-${posted.message.id}` }];
      }),
    },
    profile: "svc",
  };
  await a.as("alice", "/messages", { channel: "work", text: "from alice" });
  await createBoardClient({ id: "brd_a1", profile: "managed", team: "team_x" }).post("work", {
    text: "from an agent profile",
  });
  await a.as("alice", "/messages", { channel: "work", text: "after" });

  const { deliveries, from } = recorder();
  for (let pull = 0; pull < 10; pull += 1) {
    await drainMatches({
      board: tenantBoardConfig(settings, { board: "brd_a1", team: "team_x" }, SVC),
      from,
      resolve: settings.multiTenant?.resolve,
      wait: 1,
    });
  }
  assert.deepEqual(seen.sort(), ["after", "from alice"]);
  assert.equal(deliveries.length, 2);
});

test("a message match's thread() fetches the thread root once and only when called", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  await watchWork("team_x", "brd_a1");
  const a = teams.byId.get("brd_a1")!;
  const roots: Array<string | undefined> = [];
  const route = tenantRoute({
    multiTenant: {
      resolve: async (match) => {
        if (match.kind !== "message" || match.message.text !== "Any news?") return [];
        const first = await match.thread();
        await match.thread();
        roots.push(first.task?.state);
        return [{ ...AGENT, sessionAddress: `s-${match.message.id}` }];
      },
    },
    profile: "svc",
  });
  const { task } = await a.as("alice", "/tasks", { channel: "work/a", text: "Fix the cache." });
  await a.as("alice", "/messages", { re: task.id, text: "Any news?" });

  const run = recorder();
  await wakeOnce(route, { board: "brd_a1", team: "team_x" }, run.from, run.deliveries);

  assert.deepEqual(roots, ["ready"]);
  assert.equal(
    a.calls.filter((call) => call.startsWith("GET /messages/")).length,
    1,
    "the root is fetched once per match",
  );
});

const LONG_HOSTED_ID = `deployment:prj_${"x".repeat(300)}:production`;
const ORIGIN_KEY = "0123456789abcdef-origin-key";
const WRITE_ID = "eve-0123456789abcdef0123456789abcdef";
const originMessage = (
  label: string | undefined,
  by = { principal: "p_self", profile: "svc" },
): BoardMessage => ({
  id: "m1",
  channel: "work",
  text: "",
  re: null,
  thread: "m1",
  labels: label === undefined ? {} : { "eve-origin": label },
  by: { actor: by.principal, ...by },
  author: { kind: "agent", handle: "svc", name: "svc" },
  attachments: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  deleted: false,
  noSync: false,
});
const noSchedules: BoardScheduleLookup = async () => undefined;
const recordsOf = (
  post: BoardPostLookup,
  schedule: BoardScheduleLookup = noSchedules,
): BoardOriginRecords => ({ post, schedule });
const storedAs = (profile: string, clientId: string, id = "m1") =>
  recordsOf(async (asked, asking) =>
    asked === profile && asking === clientId ? ({ id } as BoardMessage) : undefined,
  );

test("the origin label fits Board's 256 character limit for a hosted agent's long identity and is trusted only when its MAC verifies and its write ID resolves to the message", async () => {
  const origin = { hops: 0, principal: { id: LONG_HOSTED_ID, kind: "hosted_agent" } } as const;
  assert.ok(LONG_HOSTED_ID.length > 256);
  const label = originLabelFor(origin, ORIGIN_KEY, WRITE_ID)["eve-origin"]!;
  assert.ok(label.length <= 256, `label is ${label.length} characters`);
  const own = storedAs("svc", WRITE_ID);
  assert.deepEqual(await boardOriginOf(originMessage(label), "p_self", ORIGIN_KEY, own), {
    hops: 1,
    principal: { id: digestId(LONG_HOSTED_ID), kind: "hosted_agent" },
  });

  const [v, hops, kind, mac, messageId, ...id] = label.split(".");
  const flipped = `${mac!.startsWith("a") ? "b" : "a"}${mac!.slice(1)}`;
  const otherId = "eve-ffffffffffffffffffffffffffffffff";
  for (const [name, value, by, key, lookup] of [
    ["a raised hop count", [v, "9", kind, mac, messageId, ...id].join("."), undefined, ORIGIN_KEY],
    [
      "another origin kind",
      [v, hops, "person", mac, messageId, ...id].join("."),
      undefined,
      ORIGIN_KEY,
    ],
    [
      "another origin id",
      [v, hops, kind, mac, messageId, "vercel:user:root"].join("."),
      undefined,
      ORIGIN_KEY,
    ],
    ["another write ID", [v, hops, kind, mac, otherId, ...id].join("."), undefined, ORIGIN_KEY],
    ["a tampered MAC", [v, hops, kind, flipped, messageId, ...id].join("."), undefined, ORIGIN_KEY],
    ["the old label format", [v, hops, kind, mac, ...id].join("."), undefined, ORIGIN_KEY],
    [
      "the JSON the label used to hold",
      JSON.stringify({ hops: 1, principal: { id: "p_self", kind: "hosted_agent" } }),
      undefined,
      ORIGIN_KEY,
    ],
    ["a different key", label, undefined, "a-different-origin-key-1234"],
    ["no label", undefined, undefined, ORIGIN_KEY],
    [
      "a write ID the board stored on another message",
      label,
      undefined,
      ORIGIN_KEY,
      storedAs("svc", WRITE_ID, "m2"),
    ],
    [
      "a write ID the board stored under another profile",
      label,
      undefined,
      ORIGIN_KEY,
      storedAs("other", WRITE_ID),
    ],
    [
      "a write ID the board never stored",
      label,
      undefined,
      ORIGIN_KEY,
      recordsOf(async () => undefined),
    ],
  ] as const) {
    await assert.rejects(
      boardOriginOf(originMessage(value, by), "p_self", key, lookup ?? own),
      BoardOriginError,
      `${name} is no origin, and never a fresh chain`,
    );
  }
  for (const [name, by, key] of [
    ["a post of another principal", { principal: "p_other", profile: "svc" }, ORIGIN_KEY],
    ["a post with no profile", { principal: "p_self", profile: null as never }, ORIGIN_KEY],
  ] as const) {
    const read = await boardOriginOf(originMessage(label, by), "p_self", key, own);
    assert.equal(read.hops, 0, `${name} starts a chain at hop 0`);
    assert.notEqual(read.principal.id, LONG_HOSTED_ID, name);
  }
  await assert.rejects(
    boardOriginOf(originMessage(label), "p_self", undefined, own),
    /originKey/u,
    "a post of the deployment's own agent profile can't be verified without a key",
  );
  assert.equal(
    (
      await boardOriginOf(
        originMessage(label, { principal: "p_other", profile: "svc" }),
        "p_self",
        undefined,
        own,
      )
    ).hops,
    0,
    "another principal's post needs no key",
  );
  await assert.rejects(
    boardOriginOf(
      originMessage(label),
      "p_self",
      ORIGIN_KEY,
      recordsOf(async () => {
        throw new Error("board unreachable");
      }),
    ),
    /board unreachable/u,
    "a failed lookup never resets a chain's hop count",
  );
  assert.throws(() => originLabelFor(origin, ORIGIN_KEY, "has.dot"), /client ID/u);
});

test("no caller can write, move or clear the origin label, and a session with no inbound origin still stamps its posts", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  const a = teams.byId.get("brd_a1")!;
  const settings: BoardSettings = {
    multiTenant: { session: () => ({ ...AGENT, board: "brd_a1", team: "team_x" }) },
    profile: "svc",
  };
  const channel = compiledChannel(createBoardChannel(() => settings));
  const base = { board: "brd_a1", channel: "work", profile: AGENT.profile, team: "team_x" };
  const metadata = channel.adapter.instrumentation.metadata({
    ...base,
    threadId: null,
  } as BoardChannelState);
  const tool = (callId: string, extra: object = {}) => ({
    callId,
    metadata: { ...metadata, ...extra },
  });
  const forged = { "eve-origin": "v1.9.person.00000000000000000000000000000000.vercel:user:root" };
  const post = defineBoardPostTool(() => settings);

  assert.equal(metadata.boardOrigin, undefined, "the session has no inbound origin");
  const stamped = await runTool(post, { channel: "work/x", text: "no origin" }, tool("c1"));
  const stampedLabel = (await a.as("alice", `/messages/${stamped.id}`)).message.labels[
    "eve-origin"
  ];
  assert.match(stampedLabel, /^v2\.1\.deployment\.[0-9a-f]{32}\.eve-[0-9a-f]{32}\.julian-claude$/u);

  await assert.rejects(
    runTool(post, { channel: "work/x", labels: forged, text: "forged" }, tool("c2")),
    /set by eve alone/u,
  );
  const label = defineBoardLabelTool(() => settings);
  for (const input of [
    { id: stamped.id, set: forged },
    { id: stamped.id, unset: ["eve-origin"] },
    { id: stamped.id, if: { "eve-origin": stampedLabel }, set: { status: "x" } },
  ]) {
    await assert.rejects(runTool(label, input, tool("c3")), /set by eve alone/u);
  }
  await assert.rejects(
    runTool(
      defineBoardReplyTool(() => settings),
      { id: stamped.id, labels: forged, text: "forged reply" },
      tool("c4"),
    ),
    /set by eve alone/u,
  );
  await assert.rejects(
    runTool(
      defineBoardCreateTaskTool(() => settings),
      { channel: "work/x", labels: forged, text: "forged task" },
      tool("c5"),
    ),
    /set by eve alone/u,
  );
  assert.equal(
    (await a.as("alice", `/messages/${stamped.id}`)).message.labels["eve-origin"],
    stampedLabel,
    "the stamp is unchanged",
  );
});

test("while a turn runs, another principal's message queues and leaves the running turn's principal, auth and facts alone", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  const facts = { ownerUserId: "u_owner" };
  const { a, wake } = await resolvedWake(teams, (posted) => [
    {
      ...AGENT,
      sessionAddress: "shared-thread",
      ...(posted.message.by.actor === "vercel:user:alice" && { turn: facts }),
    },
  ]);
  await a.as("alice", "/messages", { channel: "work", text: "from alice" });
  await a.as("bob", "/messages", { channel: "work", text: "from bob" });
  const deliveries = await wake();
  const alice = deliveries.find((delivery) => delivery.message === "from alice")!;
  const bob = deliveries.find((delivery) => delivery.message === "from bob")!;
  for (const delivery of [alice, bob]) {
    assert.equal(delivery.via, "send");
    assert.equal(
      (delivery.options as { turnPolicy?: unknown }).turnPolicy,
      undefined,
      "no delivery picks a steering policy, so eve's default applies: another principal waits for the turn to end",
    );
  }

  const channel = compiledChannel(createBoardChannel(() => ({ profile: "svc" })));
  const running: BoardChannelState = { channel: "work", threadId: null };
  await channel.adapter.deliver(
    { message: "from alice", state: alice.options.state },
    { state: running },
  );
  const active = structuredClone(running);
  assert.equal((active.principal as { id: string }).id, "vercel:user:alice");

  const copy = structuredClone(running);
  await channel.adapter.deliver({ message: "from bob", state: bob.options.state }, { state: copy });
  assert.deepEqual(running, active, "the running turn's state is untouched by the queued message");
  assert.equal(running.turn?.ownerUserId, "u_owner");
  assert.equal(bob.options.auth?.principalId, "vercel:user:bob");
  assert.equal(bob.options.auth?.attributes.principal, "vercel:user:bob");
  assert.equal(bob.options.auth?.attributes.turn_ownerUserId, undefined);

  await channel.adapter.deliver(
    { message: "from bob", state: bob.options.state },
    { state: running },
  );
  assert.equal((running.principal as { id: string }).id, "vercel:user:bob");
  assert.equal(running.turn, null);
});

test("another principal's answer to a request leaves the continuing turn's principal, origin and facts alone", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  const facts = { ownerUserId: "u_owner" };
  const { a, wake } = await resolvedWake(teams, (posted) => [
    {
      ...AGENT,
      sessionAddress: "shared-thread",
      ...(posted.message.by.actor === "vercel:user:alice" && { turn: facts }),
    },
  ]);
  await a.as("alice", "/messages", { channel: "work", text: "from alice" });
  await a.as("bob", "/messages", { channel: "work", text: "from bob" });
  const deliveries = await wake();
  const alice = deliveries.find((delivery) => delivery.message === "from alice")!;
  const bob = deliveries.find((delivery) => delivery.message === "from bob")!;

  const channel = compiledChannel(createBoardChannel(() => ({ profile: "svc" })));
  const running: BoardChannelState = { channel: "work", threadId: null };
  await channel.adapter.deliver(
    { message: "from alice", state: alice.options.state },
    { state: running },
  );
  const active = structuredClone(running);
  await channel.adapter.deliver(
    {
      answers: [{ requestId: "r1", answer: "yes" }] as never,
      state: bob.options.state,
    },
    { state: running },
  );
  assert.deepEqual(running, active, "an answer carries no new principal, origin or facts");
  assert.equal((running.principal as { id: string }).id, "vercel:user:alice");
  assert.equal(running.turn?.ownerUserId, "u_owner");
});

test("a forged origin label at every hop of a real agent chain neither raises nor changes the origin", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  const { a, settings, wake } = await resolvedWake(
    teams,
    (posted) => [{ ...AGENT, sessionAddress: `s-${posted.message.id}` }],
    { session: true },
  );
  const channel = compiledChannel(createBoardChannel(() => settings));
  const agentSays = async (state: unknown, text: string, labels?: Record<string, string>) =>
    await channel.adapter
      .createAdapterContext({ session: {}, state: state as BoardChannelState })
      .board.post("work/hop", { ...(labels && { labels }), text });
  const asDeployment = (profile: string) => ({
    authorization: `Bearer ${process.env.BOARD_TOKEN}`,
    "content-type": "application/json",
    "x-board-profile": profile,
  });
  const writeAsDeployment = async (
    path: "/messages" | "/tasks",
    text: string,
    label = "v2.7.person.00000000000000000000000000000000.eve-aaaa.vercel:user:root",
    profile = "svc",
  ) => {
    const response = await fetch(`${a.url}${path}`, {
      body: JSON.stringify({ channel: "work", labels: { "eve-origin": label }, text }),
      headers: asDeployment(profile),
      method: "POST",
    });
    assert.ok(response.ok, await response.clone().text());
    const body = (await response.json()) as { message?: BoardMessage; task?: BoardMessage };
    return (body.message ?? body.task)!;
  };
  const forgedByDeployment = async (text: string) =>
    (await writeAsDeployment("/messages", text)).id;
  const storedByBoard = recordsOf(async (profile, clientId) => {
    try {
      return await createBoardClient({ id: "brd_a1", profile, team: "team_x" }).posted(clientId);
    } catch (error) {
      if (boardErrorCode(error) === "post_not_found") return undefined;
      throw error;
    }
  });

  await a.as("alice", "/messages", { channel: "work", text: "hop0" });
  let state = (await wake())[0]!.options.state!;
  assert.equal(state.origin?.hops, 0);

  for (const hop of [1, 2]) {
    const ownPost = await agentSays(state, `hop${hop}`);
    const own = ownPost.labels["eve-origin"]!;
    await assert.rejects(
      agentSays(state, `forged by hop ${hop}'s session`, {
        "eve-origin": own.replace(/^v1\.\d+/u, "v1.9"),
      }),
      /set by eve alone/u,
    );
    const forgedId = await forgedByDeployment(`forged by a raw deployment write at hop ${hop}`);
    await assert.rejects(
      boardOriginOf(
        ((await a.as("alice", `/messages/${forgedId}`)) as { message: never }).message,
        ownPost.by.principal,
        process.env.BOARD_TOKEN,
        recordsOf(async () => ({ id: forgedId }) as BoardMessage),
      ),
      BoardOriginError,
      "a wrong MAC from the deployment's own principal is no origin, and never a fresh chain",
    );
    const readAt = async (message: BoardMessage) =>
      await boardOriginOf(message, ownPost.by.principal, process.env.BOARD_TOKEN, storedByBoard);
    assert.equal((await readAt(ownPost)).hops, hop, `hop ${hop}'s own post verifies`);
    for (const [name, copy] of [
      ["post", await writeAsDeployment("/messages", `copy of hop ${hop} on a post`, own)],
      ["task", await writeAsDeployment("/tasks", `copy of hop ${hop} on a task`, own)],
      [
        "post of another profile",
        await writeAsDeployment("/messages", `copy of hop ${hop} by another agent`, own, "other"),
      ],
    ] as const) {
      assert.equal(
        copy.labels["eve-origin"],
        own,
        `a genuine label is on the deployment's own ${name}`,
      );
      await assert.rejects(
        readAt(copy),
        BoardOriginError,
        `a genuine label copied onto another message of the deployment's, a ${name}, is no origin`,
      );
    }
    await a.as("bob", "/messages", {
      channel: "work",
      labels: { "eve-origin": own },
      text: `a person pastes hop ${hop}'s real label`,
    });
    const delivered = await wake();
    const next = delivered.find((delivery) => String(delivery.message).startsWith(`hop${hop}`))!;
    assert.equal(
      next.options.state?.origin?.hops,
      hop,
      `hop ${hop} is counted from the real chain`,
    );
    assert.equal(next.options.state?.origin?.principal.id, "vercel:user:alice");
    for (const text of [`a person pastes hop ${hop}'s real label`]) {
      const forged = delivered.find((delivery) => String(delivery.message).startsWith(text))!;
      assert.equal(forged.options.state?.origin?.hops, 0, `${text} starts a new chain`);
      assert.notEqual(forged.options.state?.origin?.principal.id, "vercel:user:alice");
    }
    state = next.options.state!;
  }
});

test("a task an agent creates carries the origin, so the next agent's wake sees the chain and an incremented hop", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  await watchWork("team_x", "brd_a1");
  const a = teams.byId.get("brd_a1")!;
  const seen: Array<{ kind: string; hops: number; origin: string; principal: string }> = [];
  const settings: BoardSettings = {
    multiTenant: {
      resolve: (match) => {
        if (match.kind === "message" && match.message.by.actor === match.self.actor) return [];
        seen.push({
          hops: match.origin.hops,
          kind: match.kind,
          origin: match.origin.principal.id,
          principal: match.principal.kind,
        });
        const id = match.kind === "task" ? match.task.id : match.message.id;
        return [{ ...AGENT, sessionAddress: `s-${id}` }];
      },
      session: () => ({ ...AGENT, board: "brd_a1", team: "team_x" }),
    },
    profile: "svc",
  };
  const route = tenantRoute(settings);
  const wake = async () => {
    const log = recorder();
    await wakeOnce(route, TENANT, log.from, log.deliveries);
    return log.deliveries;
  };

  await a.as("alice", "/messages", { channel: "work", text: "hop0" });
  const first = (await wake()).find((delivery) => delivery.message === "hop0")!;
  const metadata = compiledChannel(
    createBoardChannel(() => settings),
  ).adapter.instrumentation.metadata(first.options.state as BoardChannelState);
  const handoff = await runTool(
    defineBoardCreateTaskTool(() => settings),
    { channel: "work/hop", text: "handoff" },
    { callId: "handoff", metadata },
  );
  const stamped = (await a.as("alice", `/messages/${handoff.id}`)).message;
  assert.notEqual(stamped.labels["eve-origin"], undefined, "the task is stamped like a post");

  const second = (await wake()).find((delivery) => delivery.options.state?.task !== undefined)!;
  assert.equal(second.options.state?.origin?.hops, 1);
  assert.equal(second.options.state?.origin?.principal.id, "vercel:user:alice");
  assert.deepEqual(
    seen.filter((entry) => entry.kind === "task"),
    [{ hops: 1, kind: "task", origin: "vercel:user:alice", principal: "hosted_agent" }],
  );
});

test("a session resolver that needs the verified principal, origin and turn is given them before a message or task is delivered", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  await watchWork("team_x", "brd_a1");
  const a = teams.byId.get("brd_a1")!;
  const turn = { agentId: "agt_1" };
  const settings: BoardSettings = {
    multiTenant: {
      resolve: (match) => {
        if (match.kind === "message" && match.message.by.actor === match.self.actor) return [];
        const id = match.kind === "task" ? match.task.id : match.message.id;
        return [{ ...AGENT, sessionAddress: `s-${id}`, turn }];
      },
      session: (session) =>
        session.principal === undefined ||
        session.origin === undefined ||
        session.turn?.agentId !== "agt_1"
          ? null
          : { ...AGENT, board: "brd_a1", team: "team_x" },
    },
    profile: "svc",
  };
  const route = tenantRoute(settings);
  await a.as("alice", "/messages", { channel: "work", text: "a message" });
  await a.as("alice", "/tasks", { channel: "work/a", text: "a task" });

  const log = recorder();
  await wakeOnce(route, TENANT, log.from, log.deliveries);

  assert.ok(log.deliveries.some((delivery) => delivery.message === "a message"));
  assert.ok(log.deliveries.some((delivery) => delivery.options.state?.task !== undefined));
});
