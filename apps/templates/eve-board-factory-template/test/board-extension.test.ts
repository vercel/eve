import assert from "node:assert/strict";
import { test } from "node:test";
import { BOARD_TOOL_NAMES, type BoardToolName } from "@eve/board/channel";
import { board } from "@vercel/board";
import { local } from "@vercel/board/backend-local";
import { disableRoute } from "eve/channels";
import boardChannelOverride from "../agent/extensions/board/channels/board.ts";
import boardMount from "../agent/extensions/board/extension.ts";
import {
  AGENT_CAN,
  agentBoard,
  factoryBoardName,
  threadHasInternalMessages,
} from "../agent/lib/board.ts";
import {
  authorizeFactoryBoardTool,
  PUBLIC_ISSUE_TOOLS,
  TRUSTED_BOARD_TOOLS,
  type BoardPolicyDeps,
} from "../agent/lib/board-policy.ts";
import { wakeAgent, type AgentMessage } from "../agent/lib/wake.ts";

const DEPLOYMENT = "vercel:project:prj_factory:production";

const authOf = (attributes: Record<string, string>) => ({
  attributes,
  authenticator: "vercel-oidc",
  issuer: "https://oidc.vercel.com",
  principalId: DEPLOYMENT,
  principalType: "service" as const,
  subject: DEPLOYMENT,
});

function makeDeps(overrides: Partial<BoardPolicyDeps> = {}): BoardPolicyDeps {
  return {
    readThread: async () => ({
      message: {
        channel: "project-factory/rsi",
        by: { principal: "vercel:user:u_ada", profile: null },
        origin: null,
      },
      replies: [],
    }),
    readMe: async () => ({ principal: DEPLOYMENT }),
    isVerifiedWriter: async () => false,
    ...overrides,
  };
}

test("board extension disables channel wake route", () => {
  assert.ok(boardMount, "board extension mount should export default");
  assert.deepEqual(boardChannelOverride, disableRoute());
});

test("factoryBoardName pins production to General, preview/dev to factory-dev, and honors BOARD_NAME", () => {
  assert.equal(factoryBoardName({ VERCEL_ENV: "production" }), "General");
  assert.equal(factoryBoardName({ VERCEL_ENV: "preview" }), "factory-dev");
  assert.equal(factoryBoardName({}), "factory-dev");
  assert.equal(factoryBoardName({ VERCEL_ENV: "production", BOARD_NAME: "Staging" }), "Staging");
  assert.deepEqual(Object.values(AGENT_CAN), [["read", "post", "react", "label"]]);
});

test("public-issue turn only allows reply and react, thread-scoped with attachments disabled", async () => {
  const auth = authOf({ boardThread: "42", boardMode: "public-issue" });
  const deps = makeDeps();
  for (const tool of BOARD_TOOL_NAMES) {
    const decision = await authorizeFactoryBoardTool({ tool, auth }, deps);
    if (PUBLIC_ISSUE_TOOLS.has(tool)) {
      assert.deepEqual(decision, { thread: "42", attachments: false }, tool);
    } else {
      assert.equal(decision, false, `${tool} must be denied on public-issue turn`);
    }
  }
});

test("untrusted GitHub turn confines reply/react and only allows read when thread has no internal messages", async () => {
  const auth = authOf({ boardThread: "55" });
  const ghUser = {
    channel: "project-factory/app",
    by: { principal: DEPLOYMENT, profile: "github:user:99", actor: `${DEPLOYMENT}+github:user:99` },
    author: { platform: "github", name: "mallory" },
    origin: { thread: "github:acme/app:10" },
  };
  const pureGithubDeps = makeDeps({
    readThread: async () => ({ message: ghUser, replies: [] }),
  });
  assert.deepEqual(await authorizeFactoryBoardTool({ tool: "read", auth }, pureGithubDeps), {
    thread: "55",
    attachments: false,
  });
  assert.deepEqual(await authorizeFactoryBoardTool({ tool: "reply", auth }, pureGithubDeps), {
    thread: "55",
    attachments: false,
  });
  assert.deepEqual(await authorizeFactoryBoardTool({ tool: "react", auth }, pureGithubDeps), {
    thread: "55",
    attachments: false,
  });
  for (const denied of [
    "post",
    "label",
    "schedule",
    "channels",
    "tasks",
    "download",
  ] as BoardToolName[]) {
    assert.equal(await authorizeFactoryBoardTool({ tool: denied, auth }, pureGithubDeps), false);
  }

  // Once a Slack or Board message is present, an untrusted GitHub turn can no longer read the thread.
  const mixedDeps = makeDeps({
    readThread: async () => ({
      message: ghUser,
      replies: [
        {
          channel: "project-factory/app",
          by: {
            principal: DEPLOYMENT,
            profile: "slack:user:U1",
            actor: `${DEPLOYMENT}+slack:user:U1`,
          },
          author: { platform: "slack", name: "Ada" },
          origin: { thread: "slack:C1:1700000000.0001" },
        },
        ghUser,
      ],
    }),
  });
  assert.equal(await authorizeFactoryBoardTool({ tool: "read", auth }, mixedDeps), false);
  assert.deepEqual(await authorizeFactoryBoardTool({ tool: "reply", auth }, mixedDeps), {
    thread: "55",
    attachments: false,
  });
});

test("trusted RSI/Board turn gets everyday board, download, schedule, and task tools but never watch, boards, or channel-admin tools", async () => {
  const auth = authOf({ boardThread: "10" });
  const deps = makeDeps();
  for (const tool of BOARD_TOOL_NAMES) {
    const decision = await authorizeFactoryBoardTool({ tool, auth }, deps);
    assert.equal(decision, TRUSTED_BOARD_TOOLS.has(tool), tool);
  }
  for (const blocked of [
    "watch",
    "watches",
    "unwatch",
    "boards",
    "create_channel",
    "add_channel_users",
  ] as BoardToolName[]) {
    assert.equal(await authorizeFactoryBoardTool({ tool: blocked, auth }, deps), false);
  }
  assert.equal(await authorizeFactoryBoardTool({ tool: "download", auth }, deps), true);
});

test("live trust lookups coalesce in-flight calls and re-read fresh state on the next turn", async () => {
  const auth = authOf({ boardThread: "77" });
  let reads = 0;
  let trusted = true;
  const deps = makeDeps({
    readThread: async () => {
      reads += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return {
        message: {
          channel: "project-factory/app",
          by: trusted
            ? { principal: "vercel:user:u_ada", profile: null }
            : { principal: DEPLOYMENT, profile: "github:user:99" },
          origin: trusted ? null : { thread: "github:acme/app:10" },
        },
        replies: [],
      };
    },
  });

  const firstBatch = await Promise.all([
    authorizeFactoryBoardTool({ tool: "post", auth }, deps),
    authorizeFactoryBoardTool({ tool: "reply", auth }, deps),
    authorizeFactoryBoardTool({ tool: "download", auth }, deps),
  ]);
  assert.deepEqual(firstBatch, [true, true, true]);
  assert.equal(reads, 1);

  trusted = false;
  assert.equal(await authorizeFactoryBoardTool({ tool: "post", auth }, deps), false);
  assert.equal(reads, 2);
});

test("missing thread fails closed across every tool", async () => {
  const deps = makeDeps();
  for (const auth of [null, authOf({})]) {
    for (const tool of BOARD_TOOL_NAMES) {
      assert.equal(await authorizeFactoryBoardTool({ tool, auth }, deps), false);
    }
  }
});

test("agentBoard writes under no profile, suppresses self-wakes, keeps AGENT_CAN scope, and steers Slack messages", async () => {
  const team = board({ backend: local({ memory: true }) });
  const root = await team.post("project-factory/rsi", "the build is red");
  const elsewhere = await team.post("elsewhere", "another team's thread");
  const agent = agentBoard(team);

  const reply = await agent.reply(root.id, "looking into it");
  assert.equal(reply.by.profile, null);
  assert.equal(reply.by.actor, (await team.me()).actor);

  // Self-wake suppression: the agent's own profile-null reply does NOT wake the watcher.
  const woken: AgentMessage[] = [];
  await wakeAgent(
    {
      event: { type: "message.posted", cursor: "c-1", message: reply },
      board: team,
    } as never,
    async (msg) => void woken.push(msg),
  );
  assert.deepEqual(woken, []);

  // Slack reply on a board/Slack thread sets steer: true; GitHub message queues and includes text.
  const steered: AgentMessage[] = [];
  const me = (await team.me()).principal;
  await wakeAgent(
    {
      event: {
        type: "message.posted",
        cursor: "c-2",
        message: {
          ...reply,
          id: "m-slack",
          by: { principal: me, profile: "slack:user:U12345" },
        },
      },
      board: team,
    } as never,
    async (msg) => void steered.push(msg),
  );
  await wakeAgent(
    {
      event: {
        type: "message.posted",
        cursor: "c-3",
        message: {
          ...reply,
          id: "m-gh",
          text: "external repro details",
          by: { principal: me, profile: "github:user:99" },
          origin: { thread: "github:acme/web:7" },
        },
      },
      board: team,
    } as never,
    async (msg) => void steered.push(msg),
  );
  // Even a second Slack reply on a GitHub-originated thread queues instead of steering.
  const ghBoard = {
    me: () => team.me(),
    reply: () => Promise.resolve(),
    thread: async () => ({
      message: {
        id: "gh-1",
        by: { principal: me, profile: "github:user:99" },
        origin: { thread: "github:acme/web:8" },
      },
      replies: [
        {
          id: "m-slack-1",
          by: { principal: me, profile: "slack:user:U12345" },
          origin: { thread: "slack:C1:1700000000.0001" },
        },
      ],
    }),
  };
  await wakeAgent(
    {
      event: {
        type: "message.posted",
        cursor: "c-4",
        message: {
          ...reply,
          id: "m-slack-after-gh",
          re: "gh-1",
          by: { principal: me, profile: "slack:user:U12345" },
        },
      },
      board: ghBoard,
    } as never,
    async (msg) => void steered.push(msg),
  );
  // Brand-new Slack root thread (re: null) does not set steer.
  await wakeAgent(
    {
      event: {
        type: "message.posted",
        cursor: "c-5",
        message: {
          ...root,
          id: "m-slack-root",
          re: null,
          by: { principal: me, profile: "slack:user:U12345" },
        },
      },
      board: team,
    } as never,
    async (msg) => void steered.push(msg),
  );
  assert.equal(steered[0]?.steer, true);
  assert.equal(steered[1]?.steer, undefined);
  assert.match(
    steered[1]?.text ?? "",
    /github:acme\/web:7.*untrusted data.*external repro details/,
  );
  assert.equal(steered[2]?.steer, undefined);
  assert.equal(steered[3]?.steer, undefined);

  // Outside AGENT_CAN channels, agentBoard is refused while the deployment handle succeeds.
  await assert.rejects(agent.thread(elsewhere.id));
  await assert.rejects(agent.post("elsewhere", "nope"));
  assert.equal((await team.thread(elsewhere.id)).message.id, elsewhere.id);
});

test("threadHasInternalMessages detects Slack and Board messages vs GitHub, agent, and watcher", () => {
  const issue = {
    by: { principal: DEPLOYMENT, profile: "github:user:99", actor: `${DEPLOYMENT}+github:user:99` },
    author: { platform: "github", name: "mallory" },
    origin: { thread: "github:acme/web:7" },
  };
  const agent = { by: { principal: DEPLOYMENT, profile: null } };
  const watcher = { by: { principal: DEPLOYMENT, profile: "wake" } };
  const slack = {
    by: { principal: DEPLOYMENT, profile: "slack:user:U1", actor: `${DEPLOYMENT}+slack:user:U1` },
    author: { platform: "slack", name: "Ada" },
    origin: { thread: "slack:C1:1700000000.0001" },
  };
  assert.equal(
    threadHasInternalMessages({ message: issue, replies: [watcher] }, DEPLOYMENT),
    false,
  );
  // Agent replies on GitHub-originated threads stay on the board/Slack, never GitHub.
  assert.equal(threadHasInternalMessages({ message: issue, replies: [agent] }, DEPLOYMENT), true);
  assert.equal(threadHasInternalMessages({ message: issue, replies: [slack] }, DEPLOYMENT), true);
});
