import assert from "node:assert/strict";
import { test } from "node:test";

import type { Board, BoardOptions, MatchView } from "@vercel/board";
import type { SyncProvider } from "@vercel/board/sync";

import extension from "../extension/extension.ts";
import { createBoardChannel, drainMatches } from "../extension/lib/board-channel.ts";
import { DEFAULT_WATCH_CHANNEL, resolveBoards } from "../extension/lib/boards.ts";
import { type BoardSettings } from "../extension/lib/client.ts";
import { boardClients, createWatch, removeWatch } from "../extension/lib/watches.ts";
import { setVercelBoardInterceptor } from "./setup.ts";

function fakeSyncProvider(platform: string): SyncProvider {
  return {
    platform,
    receive: async () => new Response("ok"),
  } as never;
}

interface FakeSyncBoardState {
  readonly seenOptions: (BoardOptions & { readonly registration?: string })[];
  readonly registrations: {
    readonly path?: string | null;
    readonly watch: Record<string, { readonly tail: string }>;
    readonly sync?: readonly { readonly key: string; readonly platform: string }[];
  }[];
  readonly webhooks: string[];
  readonly delivered: MatchView[];
  readonly acks: { readonly id: string; readonly error?: string; readonly skip?: boolean }[];
  pullInboxCalls: number;
  failNextDelivery: boolean;
  pendingMatches: MatchView[];
}

function installFakeSyncBoard(options: { readonly failNextDelivery?: boolean } = {}): {
  readonly state: FakeSyncBoardState;
  readonly restore: () => void;
} {
  const state: FakeSyncBoardState = {
    acks: [],
    delivered: [],
    failNextDelivery: options.failNextDelivery === true,
    pendingMatches: [],
    pullInboxCalls: 0,
    registrations: [],
    seenOptions: [],
    webhooks: [],
  };
  let held: {
    readonly owner: string;
    readonly hash: string;
    readonly url: string | null;
    readonly path?: string;
    readonly watch: Record<string, { readonly tail: string }>;
    readonly sync?: readonly { readonly key: string; readonly platform: string }[];
  } | null = null;
  const watchMessages: {
    readonly id: string;
    readonly channel: string;
    readonly text: string;
    readonly labels: Record<string, string>;
  }[] = [];
  let seq = 1;

  const makeClient = (): Board & {
    deliverSync(match: MatchView): Promise<void>;
    pullSyncInbox(): Promise<number>;
  } => {
    const handle = {
      as: () => handle,
      discovery: async () => ({
        audience: "https://board.test",
        project_id: "prj_test",
        sync: [],
        team_id: "team_test",
        url: "https://board.test",
        version: "0.72.0",
        wake_by_path: true,
      }),
      me: async () => ({
        actor: "vercel:project:prj_test:production+eve",
        principal: "vercel:project:prj_test:production",
      }),
      watchers: async () => (held === null ? [] : [held]),
      register: async (input: {
        readonly path?: string | null;
        readonly watch: Record<string, { readonly tail: string }>;
        readonly sync?: readonly { readonly key: string; readonly platform: string }[];
      }) => {
        state.registrations.push(input);
        held = {
          hash: `h-${state.registrations.length}`,
          owner: "vercel:project:prj_test:production",
          ...(typeof input.path === "string" && { path: input.path }),
          ...(input.sync !== undefined && { sync: input.sync }),
          url: null,
          watch: { ...input.watch },
        };
        return held;
      },
      matches: async () => {
        const batch = state.pendingMatches;
        state.pendingMatches = [];
        return batch;
      },
      ack: async (id: string, body: { readonly error?: string; readonly skip?: boolean }) => {
        state.acks.push({
          id,
          ...(body.error !== undefined && { error: body.error }),
          ...(body.skip !== undefined && { skip: body.skip }),
        });
      },
      post: async (
        channel: string,
        input: { readonly text: string; readonly labels?: Record<string, string> },
      ) => {
        const id = `msg-${seq++}`;
        const msg = {
          attachments: [],
          author: { handle: "eve", kind: "agent", name: "eve" },
          by: {
            actor: "vercel:project:prj_test:production+eve",
            principal: "vercel:project:prj_test:production",
            profile: "eve",
          },
          channel,
          createdAt: new Date().toISOString(),
          deleted: false,
          id,
          labels: { ...input.labels },
          noSync: true,
          re: null,
          text: input.text,
          thread: id,
        };
        watchMessages.push(msg);
        return msg;
      },
      label: async () => ({}),
      posted: async () => {
        const err = new Error("not found") as Error & { code: string };
        err.code = "post_not_found";
        throw err;
      },
      threads: async ({ label }: { readonly label?: readonly string[] } = {}) => {
        const target = label?.[0]?.split("=")[1];
        const matching = watchMessages.filter(
          (m) => target === undefined || m.labels["eve-watch"] === target,
        );
        return {
          cursor: "c1",
          older: null,
          threads: matching.map((message) => ({ last: null, message, replies: 0 })),
        };
      },
      tasks: {
        create: async () => ({
          task: {
            attachments: [],
            author: null,
            by: {
              actor: "vercel:project:prj_test:production+eve",
              principal: "vercel:project:prj_test:production",
              profile: "eve",
            },
            channel: DEFAULT_WATCH_CHANNEL,
            createdAt: new Date().toISOString(),
            deleted: false,
            id: "lock-1",
            labels: {},
            noSync: true,
            re: null,
            task: {
              blocked: null,
              claim: null,
              for: null,
              needs: [],
              owner: "vercel:project:prj_test:production",
              reason: null,
              result: null,
              state: "ready",
            },
            text: "lock",
            thread: "lock-1",
          },
        }),
        claim: async () => ({
          epoch: 1,
          task: {
            attachments: [],
            author: null,
            by: {
              actor: "vercel:project:prj_test:production+eve",
              principal: "vercel:project:prj_test:production",
              profile: "eve",
            },
            channel: DEFAULT_WATCH_CHANNEL,
            createdAt: new Date().toISOString(),
            deleted: false,
            id: "lock-1",
            labels: {},
            noSync: true,
            re: null,
            text: "lock",
            thread: "lock-1",
          },
          token: "tok-1",
          until: new Date(Date.now() + 60_000).toISOString(),
        }),
        held: () => ({
          release: async () => ({}),
        }),
      },
      fetch: async (request: Request) => {
        state.webhooks.push(new URL(request.url).pathname);
        return Response.json({ accepted: true });
      },
      deliverSync: async (match: MatchView) => {
        if (state.failNextDelivery) {
          state.failNextDelivery = false;
          throw new Error("platform 503");
        }
        state.delivered.push(match);
      },
      pullSyncInbox: async () => {
        state.pullInboxCalls += 1;
        return 1;
      },
    } as never as Board & {
      deliverSync(match: MatchView): Promise<void>;
      pullSyncInbox(): Promise<number>;
    };
    return handle;
  };

  const previousBoardUrl = process.env.BOARD_URL;
  delete process.env.BOARD_URL;
  setVercelBoardInterceptor({
    board(boardOptions) {
      state.seenOptions.push(boardOptions ?? {});
      return makeClient();
    },
    listBoards: async () => ({ boards: [], defaultBoardId: null }),
  });
  return {
    restore: () => {
      setVercelBoardInterceptor(null);
      if (previousBoardUrl === undefined) delete process.env.BOARD_URL;
      else process.env.BOARD_URL = previousBoardUrl;
    },
    state,
  };
}

function compiledRoutes(settings: BoardSettings) {
  const channel = createBoardChannel(() => settings);
  return (
    channel as never as {
      readonly routes: readonly {
        readonly method: string;
        readonly path: string;
        readonly handler: (
          request: Request,
          ctx: {
            readonly from: unknown;
            readonly params?: Record<string, string>;
            readonly waitUntil: (promise: Promise<unknown>) => void;
          },
        ) => Promise<Response>;
      }[];
    }
  ).routes;
}

test("sync config validation accepts valid providers and rejects conflicting or wildcard placements", () => {
  const github = fakeSyncProvider("github");
  assert.doesNotThrow(() => extension({ id: "brd_1", sync: { github } }));
  assert.doesNotThrow(() =>
    extension({
      boards: {
        "*": false,
        main: { id: "brd_1", sync: { github } },
      },
    }),
  );
  assert.throws(() =>
    extension({
      boards: { "*": false, main: { id: "brd_1" } },
      sync: { github },
    }),
  );
  assert.throws(() =>
    extension({
      boards: { "*": { sync: { github } } },
    }),
  );
  assert.throws(() =>
    extension({
      id: "brd_1",
      sync: { github: { platform: "github" } as never },
    }),
  );
  extension({});
});

test("sync coexists with dynamic watches across webhooks, /watchers, /wake, and watch mutations", async () => {
  const { restore, state } = installFakeSyncBoard();
  const previousEnv = process.env.VERCEL_ENV;
  process.env.VERCEL_ENV = "production";
  try {
    const github = fakeSyncProvider("github");
    const settings: BoardSettings = {
      id: "brd_sync",
      sync: { github },
    };
    const board = resolveBoards(settings).byKey.get("default")!;
    const { deployment } = boardClients(board);

    assert.equal(state.seenOptions.length, 1);
    assert.equal(state.seenOptions[0]?.registration, "manual");
    assert.equal(state.seenOptions[0]?.basePath, "/eve/v1/board");
    assert.deepEqual(Object.keys(state.seenOptions[0]?.sync ?? {}), ["github"]);

    await createWatch({
      action: { type: "converse" },
      boardKey: board.key,
      client: deployment,
      id: "w-triage",
      instructions: "Triage incoming issues.",
      routeBase: board.registrationRouteBase,
      sync: [{ key: "github", platform: "github" }],
      tail: "eve/triage",
      watchChannel: board.watchChannel,
    });
    assert.deepEqual(state.registrations.at(-1), {
      branch: null,
      path: "/eve/v1/board",
      sync: [{ key: "github", platform: "github" }],
      watch: { "w-triage": { tail: "eve/triage" } },
    });

    const routes = compiledRoutes(settings);
    const webhookRoute = routes.find((r) => r.path === "/eve/v1/board/webhooks/:key")!;
    const watchersRoute = routes.find((r) => r.path === "/eve/v1/board/watchers")!;

    for (const badKey of ["unknown", "constructor", "__proto__"]) {
      const rejected = await webhookRoute.handler(
        new Request(`https://agent.test/eve/v1/board/webhooks/${badKey}`, { method: "POST" }),
        { from: () => ({}), params: { key: badKey }, waitUntil: () => {} },
      );
      assert.equal(rejected.status, 404, `rejects ${badKey}`);
    }

    const okWebhook = await webhookRoute.handler(
      new Request("https://agent.test/eve/v1/board/webhooks/github", { method: "POST" }),
      { from: () => ({}), params: { key: "github" }, waitUntil: () => {} },
    );
    assert.equal(okWebhook.status, 200);
    assert.deepEqual(state.webhooks, ["/eve/v1/board/webhooks/github"]);

    const watchersRes = await watchersRoute.handler(
      new Request("https://agent.test/eve/v1/board/watchers", { method: "POST" }),
      { from: () => ({}), waitUntil: () => {} },
    );
    assert.equal(watchersRes.status, 200);
    assert.deepEqual(state.registrations.at(-1)?.watch, { "w-triage": { tail: "eve/triage" } });
    assert.deepEqual(state.registrations.at(-1)?.sync, [{ key: "github", platform: "github" }]);

    const syncMatch = {
      attempt: 0,
      event: {
        before: { id: "m1", labels: {} },
        createdAt: new Date().toISOString(),
        cursor: "c_1",
        message: {
          attachments: [],
          author: { handle: "ada", kind: "person", name: "Ada" },
          by: { actor: "vercel:user:u1", principal: "vercel:user:u1", profile: null },
          channel: "eve/triage",
          createdAt: new Date().toISOString(),
          deleted: false,
          id: "m1",
          labels: { status: "triaged" },
          noSync: false,
          re: null,
          text: "Issue #1",
          thread: "m1",
        },
        type: "labels.changed",
      },
      id: "match-sync-1",
      lease: "lease-1",
      watcher: "@sync",
    } as never as MatchView;
    const failedSyncMatch = { ...syncMatch, id: "match-sync-2", lease: "lease-2" } as MatchView;

    state.failNextDelivery = true;
    state.pendingMatches = [failedSyncMatch, syncMatch];
    const ran = await drainMatches({
      board,
      from: (() => {
        throw new Error("should not dispatch @sync to an agent session");
      }) as never,
    });
    assert.equal(ran, 2);
    assert.equal(state.delivered.length, 1);
    assert.equal(state.delivered[0], syncMatch);
    assert.equal(state.acks.length, 2);
    assert.equal(state.acks[0]?.id, "match-sync-2");
    assert.equal(typeof state.acks[0]?.error, "string");
    assert.deepEqual(state.acks[1], { id: "match-sync-1" });
    assert.equal(state.pullInboxCalls, 1);

    await removeWatch({
      boardKey: board.key,
      client: deployment,
      id: "w-triage",
      routeBase: board.registrationRouteBase,
      sync: [{ key: "github", platform: "github" }],
      watchChannel: board.watchChannel,
    });
    assert.deepEqual(state.registrations.at(-1)?.watch, {});
    assert.deepEqual(state.registrations.at(-1)?.sync, [{ key: "github", platform: "github" }]);
  } finally {
    if (previousEnv === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = previousEnv;
    restore();
  }
});
