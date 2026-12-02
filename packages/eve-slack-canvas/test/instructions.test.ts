import assert from "node:assert/strict";
import test from "node:test";

import type { DynamicContext } from "eve";
import type { DynamicInstructionsResult } from "eve/instructions";

import extension from "../extension/extension.ts";
import instructions from "../extension/instructions.ts";

const botTokenEnv = "EVE_SLACK_CANVAS_TEST_BOT_TOKEN";
const publicCanvasUrl = "https://files.slack.com/files-pri/T123-F123/canvas";
const privateCanvasUrl = "https://files.slack.com/files-pri/T123-F456/canvas";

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

function createMemo(): DynamicContext["memo"] {
  const cache = new Map<string, unknown>();
  return async <T>(
    key: unknown,
    fn: (occurrence: {
      readonly idempotencyKey: string;
      readonly abortSignal: AbortSignal;
    }) => T | Promise<T>,
  ): Promise<T> => {
    const serialized = JSON.stringify(key);
    if (cache.has(serialized)) return cache.get(serialized) as T;
    const value = await fn({
      idempotencyKey: serialized,
      abortSignal: new AbortController().signal,
    });
    cache.set(serialized, value);
    return value;
  };
}

function turnContext(
  channelId: string,
  conversation?: DynamicContext["conversation"],
  options: { readonly memo?: DynamicContext["memo"]; readonly turnId?: string } = {},
): DynamicContext {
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
    turn: { id: options.turnId ?? "turn-1", status: "running", input: [] },
    now: new Date(0),
    memo: options.memo ?? createMemo(),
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

test("loads a publicly shared canvas once per turn and reloads edits on the next turn", async (t) => {
  withBotToken(t);
  let guidance = "Public channel rules v1";
  const fetch = t.mock.method(globalThis, "fetch", async (url: URL) =>
    url.href === publicCanvasUrl
      ? new Response(`<p>${guidance}</p>`, {
          headers: { "content-type": "text/html" },
        })
      : Response.json({
          ok: true,
          file: {
            id: "F123",
            url_private: publicCanvasUrl,
            filetype: "canvas",
            is_public: true,
            channels: ["C123"],
          },
        }),
  );

  const memo = createMemo();
  const conversation: NonNullable<DynamicContext["conversation"]> = {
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
  };

  assert.equal(
    (await evaluate(turnContext("C123", conversation, { memo, turnId: "turn-1" })))?.content,
    "Slack channel guidance:\n\nPublic channel rules v1",
  );
  guidance = "Public channel rules v2";
  assert.equal(
    (await evaluate(turnContext("C123", conversation, { memo, turnId: "turn-1" })))?.content,
    "Slack channel guidance:\n\nPublic channel rules v1",
  );
  assert.equal(fetch.mock.callCount(), 2);

  assert.equal(
    (await evaluate(turnContext("C123", conversation, { memo, turnId: "turn-2" })))?.content,
    "Slack channel guidance:\n\nPublic channel rules v2",
  );
  assert.equal(fetch.mock.callCount(), 4);
});

test("loads a privately shared canvas only when Slack and eve agree the mapped channel is private", async (t) => {
  withBotToken(t);
  const fetch = t.mock.method(globalThis, "fetch", async (url: URL) =>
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

  const deniedContexts: readonly (DynamicContext["conversation"] | undefined)[] = [
    undefined,
    {
      audience: "public",
      channel: { kind: "channel:slack", name: "slack" },
      environment: "production",
      principalType: "user",
      space: {
        id: "slack:T123:G123",
        type: "shared",
        visibility: "private",
        workspaceId: "slack:T123",
      },
    },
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
  assert.equal(fetch.mock.callCount(), deniedContexts.length);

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
  assert.equal(fetch.mock.callCount(), deniedContexts.length + 2);
});
