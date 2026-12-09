import { describe, expect, it } from "vitest";

import { bash } from "#tools/provided/bash.js";
import { glob } from "#tools/provided/glob.js";
import { grep } from "#tools/provided/grep.js";
import { readFile } from "#tools/provided/read-file.js";
import { webFetch } from "#tools/provided/web-fetch.js";
import { resolveWebSearchActivityLabel } from "#execution/model-port/provider-tool-schemas.js";
import { writeFile } from "#tools/provided/write-file.js";
import { labelCallbacks } from "#internal/testing/tool-labels.js";

describe("provided tool labels", () => {
  it("labels every tool previously formatted by Slack", () => {
    expect(labelCallbacks(bash.label)?.start({ command: "pnpm test" })).toBe("Run pnpm test");
    expect(labelCallbacks(glob.label)?.start({ pattern: "**/*.ts" })).toBe("Find **/*.ts");
    expect(labelCallbacks(grep.label)?.start({ pattern: "slackActivityMessage" })).toBe(
      "Search slackActivityMessage",
    );
    expect(labelCallbacks(readFile.label)?.start({ filePath: "channels/slack/activity.ts" })).toBe(
      "Read channels/slack/activity.ts",
    );
    expect(labelCallbacks(webFetch.label)?.start({ url: "https://docs.slack.dev" })).toBe(
      "Fetch https://docs.slack.dev",
    );
    expect(resolveWebSearchActivityLabel({ query: "Slack plan blocks" })).toBe(
      "Search Slack plan blocks",
    );
    expect(labelCallbacks(writeFile.label)?.start({ content: "", filePath: "activity.ts" })).toBe(
      "Write activity.ts",
    );
  });

  it("handles provider-specific web search inputs", () => {
    expect(resolveWebSearchActivityLabel({ objective: "Find Slack docs" })).toBe(
      "Search Find Slack docs",
    );
    expect(
      resolveWebSearchActivityLabel({ action: { queries: ["Slack docs", "Block Kit"] } }),
    ).toBe("Search Slack docs");
  });
});
