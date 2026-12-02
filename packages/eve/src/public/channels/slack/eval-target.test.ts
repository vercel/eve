import { afterEach, describe, expect, it, vi } from "vitest";

import { withEvalSlackTarget } from "#public/channels/slack/eval-target.js";

const authored = {
  api: { apiBaseUrl: "https://slack.example.com/api/" },
  credentials: { botToken: "xoxb-authored", signingSecret: "authored-secret" },
};

function stubEnv(env: Record<string, string | undefined>): void {
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
}

const evalEnv = {
  EVE_DEV: "1",
  EVE_EVALUATION: "1",
  EVE_EVAL_SLACK_API_URL: "http://127.0.0.1:4000/api/",
  EVE_EVAL_SLACK_SIGNING_SECRET: "eval-secret",
};

describe("withEvalSlackTarget", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("points the channel at the eval's Slack and signing secret on an eval dev server", async () => {
    stubEnv(evalEnv);
    const config = withEvalSlackTarget(authored);
    expect(config.api).toEqual({ apiBaseUrl: "http://127.0.0.1:4000/api/" });
    expect(config.credentials?.signingSecret).toBe("eval-secret");
    const token = config.credentials?.botToken;
    expect(typeof token === "function" && (await token({ teamId: "T1" }))).toBe("xoxb-eval-T1");
  });

  it.each([
    ["a production server", { EVE_DEV: undefined }],
    ["eve dev outside an eval", { EVE_EVALUATION: undefined }],
    ["an eval without a Slack server", { EVE_EVAL_SLACK_API_URL: undefined }],
  ])("keeps the authored config on %s", (_name, overrides) => {
    stubEnv({ ...evalEnv, ...overrides });
    expect(withEvalSlackTarget(authored)).toBe(authored);
  });
});
