import assert from "node:assert/strict";
import { test } from "node:test";

import type { ChannelFrom } from "eve/channels";

import {
  createBoardChannel,
  type BoardChannelContext,
  type BoardChannelState,
  type BoardReceiveTarget,
} from "../extension/lib/board-channel.ts";
import { createBoardClient, listTeamBoards, type BoardSettings } from "../extension/lib/client.ts";
import {
  defineBoardBoardsTool,
  defineBoardClaimTaskTool,
  defineBoardCompleteTaskTool,
  defineBoardPostTool,
  defineBoardReadTool,
  defineBoardReplyTool,
  defineBoardWatchesTool,
  defineBoardWatchTool,
} from "../extension/lib/tools.ts";
import { recorder, runTool, startTeamBoards } from "./helpers.ts";

interface CompiledDiscoveryChannel {
  readonly routes: readonly {
    readonly method: string;
    readonly path: string;
    handler(
      request: Request,
      args: {
        from: ChannelFrom<BoardChannelState>;
        params: Readonly<Record<string, string>>;
        waitUntil(promise: Promise<unknown>): void;
      },
    ): Promise<Response>;
  }[];
  receive(
    input: { message: string; target: BoardReceiveTarget },
    ctx: { from: ChannelFrom<BoardChannelState> },
  ): Promise<unknown>;
  readonly adapter: {
    createAdapterContext(base: { state: BoardChannelState; session: unknown }): BoardChannelContext;
    fetchFile(url: string): Promise<{ bytes: Buffer; mediaType?: string } | null>;
  };
}

const compiledOf = (channel: unknown) => channel as CompiledDiscoveryChannel;

async function triggerWake(
  route: CompiledDiscoveryChannel["routes"][number],
  url: string,
  params: Readonly<Record<string, string>>,
  from: ChannelFrom<BoardChannelState>,
  deliveries: readonly unknown[],
) {
  const pending: Promise<unknown>[] = [];
  const waitUntil = (promise: Promise<unknown>) => void pending.push(promise);
  for (let attempt = 0; attempt < 10 && deliveries.length === 0; attempt += 1) {
    pending.length = 0;
    const response = await route.handler(new Request(url, { method: "POST" }), {
      from,
      params,
      waitUntil,
    });
    assert.equal(response.status, 202);
    await Promise.all(pending);
    if (deliveries.length === 0) await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test("default config discovers newly created boards, defaults omitted board to General, wakes by immutable ID across renames, and keeps legacy General wakes working", async () => {
  const team = await startTeamBoards([
    { default: true, id: "brd_gen", name: "General" },
    { id: "brd_infra", name: "Infra" },
  ]);
  const config: BoardSettings = { profile: "helper" };
  const settings = () => config;

  const listedBefore = await runTool(defineBoardBoardsTool(settings), {}, { callId: "b1" });
  assert.equal(listedBefore.defaultBoardId, "brd_gen");
  assert.deepEqual(
    listedBefore.boards.map((entry: { board: string; default?: boolean; name: string }) => [
      entry.board,
      entry.name,
      entry.default,
    ]),
    [
      ["brd_gen", "General", true],
      ["brd_infra", "Infra", false],
    ],
  );

  const generalRoot = await runTool(
    defineBoardPostTool(settings),
    { channel: "announcements", text: "Hello General" },
    { callId: "p-gen" },
  );
  assert.equal(generalRoot.channel, "announcements");
  const generalWatch = await runTool(
    defineBoardWatchTool(settings),
    { channel: "announcements", instructions: "Acknowledge announcements." },
    { callId: "w-gen" },
  );
  assert.equal(generalWatch.board, "brd_gen");

  const defaultWatches = await runTool(defineBoardWatchesTool(settings), {}, { callId: "ws-gen" });
  assert.equal(defaultWatches.board, "brd_gen");
  assert.deepEqual(
    defaultWatches.watches.map((entry: { id: string }) => entry.id),
    [generalWatch.id],
  );
  assert.deepEqual(team.byId.get("brd_infra")!.calls, []);

  const aiGateway = await team.addBoard({ id: "brd_aigw", name: "AI Gateway" });
  const listedAfter = await runTool(defineBoardBoardsTool(settings), {}, { callId: "b2" });
  assert.ok(
    listedAfter.boards.some(
      (entry: { id: string; name: string }) =>
        entry.id === "brd_aigw" && entry.name === "AI Gateway",
    ),
  );

  const aiWatch = await runTool(
    defineBoardWatchTool(settings),
    { board: "ai gateway", channel: "incidents", instructions: "Triage gateway alerts." },
    { callId: "w-aigw" },
  );
  assert.equal(aiWatch.board, "brd_aigw");

  const channel = compiledOf(createBoardChannel(settings));
  const namedWake = channel.routes.find((route) => route.path === "/eve/v1/board/:board/wake")!;
  const shorthandWake = channel.routes.find((route) => route.path === "/eve/v1/board/wake")!;

  team.renameBoard("brd_aigw", "Gateway v2");
  const alert = (
    await aiGateway.as("alice", "/messages", { channel: "incidents", text: "502 spike" })
  ).message;
  const aiRecorder = recorder();
  await triggerWake(
    namedWake,
    "https://agent.test/eve/v1/board/brd_aigw/wake",
    { board: "brd_aigw" },
    aiRecorder.from,
    aiRecorder.deliveries,
  );
  assert.equal(aiRecorder.deliveries.length, 1);
  const [aiDelivery] = aiRecorder.deliveries;
  assert.equal(aiDelivery!.address, `brd_aigw:${aiWatch.id}:thread:${alert.thread}`);
  assert.equal(aiDelivery!.options.state?.board, "brd_aigw");
  assert.equal(aiDelivery!.options.auth?.attributes.board_key, "brd_aigw");

  const stateAi: BoardChannelState = {
    board: "brd_aigw",
    channel: "incidents",
    task: null,
    threadId: alert.id,
  };
  const ctxAi = channel.adapter.createAdapterContext({ session: { id: "s-ai" }, state: stateAi });
  await ctxAi.board.reply("Mitigated on Gateway v2.");
  const readBack = await runTool(
    defineBoardReadTool(settings),
    { board: "brd_aigw", id: alert.id },
    { callId: "rd-ai" },
  );
  assert.deepEqual(
    readBack.replies.map((reply: { text: string }) => reply.text),
    ["Mitigated on Gateway v2."],
  );

  const uploaded = await createBoardClient({ id: "brd_aigw", profile: "helper" }).upload({
    data: new Uint8Array([65, 66, 67]),
    name: "log.txt",
    type: "text/plain",
  });
  const fetched = await channel.adapter.fetchFile(`board-attachment:brd_aigw/${uploaded.id}`);
  assert.deepEqual(fetched?.bytes, Buffer.from([65, 66, 67]));
  assert.equal(await channel.adapter.fetchFile(`board-attachment:unknown/${uploaded.id}`), null);

  const generalMsg = (
    await team.byId
      .get("brd_gen")!
      .as("alice", "/messages", { channel: "announcements", text: "Shipped." })
  ).message;
  const genRecorder = recorder();
  await triggerWake(
    shorthandWake,
    "https://agent.test/eve/v1/board/wake",
    {},
    genRecorder.from,
    genRecorder.deliveries,
  );
  assert.equal(genRecorder.deliveries.length, 1);
  assert.equal(
    genRecorder.deliveries[0]!.address,
    `brd_gen:${generalWatch.id}:thread:${generalMsg.thread}`,
  );
  assert.equal(genRecorder.deliveries[0]!.options.state?.board, "brd_gen");

  const boardCallsBeforeMiss = team.boardCalls.length;
  await assert.rejects(
    runTool(
      defineBoardPostTool(settings),
      { board: "does-not-exist", channel: "dev", text: "Nope" },
      { callId: "p-miss" },
    ),
    /Unknown or inaccessible board "does-not-exist"/u,
  );
  assert.equal(team.boardCalls.length, boardCallsBeforeMiss);
});

test("boards overrides apply regardless of key, name, or ID, '*' sets fallback defaults, and cross-team static entries coexist with discovery", async () => {
  const team = await startTeamBoards([
    { default: true, id: "brd_gen", name: "General" },
    { id: "brd_sec", name: "Security", visibility: "private" },
    { id: "brd_ops", name: "Operations" },
    { id: "brd_aigw", name: "AI Gateway" },
    { id: "brd_partner", name: "shared", team: "acme-partner" },
  ]);
  const authEvents: Array<{ board: string; boardName?: string; team?: string }> = [];
  const config: BoardSettings = {
    authorize: async ({ board, boardName, team: boardTeam }) => {
      authEvents.push({ board, boardName, team: boardTeam });
      return true;
    },
    boards: {
      "*": { can: ["read", "post", "label"] },
      ops: { can: ["read"], id: "brd_ops" },
      partner: { can: ["read", "post"], name: "shared", team: "acme-partner" },
      security: { can: ["read"] },
    },
    profile: "helper",
  };
  const settings = () => config;
  const post = defineBoardPostTool(settings);

  for (const ref of ["security", "Security", "brd_sec"]) {
    await assert.rejects(
      runTool(post, { board: ref, channel: "alerts", text: "Bypass?" }, { callId: `sec-${ref}` }),
      /not allowed|forbidden|can't|may not/iu,
    );
  }

  team.renameBoard("brd_ops", "Platform Ops");
  for (const ref of ["ops", "Platform Ops", "brd_ops"]) {
    await assert.rejects(
      runTool(post, { board: ref, channel: "deploys", text: "Bypass?" }, { callId: `ops-${ref}` }),
      /not allowed|forbidden|can't|may not/iu,
    );
  }

  const aiPost = await runTool(
    post,
    { board: "AI Gateway", channel: "dev", text: "Fallback allows post." },
    { callId: "p-ai" },
  );
  assert.equal(aiPost.text, "Fallback allows post.");

  const partnerPost = await runTool(
    post,
    { board: "partner", channel: "sync", text: "Hello partner team." },
    { callId: "p-partner" },
  );
  assert.equal(partnerPost.text, "Hello partner team.");

  await runTool(
    defineBoardWatchTool(settings),
    { board: "AI Gateway", channel: "dev", instructions: "Watch AI Gateway." },
    { callId: "w-ai" },
  );
  await runTool(
    defineBoardWatchTool(settings),
    { board: "brd_sec", channel: "alerts", instructions: "Watch security read-only." },
    { callId: "w-sec" },
  );
  assert.deepEqual(authEvents, [
    { board: "brd_aigw", boardName: "AI Gateway", team: undefined },
    { board: "security", boardName: "security", team: undefined },
  ]);

  const listed = await runTool(defineBoardBoardsTool(settings), {}, { callId: "ls-all" });
  const keys = listed.boards.map((entry: { board: string }) => entry.board);
  assert.ok(keys.includes("brd_gen"));
  assert.ok(keys.includes("security"));
  assert.ok(keys.includes("ops"));
  assert.ok(keys.includes("brd_aigw"));
  assert.ok(keys.includes("partner"));
  assert.ok(!keys.includes("brd_sec"));
  assert.ok(!keys.includes("brd_ops"));
});

test("forged wake requests return 404 without pulling matches and throttle miss refreshes while allowing newly created boards", async () => {
  const team = await startTeamBoards([{ default: true, id: "brd_gen", name: "General" }]);
  const settings = (): BoardSettings => ({ profile: "helper" });
  const channel = compiledOf(createBoardChannel(settings));
  const namedWake = channel.routes.find((route) => route.path === "/eve/v1/board/:board/wake")!;
  const { from } = recorder();
  const pending: Promise<unknown>[] = [];
  const waitUntil = (promise: Promise<unknown>) => void pending.push(promise);

  for (const invalid of ["not-a-board", "__proto__", "constructor", "../general"]) {
    const res = await namedWake.handler(
      new Request(`https://agent.test/eve/v1/board/${encodeURIComponent(invalid)}/wake`, {
        method: "POST",
      }),
      { from, params: { board: invalid }, waitUntil },
    );
    assert.equal(res.status, 404, invalid);
  }
  assert.equal(team.listCalls.length, 0);
  assert.equal(pending.length, 0);

  const newlyCreated = await team.addBoard({ id: "brd_fresh", name: "Fresh Board" });
  const freshWatch = await runTool(
    defineBoardWatchTool(settings),
    { board: "Fresh Board", channel: "dev", instructions: "Handle fresh events." },
    { callId: "w-fresh" },
  );
  const posted = (
    await newlyCreated.as("alice", "/messages", { channel: "dev", text: "New board event." })
  ).message;
  const freshRecorder = recorder();
  await triggerWake(
    namedWake,
    "https://agent.test/eve/v1/board/brd_fresh/wake",
    { board: "brd_fresh" },
    freshRecorder.from,
    freshRecorder.deliveries,
  );
  assert.equal(freshRecorder.deliveries.length, 1);
  assert.equal(
    freshRecorder.deliveries[0]!.address,
    `brd_fresh:${freshWatch.id}:thread:${posted.thread}`,
  );

  const callsBeforeFlood = team.listCalls.length;
  for (let i = 0; i < 12; i += 1) {
    const fakeId = `brd_forged_${i}`;
    const res = await namedWake.handler(
      new Request(`https://agent.test/eve/v1/board/${fakeId}/wake`, { method: "POST" }),
      { from, params: { board: fakeId }, waitUntil },
    );
    assert.equal(res.status, 404);
  }
  assert.ok(team.listCalls.length - callsBeforeFlood <= 5);
  assert.equal(pending.length, 0);
});

test("claim_task, reply, complete_task, and proactive to(boardChannel()) work on discovered boards by name or ID", async () => {
  const team = await startTeamBoards([
    { default: true, id: "brd_gen", name: "General" },
    { id: "brd_aigw", name: "AI Gateway" },
  ]);
  const settings = (): BoardSettings => ({ profile: "helper" });
  const aiBoard = team.byId.get("brd_aigw")!;
  const { task } = await aiBoard.as("alice", "/tasks", {
    channel: "work",
    text: "Inspect rate limiter.",
  });

  const claimed = await runTool(
    defineBoardClaimTaskTool(settings),
    { board: "AI Gateway", id: String(task.id) },
    { callId: "cl1", channelKind: "channel:slack" },
  );
  assert.equal(claimed.board, "brd_aigw");
  assert.equal(claimed.claimed, true);

  const repliedByName = await runTool(
    defineBoardReplyTool(settings),
    { board: "ai gateway", text: "Checking now." },
    { callId: "rp1", channelKind: "channel:slack" },
  );
  assert.equal(repliedByName.re, String(task.id));

  await runTool(
    defineBoardCompleteTaskTool(settings),
    { result: "Verified." },
    { callId: "co1", channelKind: "channel:slack" },
  );
  const done = await runTool(
    defineBoardReadTool(settings),
    { board: "brd_aigw", id: String(task.id) },
    { callId: "rd1" },
  );
  assert.equal(done.message.task.state, "completed");

  const channel = compiledOf(createBoardChannel(settings));
  const { deliveries, from } = recorder();
  await channel.receive(
    { message: "Standup check.", target: { channel: "dev", text: "Daily standup" } },
    { from },
  );
  await channel.receive(
    {
      message: "Gateway check.",
      target: { board: "AI Gateway", channel: "dev", text: "Gateway standup" },
    },
    { from },
  );
  assert.equal(deliveries.length, 2);
  assert.equal(deliveries[0]!.options.state?.board, "brd_gen");
  assert.equal(deliveries[1]!.options.state?.board, "brd_aigw");
});

test("listTeamBoards paginates Vercel Board API responses through @vercel/board listBoards", async () => {
  const realFetch = globalThis.fetch;
  const seenUrls: string[] = [];
  process.env.BOARD_TOKEN = "test-oidc-token";
  globalThis.fetch = async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    seenUrls.push(url.toString());
    if (url.pathname === "/v1/messageboard/boards") {
      if (url.searchParams.get("cursor") === "page2") {
        return Response.json({
          boards: [{ id: "brd_2", name: "AI Gateway", teamId: "team_acme", visibility: "team" }],
          cursor: null,
          defaultBoardId: "brd_1",
        });
      }
      return Response.json({
        boards: [{ id: "brd_1", name: "General", teamId: "team_acme", visibility: "team" }],
        cursor: "page2",
        defaultBoardId: "brd_1",
      });
    }
    return realFetch(input);
  };

  const listed = await listTeamBoards({ team: "acme" });
  assert.equal(listed.defaultBoardId, "brd_1");
  assert.deepEqual(listed.boards, [
    { id: "brd_1", name: "General", teamId: "team_acme", visibility: "team" },
    { id: "brd_2", name: "AI Gateway", teamId: "team_acme", visibility: "team" },
  ]);
  assert.equal(seenUrls.length, 2);
  assert.match(seenUrls[0]!, /\/v1\/messageboard\/boards\?slug=acme$/u);
  assert.match(seenUrls[1]!, /cursor=page2/u);
});
