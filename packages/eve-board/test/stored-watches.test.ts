import assert from "node:assert/strict";
import { test } from "node:test";

import type { BoardChannelState } from "../extension/lib/board-channel.ts";
import { createBoardChannel } from "../extension/lib/board-channel.ts";
import { createBoardClient, type BoardSettings } from "../extension/lib/client.ts";
import type {
  BoardPrincipal,
  BoardResolveMatch,
  BoardStoredWatch,
  BoardTenant,
  BoardWatchStore,
} from "../extension/lib/tenancy.ts";
import {
  defineBoardUnwatchTool,
  defineBoardWatchesTool,
  defineBoardWatchTool,
} from "../extension/lib/tools/watches.ts";
import { DEFAULT_WATCH_CHANNEL } from "../extension/lib/watches.ts";
import { compiledChannel, recorder, runTool, startTeamBoards, triggerWake } from "./helpers.ts";

const AGENT = { can: { "work/": "all" }, profile: "julian-claude" } as const;
const TENANT: BoardTenant = { board: "brd_a1", team: "team_x" };

const person = (id: string): BoardPrincipal => ({
  actor: id,
  handle: null,
  id,
  kind: "person",
});

const ALICE = person("vercel:user:alice");
const BOB = person("vercel:user:bob");

function memoryStore() {
  const rows = new Map<string, BoardStoredWatch>();
  const calls: string[] = [];
  const key = (tenant: BoardTenant, id: string) => `${tenant.board}/${id}`;
  const store: BoardWatchStore = {
    async delete(tenant, id) {
      calls.push(`delete ${id}`);
      rows.delete(key(tenant, id));
    },
    async get(tenant, id) {
      return rows.get(key(tenant, id));
    },
    async list(tenant) {
      return [...rows.entries()]
        .filter(([rowKey]) => rowKey.startsWith(`${tenant.board}/`))
        .map(([, row]) => row);
    },
    async put(tenant, watch) {
      calls.push(`put ${watch.id}`);
      rows.set(key(tenant, watch.id), watch);
    },
  };
  return { calls, rows, store };
}

function tenantSettings(store: BoardWatchStore | undefined, extra: Partial<BoardSettings> = {}) {
  const settings: BoardSettings = {
    multiTenant: {
      session: () => ({ ...AGENT, board: TENANT.board, team: TENANT.team }),
      ...(store !== undefined && { watches: store }),
    },
    profile: "svc",
    ...extra,
  };
  return settings;
}

function toolOptions(settings: BoardSettings, principal: BoardPrincipal, callId: string) {
  const channel = compiledChannel(createBoardChannel(() => settings));
  const state: BoardChannelState = {
    board: TENANT.board,
    channel: "work",
    principal,
    profile: AGENT.profile,
    team: TENANT.team,
    threadId: null,
  };
  return { callId, metadata: channel.adapter.instrumentation.metadata(state) };
}

test("a store keeps watches per owner: nothing is read or written in the watch channel, only the owner changes or removes one, and the tools list only the caller's own", async () => {
  const teams = await startTeamBoards([{ id: TENANT.board, name: "A", team: TENANT.team }]);
  const board = teams.byId.get(TENANT.board)!;
  const { calls, rows, store } = memoryStore();
  const settings = tenantSettings(store);
  const watch = defineBoardWatchTool(() => settings);
  const watches = defineBoardWatchesTool(() => settings);
  const unwatch = defineBoardUnwatchTool(() => settings);

  const created = await runTool(
    watch,
    { channel: "work/", instructions: "Summarize it.", text: "ship" },
    toolOptions(settings, ALICE, "c1"),
  );
  assert.match(created.id, /^w-[a-z0-9]{6}$/u);
  assert.equal(created.tail, 'work/ --text="ship"');
  assert.deepEqual(rows.get(`${TENANT.board}/${created.id}`), {
    action: { type: "converse" },
    id: created.id,
    instructions: "Summarize it.",
    owner: ALICE.id,
    profile: AGENT.profile,
    tail: created.tail,
  });
  const registered = await createBoardClient({ id: TENANT.board, team: TENANT.team }).watchers();
  assert.equal(registered[0]?.watch[created.id]?.tail, created.tail);
  assert.equal(
    board.calls.some((call) => call.includes(DEFAULT_WATCH_CHANNEL) || call.includes("eve-watch")),
    false,
    "no post, read or lock task touches the watch channel",
  );

  assert.deepEqual(
    (await runTool(watches, { details: true }, toolOptions(settings, ALICE, "c2"))).watches,
    [
      {
        action: { type: "converse" },
        id: created.id,
        instructions: "Summarize it.",
        tail: created.tail,
      },
    ],
  );
  assert.deepEqual(
    (await runTool(watches, {}, toolOptions(settings, BOB, "c3"))).watches,
    [],
    "another caller sees none of Alice's watches",
  );

  const putsBefore = calls.length;
  await assert.rejects(
    runTool(
      watch,
      { channel: "work/", id: created.id, instructions: "Take over.", text: "ship" },
      toolOptions(settings, BOB, "c4"),
    ),
    /belongs to another caller/u,
  );
  await assert.rejects(
    runTool(unwatch, { id: created.id }, toolOptions(settings, BOB, "c5")),
    /belongs to another caller/u,
  );
  assert.equal(calls.length, putsBefore, "a refused change writes nothing");
  assert.equal(rows.get(`${TENANT.board}/${created.id}`)?.instructions, "Summarize it.");

  const updated = await runTool(
    watch,
    { channel: "work/", id: created.id, instructions: "Reply briefly.", text: "ship" },
    toolOptions(settings, ALICE, "c6"),
  );
  assert.equal(updated.id, created.id);
  assert.equal(rows.get(`${TENANT.board}/${created.id}`)?.instructions, "Reply briefly.");
  await assert.rejects(
    runTool(
      watch,
      { channel: "work/", id: "w-nope12", instructions: "x" },
      toolOptions(settings, ALICE, "c7"),
    ),
    /doesn't exist/u,
  );

  assert.deepEqual(await runTool(unwatch, { id: created.id }, toolOptions(settings, ALICE, "c8")), {
    id: created.id,
    removed: true,
  });
  assert.equal(rows.size, 0);
  assert.deepEqual(
    (await createBoardClient({ id: TENANT.board, team: TENANT.team }).watchers())[0]?.watch ?? {},
    {},
  );
  assert.equal(
    board.calls.some((call) => call.includes(DEFAULT_WATCH_CHANNEL) || call.includes("eve-watch")),
    false,
  );
});

test("a store that fails fails the tool call: a list error is never read as no watches", async () => {
  await startTeamBoards([{ id: TENANT.board, name: "A", team: TENANT.team }]);
  const { store } = memoryStore();
  const failing: BoardWatchStore = {
    ...store,
    async list() {
      throw new Error("store is down");
    },
  };
  const settings = tenantSettings(failing);
  await assert.rejects(
    runTool(
      defineBoardWatchesTool(() => settings),
      {},
      toolOptions(settings, ALICE, "c1"),
    ),
    /store is down/u,
  );
});

test("a tenant call without a verified caller can't manage watches in a store", async () => {
  await startTeamBoards([{ id: TENANT.board, name: "A", team: TENANT.team }]);
  const { store } = memoryStore();
  const settings = tenantSettings(store);
  const options = toolOptions(settings, ALICE, "c1");
  const { boardPrincipal: _removed, ...metadata } = options.metadata as Record<string, unknown>;
  await assert.rejects(
    runTool(
      defineBoardWatchesTool(() => settings),
      {},
      { ...options, metadata },
    ),
    /no verified Board caller/u,
  );
});

test("a match on a stored watch carries its instructions into the turn, and a watch the store lost is skipped", async () => {
  const teams = await startTeamBoards([{ id: TENANT.board, name: "A", team: TENANT.team }]);
  const board = teams.byId.get(TENANT.board)!;
  const { rows, store } = memoryStore();
  const seen: string[] = [];
  const watched: unknown[] = [];
  const settings = tenantSettings(store, {
    multiTenant: {
      resolve: (match: BoardResolveMatch) => {
        if (match.kind !== "message") return [];
        seen.push(match.watcher);
        watched.push(match.watch);
        return [{ ...AGENT, sessionAddress: `s-${match.message.id}` }];
      },
      session: () => ({ ...AGENT, board: TENANT.board, team: TENANT.team }),
      watches: store,
    },
  });
  const created = await runTool(
    defineBoardWatchTool(() => settings),
    { channel: "work/", instructions: "Answer in one line.", text: "ship" },
    toolOptions(settings, ALICE, "c1"),
  );
  const route = compiledChannel(createBoardChannel(() => settings)).routes.find(
    (candidate) => candidate.path === "/eve/v1/board/:team/:board/wake",
  )!;
  const wake = async (text: string) => {
    await board.as("carol", "/messages", { channel: "work", text });
    const run = recorder();
    await triggerWake(
      route,
      `https://agent.test/eve/v1/board/${TENANT.team}/${TENANT.board}/wake`,
      { ...TENANT },
      run.from,
      run.deliveries,
    );
    return run.deliveries;
  };

  const [delivery] = await wake("ship it");
  assert.deepEqual(seen, [created.id]);
  assert.deepEqual(
    watched,
    [rows.get(`${TENANT.board}/${created.id}`)],
    "the resolver gets the stored watch, with the profile that created it",
  );
  const context = delivery!.options.context as readonly string[] | undefined;
  assert.ok(
    context?.some(
      (part) => part.includes(`board watch ${created.id}`) && part.includes("Answer in one line."),
    ),
    "the turn is told which watch woke it, with its instructions",
  );

  rows.clear();
  seen.length = 0;
  await board.as("carol", "/messages", { channel: "work", text: "ship again" });
  const lost = recorder();
  await triggerWake(
    route,
    `https://agent.test/eve/v1/board/${TENANT.team}/${TENANT.board}/wake`,
    { ...TENANT },
    lost.from,
    lost.deliveries,
  );
  assert.deepEqual(seen, [], "the resolver never sees a watch without instructions");
  assert.equal(lost.deliveries.length, 0);
});
