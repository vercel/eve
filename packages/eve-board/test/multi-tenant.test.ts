import assert from "node:assert/strict";
import { test } from "node:test";

import { emptySessionView, foldEvents } from "eve/events";
import { SessionNotActiveError } from "eve/sessions";

import { sessionTables } from "../../eve/dist/src/protocol/session-projection/session-view.js";
import extension from "../extension/extension.ts";

import { BOARD_TOOL_NAMES } from "../extension/lib/authorize.ts";
import type { BoardChannelState } from "../extension/lib/board-channel.ts";
import {
  createBoardChannel,
  drainMatches,
  heldBoardClient,
  releaseIdleClaim,
} from "../extension/lib/board-channel.ts";
import {
  boardTenant,
  resolveWakeBoard,
  selectSessionBoard,
  tenantBoardConfig,
} from "../extension/lib/boards.ts";
import { createBoardClaimsHook, readSessionClaim } from "../extension/lib/claims.ts";
import {
  boardAllows,
  boardErrorCode,
  createBoardClient,
  type BoardCan,
  type BoardSettings,
} from "../extension/lib/client.ts";
import { ensureInteractionSchemas } from "../extension/lib/hitl.ts";
import type {
  BoardPostedMatch,
  BoardResolveMatch,
  BoardTarget,
  BoardTargetResolver,
} from "../extension/lib/tenancy.ts";
import {
  defineBoardBoardsTool,
  defineBoardPostTool,
  defineBoardReadTool,
} from "../extension/lib/tools/messages.ts";
import { createWatch, DEFAULT_WATCH_CHANNEL } from "../extension/lib/watches.ts";
import {
  defineBoardAddChannelUsersTool,
  defineBoardBlockTaskTool,
  defineBoardCancelTaskTool,
  defineBoardClaimTaskTool,
  defineBoardCompleteTaskTool,
  defineBoardCreateChannelTool,
  defineBoardUnblockTaskTool,
  defineBoardFailTaskTool,
  defineBoardReleaseTaskTool,
} from "../extension/lib/tools.ts";
import {
  compiledChannel,
  EVE_PRINCIPAL,
  fakeFrom,
  inEveContext,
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
      accept: () => true,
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

test("the tenant route is added beside the ordinary wake routes, and only when multiTenant.accept is set", async () => {
  const paths = (settings: BoardSettings) =>
    compiledChannel(createBoardChannel(() => settings)).routes.map(
      (route) => `${route.method} ${route.path}`,
    );
  assert.deepEqual(paths({ multiTenant: { accept: () => true }, profile: "svc" }), [
    "POST /eve/v1/board/wake",
    "POST /eve/v1/board/:board/wake",
    "POST /board/wake",
    `POST ${TENANT_ROUTE}`,
  ]);
  assert.equal(
    paths({ multiTenant: { resolve: () => [] } }).includes(`POST ${TENANT_ROUTE}`),
    false,
  );
  assert.equal(paths({ profile: "svc" }).includes(`POST ${TENANT_ROUTE}`), false);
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
  const settings: BoardSettings = { multiTenant: { accept: () => true, resolve }, profile: "svc" };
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
  assert.match(julian.address, /^team_x\/brd_a1\/julian:/u);
  assert.match(malte.address, /^team_x\/brd_a1\/malte:/u);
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

const MALTE = { can: { "work/": "all" }, profile: "malte-claude" } as const;

function rootId(written: unknown): string {
  const { id, message } = written as { id?: string; message?: { id: string } };
  return message?.id ?? id!;
}

async function replyAs(profile: string, id: string, text: string) {
  await createBoardClient({ id: "brd_a1", profile, team: "team_x" }, { "work/": "all" }).reply(id, {
    text,
  });
}

for (const deploymentProfile of ["svc", "julian-claude"]) {
  test(`a resolved session's own reply does not wake it again, whether the deployment profile is ${deploymentProfile} or not`, async () => {
    const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
    await createBoardClient({ id: "brd_a1", profile: deploymentProfile, team: "team_x" }).register({
      url: null,
      watch: { "r-work": { tail: "work/" } },
    });
    const route = tenantRoute({
      multiTenant: {
        accept: () => true,
        resolve: onMessages((wake) => [
          { ...AGENT, sessionAddress: `julian:${wake.message.thread}` },
        ]),
      },
      profile: deploymentProfile,
    });
    const root = await teams.byId.get("brd_a1")!.as("alice", "/messages", {
      channel: "work",
      text: "do this",
    });
    const first = recorder();
    await wakeOnce(route, { board: "brd_a1", team: "team_x" }, first.from, first.deliveries);
    assert.equal(first.deliveries.length, 1);

    await replyAs("julian-claude", rootId(root), "done");
    const second = recorder();
    await wakeOnce(route, { board: "brd_a1", team: "team_x" }, second.from, second.deliveries);
    assert.deepEqual(second.deliveries, []);
  });
}

test("a resolved profile is matched to its author by the profile name a post is written under", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  await watchWork("team_x", "brd_a1");
  const route = tenantRoute({
    multiTenant: {
      accept: () => true,
      resolve: onMessages((wake) => [
        { ...AGENT, profile: "Julian-Claude", sessionAddress: `julian:${wake.message.thread}` },
      ]),
    },
    profile: "svc",
  });
  const root = await teams.byId.get("brd_a1")!.as("alice", "/messages", {
    channel: "work",
    text: "do this",
  });
  const first = recorder();
  await wakeOnce(route, { board: "brd_a1", team: "team_x" }, first.from, first.deliveries);
  assert.equal(first.deliveries.length, 1);

  await replyAs("Julian-Claude", rootId(root), "done");
  const second = recorder();
  await wakeOnce(route, { board: "brd_a1", team: "team_x" }, second.from, second.deliveries);
  assert.deepEqual(second.deliveries, []);
});

test("a post by the deployment's own profile still reaches the resolver, which keeps every other target", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  await watchWork("team_x", "brd_a1");
  const route = tenantRoute({
    multiTenant: {
      accept: () => true,
      resolve: onMessages((wake) => [
        { ...SVC, sessionAddress: `svc:${wake.message.thread}` },
        { ...AGENT, sessionAddress: `julian:${wake.message.thread}` },
      ]),
    },
    profile: "svc",
  });
  const root = await teams.byId.get("brd_a1")!.as("alice", "/messages", {
    channel: "work",
    text: "do this",
  });
  const first = recorder();
  await wakeOnce(route, { board: "brd_a1", team: "team_x" }, first.from, first.deliveries);
  assert.equal(first.deliveries.length, 2);

  await replyAs("svc", rootId(root), "svc here");
  const second = recorder();
  await wakeOnce(route, { board: "brd_a1", team: "team_x" }, second.from, second.deliveries);
  assert.deepEqual(
    second.deliveries.map((delivery) => delivery.address.split(":")[0]),
    ["team_x/brd_a1/julian"],
  );
  assert.equal(second.deliveries[0]!.options.auth?.attributes.self_schedule, undefined);
});

test("a schedule is the receiving agent's own only for the agent that wrote it, and only the others get a typing status", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  await watchWork("team_x", "brd_a1");
  const a = teams.byId.get("brd_a1")!;
  const settings: BoardSettings = {
    multiTenant: {
      accept: () => true,
      resolve: onMessages((wake) => [
        { ...SVC, sessionAddress: `svc:${wake.message.id}` },
        { ...AGENT, sessionAddress: `julian:${wake.message.id}` },
      ]),
    },
    profile: "svc",
  };
  const root = await createBoardClient({ id: "brd_a1", profile: "svc", team: "team_x" }).post(
    "work",
    { text: "root" },
  );
  const at = () => new Date(Date.now() + 30).toISOString();
  await createBoardClient({ id: "brd_a1", profile: "svc", team: "team_x" }).schedule(
    { re: root.id },
    { at: at(), noSync: true, text: "svc tick" },
  );
  await createBoardClient(
    { id: "brd_a1", profile: "julian-claude", team: "team_x" },
    { "work/": "all" },
  ).schedule({ re: root.id }, { at: at(), noSync: true, text: "julian tick" });

  const { deliveries, from } = recorder();
  const ticks = () => deliveries.filter((d) => String(d.message).endsWith(" tick"));
  for (let pull = 0; pull < 60 && ticks().length < 4; pull += 1) {
    await drainMatches({
      board: { ...tenantBoardConfig(settings, { board: "brd_a1", team: "team_x" }), ...SVC },
      from,
      resolve: settings.multiTenant?.resolve,
      wait: 1,
    });
  }

  const selfFlag = (text: string, who: string) =>
    ticks().find((d) => d.message === text && d.address.startsWith(`team_x/brd_a1/${who}:`))
      ?.options.auth?.attributes.self_schedule;
  assert.equal(ticks().length, 4);
  assert.equal(selfFlag("svc tick", "svc"), "true");
  assert.equal(selfFlag("svc tick", "julian"), undefined);
  assert.equal(selfFlag("julian tick", "julian"), "true");
  assert.equal(selfFlag("julian tick", "svc"), undefined);
  const own = deliveries.filter((d) => d.options.auth?.attributes.self_schedule === "true");
  assert.equal(
    a.calls.filter((call) => call.includes("typing")).length,
    deliveries.length - own.length,
    "a status shows before each session starts, except for a schedule that session wrote itself",
  );
});

test("a reply from one resolved agent still wakes the other resolved agent but not itself", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  await watchWork("team_x", "brd_a1");
  const route = tenantRoute({
    multiTenant: {
      accept: () => true,
      resolve: onMessages((wake) => [
        { ...AGENT, sessionAddress: `julian:${wake.message.thread}` },
        { ...MALTE, sessionAddress: `malte:${wake.message.thread}` },
      ]),
    },
    profile: "svc",
  });
  const root = await teams.byId.get("brd_a1")!.as("alice", "/messages", {
    channel: "work",
    text: "do this",
  });
  const first = recorder();
  await wakeOnce(route, { board: "brd_a1", team: "team_x" }, first.from, first.deliveries);
  assert.equal(first.deliveries.length, 2);

  await replyAs("julian-claude", rootId(root), "julian here");
  const second = recorder();
  await wakeOnce(route, { board: "brd_a1", team: "team_x" }, second.from, second.deliveries);
  assert.deepEqual(
    second.deliveries.map((delivery) => delivery.address.split(":")[0]),
    ["team_x/brd_a1/malte"],
  );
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

test("every posted message reaches the resolver, and each match is acked once as delivered or skipped", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  await watchWork("team_x", "brd_a1");
  const a = teams.byId.get("brd_a1")!;
  const acks = recordAcks();
  const seen: string[] = [];
  const settings: BoardSettings = {
    multiTenant: {
      accept: () => true,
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
  await deployment().schedule(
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
      board: { ...tenantBoardConfig(settings, tenant), ...SVC },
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
  assert.ok(
    delivered.includes("from the deployment itself") && delivered.includes("scheduled root"),
    "a post by the deployment's own profile reaches the other agents the resolver picks",
  );
  assert.ok(
    seen.includes("from the deployment itself"),
    "the resolver sees a post by the deployment's own profile",
  );
  assert.equal(acks.filter((ack) => ack.error !== undefined).length, 0);
  assert.equal(
    acks.filter((ack) => ack.skip === true).length,
    acks.length - delivered.length,
    "every match not delivered is acked once as skipped, and every delivered one once without skip",
  );
  const schedule = deliveries.find((delivery) => delivery.message === "self schedule")!;
  assert.equal(
    schedule.options.auth?.attributes.self_schedule,
    undefined,
    "the deployment's schedule is not the resolved agent's own",
  );
  const typings = a.calls.filter((call) => call.includes("typing")).length;
  assert.equal(typings, delivered.length, "a status shows before each session starts");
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
      accept: () => true,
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
      accept: () => true,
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
  const route = tenantRoute({ multiTenant: { accept: () => true, resolve }, profile: "svc" });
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
      accept: () => true,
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
        accept: () => true,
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
  const acks = recordAcks();
  const seen: string[] = [];
  const route = tenantRoute({
    multiTenant: {
      accept: () => true,
      resolve: onMessages((wake) => {
        seen.push(wake.message.text);
        return [
          {
            can: { "other/": "all" },
            profile: "julian-claude",
            sessionAddress: `s:${wake.message.id}`,
          },
        ];
      }),
    },
    profile: "svc",
  });
  await teams.byId.get("brd_a1")!.as("alice", "/messages", { channel: "work", text: "hi" });
  const { deliveries, from } = recorder();
  await wakeOnce(route, { board: "brd_a1", team: "team_x" }, from, deliveries);
  assert.deepEqual(seen, ["hi"]);
  assert.equal(deliveries.length, 0);
  assert.equal(acks.length, 1);
  assert.equal(acks[0]!.skip, true);
  assert.equal(acks[0]!.error, undefined);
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
      accept: () => true,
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
      accept: () => true,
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

test("a tenant wake and its session rebuild apply a configured board's overrides, or the wildcard's for an unlisted board, over the top level", async () => {
  const deny = () => false;
  const wild = () => true;
  const top = () => true;
  const settings: BoardSettings = {
    authorizeClaim: top,
    boards: {
      "*": { authorizeClaim: wild },
      a: { authorizeClaim: deny, can: ["read"], id: "brd_a1", team: "team_x" },
    },
    multiTenant: {
      accept: () => true,
      session: (ref) => ({ ...AGENT, board: ref.board ?? undefined, team: ref.team ?? undefined }),
    },
  };
  const own = tenantBoardConfig(settings, { board: "brd_a1", team: "team_x" });
  assert.equal(own.authorizeClaim, deny);
  assert.deepEqual(own.can, ["read"]);
  for (const team of ["team_y", "TEAM_X", "tm_numeric_id"]) {
    const alias = tenantBoardConfig(settings, { board: "brd_a1", team });
    assert.equal(alias.authorizeClaim, deny, team);
    assert.deepEqual(alias.can, ["read"], team);
  }
  assert.equal(
    tenantBoardConfig(settings, { board: "brd_b2", team: "team_x" }).authorizeClaim,
    wild,
  );
  assert.equal(
    tenantBoardConfig(
      { ...settings, boards: { a: { id: "brd_a1", team: "team_x" } } },
      {
        board: "brd_b2",
        team: "team_x",
      },
    ).authorizeClaim,
    top,
  );

  const rebuilt = await selectSessionBoard(settings, undefined, {
    board: "brd_a1",
    profile: "julian-claude",
    team: "team_x",
  });
  assert.equal(rebuilt.authorizeClaim, deny);
  assert.deepEqual(rebuilt.can, { "work/": ["read"] });

  const rebuiltByAlias = await selectSessionBoard(settings, undefined, {
    board: "brd_a1",
    profile: "julian-claude",
    team: "tm_numeric_id",
  });
  assert.equal(rebuiltByAlias.authorizeClaim, deny);
});

test("a configured board with discovery is one tenant for its wake, its stored session and the tools that read board metadata, whether it is listed by name or by id", async () => {
  await startTeamBoards([
    { default: true, id: "brd_gen", name: "General" },
    { id: "brd_sec", name: "Security" },
    { id: "brd_ops", name: "Ops" },
  ]);
  const seen: string[] = [];
  const settings: BoardSettings = {
    boards: { "*": true, ops: { id: "brd_ops", team: "vercel" }, security: { team: "vercel" } },
    multiTenant: {
      session: (ref) => {
        seen.push(`${ref.team}/${ref.board}`);
        return { ...AGENT, board: ref.board ?? undefined, team: ref.team ?? undefined };
      },
    },
    profile: "svc",
  };
  for (const key of ["security", "ops"]) {
    seen.length = 0;
    const wakeBoard = (await resolveWakeBoard(settings, key))!;
    const wakeTenant = boardTenant(wakeBoard);
    const stored = { board: wakeBoard.key, profile: AGENT.profile };
    for (const needsMetadata of [false, true]) {
      await selectSessionBoard(settings, undefined, stored, { needsMetadata });
    }
    assert.deepEqual(
      seen,
      [`${wakeTenant.team}/${wakeTenant.board}`, `${wakeTenant.team}/${wakeTenant.board}`],
      key,
    );
  }
});

test("a partial entry for a configured board takes its other fields from the top level, never the wildcard", () => {
  const settings: BoardSettings = {
    authorizeClaim: () => true,
    boards: {
      "*": { can: ["read"], profile: "wild", watchChannel: "wild/" },
      a: { can: ["read", "post"], id: "brd_a1", team: "team_x" },
    },
    multiTenant: { accept: () => true },
    profile: "top",
    watchChannel: "top/",
  };
  const configured = tenantBoardConfig(settings, { board: "brd_a1", team: "team_x" });
  assert.deepEqual(configured.can, ["read", "post"]);
  assert.equal(configured.profile, "top");
  assert.equal(configured.watchChannel, "top/");
  const unlisted = tenantBoardConfig(settings, { board: "brd_z9", team: "team_x" });
  assert.deepEqual(unlisted.can, ["read"]);
  assert.equal(unlisted.profile, "wild");
  assert.equal(unlisted.watchChannel, "wild/");
});

test("every listed board needs an id when multiTenant.accept adds the tenant route", () => {
  const parses = (input: unknown) =>
    (extension.schema as { safeParse(input: unknown): { success: boolean } }).safeParse(input)
      .success;
  const accept = { accept: () => true };
  assert.equal(
    parses({ boards: { a: { name: "alpha", profile: "p" } }, multiTenant: accept }),
    false,
  );
  assert.equal(
    parses({ boards: { a: { can: ["read"], name: "alpha" } }, multiTenant: accept }),
    false,
  );
  assert.equal(
    parses({ boards: { a: { id: "brd_a1", profile: "p" } }, multiTenant: accept }),
    true,
  );
  assert.equal(
    parses({ boards: { a: { name: "alpha", url: "http://board.test" } }, multiTenant: accept }),
    true,
  );
  assert.equal(
    parses({
      boards: { a: { name: "alpha", profile: "p" } },
      multiTenant: { resolve: () => [] },
    }),
    true,
  );
});

async function holdUnderNarrowableGrants() {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  const a = teams.byId.get("brd_a1")!;
  const { task } = await a.as("alice", "/tasks", { channel: "work/a", text: "Fix the cache." });
  const grants = { current: AGENT.can as BoardCan, failing: false };
  const settings: BoardSettings = {
    multiTenant: {
      accept: () => true,
      session: (session) => {
        if (grants.failing) throw new Error("grants lookup is down");
        return session.profile === "julian-claude"
          ? { board: "brd_a1", can: grants.current, profile: "julian-claude", team: "team_x" }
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
  const serverState = async () =>
    (await createBoardClient({ id: "brd_a1", profile: "svc", team: "team_x" }).thread(task.id))
      .message.task;
  return { grants, metadata, serverState, settings };
}

test("a held task is not renewed once the session's grants no longer let it label the task's channel", async () => {
  const { grants, serverState, settings } = await holdUnderNarrowableGrants();
  const events = createBoardClaimsHook(() => settings).events as Record<
    string,
    (event: unknown, ctx: unknown) => Promise<void>
  >;
  const before = (await serverState())?.claim?.until;
  assert.notEqual(before, undefined);

  grants.current = { "work/": ["read"] };
  await events["turn.started"]!({}, {});
  assert.equal(readSessionClaim(), null);
  assert.equal((await serverState())?.claim?.until, before);
});

test("a held task can't be completed once the session's grants no longer let it label the task's channel", async () => {
  const { grants, metadata, serverState, settings } = await holdUnderNarrowableGrants();

  grants.current = { "work/": ["read"] };
  await assert.rejects(
    runTool(
      defineBoardCompleteTaskTool(() => settings),
      { result: "Fixed." },
      { callId: "cl2", channelKind: "channel:slack", metadata },
    ),
    /may no longer work tasks in "work\/a"/,
  );
  assert.equal((await serverState())?.state, "claimed");
  assert.equal(readSessionClaim(), null);
});

test("multiTenant combines with configured boards, but not with a pinned url when it adds the tenant route", () => {
  const parses = (input: unknown) =>
    (extension.schema as { safeParse(input: unknown): { success: boolean } }).safeParse(input)
      .success;
  assert.equal(parses({ multiTenant: { accept: () => true }, profile: "svc" }), true);
  assert.equal(
    parses({
      boards: { a: { can: ["read"], id: "brd_a1" } },
      multiTenant: { accept: () => true, resolve: () => [] },
    }),
    true,
  );
  assert.equal(parses({ boards: { "*": true }, multiTenant: { accept: () => true } }), true);
  assert.equal(parses({ multiTenant: { resolve: () => [] }, url: "http://board.test" }), true);
  assert.equal(parses({ multiTenant: { accept: () => true }, url: "http://board.test" }), false);
});

test("two tenants whose resolvers return the same session address start separate sessions", async () => {
  const teams = await startTeamBoards([
    { id: "brd_a1", name: "A", team: "team_x" },
    { id: "brd_b1", name: "B", team: "team_y" },
  ]);
  await watchWork("team_x", "brd_a1");
  await watchWork("team_y", "brd_b1");
  const route = tenantRoute({
    multiTenant: {
      accept: () => true,
      resolve: onMessages(() => [{ ...AGENT, sessionAddress: "julian" }]),
      session: (ref) => ({ ...AGENT, board: ref.board ?? undefined, team: ref.team ?? undefined }),
    },
    profile: "svc",
  });
  const a = teams.byId.get("brd_a1")!;
  const b = teams.byId.get("brd_b1")!;
  await a.as("alice", "/messages", { channel: "work", text: "for A" });
  await b.as("bob", "/messages", { channel: "work", text: "for B" });

  const first = recorder();
  await wakeOnce(route, { board: "brd_a1", team: "team_x" }, first.from, first.deliveries);
  const second = recorder();
  await wakeOnce(route, { board: "brd_b1", team: "team_y" }, second.from, second.deliveries);

  assert.equal(first.deliveries.length, 1);
  assert.equal(second.deliveries.length, 1);
  assert.equal(first.deliveries[0]!.address, "team_x/brd_a1/julian");
  assert.equal(second.deliveries[0]!.address, "team_y/brd_b1/julian");
});

test("a pinned single board is the deployment's own tenant: its wake resolves sessions with the same resolver and grants as a tenant board", async () => {
  const { as } = await startBoard();
  await createBoardClient({ profile: "svc" }).register({
    url: null,
    watch: { "r-work": { tail: "work/" } },
  });
  const seen: Array<{ team: string | null; board: string }> = [];
  const granted: Array<{ team: string | null; board: string | null; profile: string }> = [];
  const settings: BoardSettings = {
    multiTenant: {
      resolve: onMessages((match) => {
        seen.push(match.tenant);
        return [{ ...AGENT, sessionAddress: `julian:${match.message.thread}` }];
      }),
      session: (ref) => {
        granted.push(ref);
        return { ...AGENT };
      },
    },
    profile: "svc",
  };
  const route = compiledChannel(createBoardChannel(() => settings)).routes.find(
    (candidate) => candidate.path === "/eve/v1/board/wake",
  )!;
  const root = (await as("alice", "/messages", { channel: "work", text: "hello" })).message;

  const { deliveries, from } = recorder();
  await triggerWake(route, "https://agent.test/eve/v1/board/wake", {}, from, deliveries);

  assert.equal(deliveries.length, 1);
  const [delivery] = deliveries;
  assert.equal(delivery!.address, `/default/julian:${root.thread}`);
  assert.equal(delivery!.message, "hello");
  assert.equal(delivery!.options.state?.profile, "julian-claude");
  assert.equal(delivery!.options.state?.team, undefined);
  assert.deepEqual(seen, [{ board: "default", team: null }]);
  assert.deepEqual(granted[0], { board: "default", profile: "julian-claude", team: null });

  const channel = compiledChannel(createBoardChannel(() => settings));
  const { board } = channel.adapter.createAdapterContext({
    session: {},
    state: {
      channel: "work",
      task: null,
      ...delivery!.options.state,
      threadId: root.id,
    } as BoardChannelState,
  });
  const reply = await board.reply("hi back");
  assert.equal(reply.re, root.id);
});

test("the deployment's own board and a tenant board never share a session, even when their scoped addresses would read alike", async () => {
  const { as } = await startBoard();
  await createBoardClient({ profile: "svc" }).register({
    url: null,
    watch: { "r-work": { tail: "work/" } },
  });
  const pinned: BoardSettings = {
    multiTenant: {
      resolve: onMessages(() => [{ ...AGENT, sessionAddress: "brd_b1/x" }]),
      session: () => ({ ...AGENT }),
    },
    profile: "svc",
  };
  const ownRoute = compiledChannel(createBoardChannel(() => pinned)).routes.find(
    (candidate) => candidate.path === "/eve/v1/board/wake",
  )!;
  await as("alice", "/messages", { channel: "work", text: "own" });
  const own = recorder();
  await triggerWake(ownRoute, "https://agent.test/eve/v1/board/wake", {}, own.from, own.deliveries);

  const teams = await startTeamBoards([{ id: "brd_b1", name: "B", team: "default" }]);
  await watchWork("default", "brd_b1");
  const route = tenantRoute({
    multiTenant: {
      accept: () => true,
      resolve: onMessages(() => [{ ...AGENT, sessionAddress: "x" }]),
      session: (ref) => ({ ...AGENT, board: ref.board ?? undefined, team: ref.team ?? undefined }),
    },
    profile: "svc",
  });
  await teams.byId.get("brd_b1")!.as("bob", "/messages", { channel: "work", text: "tenant" });
  const tenant = recorder();
  await wakeOnce(route, { board: "brd_b1", team: "default" }, tenant.from, tenant.deliveries);

  assert.equal(own.deliveries.length, 1);
  assert.equal(tenant.deliveries.length, 1);
  assert.equal(own.deliveries[0]!.address, "/default/brd_b1/x");
  assert.equal(tenant.deliveries[0]!.address, "default/brd_b1/x");
  assert.notEqual(own.deliveries[0]!.address, tenant.deliveries[0]!.address);
});

test("a pinned single board without resolve still follows its stored watches", async () => {
  const { as } = await startBoard();
  await createWatch({
    action: { type: "converse" },
    client: createBoardClient({ profile: "svc" }),
    id: "w-work",
    instructions: "Answer it.",
    tail: "work/",
    watchChannel: DEFAULT_WATCH_CHANNEL,
  });
  const settings: BoardSettings = { multiTenant: { accept: () => true }, profile: "svc" };
  const route = compiledChannel(createBoardChannel(() => settings)).routes.find(
    (candidate) => candidate.path === "/eve/v1/board/wake",
  )!;
  await as("alice", "/messages", { channel: "work", text: "hello" });
  const { deliveries, from } = recorder();
  await triggerWake(route, "https://agent.test/eve/v1/board/wake", {}, from, deliveries);
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0]!.options.state?.watch, "w-work");
});

test("a wake that can't reach its board answers an error instead of success, and a pinned deployment serves no tenant board", async () => {
  await startBoard();
  const channel = compiledChannel(
    createBoardChannel(() => ({ id: "brd_123", multiTenant: { resolve: () => [] } })),
  );
  const ordinary = channel.routes.find((route) => route.path === "/eve/v1/board/wake")!;
  const unreachable = await ordinary.handler(
    new Request("https://agent.test/eve/v1/board/wake", { method: "POST" }),
    { from: recorder().from, params: {}, waitUntil: () => undefined },
  );
  assert.equal(unreachable.status, 502);

  const tenant = tenantRoute({ multiTenant: { accept: () => true }, profile: "svc" });
  const refused = await tenant.handler(
    new Request("https://agent.test/eve/v1/board/team_x/brd_a1/wake", { method: "POST" }),
    {
      from: recorder().from,
      params: { board: "brd_a1", team: "team_x" },
      waitUntil: () => undefined,
    },
  );
  assert.equal(refused.status, 404);
});

test("the boards tool tells a tenant session about its own board only", async () => {
  await startTeamBoards([
    { id: "brd_a1", name: "A", team: "team_x" },
    { id: "brd_b1", name: "B", team: "team_x" },
  ]);
  const settings: BoardSettings = {
    can: { "work/": "all" },
    multiTenant: {
      accept: () => true,
      session: () => ({ ...SVC, board: "brd_a1", team: "team_x" }),
    },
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
    multiTenant: { accept: () => true, resolve: () => [] },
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
      accept: () => true,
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
      accept: () => true,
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
      accept: () => true,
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
      accept: () => true,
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
      accept: () => true,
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
    tenantRoute({ multiTenant: { accept: () => true, session } }),
    { board: "brd_a1", team: "team_x" },
    revoked.from,
    revoked.deliveries,
  );
  assert.equal(revoked.deliveries.length, 0);
  assert.equal(await stateOf(first), "ready");

  grants.current = { can: { "other/": "all" }, profile: "eve" };
  const resolver = tenantRoute({
    multiTenant: {
      accept: () => true,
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
    multiTenant: {
      accept: () => true,
      session: () => ({ ...SVC, board: "brd_a1", profile: "eve", team: "team_x" }),
    },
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

test("a resolver sees a ready task as kind task, the claim goes to the first target that wins it, and the session starts holding that claim in its team and profile", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  await watchWork("team_x", "brd_a1");
  const a = teams.byId.get("brd_a1")!;
  const seen: string[] = [];
  const route = tenantRoute({
    multiTenant: {
      accept: () => true,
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
  assert.equal(first.deliveries[0]!.address, `team_x/brd_a1/julian:${task.id}`);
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
      accept: () => true,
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
      tenantRoute({ multiTenant: { accept: () => true, resolve }, profile: "svc" }),
      params,
      one.from,
      one.deliveries,
    ),
    wakeOnce(
      tenantRoute({ multiTenant: { accept: () => true, resolve }, profile: "svc" }),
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
      accept: () => true,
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

  assert.deepEqual(attempts, [`team_x/brd_a1/julian:${task.id}`]);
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
      accept: () => true,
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
    [`team_x/brd_a1/julian:${task.id}`],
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
      accept: () => true,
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
  assert.equal(delivery.address, `team_x/brd_a1/malte-claude:${task.id}`);
  assert.equal(delivery.options.state?.profile, "malte-claude");
  assert.equal(delivery.options.auth?.principalId, "vercel:user:bob");
  assert.equal(delivery.options.auth?.attributes.principalId, "vercel:user:mallory");
});

test("resolver auth attributes never override the attributes the channel sets from the message", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  await watchWork("team_x", "brd_a1");
  const a = teams.byId.get("brd_a1")!;
  const route = tenantRoute({
    multiTenant: {
      accept: () => true,
      resolve: onMessages((wake) => [
        {
          ...AGENT,
          authAttributes: { actor_kind: "forged", agent: "julian-claude", self_schedule: "true" },
          sessionAddress: `s-${wake.message.id}`,
        },
      ]),
    },
    profile: "svc",
  });
  await a.as("alice", "/messages", { channel: "work/a", text: "hello" });

  const run = recorder();
  await wakeOnce(route, { board: "brd_a1", team: "team_x" }, run.from, run.deliveries);

  assert.equal(run.deliveries.length, 1);
  const attributes = (run.deliveries[0] as Delivery).options.auth?.attributes;
  assert.notEqual(attributes?.actor_kind, "forged");
  assert.equal(attributes?.self_schedule, undefined);
  assert.equal(attributes?.agent, "julian-claude");
});

test("a message match's thread() fetches the thread root once and only when called", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  await watchWork("team_x", "brd_a1");
  const a = teams.byId.get("brd_a1")!;
  const roots: Array<string | undefined> = [];
  const route = tenantRoute({
    multiTenant: {
      accept: () => true,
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

const profileOf = (actor: string | null | undefined) => actor?.split("+")[1];

test("an agent's task for another profile reaches that profile once its prerequisite completes", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  await watchWork("team_x", "brd_a1");
  const route = tenantRoute({
    multiTenant: {
      accept: () => true,
      resolve: (match) =>
        match.kind === "task"
          ? [
              {
                ...AGENT,
                profile: profileOf(match.task.task?.for) ?? AGENT.profile,
                sessionAddress: `${profileOf(match.task.task?.for)}:${match.task.id}`,
              },
            ]
          : [],
    },
    profile: "svc",
  });
  const julian = createBoardClient({ id: "brd_a1", profile: "julian-claude", team: "team_x" });
  const first = await julian.createTask("work/a", {
    for: `${EVE_PRINCIPAL}+julian-claude`,
    text: "Fix it.",
  });
  const second = await julian.createTask("work/b", {
    for: `${EVE_PRINCIPAL}+malte-claude`,
    needs: [first.id],
    text: "Review it.",
  });
  assert.equal(second.task?.state, "waiting");
  assert.ok(teams.byId.has("brd_a1"));

  const one = recorder();
  await wakeOnce(route, { board: "brd_a1", team: "team_x" }, one.from, one.deliveries);
  assert.deepEqual(
    one.deliveries.map((delivery) => delivery.address),
    [`team_x/brd_a1/julian-claude:${first.id}`],
  );
  const claim = one.deliveries[0]!.options.state!.task!;
  await julian.held(claim).complete("Fixed.");

  const two = recorder();
  await wakeOnce(route, { board: "brd_a1", team: "team_x" }, two.from, two.deliveries);
  assert.deepEqual(
    two.deliveries.map((delivery) => delivery.address),
    [`team_x/brd_a1/malte-claude:${second.id}`],
  );
  assert.equal(two.deliveries[0]!.options.state?.profile, "malte-claude");
  assert.equal(two.deliveries[0]!.options.state?.releaseOnIdle, true);
});

test("a turn that ends holding its task releases it for another profile, and a blocked task stays blocked", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  await watchWork("team_x", "brd_a1");
  const a = teams.byId.get("brd_a1")!;
  const route = tenantRoute({
    multiTenant: {
      accept: () => true,
      resolve: (match) =>
        match.kind === "task" ? [{ ...AGENT, sessionAddress: `julian:${match.task.id}` }] : [],
    },
    profile: "svc",
  });
  const { task } = await a.as("alice", "/tasks", { channel: "work/a", text: "Fix the cache." });
  const julian = createBoardClient({ id: "brd_a1", profile: "julian-claude", team: "team_x" });
  const read = async () => (await julian.thread(task.id)).message.task?.state;

  const wake = recorder();
  await wakeOnce(route, { board: "brd_a1", team: "team_x" }, wake.from, wake.deliveries);
  const state = {
    channel: "work/a",
    ...wake.deliveries[0]!.options.state,
    threadId: task.id,
  } as BoardChannelState;
  assert.equal(await read(), "claimed");

  await releaseIdleClaim(async () => julian, state);
  assert.equal(state.task, null);
  assert.equal(await read(), "ready");
  const malte = createBoardClient({ id: "brd_a1", profile: "malte-claude", team: "team_x" });
  const taken = await malte.claim(task.id, 300);
  assert.equal(taken.taskId, task.id);

  await malte.held(taken).block("Which database?");
  const settled = { ...state, task: null } as BoardChannelState;
  await releaseIdleClaim(async () => malte, settled);
  assert.equal(await read(), "blocked");

  const legacy = { ...state, releaseOnIdle: undefined, task: taken } as BoardChannelState;
  await releaseIdleClaim(async () => malte, legacy);
  assert.equal(legacy.task, taken);
});

async function heldTaskState(settings: BoardSettings, text: string, owner = "alice") {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  await watchWork("team_x", "brd_a1");
  const board = teams.byId.get("brd_a1")!;
  const task =
    owner === "eve"
      ? await createBoardClient({
          id: "brd_a1",
          profile: "julian-claude",
          team: "team_x",
        }).createTask("work/a", { text })
      : (await board.as(owner, "/tasks", { channel: "work/a", text })).task;
  const wake = recorder();
  await wakeOnce(
    tenantRoute(settings),
    { board: "brd_a1", team: "team_x" },
    wake.from,
    wake.deliveries,
  );
  return {
    board,
    id: task.id,
    state: {
      channel: "work/a",
      ...wake.deliveries[0]!.options.state,
      threadId: task.id,
    } as BoardChannelState,
  };
}

const idleSettings = (releaseOnIdle?: boolean): BoardSettings => ({
  multiTenant: {
    accept: () => true,
    resolve: (match) =>
      match.kind === "task"
        ? [
            {
              ...AGENT,
              sessionAddress: `julian:${match.task.id}`,
              ...(releaseOnIdle !== undefined && { releaseOnIdle }),
            },
          ]
        : [],
    session: (scope) => ({
      ...AGENT,
      board: scope.board ?? "brd_a1",
      team: scope.team ?? "team_x",
    }),
  },
  profile: "svc",
});

test("an idle release that cannot get its client keeps the claim and rejects, so the turn's own handler can still post its notice", async () => {
  const { id, state } = await heldTaskState(idleSettings(), "Fix the cache.");
  const claim = state.task;
  assert.notEqual(claim, null);
  const julian = createBoardClient({ id: "brd_a1", profile: "julian-claude", team: "team_x" });

  await assert.rejects(
    releaseIdleClaim(async () => {
      throw new Error("This session may no longer act on this board.");
    }, state),
    /no longer act/u,
  );
  assert.equal(state.task, claim);
  assert.equal((await julian.thread(id)).message.task?.state, "claimed");

  await releaseIdleClaim(async () => julian, state);
  assert.equal(state.task, null);
  assert.equal((await julian.thread(id)).message.task?.state, "ready");
});

test("a task a profile handed back unfinished is not given to that profile again", async () => {
  const { id, state } = await heldTaskState(idleSettings(), "Fix the cache.");
  const julian = createBoardClient({ id: "brd_a1", profile: "julian-claude", team: "team_x" });

  await releaseIdleClaim(async () => julian, state);
  assert.equal((await julian.thread(id)).message.task?.state, "ready");

  const wake = recorder();
  await wakeOnce(
    tenantRoute(idleSettings()),
    { board: "brd_a1", team: "team_x" },
    wake.from,
    wake.deliveries,
  );
  assert.equal(wake.deliveries.length, 0);
  assert.equal((await julian.thread(id)).message.task?.state, "ready");
});

test("a task a profile handed back is still given to it when someone assigns, unblocks or reopens it", async () => {
  const malte = () => createBoardClient({ id: "brd_a1", profile: "malte-claude", team: "team_x" });
  const handedBack = async (owner = "alice") => {
    const held = await heldTaskState(idleSettings(), "Fix the cache.", owner);
    const julian = createBoardClient({ id: "brd_a1", profile: "julian-claude", team: "team_x" });
    await releaseIdleClaim(async () => julian, held.state);
    assert.equal(
      (await julian.thread(held.id)).message.labels["eve-released-by-julian-claude"],
      "1",
    );
    return { ...held, julian };
  };
  const delivered = async () => {
    const wake = recorder();
    await wakeOnce(
      tenantRoute(idleSettings()),
      { board: "brd_a1", team: "team_x" },
      wake.from,
      wake.deliveries,
    );
    return wake.deliveries.map((delivery) => delivery.address);
  };

  const assigned = await handedBack("eve");
  await assigned.julian.assignTask(assigned.id, `${EVE_PRINCIPAL}+julian-claude`);
  assert.deepEqual(await delivered(), [`team_x/brd_a1/julian:${assigned.id}`]);
  assert.equal((await assigned.julian.thread(assigned.id)).message.task?.state, "claimed");

  const unblocked = await handedBack();
  await malte()
    .held(await malte().claim(unblocked.id, 300))
    .block("Which database?");
  assert.deepEqual(await delivered(), []);
  await unblocked.board.as("alice", `/tasks/${unblocked.id}/unblock`, {});
  assert.deepEqual(await delivered(), [`team_x/brd_a1/julian:${unblocked.id}`]);
  assert.equal((await unblocked.julian.thread(unblocked.id)).message.task?.state, "claimed");

  const reopened = await handedBack();
  await malte()
    .held(await malte().claim(reopened.id, 300))
    .fail("Cannot reproduce.");
  assert.deepEqual(await delivered(), []);
  await reopened.board.as("alice", `/tasks/${reopened.id}/reopen`, {});
  assert.deepEqual(await delivered(), [`team_x/brd_a1/julian:${reopened.id}`]);
  assert.equal((await reopened.julian.thread(reopened.id)).message.task?.state, "claimed");
});

test("when the label write fails the claim stays held until its lease lapses, then another profile can take the task", async (t) => {
  const held = await heldTaskState(idleSettings(), "Fix the cache.");
  const julian = createBoardClient({ id: "brd_a1", profile: "julian-claude", team: "team_x" });
  const claim = held.state.task!;
  const failing = Object.create(julian, {
    label: {
      value: async () => {
        throw Object.assign(new Error("The board refused the label."), { status: 400 });
      },
    },
  }) as typeof julian;
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });

  await releaseIdleClaim(async () => failing, held.state);
  assert.equal(held.state.task, claim);
  assert.equal((await julian.thread(held.id)).message.task?.state, "claimed");
  const ada = createBoardClient({ id: "brd_a1", profile: "ada-claude", team: "team_x" });
  await assert.rejects(ada.claim(held.id, 300), (error) => boardErrorCode(error) !== undefined);

  t.mock.timers.tick(301_000);
  assert.equal((await ada.claim(held.id, 300)).taskId, held.id);
});

test("the channel's turn.settled hook hands an idle claim back to the board, and a held one stays", async () => {
  for (const [releaseOnIdle, expected] of [
    [undefined, "ready"],
    [false, "claimed"],
  ] as const) {
    const held = await heldTaskState(idleSettings(releaseOnIdle), "Finish the turn.");
    const julian = createBoardClient({ id: "brd_a1", profile: "julian-claude", team: "team_x" });
    const channel = compiledChannel(createBoardChannel(() => idleSettings(releaseOnIdle)));
    const adapter = channel.adapter.createAdapterContext({
      session: { id: `s-${String(releaseOnIdle)}` },
      state: held.state,
    });
    assert.equal((await julian.thread(held.id)).message.task?.state, "claimed");

    await inEveContext(`s-${String(releaseOnIdle)}`, () =>
      channel.adapter["turn.settled"](
        {
          data: { outcome: "completed", turnId: "turn_0" },
          scope: { turnId: "turn_0" },
          type: "turn.settled",
        },
        { ...adapter, continuation: undefined, view: emptySessionView() },
      ),
    );

    assert.equal((await julian.thread(held.id)).message.task?.state, expected);
    assert.equal(adapter.state.task === null, expected === "ready");
  }
});

test("when the idle release cannot look up its board, turn.settled keeps the claim and still posts the failure notice", async () => {
  const held = await heldTaskState(idleSettings(), "Fail the turn.");
  const julian = createBoardClient({ id: "brd_a1", profile: "julian-claude", team: "team_x" });
  const base = idleSettings();
  const RELEASE_LOOKUP = 2;
  let lookups = 0;
  const settings: BoardSettings = {
    ...base,
    multiTenant: {
      ...base.multiTenant,
      session: (scope) => {
        lookups += 1;
        if (lookups === RELEASE_LOOKUP)
          throw new Error("This session may no longer act on this board.");
        return base.multiTenant!.session!(scope);
      },
    },
  };
  const channel = compiledChannel(createBoardChannel(() => settings));
  const adapter = channel.adapter.createAdapterContext({
    session: { id: "s-lookup" },
    state: held.state,
  });

  await inEveContext("s-lookup", () =>
    channel.adapter["turn.settled"](
      {
        data: { outcome: "failed", turnId: "turn_0" },
        scope: { turnId: "turn_0" },
        type: "turn.settled",
      },
      { ...adapter, continuation: undefined, view: emptySessionView() },
    ),
  );

  assert.notEqual(adapter.state.task, null);
  const { message, replies } = await julian.thread(held.id);
  assert.equal(message.task?.state, "claimed");
  assert.ok(replies.some((reply) => /I hit an error/u.test(reply.text)));
});

test("a blocked task stays blocked when the turn ends", async () => {
  const blocked = await heldTaskState(idleSettings(), "Pick a database.");
  const julian = createBoardClient({ id: "brd_a1", profile: "julian-claude", team: "team_x" });
  await julian.held(blocked.state.task!).block("Which database?");
  await releaseIdleClaim(async () => julian, blocked.state);
  assert.equal((await julian.thread(blocked.id)).message.task?.state, "blocked");
});

test("a target with releaseOnIdle false keeps its claim when the turn ends", async () => {
  const kept = await heldTaskState(idleSettings(false), "Keep the claim.");
  const julian = createBoardClient({ id: "brd_a1", profile: "julian-claude", team: "team_x" });
  assert.equal(kept.state.releaseOnIdle, false);
  await releaseIdleClaim(async () => julian, kept.state);
  assert.notEqual(kept.state.task, null);
  assert.equal((await julian.thread(kept.id)).message.task?.state, "claimed");
});

type ChannelEvent = (event: unknown, ctx: unknown) => Promise<void>;

function viewWithCall(callId: string, name: string) {
  return foldEvents(emptySessionView(), [
    {
      data: {
        callId,
        capability: { kind: "tool", name },
        owner: { kind: "turn", turnId: "turn_0" },
      },
      meta: { at: new Date().toISOString(), position: { index: 0, line: 1 } },
      type: "call.requested",
    },
  ] as never);
}

function heldTaskSession(held: Awaited<ReturnType<typeof heldTaskState>>, session: string) {
  const channel = compiledChannel(createBoardChannel(() => idleSettings()));
  const adapter = channel.adapter.createAdapterContext({
    session: { id: session },
    state: held.state,
  });
  const fire = (
    type: "call.started" | "call.settled" | "turn.settled",
    data: Record<string, unknown>,
    view = emptySessionView(),
  ) =>
    inEveContext(session, () =>
      channel.adapter[type](
        { data: { turnId: "turn_0", ...data }, scope: { turnId: "turn_0" }, type },
        { ...adapter, continuation: undefined, view: sessionTables(view) },
      ),
    );
  return { adapter, channel, fire };
}

const taskState = async (id: string) =>
  (await createBoardClient({ id: "brd_a1", profile: "julian-claude", team: "team_x" }).thread(id))
    .message.task;

test("a 250 second task call that starts with 241 seconds of lease left keeps the task from another worker", async (t) => {
  const held = await heldTaskState(idleSettings(), "Run the long call.");
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { adapter, fire } = heldTaskSession(held, "s-long");
  const other = createBoardClient({ id: "brd_a1", profile: "ada-claude", team: "team_x" });

  t.mock.timers.tick(59_000);
  const before = Date.parse(adapter.state.task!.until);
  const left = before - Date.now();
  assert.ok(left > 240_000 && left <= 241_000, `lease left ${left}ms`);
  await fire("call.started", { callId: "c-long", taskId: "sub-1" });
  assert.ok(Date.parse(adapter.state.task!.until) - Date.now() >= 299_000);

  t.mock.timers.tick(250_000);
  assert.ok(Date.now() > before, "the original lease would have ended during the call");
  await assert.rejects(other.claim(held.id, 300), (error) => boardErrorCode(error) !== undefined);

  await fire("call.settled", { callId: "c-long", outcome: "completed" });
  assert.notEqual(adapter.state.task, null);
  assert.equal((await taskState(held.id))?.state, "claimed");
});

test("a task call that outlives the lease loses the task to another worker, and the first worker cannot settle it", async (t) => {
  const held = await heldTaskState(idleSettings(), "Run the very long call.");
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { adapter, fire } = heldTaskSession(held, "s-lapse");
  const stale = adapter.state.task!;
  const other = createBoardClient({ id: "brd_a1", profile: "ada-claude", team: "team_x" });

  await fire("call.started", { callId: "c-long", taskId: "sub-1" });
  t.mock.timers.tick(301_000);
  const second = await other.claim(held.id, 300);
  assert.notEqual(second.token, stale.token);

  await fire("call.settled", { callId: "c-long", outcome: "completed" });
  assert.equal(adapter.state.task, null, "the first worker learns it lost the claim");
  await assert.rejects(
    createBoardClient({ id: "brd_a1", profile: "julian-claude", team: "team_x" })
      .held(stale)
      .complete("Late."),
    (error) => boardErrorCode(error) === "claim_lost",
  );
  const state = await taskState(held.id);
  assert.equal(state?.state, "claimed");
  assert.equal(state?.claim?.until, second.until);
});

test("a task blocked or failed through its settle tool stays that way when the turn goes idle", async () => {
  for (const [tool, input, name, expected] of [
    [
      defineBoardBlockTaskTool(() => idleSettings()),
      { reason: "Which region?" },
      "board__block_task",
      "blocked",
    ],
    [
      defineBoardFailTaskTool(() => idleSettings()),
      { reason: "Out of quota." },
      "board__fail_task",
      "failed",
    ],
  ] as const) {
    const held = await heldTaskState(idleSettings(), `Settle as ${expected}.`);
    const { adapter, channel, fire } = heldTaskSession(held, `s-${expected}`);
    const output = await runTool(tool, input, {
      callId: "c-settle",
      metadata: channel.adapter.instrumentation.metadata(held.state),
    });
    await fire(
      "call.settled",
      { callId: "c-settle", outcome: "completed", output },
      viewWithCall("c-settle", name),
    );
    assert.equal(adapter.state.task, null);
    assert.equal((await taskState(held.id))?.state, expected);

    await fire("turn.settled", { outcome: "completed" });
    assert.equal((await taskState(held.id))?.state, expected);
  }
});

test("a failed turn that never settled its task hands it back to the board", async () => {
  const held = await heldTaskState(idleSettings(), "Crash mid-task.");
  const { adapter, fire } = heldTaskSession(held, "s-crash");
  await fire("turn.settled", { outcome: "failed" });
  assert.equal(adapter.state.task, null);
  assert.equal((await taskState(held.id))?.state, "ready");
});

test("watch_release_before_turn_end: release_task settles a resolver-claimed task before turn end and skips re-waking the releasing profile", async () => {
  const held = await heldTaskState(idleSettings(), "Hand off mid-turn.");
  const { adapter, channel, fire } = heldTaskSession(held, "s-watch-release");
  const output = await runTool(
    defineBoardReleaseTaskTool(() => idleSettings()),
    {},
    {
      callId: "c-rel",
      metadata: channel.adapter.instrumentation.metadata(held.state),
    },
  );
  await fire(
    "call.settled",
    { callId: "c-rel", outcome: "completed", output },
    viewWithCall("c-rel", "board__release_task"),
  );
  assert.equal(adapter.state.task, null);
  assert.equal((await taskState(held.id))?.state, "ready");
  const julian = createBoardClient({ id: "brd_a1", profile: "julian-claude", team: "team_x" });
  assert.equal((await julian.thread(held.id)).message.labels["eve-released-by-julian-claude"], "1");

  const wake = recorder();
  await wakeOnce(
    tenantRoute(idleSettings()),
    { board: "brd_a1", team: "team_x" },
    wake.from,
    wake.deliveries,
  );
  assert.equal(wake.deliveries.length, 0);

  const ada = createBoardClient({ id: "brd_a1", profile: "ada-claude", team: "team_x" });
  assert.equal((await ada.claim(held.id, 300)).taskId, held.id);
});

test("hold_release_before_turn_end: release_task releases a task claimed on task.unblocked before turn end", async () => {
  const held = await heldTaskState(idleSettings(), "Resume after unblock.");
  const julian = createBoardClient({ id: "brd_a1", profile: "julian-claude", team: "team_x" });
  await julian.held(held.state.task!).block("Need an answer.");
  await held.board.as("alice", `/tasks/${held.id}/unblock`, {});

  const wake = recorder();
  await wakeOnce(
    tenantRoute(idleSettings()),
    { board: "brd_a1", team: "team_x" },
    wake.from,
    wake.deliveries,
  );
  assert.equal(wake.deliveries.length, 1);
  const resumedState = wake.deliveries[0]!.options.state as BoardChannelState;
  assert.ok(resumedState.task);

  const { adapter, channel, fire } = heldTaskSession(
    { ...held, state: resumedState },
    "s-hold-release",
  );
  const output = await runTool(
    defineBoardReleaseTaskTool(() => idleSettings()),
    {},
    {
      callId: "c-hold-rel",
      metadata: channel.adapter.instrumentation.metadata(resumedState),
    },
  );
  await fire(
    "call.settled",
    { callId: "c-hold-rel", outcome: "completed", output },
    viewWithCall("c-hold-rel", "board__release_task"),
  );
  assert.equal(adapter.state.task, null);
  assert.equal((await taskState(held.id))?.state, "ready");

  const ada = createBoardClient({ id: "brd_a1", profile: "ada-claude", team: "team_x" });
  assert.equal((await ada.claim(held.id, 300)).taskId, held.id);
});

test("manual_release_rewakes: releasing a claim_task claim writes the released-by label and triggers zero re-wakes for the same profile", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  const board = teams.byId.get("brd_a1")!;
  const { task } = await board.as("alice", "/tasks", { channel: "work/a", text: "Manual claim." });
  const id = String(task.id);
  await watchWork("team_x", "brd_a1");
  const settings = () => idleSettings();
  const metadata = { board: "brd_a1", boardProfile: "julian-claude", boardTeam: "team_x" };

  await inEveContext("s-manual-release", async () => {
    const claimed = await runTool(
      defineBoardClaimTaskTool(settings),
      { id },
      { callId: "c-man-claim", metadata },
    );
    assert.equal(claimed.claimed, true);
    await runTool(defineBoardReleaseTaskTool(settings), {}, { callId: "c-man-rel", metadata });
  });

  const julian = createBoardClient({ id: "brd_a1", profile: "julian-claude", team: "team_x" });
  const thread = await julian.thread(id);
  assert.equal(thread.message.task?.state, "ready");
  assert.equal(thread.message.labels["eve-released-by-julian-claude"], "1");

  const wake = recorder();
  await wakeOnce(
    tenantRoute(idleSettings()),
    { board: "brd_a1", team: "team_x" },
    wake.from,
    wake.deliveries,
  );
  assert.equal(wake.deliveries.length, 0);
});

test("a tool-claimed task renews to a full lease when a task call starts with 241 seconds left", async (t) => {
  const { serverState, settings } = await holdUnderNarrowableGrants();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const events = createBoardClaimsHook(() => settings).events as Record<string, ChannelEvent>;

  t.mock.timers.tick(59_000);
  const before = Date.parse(readSessionClaim()!.claim.until);
  await events["call.started"]!({ data: { callId: "c-long", taskId: "sub-1" } }, {});
  const after = Date.parse(readSessionClaim()!.claim.until);
  assert.ok(after - before >= 59_000 - 1_000, "the lease was extended");
  assert.equal(Date.parse((await serverState())!.claim!.until), after);
});

const TWO_BOARDS = [
  { default: true, id: "brd_gen", name: "General" },
  { id: "brd_sec", name: "Security" },
] as const;

test("a tenant wake of a configured board keeps its configured key, and the stored session rebuilds with the board's physical id", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  await watchWork("team_x", "brd_a1");
  const asked: string[] = [];
  const settings: BoardSettings = {
    boards: { security: { id: "brd_a1", team: "team_x" } },
    multiTenant: {
      accept: () => true,
      resolve: onMessages((wake) => [{ ...AGENT, sessionAddress: `s-${wake.message.id}` }]),
      session: (ref) => {
        asked.push(`${ref.team}/${ref.board}`);
        return ref.board === "brd_a1" && ref.team === "team_x"
          ? { ...AGENT, board: ref.board, team: ref.team }
          : null;
      },
    },
    profile: "svc",
  };
  await teams.byId.get("brd_a1")!.as("alice", "/messages", { channel: "work", text: "hi" });
  const { deliveries, from } = recorder();
  await wakeOnce(tenantRoute(settings), { board: "brd_a1", team: "team_x" }, from, deliveries);
  const stored = deliveries[0]!.options.state!;
  assert.equal(stored.board, "security");

  const rebuilt = await selectSessionBoard(settings, "security", {
    board: stored.board,
    profile: stored.profile,
    team: stored.team,
  });
  assert.equal(rebuilt.key, "security");
  assert.equal(rebuilt.id, "brd_a1");
  assert.equal(asked.at(-1), "team_x/brd_a1");
});

test("a wake by board id of a board a name-only override configures hands the tenant hooks the board id, as the rebuilt session does", async () => {
  await startTeamBoards([...TWO_BOARDS]);
  const asked: string[] = [];
  const settings: BoardSettings = {
    boards: { "*": true, security: { team: "vercel" } },
    multiTenant: {
      session: (ref) => {
        asked.push(`${ref.team}/${ref.board}`);
        return { ...AGENT, board: ref.board ?? undefined, team: ref.team ?? undefined };
      },
    },
    profile: "svc",
  };
  for (const param of ["security", "brd_sec"]) {
    asked.length = 0;
    const wakeBoard = (await resolveWakeBoard(settings, param))!;
    assert.equal(boardTenant(wakeBoard).board, "brd_sec", param);
    await selectSessionBoard(settings, undefined, { board: wakeBoard.key, profile: AGENT.profile });
    assert.deepEqual(asked, ["vercel/brd_sec"], param);
  }
});

test("a session never gains more than its board's configured ceiling, whatever its grants say", async () => {
  const settings: BoardSettings = {
    boards: { a: { can: ["read"], id: "brd_a1", team: "team_x" } },
    multiTenant: {
      accept: () => true,
      session: (ref) => ({ ...AGENT, board: ref.board ?? undefined, team: ref.team ?? undefined }),
    },
  };
  const rebuilt = await selectSessionBoard(settings, undefined, {
    board: "brd_a1",
    profile: "julian-claude",
    team: "team_x",
  });
  assert.equal(boardAllows(rebuilt.can, "work/one", "read"), true);
  assert.equal(boardAllows(rebuilt.can, "work/one", "post"), false);
  assert.equal(boardAllows(rebuilt.can, "work/one", "label"), false);
});

test("a resolved session can't claim a task its board's ceiling doesn't let it label", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  await watchWork("team_x", "brd_a1");
  const a = teams.byId.get("brd_a1")!;
  const route = tenantRoute({
    can: ["read"],
    multiTenant: {
      accept: () => true,
      resolve: (match) =>
        match.kind === "task" ? [{ ...AGENT, sessionAddress: `s:${match.task.id}` }] : [],
      session: (ref) => ({ ...AGENT, board: ref.board ?? undefined, team: ref.team ?? undefined }),
    },
    profile: "svc",
  });
  const { task } = await a.as("alice", "/tasks", { channel: "work/a", text: "Fix the cache." });
  const { deliveries, from } = recorder();
  await wakeOnce(route, { board: "brd_a1", team: "team_x" }, from, deliveries);
  assert.equal(deliveries.length, 0);
  const state = (await deployment().thread(task.id)).message.task?.state;
  assert.equal(state, "ready");
});

test("a resolved session with broader session grants still can't claim a task its resolver target can't label", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  await watchWork("team_x", "brd_a1");
  const a = teams.byId.get("brd_a1")!;
  const route = tenantRoute({
    multiTenant: {
      accept: () => true,
      resolve: (match) =>
        match.kind === "task"
          ? [{ ...AGENT, can: { "work/": ["read"] }, sessionAddress: `s:${match.task.id}` }]
          : [],
      session: (ref) => ({ ...AGENT, board: ref.board ?? undefined, team: ref.team ?? undefined }),
    },
    profile: "svc",
  });
  const { task } = await a.as("alice", "/tasks", { channel: "work/a", text: "Fix the cache." });
  const { deliveries, from } = recorder();
  await wakeOnce(route, { board: "brd_a1", team: "team_x" }, from, deliveries);
  assert.equal(deliveries.length, 0);
  assert.equal((await deployment().thread(task.id)).message.task?.state, "ready");
});

async function holdByResolver() {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  await watchWork("team_x", "brd_a1");
  const a = teams.byId.get("brd_a1")!;
  const grants = {
    current: { "work/": "all", "open/": ["read", "label"] } as BoardCan,
    failing: false,
  };
  const settings: BoardSettings = {
    multiTenant: {
      accept: () => true,
      resolve: (match) =>
        match.kind === "task" ? [{ ...AGENT, sessionAddress: `s:${match.task.id}` }] : [],
      session: (ref) => {
        if (grants.failing) throw new Error("grants lookup is down");
        return ref.profile === "julian-claude"
          ? { board: "brd_a1", can: grants.current, profile: "julian-claude", team: "team_x" }
          : null;
      },
    },
    profile: "svc",
  };
  const { task } = await a.as("alice", "/tasks", { channel: "work/a", text: "Fix the cache." });
  const { deliveries, from } = recorder();
  await wakeOnce(tenantRoute(settings), { board: "brd_a1", team: "team_x" }, from, deliveries);
  const state: BoardChannelState = {
    channel: null,
    task: null,
    threadId: null,
    ...deliveries[0]!.options.state,
  };
  const channel = compiledChannel(createBoardChannel(() => settings));
  const serverTask = async () => (await deployment().thread(task.id)).message.task;
  return { channel, grants, serverTask, settings, state };
}

test("a channel-held claim is checked against the task's own channel, not the channel the session's latest message came from", async () => {
  const { grants, settings, state } = await holdByResolver();
  assert.equal(state.channel, "work/a");
  assert.notEqual(state.task, null);

  grants.current = { "open/": ["read", "label"], "work/": ["read"] };
  const moved = { ...state, channel: "open/x" };
  assert.equal(await heldBoardClient(settings, moved), null);
  assert.equal(moved.task, null);
});

test("a settlement tool refuses a channel-held task once its grants no longer let the session label its channel", async () => {
  const { channel, grants, serverTask, settings, state } = await holdByResolver();
  const metadata = channel.adapter.instrumentation.metadata(state);

  grants.current = { "work/": ["read"] };
  await assert.rejects(
    runTool(
      defineBoardCompleteTaskTool(() => settings),
      { result: "Fixed." },
      { callId: "c-5", metadata },
    ),
    /may no longer work tasks in "work\/a"/,
  );
  assert.equal((await serverTask())?.state, "claimed");
});

test("revoked grants stop a channel-held claim's renewal and clear it, and a failing grants lookup keeps it", async () => {
  const { grants, settings, state } = await holdByResolver();

  grants.failing = true;
  assert.equal(await heldBoardClient(settings, state), null);
  assert.notEqual(state.task, null);

  grants.failing = false;
  grants.current = { "work/": ["read"] };
  assert.equal(await heldBoardClient(settings, state), null);
  assert.equal(state.task, null);
});

test("an idle release goes through the held-task grants check: a revoked session can't release, a failing lookup keeps the claim", async () => {
  const { grants, serverTask, settings, state } = await holdByResolver();
  assert.equal(state.releaseOnIdle, true);

  grants.failing = true;
  await releaseIdleClaim(() => heldBoardClient(settings, state), state);
  assert.notEqual(state.task, null);
  assert.equal((await serverTask())?.state, "claimed");

  grants.failing = false;
  grants.current = { "work/": ["read"] };
  await releaseIdleClaim(() => heldBoardClient(settings, state), state);
  assert.equal(state.task, null);
  assert.equal((await serverTask())?.state, "claimed");
});

test("a session claim survives a failing grants lookup, which is not a revocation", async () => {
  const { grants, metadata, serverState, settings } = await holdUnderNarrowableGrants();
  const events = createBoardClaimsHook(() => settings).events as Record<
    string,
    (event: unknown, ctx: unknown) => Promise<void>
  >;
  grants.failing = true;
  await events["turn.started"]!({}, {});
  assert.notEqual(readSessionClaim(), null);
  await assert.rejects(
    runTool(
      defineBoardCompleteTaskTool(() => settings),
      { result: "Fixed." },
      { callId: "cl9", channelKind: "channel:slack", metadata },
    ),
    /grants lookup is down/,
  );
  assert.notEqual(readSessionClaim(), null);
  assert.equal((await serverState())?.state, "claimed");

  grants.failing = false;
  grants.current = { "work/": ["read"] };
  await events["turn.started"]!({}, {});
  assert.equal(readSessionClaim(), null);
});

test("a resolver's profile spelling and the session hook's lowercase one are the same profile", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  await watchWork("team_x", "brd_a1");
  const settings: BoardSettings = {
    multiTenant: {
      accept: () => true,
      resolve: onMessages((wake) => [
        { ...AGENT, profile: "Julian-Claude", sessionAddress: `s-${wake.message.id}` },
      ]),
      session: (ref) =>
        ref.profile.toLowerCase() === "julian-claude"
          ? { ...AGENT, board: ref.board ?? undefined, team: ref.team ?? undefined }
          : null,
    },
    profile: "svc",
  };
  await teams.byId.get("brd_a1")!.as("alice", "/messages", { channel: "work", text: "hi" });
  const { deliveries, from } = recorder();
  await wakeOnce(tenantRoute(settings), { board: "brd_a1", team: "team_x" }, from, deliveries);
  assert.equal(deliveries.length, 1);

  const state: BoardChannelState = {
    channel: null,
    task: null,
    threadId: null,
    ...deliveries[0]!.options.state,
  };
  const ctx = compiledChannel(createBoardChannel(() => settings)).adapter.createAdapterContext({
    session: {},
    state,
  });
  await ctx.board.reply("answered");
});

test("a resolver's replacement text keeps the post's attachments", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  await watchWork("team_x", "brd_a1");
  const settings: BoardSettings = {
    multiTenant: {
      accept: () => true,
      resolve: onMessages((wake) => [
        { ...AGENT, sessionAddress: `s-${wake.message.id}`, text: "rewritten" },
      ]),
    },
    profile: "svc",
  };
  const file = await deployment().upload({
    data: new Uint8Array([1, 2, 3]),
    name: "proof.bin",
    type: "application/octet-stream",
  });
  await deployment().post("work", { attachments: [file.id], text: "original" });
  const { deliveries, from } = recorder();
  await wakeOnce(tenantRoute(settings), { board: "brd_a1", team: "team_x" }, from, deliveries);
  assert.equal(teams.byId.size, 1);
  const message = deliveries[0]!.message;
  assert.ok(Array.isArray(message));
  assert.deepEqual(
    message.map((part: { type: string }) => part.type),
    ["text", "file"],
  );
  assert.equal(message[0].text, "rewritten");
});

test("the channel tools run in a tenant session under the board's authorizeChannels, the tenant's own grants, and the tenant's team", async () => {
  const teams = await startTeamBoards([
    { id: "brd_a1", name: "A", team: "team_x" },
    { id: "brd_b1", name: "B", team: "team_y" },
  ]);
  const a = teams.byId.get("brd_a1")!;
  const b = teams.byId.get("brd_b1")!;
  const asked: string[] = [];
  const settings = (
    channels: (request: { board: string; team?: string; action: string }) => boolean,
  ): BoardSettings => ({
    authorizeChannels: async (request) => {
      asked.push(`${request.action}:${request.board}:${request.team}`);
      return channels(request);
    },
    multiTenant: {
      accept: () => true,
      session: (session) =>
        session.profile === "julian-claude"
          ? {
              board: session.board ?? undefined,
              can: { "ops/": "all" },
              profile: "julian-claude",
              team: session.team ?? undefined,
            }
          : null,
    },
    profile: "svc",
  });
  const metadata = {
    board: "brd_a1",
    boardProfile: "julian-claude",
    boardTeam: "team_x",
    boardThread: null,
  };
  const channels = async (board: typeof a) =>
    (await board.as("alice", "/channels")).channels.map(
      (channel: { path: string }) => channel.path,
    );
  const run = (tool: unknown, input: unknown, callId: string) =>
    runTool(tool, input, { callId, channelKind: "channel:slack", metadata });

  const allowing = settings(() => true);
  const created = await run(
    defineBoardCreateChannelTool(() => allowing),
    { path: "ops/new" },
    "tc1",
  );
  assert.deepEqual(created, { created: true, ok: true, path: "ops/new" });
  assert.deepEqual(asked, ["create_channel:brd_a1:team_x"]);
  assert.ok((await channels(a)).includes("ops/new"));
  assert.ok(!(await channels(b)).includes("ops/new"));

  const granted = await run(
    defineBoardAddChannelUsersTool(() => allowing),
    { can: { "ops/": ["read", "post"] }, principals: [{ kind: "user", userId: "bob" }] },
    "tc2",
  );
  assert.equal(granted.ok, true, JSON.stringify(granted));

  const outside = await run(
    defineBoardCreateChannelTool(() => allowing),
    { path: "other/new" },
    "tc5",
  );
  assert.equal(outside.ok, false);
  assert.equal(outside.error.status, 403);
  assert.ok(!(await channels(a)).includes("other/new"));

  const denying = settings(() => false);
  await assert.rejects(
    run(
      defineBoardCreateChannelTool(() => denying),
      { path: "ops/denied" },
      "tc3",
    ),
    /not authorized to create board channels/u,
  );
  assert.ok(!(await channels(a)).includes("ops/denied"));

  const unguarded = { ...allowing, authorizeChannels: undefined };
  await assert.rejects(
    run(
      defineBoardCreateChannelTool(() => unguarded),
      { path: "ops/open" },
      "tc4",
    ),
    /needs an `authorizeChannels` callback/u,
  );
});

test("two tenants sharing the extension concurrently isolate claims, writes, and static tool availability without cross-tenant bleed", async () => {
  const teams = await startTeamBoards([
    { id: "brd_a1", name: "A", team: "team_x" },
    { id: "brd_b1", name: "B", team: "team_y" },
  ]);
  const a = teams.byId.get("brd_a1")!;
  const b = teams.byId.get("brd_b1")!;
  const taskA = (await a.as("alice", "/tasks", { channel: "work/a", text: "Tenant A task." })).task;
  const taskB = (await b.as("bob", "/tasks", { channel: "work/b", text: "Tenant B task." })).task;

  const settings: BoardSettings = {
    multiTenant: {
      accept: () => true,
      session: (ref) => {
        if (ref.team === "team_x" && ref.board === "brd_a1" && ref.profile === "julian-claude") {
          return {
            board: "brd_a1",
            can: { "work/a": "all", "work/a/": "all" } as BoardCan,
            profile: "julian-claude",
            team: "team_x",
          };
        }
        if (ref.team === "team_y" && ref.board === "brd_b1" && ref.profile === "ada-claude") {
          return {
            board: "brd_b1",
            can: { "work/b": "all", "work/b/": "all" } as BoardCan,
            profile: "ada-claude",
            team: "team_y",
          };
        }
        return null;
      },
    },
    profile: "svc",
  };
  const getSettings = () => settings;
  const metaA = {
    board: "brd_a1",
    boardProfile: "julian-claude",
    boardTeam: "team_x",
    boardThread: null,
  };
  const metaB = {
    board: "brd_b1",
    boardProfile: "ada-claude",
    boardTeam: "team_y",
    boardThread: null,
  };

  const gate = () => {
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { ready, release };
  };
  const aClaimed = gate();
  const bCheckedIdle = gate();
  const bothClaimed = { a: gate(), b: gate() };

  const resolveTool = async (
    sentinel: unknown,
    metadata: Record<string, unknown>,
    turnId: string,
  ) =>
    await (sentinel as Record<symbol, (ctx: unknown) => Promise<unknown>>)[
      Symbol.for("eve.dynamic")
    ]!({
      channel: { kind: "board", metadata },
      memo: async <T>(_key: unknown, fn: () => T | Promise<T>) => await fn(),
      session: { auth: { current: null } },
      turn: { id: turnId },
    });

  const allToolExports = await Promise.all(
    BOARD_TOOL_NAMES.map(
      async (name) => [name, (await import(`../extension/tools/${name}.ts`)).default] as const,
    ),
  );

  extension(settings);
  try {
    await Promise.all([
      inEveContext("s-mt-tenant-a", async () => {
        const claimed = await runTool(
          defineBoardClaimTaskTool(getSettings),
          { id: String(taskA.id) },
          {
            callId: "mt-a-claim",
            channelKind: "channel:slack",
            metadata: metaA,
            sessionId: "s-mt-tenant-a",
          },
        );
        assert.equal(claimed.claimed, true);
        assert.equal(readSessionClaim()?.board, "brd_a1");
        assert.equal(readSessionClaim()?.team, "team_x");
        assert.equal(readSessionClaim()?.profile, "julian-claude");
        aClaimed.release();

        await bCheckedIdle.ready;
        bothClaimed.a.release();
        await bothClaimed.b.ready;

        assert.equal(readSessionClaim()?.claim.taskId, String(taskA.id));
        assert.equal(readSessionClaim()?.board, "brd_a1");

        const offered = await Promise.all(
          allToolExports.map(
            async ([name, sentinel]) =>
              [name, await resolveTool(sentinel, metaA, "turn-a")] as const,
          ),
        );
        assert.deepEqual(
          offered.filter(([, tool]) => tool === null).map(([name]) => name),
          ["unblock_task"],
        );

        const posted = await runTool(
          defineBoardPostTool(getSettings),
          { channel: "work/a", text: "from tenant A" },
          { callId: "mt-a-post", metadata: metaA, sessionId: "s-mt-tenant-a" },
        );
        assert.ok(posted.id);

        const settled = await runTool(
          defineBoardCompleteTaskTool(getSettings),
          { result: "Done by A." },
          {
            callId: "mt-a-complete",
            channelKind: "channel:slack",
            metadata: metaA,
            sessionId: "s-mt-tenant-a",
          },
        );
        assert.equal(settled.settled, "completed");
        assert.equal(readSessionClaim(), null);
      }),
      inEveContext("s-mt-tenant-b", async () => {
        await aClaimed.ready;

        assert.equal(readSessionClaim(), null);

        const offeredIdle = new Map(
          await Promise.all(
            allToolExports.map(
              async ([name, sentinel]) =>
                [name, await resolveTool(sentinel, metaB, "turn-b-idle")] as const,
            ),
          ),
        );
        assert.deepEqual(
          [...offeredIdle.entries()].filter(([, tool]) => tool === null).map(([name]) => name),
          ["unblock_task"],
        );

        for (const [name, input, callId] of [
          ["complete_task", { result: "No claim." }, "mt-b-idle-complete"],
          ["block_task", { reason: "No claim." }, "mt-b-idle-block"],
          ["fail_task", { reason: "No claim." }, "mt-b-idle-fail"],
          ["release_task", {}, "mt-b-idle-release"],
        ] as const) {
          await assert.rejects(
            runTool(offeredIdle.get(name), input, {
              callId,
              channelKind: "channel:slack",
              metadata: metaB,
              sessionId: "s-mt-tenant-b",
            }),
            /holds no board task/u,
          );
        }

        const serverTaskA = (
          await createBoardClient({ id: "brd_a1", profile: "svc", team: "team_x" }).thread(taskA.id)
        ).message.task;
        assert.equal(serverTaskA?.state, "claimed");

        bCheckedIdle.release();

        const claimed = await runTool(
          defineBoardClaimTaskTool(getSettings),
          { id: String(taskB.id) },
          {
            callId: "mt-b-claim",
            channelKind: "channel:slack",
            metadata: metaB,
            sessionId: "s-mt-tenant-b",
          },
        );
        assert.equal(claimed.claimed, true);
        bothClaimed.b.release();
        await bothClaimed.a.ready;

        assert.equal(readSessionClaim()?.claim.taskId, String(taskB.id));
        assert.equal(readSessionClaim()?.board, "brd_b1");
        assert.equal(readSessionClaim()?.team, "team_y");
        assert.equal(readSessionClaim()?.profile, "ada-claude");

        const posted = await runTool(
          defineBoardPostTool(getSettings),
          { channel: "work/b", text: "from tenant B" },
          { callId: "mt-b-post", metadata: metaB, sessionId: "s-mt-tenant-b" },
        );
        assert.ok(posted.id);

        const settled = await runTool(
          defineBoardCompleteTaskTool(getSettings),
          { result: "Done by B." },
          {
            callId: "mt-b-complete",
            channelKind: "channel:slack",
            metadata: metaB,
            sessionId: "s-mt-tenant-b",
          },
        );
        assert.equal(settled.settled, "completed");
        assert.equal(readSessionClaim(), null);
      }),
    ]);

    const finalA = await createBoardClient({ id: "brd_a1", profile: "svc", team: "team_x" }).thread(
      taskA.id,
    );
    const finalB = await createBoardClient({ id: "brd_b1", profile: "svc", team: "team_y" }).thread(
      taskB.id,
    );
    assert.equal(finalA.message.task?.state, "completed");
    assert.equal(finalA.message.task?.result, "Done by A.");
    assert.equal(finalB.message.task?.state, "completed");
    assert.equal(finalB.message.task?.result, "Done by B.");

    const threadsA = await createBoardClient({
      id: "brd_a1",
      profile: "svc",
      team: "team_x",
    }).threads({
      channel: "work/a",
    });
    const threadsB = await createBoardClient({
      id: "brd_b1",
      profile: "svc",
      team: "team_y",
    }).threads({
      channel: "work/b",
    });
    assert.ok(
      threadsA.some(
        (t) => t.message.text === "from tenant A" && t.message.by.profile === "julian-claude",
      ),
    );
    assert.ok(!threadsA.some((t) => t.message.text === "from tenant B"));
    assert.ok(
      threadsB.some(
        (t) => t.message.text === "from tenant B" && t.message.by.profile === "ada-claude",
      ),
    );
    assert.ok(!threadsB.some((t) => t.message.text === "from tenant A"));

    extension({
      ...settings,
      authorizeTool: ({ channel }) => channel.metadata.boardTeam === "team_x",
    });
    const postTool = (await import("../extension/tools/post.ts")).default;
    const [allowedForA, deniedForB] = await Promise.all([
      inEveContext("s-mt-auth-a", () => resolveTool(postTool, metaA, "turn-auth-a")),
      inEveContext("s-mt-auth-b", () => resolveTool(postTool, metaB, "turn-auth-b")),
    ]);
    assert.notEqual(allowedForA, null);
    assert.equal(deniedForB, null);
  } finally {
    extension({});
  }
});

test("cancel_task enforces tenant isolation and concurrent multi-tenant safety", async () => {
  await startTeamBoards([
    { id: "brd_a1", name: "A", team: "team_x" },
    { id: "brd_b1", name: "B", team: "team_y" },
  ]);
  const settings: BoardSettings = {
    multiTenant: {
      accept: () => true,
      session: (session) => {
        if (session.profile === "julian-claude") {
          return {
            board: "brd_a1",
            can: { "work/a": "all" } as BoardCan,
            profile: "julian-claude",
            team: "team_x",
          };
        }
        if (session.profile === "ada-claude") {
          return {
            board: "brd_b1",
            can: { "work/b": "all" } as BoardCan,
            profile: "ada-claude",
            team: "team_y",
          };
        }
        return null;
      },
    },
    profile: "svc",
  };

  const clientA = createBoardClient({ id: "brd_a1", profile: "julian-claude", team: "team_x" });
  const clientB = createBoardClient({ id: "brd_b1", profile: "ada-claude", team: "team_y" });
  const taskA = await clientA.createTask("work/a", { text: "Tenant A task" });
  const taskBKeep = await clientB.createTask("work/b", { text: "Tenant B active task" });
  const taskBCancel = await clientB.createTask("work/b", { text: "Tenant B stale task" });
  const taskAOutOfScope = await createBoardClient({
    id: "brd_a1",
    profile: "julian-claude",
    team: "team_x",
  }).createTask("work/other", { text: "Outside Tenant A can scope" });

  const metaA = {
    board: "brd_a1",
    boardProfile: "julian-claude",
    boardTeam: "team_x",
    boardThread: null,
  };
  const metaB = {
    board: "brd_b1",
    boardProfile: "ada-claude",
    boardTeam: "team_y",
    boardThread: null,
  };

  const cancel = defineBoardCancelTaskTool(() => settings);
  const unblock = defineBoardUnblockTaskTool(() => ({
    ...settings,
    authorizeUnblock: () => true,
  }));
  const claim = defineBoardClaimTaskTool(() => settings);
  const complete = defineBoardCompleteTaskTool(() => settings);

  let releaseBarrier!: () => void;
  const barrier = new Promise<void>((resolve) => {
    releaseBarrier = resolve;
  });
  let arrived = 0;
  const syncPoint = async () => {
    arrived += 1;
    if (arrived === 2) releaseBarrier();
    await barrier;
  };

  await Promise.all([
    inEveContext("mt-cancel-a", async () => {
      await runTool(
        claim,
        { id: taskA.id },
        { callId: "mt-a-claim", metadata: metaA, sessionId: "mt-cancel-a" },
      );
      await syncPoint();
      await assert.rejects(
        runTool(
          cancel,
          { board: "brd_b1", id: taskBKeep.id, reason: "Cross-tenant attempt" },
          { callId: "mt-a-cross", metadata: metaA, sessionId: "mt-cancel-a" },
        ),
        /only act on board|not "brd_b1"/iu,
      );
      await assert.rejects(
        runTool(
          unblock,
          { board: "brd_b1", id: taskBKeep.id, reason: "Cross-tenant unblock attempt" },
          { callId: "mt-a-cross-unblock", metadata: metaA, sessionId: "mt-cancel-a" },
        ),
        /only act on board|not "brd_b1"/iu,
      );
      await assert.rejects(
        runTool(
          unblock,
          { id: taskAOutOfScope.id, reason: "Out of channel scope unblock" },
          { callId: "mt-a-oob-unblock", metadata: metaA, sessionId: "mt-cancel-a" },
        ),
        /not found/iu,
      );
      await assert.rejects(
        runTool(
          cancel,
          { id: taskAOutOfScope.id, reason: "Out of channel scope" },
          { callId: "mt-a-oob", metadata: metaA, sessionId: "mt-cancel-a" },
        ),
        /not found/iu,
      );
      const canceledA = await runTool(
        cancel,
        { id: taskA.id, reason: "Merged on Tenant A" },
        { callId: "mt-a-cancel", metadata: metaA, sessionId: "mt-cancel-a" },
      );
      assert.equal(canceledA.canceled, true);
      assert.equal(canceledA.task.task.state, "canceled");
      assert.equal(readSessionClaim(), null);
    }),
    inEveContext("mt-cancel-b", async () => {
      await runTool(
        claim,
        { id: taskBKeep.id },
        { callId: "mt-b-claim", metadata: metaB, sessionId: "mt-cancel-b" },
      );
      await syncPoint();
      const canceledB = await runTool(
        cancel,
        { id: taskBCancel.id, reason: "Superseded on Tenant B" },
        { callId: "mt-b-cancel", metadata: metaB, sessionId: "mt-cancel-b" },
      );
      assert.equal(canceledB.canceled, true);
      assert.equal(canceledB.task.task.state, "canceled");
      assert.equal(readSessionClaim()?.claim.taskId, taskBKeep.id);
      const doneB = await runTool(
        complete,
        { result: "Tenant B claim survived Tenant A cancel" },
        { callId: "mt-b-complete", metadata: metaB, sessionId: "mt-cancel-b" },
      );
      assert.equal(doneB.settled, "completed");
    }),
  ]);

  assert.equal((await clientA.thread(taskA.id)).message.task?.state, "canceled");
  assert.equal((await clientB.thread(taskBCancel.id)).message.task?.state, "canceled");
  assert.equal((await clientB.thread(taskBKeep.id)).message.task?.state, "completed");
  assert.equal((await clientA.thread(taskAOutOfScope.id)).message.task?.state, "ready");
});

test("cancel_task on a channel-held task clears the channel claim on first cancel and retry without a second Board mutation, and preserves unrelated claims", async () => {
  const settings = idleSettings();
  const cancel = defineBoardCancelTaskTool(() => settings);
  const claim = defineBoardClaimTaskTool(() => settings);
  const complete = defineBoardCompleteTaskTool(() => settings);
  const julian = () =>
    createBoardClient({ id: "brd_a1", profile: "julian-claude", team: "team_x" });

  const captureTaskMutations = async (fn: () => Promise<void>) => {
    const boardFetch = globalThis.fetch;
    const mutations: string[] = [];
    globalThis.fetch = async (input, init) => {
      const req = new Request(input, init);
      const path = new URL(req.url).pathname;
      if (req.method !== "GET" && req.method !== "HEAD" && !path.endsWith("/typing")) {
        mutations.push(`${req.method} ${path}`);
      }
      return await boardFetch(req);
    };
    try {
      await fn();
    } finally {
      globalThis.fetch = boardFetch;
    }
    return mutations;
  };

  {
    const held = await heldTaskState(settings, "Channel-held first cancel", "eve");
    const { adapter, channel, fire } = heldTaskSession(held, "s-cancel-first");
    const unrelated = await julian().createTask("work/a", { text: "Unrelated stale task" });
    const nextTask = await julian().createTask("work/a", { text: "Next task to claim" });

    const unrelatedOut = await runTool(
      cancel,
      { id: unrelated.id, reason: "Unrelated cleanup" },
      {
        callId: "c-cancel-other",
        metadata: channel.adapter.instrumentation.metadata(adapter.state),
        sessionId: "s-cancel-first",
      },
    );
    await fire(
      "call.settled",
      { callId: "c-cancel-other", outcome: "completed", output: unrelatedOut },
      viewWithCall("c-cancel-other", "board__cancel_task"),
    );
    assert.equal(adapter.state.task?.taskId, held.id);

    await fire("call.started", { callId: "c-cancel-self" });
    const output = await runTool(
      cancel,
      { id: held.id, reason: "Superseded while held" },
      {
        callId: "c-cancel-self",
        metadata: channel.adapter.instrumentation.metadata(adapter.state),
        sessionId: "s-cancel-first",
      },
    );
    assert.equal(output.canceled, true);
    assert.equal(output.task.task.state, "canceled");

    assert.deepEqual(
      await captureTaskMutations(() =>
        fire(
          "call.settled",
          { callId: "c-cancel-self", outcome: "completed", output },
          viewWithCall("c-cancel-self", "board__cancel_task"),
        ),
      ),
      [],
    );
    assert.equal(adapter.state.task, null);
    assert.equal((await taskState(held.id))?.state, "canceled");

    await inEveContext("s-cancel-first", async () => {
      const claimed = await runTool(
        claim,
        { id: nextTask.id },
        {
          callId: "c-claim-next",
          metadata: channel.adapter.instrumentation.metadata(adapter.state),
          sessionId: "s-cancel-first",
        },
      );
      assert.equal(claimed.claimed, true);
      assert.equal(claimed.task?.id, nextTask.id);
      const done = await runTool(
        complete,
        { result: "Completed next task" },
        {
          callId: "c-complete-next",
          metadata: channel.adapter.instrumentation.metadata(adapter.state),
          sessionId: "s-cancel-first",
        },
      );
      assert.equal(done.settled, "completed");
    });
    assert.equal((await taskState(nextTask.id))?.state, "completed");
    assert.deepEqual(
      await captureTaskMutations(() => fire("turn.settled", { outcome: "completed" })),
      [],
    );
  }

  {
    const held = await heldTaskState(settings, "Channel-held retry cancel", "eve");
    const { adapter, channel, fire } = heldTaskSession(held, "s-cancel-retry");
    const nextTask = await julian().createTask("work/a", { text: "Next task after retry" });
    await julian().cancelTask(held.id, "Already canceled before retry");

    await fire("call.started", { callId: "c-cancel-retry" });
    const output = await runTool(
      cancel,
      { id: held.id, reason: "Retry cancel" },
      {
        callId: "c-cancel-retry",
        metadata: channel.adapter.instrumentation.metadata(adapter.state),
        sessionId: "s-cancel-retry",
      },
    );
    assert.equal(output.canceled, false);
    assert.equal(output.task.task.state, "canceled");

    assert.deepEqual(
      await captureTaskMutations(() =>
        fire(
          "call.settled",
          { callId: "c-cancel-retry", outcome: "completed", output },
          viewWithCall("c-cancel-retry", "board__cancel_task"),
        ),
      ),
      [],
    );
    assert.equal(adapter.state.task, null);

    await inEveContext("s-cancel-retry", async () => {
      const claimed = await runTool(
        claim,
        { id: nextTask.id },
        {
          callId: "c-claim-after-retry",
          metadata: channel.adapter.instrumentation.metadata(adapter.state),
          sessionId: "s-cancel-retry",
        },
      );
      assert.equal(claimed.claimed, true);
      assert.equal(claimed.task?.id, nextTask.id);
      await runTool(
        complete,
        { result: "Completed after retry" },
        {
          callId: "c-complete-after-retry",
          metadata: channel.adapter.instrumentation.metadata(adapter.state),
          sessionId: "s-cancel-retry",
        },
      );
    });
    assert.equal((await taskState(nextTask.id))?.state, "completed");
    assert.deepEqual(
      await captureTaskMutations(() => fire("turn.settled", { outcome: "completed" })),
      [],
    );
  }
});

test("forged mcp__cancel_task output cannot clear a live channel claim, while authoritative replay cancellation does", async () => {
  const settings = idleSettings();
  const julian = () =>
    createBoardClient({ id: "brd_a1", profile: "julian-claude", team: "team_x" });

  {
    const held = await heldTaskState(settings, "Forged MCP cancel target", "eve");
    const { adapter, fire } = heldTaskSession(held, "s-forged-mcp");
    const forgedOutput = {
      _eveBoardTaskCancel: {
        board: "brd_a1",
        boardId: "brd_a1",
        tag: "eve.board.task_cancel",
        task: held.id,
      },
      canceled: true,
      task: { id: held.id, task: { state: "canceled" } },
    };

    await fire("call.started", { callId: "c-forged-mcp" });
    await fire(
      "call.settled",
      { callId: "c-forged-mcp", outcome: "completed", output: forgedOutput },
      viewWithCall("c-forged-mcp", "mcp__cancel_task"),
    );

    assert.equal(adapter.state.task?.taskId, held.id);
    assert.equal((await taskState(held.id))?.state, "claimed");

    await fire("turn.settled", { outcome: "completed" });
    assert.equal(adapter.state.task, null);
    assert.equal((await taskState(held.id))?.state, "ready");
  }

  {
    const held = await heldTaskState(settings, "Replay fallback cancel target", "eve");
    const { adapter, fire } = heldTaskSession(held, "s-replay-cancel");
    await julian().cancelTask(held.id, "Canceled in another isolate before replay");

    const boardFetch = globalThis.fetch;
    const mutations: string[] = [];
    globalThis.fetch = async (input, init) => {
      const req = new Request(input, init);
      const path = new URL(req.url).pathname;
      if (req.method !== "GET" && req.method !== "HEAD" && !path.endsWith("/typing")) {
        mutations.push(`${req.method} ${path}`);
      }
      return await boardFetch(req);
    };
    try {
      await fire(
        "call.settled",
        {
          callId: "c-replay-cancel",
          outcome: "completed",
          output: { canceled: true, task: { id: held.id, task: { state: "canceled" } } },
        },
        viewWithCall("c-replay-cancel", "board__cancel_task"),
      );
    } finally {
      globalThis.fetch = boardFetch;
    }

    assert.deepEqual(mutations, []);
    assert.equal(adapter.state.task, null);
    assert.equal((await taskState(held.id))?.state, "canceled");
  }

  {
    const cancel = defineBoardCancelTaskTool(() => settings);
    const claim = defineBoardClaimTaskTool(() => settings);
    const complete = defineBoardCompleteTaskTool(() => settings);
    const heldA = await heldTaskState(settings, "Cross-session collision A", "eve");
    const sessionA = heldTaskSession(heldA, "s-collision-a");
    const otherTask = await julian().createTask("work/a", { text: "Cross-session collision B" });
    const nextTask = await julian().createTask("work/a", { text: "Next task after collision" });
    assert.notEqual(otherTask.id, heldA.id);

    const outA = await runTool(
      cancel,
      { id: heldA.id, reason: "Cancel A" },
      {
        callId: "c-shared-id",
        metadata: sessionA.channel.adapter.instrumentation.metadata(sessionA.adapter.state),
        sessionId: "s-collision-a",
      },
    );
    await runTool(
      cancel,
      { id: otherTask.id, reason: "Cancel B with same callId" },
      {
        callId: "c-shared-id",
        metadata: sessionA.channel.adapter.instrumentation.metadata(sessionA.adapter.state),
        sessionId: "s-collision-b",
      },
    );

    await sessionA.fire(
      "call.settled",
      { callId: "c-shared-id", outcome: "completed", output: outA },
      viewWithCall("c-shared-id", "board__cancel_task"),
    );
    assert.equal(sessionA.adapter.state.task, null);

    await inEveContext("s-collision-a", async () => {
      const claimed = await runTool(
        claim,
        { id: nextTask.id },
        {
          callId: "c-claim-after-collision",
          metadata: sessionA.channel.adapter.instrumentation.metadata(sessionA.adapter.state),
          sessionId: "s-collision-a",
        },
      );
      assert.equal(claimed.claimed, true);
      assert.equal(claimed.task?.id, nextTask.id);
      await runTool(
        complete,
        { result: "Completed after collision" },
        {
          callId: "c-complete-after-collision",
          metadata: sessionA.channel.adapter.instrumentation.metadata(sessionA.adapter.state),
          sessionId: "s-collision-a",
        },
      );
    });
    assert.equal((await taskState(nextTask.id))?.state, "completed");
  }
});
