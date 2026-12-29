import { createHmac } from "node:crypto";

import { InMemoryFs } from "just-bash";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { createChannelOperations } from "#channel/channel-operations.js";
import { isCompiledChannel } from "#channel/compiled-channel.js";
import { isHttpRouteDefinition } from "#channel/routes.js";
import { attachSlackFiles, slackAttachFilesTool } from "#channels/slack/attach-files.js";
import { slackChannel } from "#channels/slack/slackChannel.js";
import { defineHook } from "#definitions/authoring/hook.js";
import { defineDynamic } from "#dynamic/definition.js";
import { createAgent } from "#embed/create-agent.js";
import { createLocalRuntime } from "#hosts/local/runtime.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { decodeSlackApiBody } from "#testing/channel-fixtures/slack-api-body.js";
import { mockAgentRouteArgs } from "#testing/mocks/mock-route-args.js";
import { createScriptedModel, type ScriptedModelStep } from "#testing/scripted-model.js";
import { useTemporaryDirectories } from "#testing/use-temporary-app-roots.js";
import { defineTool } from "#tools/definition.js";

const SECRET = "slack-attach-integration-secret";
const TEAM_ID = "T_ATTACH";
const BOT_ID = "U_BOT";
const createAppRoot = useTemporaryDirectories();

function signedEventRequest(event: Record<string, unknown>, eventId: string): Request {
  const body = JSON.stringify({
    api_app_id: "A_ATTACH",
    authorizations: [{ is_bot: true, team_id: TEAM_ID, user_id: BOT_ID }],
    event,
    event_id: eventId,
    event_time: 1_783_536_983,
    team_id: TEAM_ID,
    type: "event_callback",
  });
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = `v0=${createHmac("sha256", SECRET).update(`v0:${ts}:${body}`).digest("hex")}`;
  return new Request("https://agent.example.com/eve/v1/slack", {
    body,
    headers: {
      "content-type": "application/json",
      "x-slack-request-timestamp": ts,
      "x-slack-signature": sig,
    },
    method: "POST",
  });
}

async function runAttachHarness(
  input: {
    readonly codeChannels?: boolean;
    readonly files?: Record<string, string>;
    readonly name: string;
    readonly onComplete?: () => void;
    readonly onUploadBytes?: () => void;
    readonly rootDeleted?: () => boolean;
    readonly steps: readonly ScriptedModelStep[];
    readonly symlinks?: Record<string, string>;
    readonly useCustomTool?: boolean;
  },
  body: (harness: {
    readonly calls: readonly { readonly body: Record<string, unknown>; readonly method: string }[];
    readonly methods: (name: string) => readonly Record<string, unknown>[];
    readonly postEvent: (event: Record<string, unknown>, eventId: string) => Promise<void>;
    readonly toolOutputs: readonly unknown[];
    readonly waitForTurns: (count: number) => Promise<void>;
  }) => Promise<void>,
): Promise<void> {
  const calls: Array<{ readonly body: Record<string, unknown>; readonly method: string }> = [];
  const toolOutputs: unknown[] = [];
  const uploadedIdsByTarget = new Map<string, string[]>();
  let grantSeq = 0;
  let settledTurns = 0;
  const turnWaiters: Array<{ readonly count: number; readonly resolve: () => void }> = [];

  const slackFetch: typeof fetch = async (request, init) => {
    const url =
      typeof request === "string" ? request : request instanceof URL ? request.href : request.url;
    if (url.includes("/upload/")) {
      calls.push({ body: {}, method: "upload" });
      input.onUploadBytes?.();
      return new Response("OK", { status: 200 });
    }
    const req = request instanceof Request ? request : new Request(request, init);
    const method = new URL(req.url).pathname.split("/").at(-1)!;
    const rawBody = await req.text();
    const contentType = req.headers.get("content-type");
    const parsed = decodeSlackApiBody(rawBody, contentType) as Record<string, unknown>;
    calls.push({ body: parsed, method });

    if (method === "conversations.info") {
      return Response.json({
        channel:
          input.codeChannels === true
            ? {
                is_private: false,
                properties: { record_channel: { record_type: "agent_channel" } },
              }
            : { is_private: false },
        ok: true,
      });
    }
    if (method === "chat.getPermalink") {
      return input.rootDeleted?.() === true
        ? Response.json({ error: "message_not_found", ok: false })
        : Response.json({ ok: true });
    }
    if (method === "files.getUploadURLExternal") {
      grantSeq += 1;
      return Response.json({
        file_id: `F_${grantSeq}`,
        ok: true,
        upload_url: `https://files.slack.com/upload/v1/F_${grantSeq}`,
      });
    }
    if (method === "files.completeUploadExternal") {
      const files = Array.isArray(parsed.files)
        ? (parsed.files as readonly { readonly id?: string }[])
        : [];
      const key = `${String(parsed.channel_id ?? "")}:${String(parsed.thread_ts ?? "")}`;
      const existing = uploadedIdsByTarget.get(key) ?? [];
      for (const file of files) {
        if (typeof file.id === "string") existing.push(file.id);
      }
      uploadedIdsByTarget.set(key, existing);
      input.onComplete?.();
      return Response.json({ files, ok: true });
    }
    if (method === "conversations.replies" || method === "conversations.history") {
      const key = `${String(parsed.channel ?? "")}:${String(parsed.ts ?? "")}`;
      const ids = uploadedIdsByTarget.get(key) ?? [];
      return Response.json({
        messages: ids.length > 0 ? [{ files: ids.map((id) => ({ id })) }] : [],
        ok: true,
      });
    }
    return Response.json({
      message: parsed.thread_ts ? { thread_ts: parsed.thread_ts } : undefined,
      ok: true,
      ts: `1700000001.${String(calls.length).padStart(6, "0")}`,
    });
  };

  const channel = slackChannel({
    api: { fetch: slackFetch },
    codeChannels: input.codeChannels === true,
    credentials: { botToken: "xoxb-attach-int", signingSecret: SECRET },
  });

  const sandboxEnv = JustBashSandbox.environment({
    experimental: {
      async filesystem() {
        const fs = new InMemoryFs();
        await fs.mkdir("/workspace", { recursive: true });
        for (const [path, content] of Object.entries(input.files ?? {})) {
          const full = path.startsWith("/") ? path : `/workspace/${path}`;
          const dir = full.slice(0, full.lastIndexOf("/")) || "/";
          await fs.mkdir(dir, { recursive: true });
          await fs.writeFile(full, content);
        }
        for (const [link, target] of Object.entries(input.symlinks ?? {})) {
          const full = link.startsWith("/") ? link : `/workspace/${link}`;
          const dir = full.slice(0, full.lastIndexOf("/")) || "/";
          await fs.mkdir(dir, { recursive: true });
          await fs.symlink(target, full);
        }
        return fs;
      },
    },
  });

  const model = markMockModel(createScriptedModel(input.steps, { modelId: input.name }).model);
  const tools =
    input.useCustomTool === true
      ? {
          custom_attach: defineTool({
            description: "Attach files via attachSlackFiles directly.",
            execute: async ({ path }, ctx) => await attachSlackFiles(ctx, channel, [{ path }]),
            inputSchema: z.object({ path: z.string() }),
          }),
        }
      : {
          attach_files: slackAttachFilesTool(channel),
        };

  const appRoot = await createAppRoot(`eve-slack-attach-${input.name}-`);
  const agent = await createAgent({
    appRoot,
    channels: { slack: channel },
    hooks: {
      observe: defineHook({
        events: {
          "call.settled": ({ data }) => {
            toolOutputs.push(data.outcome === "completed" ? data.output : data);
          },
          "turn.settled": () => {
            settledTurns += 1;
            for (let i = turnWaiters.length - 1; i >= 0; i -= 1) {
              if (settledTurns >= turnWaiters[i]!.count) {
                turnWaiters[i]!.resolve();
                turnWaiters.splice(i, 1);
              }
            }
          },
        },
      }),
    },
    limits: { sessionTimeoutMs: false },
    model: defineDynamic(() => ({ model, modelContextWindowTokens: 200_000 })),
    name: input.name,
    sandbox: sandboxEnv,
    tools,
  });

  const runtime = createLocalRuntime({ agent });
  try {
    const adapter =
      agent.adapters.adaptersByKind.get("channel:slack") ??
      agent.adapters.adaptersByKind.get("slack");
    if (adapter === undefined || !isCompiledChannel(channel)) {
      throw new Error("Expected compiled Slack channel");
    }
    const route = channel.routes.find((candidate) => candidate.method === "POST");
    if (!route || !isHttpRouteDefinition(route)) throw new Error("Expected POST route");
    const operations = createChannelOperations({ adapter, channelName: "slack", runtime });
    const postEvent = async (event: Record<string, unknown>, eventId: string) => {
      const pending: Promise<unknown>[] = [];
      const response = await route.handler(signedEventRequest(event, eventId), {
        ...mockAgentRouteArgs(),
        ...operations,
        attachSession: vi.fn() as never,
        params: {},
        requestIp: null,
        to: vi.fn() as never,
        waitUntil: (task) => void pending.push(task),
      });
      expect(response.status).toBe(200);
      await Promise.all(pending);
    };
    const waitForTurns = async (count: number) => {
      if (settledTurns < count) {
        await new Promise<void>((resolve) => {
          turnWaiters.push({ count, resolve });
        });
      }
      await runtime.idle();
    };

    await body({
      calls,
      methods: (name) => calls.filter((call) => call.method === name).map((call) => call.body),
      postEvent,
      toolOutputs,
      waitForTurns,
    });
  } finally {
    await runtime.dispose();
  }
}

describe("slackAttachFilesTool and attachSlackFiles turn lifecycle", () => {
  it("persists postedInThread across root deletion and follow-up turns, restores typing status, and enforces real sandbox confinement", async () => {
    let rootDeleted = false;
    const threadTs = "1700000000.000100";

    await runAttachHarness(
      {
        files: {
          "/outside.txt": "secret",
          "outputs/report.csv": "a,b\n1,2\n",
        },
        name: "slack-attach-posted-state",
        onComplete: () => {
          rootDeleted = true;
        },
        rootDeleted: () => rootDeleted,
        steps: [
          {
            toolCall: {
              input: { files: [{ path: "escape.txt" }] },
              name: "attach_files",
            },
          },
          {
            toolCall: {
              input: { files: [{ path: "outputs/report.csv" }] },
              name: "attach_files",
            },
          },
          "Attached the report.",
          "Follow-up after root deletion.",
        ],
        symlinks: {
          "escape.txt": "/outside.txt",
        },
      },
      async ({ calls, methods, postEvent, toolOutputs, waitForTurns }) => {
        await postEvent(
          {
            channel: "C_ATTACH_1",
            channel_type: "channel",
            event_ts: threadTs,
            text: `<@${BOT_ID}> send the report`,
            ts: threadTs,
            type: "app_mention",
            user: "U_ALICE",
          },
          "EvAttach1",
        );
        await waitForTurns(1);

        expect(toolOutputs).toEqual([
          expect.objectContaining({
            error: expect.stringContaining("outside the sandbox"),
            success: false,
          }),
          { attached: ["report.csv"], success: true },
        ]);
        const completeIndex = calls.findIndex(
          (call) => call.method === "files.completeUploadExternal",
        );
        const replyIndex = calls.findIndex((call) => call.method === "chat.postMessage");
        expect(completeIndex).toBeGreaterThan(-1);
        expect(replyIndex).toBeGreaterThan(completeIndex);
        expect(
          calls
            .slice(completeIndex + 1, replyIndex)
            .some(
              (call) =>
                call.method === "assistant.threads.setStatus" &&
                typeof call.body.status === "string" &&
                call.body.status.length > 0,
            ),
        ).toBe(true);
        expect(methods("chat.postMessage")).toEqual([
          expect.objectContaining({
            channel: "C_ATTACH_1",
            markdown_text: "Attached the report.",
            thread_ts: threadTs,
          }),
        ]);
        const permalinksAfterTurn1 = methods("chat.getPermalink").length;

        await postEvent(
          {
            channel: "C_ATTACH_1",
            channel_type: "channel",
            event_ts: "1700000000.000200",
            text: `<@${BOT_ID}> thanks`,
            thread_ts: threadTs,
            ts: "1700000000.000200",
            type: "app_mention",
            user: "U_ALICE",
          },
          "EvAttach2",
        );
        await waitForTurns(2);

        expect(methods("chat.postMessage")).toEqual([
          expect.objectContaining({
            markdown_text: "Attached the report.",
            thread_ts: threadTs,
          }),
          expect.objectContaining({
            markdown_text: "Follow-up after root deletion.",
            thread_ts: threadTs,
          }),
        ]);
        expect(methods("chat.getPermalink")).toHaveLength(permalinksAfterTurn1);
      },
    );
  });

  it("updates postedInThread when a custom tool calls attachSlackFiles directly", async () => {
    let rootDeleted = false;
    const threadTs = "1700000000.000300";

    await runAttachHarness(
      {
        files: { "notes.txt": "hello" },
        name: "slack-attach-custom-tool-posted-state",
        onComplete: () => {
          rootDeleted = true;
        },
        rootDeleted: () => rootDeleted,
        steps: [
          { toolCall: { input: { path: "notes.txt" }, name: "custom_attach" } },
          "Sent notes.",
        ],
        useCustomTool: true,
      },
      async ({ methods, postEvent, toolOutputs, waitForTurns }) => {
        await postEvent(
          {
            channel: "C_ATTACH_CUSTOM",
            channel_type: "channel",
            event_ts: threadTs,
            text: `<@${BOT_ID}> send notes`,
            ts: threadTs,
            type: "app_mention",
            user: "U_ALICE",
          },
          "EvCustomAttach1",
        );
        await waitForTurns(1);

        expect(toolOutputs).toEqual([{ attached: ["notes.txt"], success: true }]);
        expect(methods("chat.postMessage")).toEqual([
          expect.objectContaining({
            markdown_text: "Sent notes.",
            thread_ts: threadTs,
          }),
        ]);
      },
    );
  });

  it("rechecks the thread root before files.completeUploadExternal when deleted during byte upload", async () => {
    let rootDeleted = false;
    const threadTs = "1700000000.000400";

    await runAttachHarness(
      {
        files: { "report.csv": "a,b\n1,2\n" },
        name: "slack-attach-root-deleted-mid-upload",
        onUploadBytes: () => {
          rootDeleted = true;
        },
        rootDeleted: () => rootDeleted,
        steps: [
          {
            toolCall: {
              input: { files: [{ path: "report.csv" }] },
              name: "attach_files",
            },
          },
          "Could not attach.",
        ],
      },
      async ({ methods, postEvent, toolOutputs, waitForTurns }) => {
        await postEvent(
          {
            channel: "C_ATTACH_MID",
            channel_type: "channel",
            event_ts: threadTs,
            text: `<@${BOT_ID}> send report`,
            ts: threadTs,
            type: "app_mention",
            user: "U_ALICE",
          },
          "EvMidUpload1",
        );
        await waitForTurns(1);

        expect(toolOutputs).toEqual([
          expect.objectContaining({
            error: expect.stringContaining("message_not_found"),
            success: false,
          }),
        ]);
        expect(methods("files.completeUploadExternal")).toEqual([]);
        expect(methods("chat.postMessage")).toEqual([]);
        expect(methods("chat.getPermalink")).toHaveLength(2);
      },
    );
  });

  it("uses each turn's live replyThreadTs on the first model step of a code channel turn", async () => {
    await runAttachHarness(
      {
        codeChannels: true,
        files: { "report.csv": "x,y\n1,2\n" },
        name: "slack-attach-code-channel-turns",
        steps: [
          {
            toolCall: {
              input: { files: [{ path: "report.csv" }] },
              name: "attach_files",
            },
          },
          "Turn 1 done.",
          {
            toolCall: {
              input: { files: [{ path: "report.csv" }] },
              name: "attach_files",
            },
          },
          "Turn 2 done.",
          {
            toolCall: {
              input: { files: [{ path: "report.csv" }] },
              name: "attach_files",
            },
          },
          "Turn 3 done.",
        ],
      },
      async ({ methods, postEvent, waitForTurns }) => {
        await postEvent(
          {
            channel: "C_CODE_ATTACH",
            channel_type: "channel",
            event_ts: "1700000000.000501",
            text: "top level turn 1",
            ts: "1700000000.000501",
            type: "message",
            user: "U_ALICE",
          },
          "EvCodeTurn1",
        );
        await waitForTurns(1);

        await postEvent(
          {
            channel: "C_CODE_ATTACH",
            channel_type: "channel",
            event_ts: "1700000000.000503",
            text: "threaded turn 2",
            thread_ts: "1700000000.000502",
            ts: "1700000000.000503",
            type: "message",
            user: "U_ALICE",
          },
          "EvCodeTurn2",
        );
        await waitForTurns(2);

        await postEvent(
          {
            channel: "C_CODE_ATTACH",
            channel_type: "channel",
            event_ts: "1700000000.000504",
            text: "top level turn 3",
            ts: "1700000000.000504",
            type: "message",
            user: "U_ALICE",
          },
          "EvCodeTurn3",
        );
        await waitForTurns(3);

        expect(
          methods("files.completeUploadExternal").map((body) => body.thread_ts ?? null),
        ).toEqual([null, "1700000000.000502", null]);
        expect(methods("chat.postMessage").map((body) => body.thread_ts ?? null)).toEqual([
          null,
          "1700000000.000502",
          null,
        ]);
      },
    );
  });
});
