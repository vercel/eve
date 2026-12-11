import assert from "node:assert/strict";
import { test } from "node:test";

import { createBoardChannel, type BoardChannelState } from "../extension/lib/board-channel.ts";
import { resolveBoards } from "../extension/lib/boards.ts";
import { createBoardClient, type BoardSettings } from "../extension/lib/client.ts";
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
import { createWatch, DEFAULT_WATCH_CHANNEL } from "../extension/lib/watches.ts";
import {
  compiledChannel,
  recorder,
  runTool,
  startBoard,
  startTeamBoards,
  triggerWake,
} from "./helpers.ts";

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

  const channel = compiledChannel(createBoardChannel(settings));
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
  const fetched = await channel.adapter.fetchFile(`board-attachment:brd_aigw/${uploaded.id}`, {
    state: { board: "brd_aigw" },
  });
  assert.deepEqual(fetched?.bytes, Buffer.from([65, 66, 67]));
  assert.equal(
    await channel.adapter.fetchFile(`board-attachment:brd_aigw/${uploaded.id}`, {
      state: { board: "brd_infra" },
    }),
    null,
  );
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

test("boards overrides apply across key, name, ID, renames, cold-start replies, and a renamed default board without creating missing boards", async () => {
  const team = await startTeamBoards([
    { default: true, id: "brd_main", name: "Main" },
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
      general: { can: ["read"] },
      missing: { can: ["read"] },
      ops: { can: ["read"], id: "brd_ops" },
      partner: { can: ["read", "post"], name: "shared", team: "acme-partner" },
      security: { can: ["read"] },
    },
    profile: "helper",
    team: "vercel",
  };
  const settings = () => config;
  const post = defineBoardPostTool(settings);

  const mainRoot = (
    await team.byId.get("brd_main")!.as("alice", "/messages", { channel: "dev", text: "On Main." })
  ).message;
  const readMain = await runTool(
    defineBoardReadTool(settings),
    { id: mainRoot.id },
    { callId: "rd-main" },
  );
  assert.equal(readMain.message.text, "On Main.");
  await assert.rejects(
    runTool(post, { channel: "dev", text: "Blocked by general override." }, { callId: "p-main" }),
    /not allowed|forbidden|can't|may not/iu,
  );

  await assert.rejects(
    runTool(
      defineBoardReadTool(settings),
      { board: "missing", channel: "dev" },
      { callId: "rd-missing" },
    ),
    /no board named missing/u,
  );

  const secRoot = (
    await team.byId.get("brd_sec")!.as("alice", "/messages", { channel: "alerts", text: "Sec" })
  ).message;
  const coldChannel = compiledChannel(createBoardChannel(settings));
  const coldCtx = coldChannel.adapter.createAdapterContext({
    session: { id: "s-sec" },
    state: { board: "brd_sec", channel: "alerts", task: null, threadId: secRoot.id },
  });
  await assert.rejects(
    coldCtx.board.reply("Cold bypass?"),
    /not allowed|forbidden|can't|may not/iu,
  );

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
  await runTool(
    defineBoardWatchTool(settings),
    { board: "ops", channel: "deploys", instructions: "Watch ops." },
    { callId: "w-ops" },
  );
  assert.deepEqual(authEvents, [
    { board: "brd_aigw", boardName: "AI Gateway", team: "vercel" },
    { board: "security", boardName: "Security", team: "vercel" },
    { board: "ops", boardName: "Platform Ops", team: "vercel" },
  ]);
  assert.deepEqual([...new Set(team.listCalls.map((call) => call.team))], ["vercel"]);

  const opsThread = (
    await team.byId.get("brd_ops")!.as("alice", "/messages", { channel: "deploys", text: "Ship" })
  ).message;
  const opsPerson = {
    attributes: {
      actor_kind: "person",
      board: "brd_ops",
      board_key: "brd_ops",
      principal: "vercel:user:alice",
    },
    authenticator: "board-watcher",
    principalId: "vercel:user:alice+notes",
    principalType: "user",
  };
  const opsWatches = await runTool(
    defineBoardWatchesTool(() => ({ ...config, authorize: undefined })),
    {},
    {
      auth: opsPerson,
      callId: "ws-ops",
      metadata: { board: "brd_ops", boardThread: opsThread.id },
    },
  );
  assert.equal(opsWatches.board, "ops");

  const listed = await runTool(defineBoardBoardsTool(settings), {}, { callId: "ls-all" });
  const keys = listed.boards.map((entry: { board: string }) => entry.board);
  assert.ok(keys.includes("general"));
  assert.ok(keys.includes("security"));
  assert.ok(keys.includes("ops"));
  assert.ok(keys.includes("brd_aigw"));
  assert.ok(keys.includes("partner"));
  assert.ok(!keys.includes("brd_sec"));
  assert.ok(!keys.includes("brd_ops"));
  assert.ok(!keys.includes("brd_main"));
});

test("a name-based override applies by board ID when its team is written differently from the discovery team, and fails closed while that team can't be listed", async () => {
  const boards = await startTeamBoards([
    { default: true, id: "brd_gen", name: "General" },
    { id: "brd_sec", name: "Security" },
  ]);
  const unverified = (): BoardSettings => ({
    boards: { "*": true, security: { can: ["read"], team: "vercel" } },
    profile: "helper",
  });
  boards.failingTeams.add("vercel");
  for (const ref of ["Security", "brd_sec"]) {
    await assert.rejects(
      runTool(
        defineBoardPostTool(unverified),
        { board: ref, channel: "alerts", text: "Bypass?" },
        { callId: `unverified-${ref}` },
      ),
      /didn't answer/u,
      ref,
    );
  }
  const namedWake = compiledChannel(createBoardChannel(unverified)).routes.find(
    (route) => route.path === "/eve/v1/board/:board/wake",
  )!;
  const { from } = recorder();
  const pending: Promise<unknown>[] = [];
  const callsBeforeWakes = boards.listCalls.length;
  for (let i = 0; i < 10; i += 1) {
    const res = await namedWake.handler(
      new Request("https://agent.test/eve/v1/board/brd_sec/wake", { method: "POST" }),
      { from, params: { board: "brd_sec" }, waitUntil: (promise) => void pending.push(promise) },
    );
    assert.equal(res.status, 404);
  }
  assert.ok(boards.listCalls.length - callsBeforeWakes <= 5);
  assert.equal(pending.length, 0);
  boards.failingTeams.delete("vercel");

  for (const team of ["vercel", "team_vercel"]) {
    const settings = (): BoardSettings => ({
      boards: { "*": true, security: { can: ["read"], team } },
      profile: "helper",
    });
    for (const ref of ["security", "Security", "brd_sec"]) {
      await assert.rejects(
        runTool(
          defineBoardPostTool(settings),
          { board: ref, channel: "alerts", text: "Bypass?" },
          { callId: `${team}-${ref}` },
        ),
        /can't|may not|forbidden/iu,
        `${team} ${ref}`,
      );
    }
  }
});

test("forged wake requests return 404 without pulling matches and throttle miss refreshes while allowing newly created boards on cache miss", async () => {
  const team = await startTeamBoards([{ default: true, id: "brd_gen", name: "General" }]);
  const settings = (): BoardSettings => ({ profile: "helper" });
  const channel = compiledChannel(createBoardChannel(settings));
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

  await runTool(defineBoardBoardsTool(settings), {}, { callId: "warm-cache" });
  assert.equal(team.listCalls.length, 1);

  const newlyCreated = await team.addBoard({ id: "brd_fresh", name: "Fresh Board" });
  const freshWatch = await createWatch({
    action: { type: "converse" },
    boardKey: "brd_fresh",
    client: createBoardClient({ id: "brd_fresh", profile: "helper" }),
    id: "w-fresh1",
    instructions: "Handle fresh events.",
    tail: "dev",
    watchChannel: DEFAULT_WATCH_CHANNEL,
  });
  assert.equal(team.listCalls.length, 1);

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
  assert.equal(team.listCalls.length, 2);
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

  const channel = compiledChannel(createBoardChannel(settings));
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

test("BOARD_URL disables discovery for team and wildcard mounts, rejects immutable-ID handles, and boards tool works in single and static modes", async () => {
  await startBoard();
  const teamMount = (): BoardSettings => ({ profile: "helper", team: "acme" });
  const wildcardMount = (): BoardSettings => ({
    boards: { "*": { can: ["read", "post"] } },
    profile: "helper",
  });

  const posted = await runTool(
    defineBoardPostTool(teamMount),
    { channel: "dev", text: "Local board with team set." },
    { callId: "local-1" },
  );
  assert.equal(posted.text, "Local board with team set.");

  assert.throws(
    () => resolveBoards({ boards: {}, profile: "helper" }),
    /must configure at least one board/u,
  );

  const singleBoards = await runTool(defineBoardBoardsTool(wildcardMount), {}, { callId: "ls-1" });
  assert.deepEqual(singleBoards, {
    boards: [{ board: "default", default: true }],
    defaultBoardId: null,
  });

  assert.throws(
    () => createBoardClient({ id: "brd_123", profile: "helper" }),
    /Cannot target board "brd_123" by ID while BOARD_URL is set/u,
  );

  const staticMount = (): BoardSettings => ({
    boards: {
      "*": false,
      sec: { id: "brd_sec", team: "acme" },
    },
    profile: "helper",
  });
  const staticListed = await runTool(defineBoardBoardsTool(staticMount), {}, { callId: "ls-2" });
  assert.deepEqual(staticListed, {
    boards: [{ board: "sec", id: "brd_sec", team: "acme" }],
    defaultBoardId: null,
  });
});

test('a boards map without "*" stays limited to its listed boards and only "*" opts in to discovery', async () => {
  await startTeamBoards([
    { default: true, id: "brd_gen", name: "General" },
    { id: "brd_sec", name: "Security" },
    { id: "brd_ops", name: "Ops" },
  ]);
  const allowlist = (): BoardSettings => ({
    boards: { security: { can: ["read"], id: "brd_sec" } },
    profile: "helper",
  });

  const listed = await runTool(defineBoardBoardsTool(allowlist), {}, { callId: "allow-ls" });
  assert.deepEqual(
    listed.boards.map((entry: { board: string }) => entry.board),
    ["security"],
  );
  assert.equal(listed.defaultBoardId, null);

  for (const ref of ["Ops", "brd_ops", "General", "brd_gen"]) {
    await assert.rejects(
      runTool(
        defineBoardReadTool(allowlist),
        { board: ref, channel: "general" },
        { callId: `allow-${ref}` },
      ),
      /Unknown board/u,
      ref,
    );
  }

  const optedIn = (): BoardSettings => ({
    boards: { "*": true, security: { can: ["read"], id: "brd_sec" } },
    profile: "helper",
  });
  const discovered = await runTool(defineBoardBoardsTool(optedIn), {}, { callId: "optin-ls" });
  assert.deepEqual(discovered.boards.map((entry: { board: string }) => entry.board).sort(), [
    "brd_gen",
    "brd_ops",
    "security",
  ]);
});
