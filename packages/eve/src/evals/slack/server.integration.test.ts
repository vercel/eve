import { afterEach, describe, expect, it } from "vitest";

import { EVAL_SLACK_BOT_TOKEN_PREFIX } from "#public/channels/slack/eval-target.js";
import {
  startEvalSlackServer,
  type EvalSlackServer,
  type EvalSlackWorkspaceState,
} from "#evals/slack/server.js";

function workspace(): EvalSlackWorkspaceState {
  return {
    botUserId: "U_BOT",
    calls: [],
    channels: new Map(),
    files: new Map(),
    refused: [],
    teamId: "T_EVAL0001",
    users: {},
  };
}

async function call(server: EvalSlackServer, method: string, body: Record<string, unknown>) {
  const response = await fetch(`${server.apiBaseUrl}${method}`, {
    body: JSON.stringify(body),
    headers: {
      authorization: `Bearer ${EVAL_SLACK_BOT_TOKEN_PREFIX}T_EVAL0001`,
      "content-type": "application/json",
    },
    method: "POST",
  });
  return (await response.json()) as Record<string, unknown>;
}

describe("eval Slack server", () => {
  let server: EvalSlackServer | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  it("refuses a Web API method it does not implement and records the refusal", async () => {
    server = await startEvalSlackServer();
    const state = workspace();
    server.register(state);

    const response = await call(server, "reactions.add", { channel: "C_DOCS", name: "eyes" });

    expect(response).toMatchObject({ ok: false, error: "eve_eval_unsupported_method" });
    expect(state.refused).toEqual(["reactions.add"]);
  });

  it("answers assistant.threads.setStatus without a refusal", async () => {
    server = await startEvalSlackServer();
    const state = workspace();
    server.register(state);

    const response = await call(server, "assistant.threads.setStatus", {
      channel_id: "C_DOCS",
      status: "Thinking...",
      thread_ts: "1.000100",
    });

    expect(response).toEqual({ ok: true });
    expect(state.refused).toEqual([]);
  });
});
