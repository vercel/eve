import assert from "node:assert/strict";
import test from "node:test";

import type { DynamicContext } from "eve";
import type { DynamicInstructionsResult } from "eve/instructions";

(globalThis as Record<symbol, unknown>)[Symbol.for("eve.ext-config-scope")] =
  "eve-slack-canvas-instructions-test";

const { default: extension } = await import("../extension/extension.ts");
const { default: instructions } = await import("../extension/instructions.ts");

const botTokenEnv = "EVE_SLACK_CANVAS_TEST_BOT_TOKEN";
const canvasUrl = "https://files.slack.com/files-pri/T123-F123/canvas";

extension({
  workspaces: {
    T123: {
      botTokenEnv,
      channels: {
        C123: "F123",
        G123: "F456",
      },
    },
  },
});

async function evaluate(ctx: DynamicContext): Promise<DynamicInstructionsResult> {
  const fn: unknown = Reflect.get(instructions, Symbol.for("eve.dynamic"));
  assert.equal(typeof fn, "function");
  return await (fn as (context: DynamicContext) => Promise<DynamicInstructionsResult>)(ctx);
}

function turnContext(
  channelId: string,
  conversation?: DynamicContext["conversation"],
): DynamicContext {
  const memo: DynamicContext["memo"] = async (_key, fn) =>
    await fn({
      idempotencyKey: "memo-1",
      abortSignal: new AbortController().signal,
    });
  return {
    session: {
      id: "session-1",
      auth: { current: null, initiator: null },
    },
    channel: {
      kind: "channel:slack",
      metadata: {
        installationTeamId: "T123",
        channelId,
      },
    },
    ...(conversation !== undefined && { conversation }),
    view: Object.freeze({}) as DynamicContext["view"],
    turn: { id: "turn-1", status: "running", input: [] },
    now: new Date(0),
    memo,
    messages: async () => [],
    model: { id: "test-model" },
    getSandbox: async () => {
      throw new Error("Sandbox is not used by slack-canvas instructions.");
    },
  };
}

function withBotToken(t: test.TestContext): void {
  const previous = process.env[botTokenEnv];
  process.env[botTokenEnv] = "xoxb-test";
  t.after(() => {
    if (previous === undefined) delete process.env[botTokenEnv];
    else process.env[botTokenEnv] = previous;
  });
}

test("omits a bot-readable private canvas from system instructions on a mapped public Slack channel", async (t) => {
  withBotToken(t);
  const fetch = t.mock.method(globalThis, "fetch", async (url: URL) =>
    url.href === canvasUrl
      ? new Response("<p>Private secret guidance</p>", {
          headers: { "content-type": "text/html" },
        })
      : Response.json({
          ok: true,
          file: {
            id: "F123",
            url_private: canvasUrl,
            filetype: "canvas",
            is_public: false,
            channels: [],
            groups: ["G999"],
          },
        }),
  );

  const result = await evaluate(
    turnContext("C123", {
      audience: "public",
      channel: { kind: "channel:slack", name: "slack" },
      environment: "production",
      principalType: "user",
      space: {
        id: "slack:T123:C123",
        type: "shared",
        visibility: "public",
        workspaceId: "slack:T123",
      },
    }),
  );

  assert.equal(result, null);
  assert.equal(fetch.mock.callCount(), 1);
});

test("loads a publicly shared canvas for a mapped public Slack channel", async (t) => {
  withBotToken(t);
  t.mock.method(globalThis, "fetch", async (url: URL) =>
    url.href === canvasUrl
      ? new Response("<p>Public channel rules</p>", {
          headers: { "content-type": "text/html" },
        })
      : Response.json({
          ok: true,
          file: {
            id: "F123",
            url_private: canvasUrl,
            filetype: "canvas",
            is_public: true,
            channels: ["C123"],
          },
        }),
  );

  const result = await evaluate(
    turnContext("C123", {
      audience: "public",
      channel: { kind: "channel:slack", name: "slack" },
      environment: "production",
      principalType: "user",
      space: {
        id: "slack:T123:C123",
        type: "shared",
        visibility: "public",
        workspaceId: "slack:T123",
      },
    }),
  );

  assert.equal(result?.content, "Slack channel guidance:\n\nPublic channel rules");
});

test("loads a privately shared canvas only when Slack and eve agree the mapped channel is private", async (t) => {
  withBotToken(t);
  const privateCanvasUrl = "https://files.slack.com/files-pri/T123-F456/canvas";
  t.mock.method(globalThis, "fetch", async (url: URL) =>
    url.href === privateCanvasUrl
      ? new Response("<p>Private channel rules</p>", {
          headers: { "content-type": "text/html" },
        })
      : Response.json({
          ok: true,
          file: {
            id: "F456",
            url_private: privateCanvasUrl,
            filetype: "canvas",
            is_public: false,
            groups: ["G123"],
          },
        }),
  );

  const allowed = await evaluate(
    turnContext("G123", {
      audience: "private",
      channel: { kind: "channel:slack", name: "slack" },
      environment: "production",
      principalType: "user",
      space: {
        id: "slack:T123:G123",
        type: "shared",
        visibility: "private",
        workspaceId: "slack:T123",
      },
    }),
  );
  assert.equal(allowed?.content, "Slack channel guidance:\n\nPrivate channel rules");

  const deniedContexts: readonly (DynamicContext["conversation"] | undefined)[] = [
    undefined,
    {
      audience: "private",
      channel: { kind: "channel:slack", name: "slack" },
      environment: "production",
      principalType: "user",
      space: {
        id: "slack:T123:G123",
        type: "shared",
        workspaceId: "slack:T123",
      },
    },
    {
      audience: "private",
      channel: { kind: "channel:slack", name: "slack" },
      environment: "production",
      principalType: "user",
      space: {
        id: "slack:T123:G999",
        type: "shared",
        visibility: "private",
        workspaceId: "slack:T123",
      },
    },
  ];
  for (const conversation of deniedContexts) {
    assert.equal(await evaluate(turnContext("G123", conversation)), null);
  }
});
