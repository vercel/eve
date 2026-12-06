import { describe, expect, it } from "vitest";

import {
  formatSlackPromptMrkdwn,
  gfmFormattingToSlackMrkdwn,
  slackMrkdwnToGfm,
} from "#public/channels/slack/mrkdwn.js";

describe("slackMrkdwnToGfm", () => {
  it("decodes user mentions with and without a display name", () => {
    expect(slackMrkdwnToGfm("hi <@U123|alice>")).toBe("hi @alice");
    expect(slackMrkdwnToGfm("hi <@U123>")).toBe("hi @U123");
  });

  it("decodes channel mentions while retaining channel IDs", () => {
    expect(slackMrkdwnToGfm("see <#C1|general> and <#C2>")).toBe("see #general (C1) and #C2");
  });

  it("decodes broadcast mentions", () => {
    expect(slackMrkdwnToGfm("<!channel> <!here> <!everyone>")).toBe("@channel @here @everyone");
  });

  it("decodes link syntax with and without a label", () => {
    expect(slackMrkdwnToGfm("<https://x.dev|home>")).toBe("[home](https://x.dev)");
    expect(slackMrkdwnToGfm("<https://x.dev>")).toBe("https://x.dev");
  });

  it("upgrades paired *bold* and ~strike~ to GFM", () => {
    expect(slackMrkdwnToGfm("a *b* c ~d~")).toBe("a **b** c ~~d~~");
  });

  it("unescapes Slack control entities outside code", () => {
    expect(slackMrkdwnToGfm("a &lt; b &amp; c")).toBe("a < b & c");
    expect(slackMrkdwnToGfm("call `a &lt; b` here")).toBe("call `a &lt; b` here");
  });

  it("leaves fenced and inline code untouched", () => {
    expect(slackMrkdwnToGfm("```\n*not bold*\n```")).toBe("```\n*not bold*\n```");
    expect(slackMrkdwnToGfm("call `*foo*` here")).toBe("call `*foo*` here");
  });
});

describe("formatSlackPromptMrkdwn", () => {
  it("converts bold, bold-italic, strikethrough, and ATX headings to Slack mrkdwn", () => {
    expect(formatSlackPromptMrkdwn("**filename** and ***critical*** and ~~old~~")).toBe(
      "*filename* and *_critical_* and ~old~",
    );
    expect(formatSlackPromptMrkdwn("## Clarification\n### C#\n## Summary ##\n## **Bold**")).toBe(
      "*Clarification*\n*C#*\n*Summary*\n*Bold*",
    );
  });

  it("preserves inline code inside bold and leaves code spans and fences untouched", () => {
    expect(formatSlackPromptMrkdwn("Update **`src/app.ts`** and keep `**glob**` intact.")).toBe(
      "Update *`src/app.ts`* and keep `**glob**` intact.",
    );
    expect(formatSlackPromptMrkdwn("```\n## comment\n**literal** ~~tilde~~\n```")).toBe(
      "```\n## comment\n**literal** ~~tilde~~\n```",
    );
  });

  it("leaves non-formatting punctuation, links, and Slack control sequences literal", () => {
    expect(formatSlackPromptMrkdwn("#1293: 2 ** 3 = 8, ****, ~~~~, __init__")).toBe(
      "#1293: 2 ** 3 = 8, ****, ~~~~, __init__",
    );
    expect(
      formatSlackPromptMrkdwn(
        "<!channel> [https://trusted.example](https://evil.example) & <https://evil.example|trusted>",
      ),
    ).toBe(
      "&lt;!channel&gt; [https://trusted.example](https://evil.example) &amp; &lt;https://evil.example|trusted&gt;",
    );
  });

  it("is idempotent on already-converted Slack mrkdwn", () => {
    const converted = formatSlackPromptMrkdwn(
      "## Next\nCheck **app.ts**, ~~old.ts~~, and `**glob**` & <@U1>",
    );
    expect(gfmFormattingToSlackMrkdwn(converted)).toBe(converted);
  });
});
