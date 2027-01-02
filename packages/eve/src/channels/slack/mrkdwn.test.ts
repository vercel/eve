import { describe, expect, it } from "vitest";

import {
  formatPromptMrkdwn,
  linkSlackEntityIds,
  slackMrkdwnToGfm,
} from "#channels/slack/mrkdwn.js";

describe("formatPromptMrkdwn", () => {
  it("escapes the label and converts a web URL with parentheses and a title", () => {
    expect(
      formatPromptMrkdwn('Use [issue & <!here>](https://example.com/a_(b)?q=**literal** "Issue")?'),
    ).toBe("Use <https://example.com/a_(b)?q=**literal**|issue &amp; &lt;!here&gt;>?");
  });

  it("preserves bold around a bare URL alongside a labeled link", () => {
    expect(
      formatPromptMrkdwn("**https://status.example.com** and [guide](https://example.com)"),
    ).toBe("*https://status.example.com* and <https://example.com|guide>");
  });

  it("leaves code examples, escaped links, and non-web destinations literal", () => {
    const prompt = [
      "`[**example**](https://example.com)`",
      "\\[escaped](https://example.com)",
      "[other](ftp://example.com)",
      "[ambiguous|label](https://example.com)",
      "```",
      "[example](https://example.com)",
      "```",
    ].join("\n");
    expect(formatPromptMrkdwn(prompt)).toBe(prompt);
  });
});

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

describe("linkSlackEntityIds", () => {
  it("converts @U/@W user IDs and #C/#G channel IDs into Slack mentions", () => {
    expect(linkSlackEntityIds("Ask @U01234567 or @W0123456789AB in #C012345678 / #G01234567")).toBe(
      "Ask <@U01234567> or <@W0123456789AB> in <#C012345678> / <#G01234567>",
    );
  });

  it("preserves surrounding punctuation and Markdown emphasis", () => {
    expect(linkSlackEntityIds("(**@U01234567**, _@U01234567_, __#C012345678__!)")).toBe(
      "(**<@U01234567>**, _<@U01234567>_, __<#C012345678>__!)",
    );
  });

  it("does not double-wrap existing mentions, Slack links, or word-prefixed tokens", () => {
    const text = [
      "Already <@U01234567>, <@U01234567|alice>, <#C012345678>,",
      "<!subteam^S01234567|@U01234567>, <https://example.com|ask @U01234567>,",
      "email foo@U01234567",
    ].join(" ");
    expect(linkSlackEntityIds(text)).toBe(text);
  });

  it("leaves unprefixed IDs, names, all-caps words, hex colors, and out-of-range IDs untouched", () => {
    const text =
      "U01234567 C012345678 @alice #general @WAREHOUSE @UNASSIGNED #COMPLIANCE #CHANGELOGS @U123 #C123456 #CAFEBABE #CCDDEEFF @U0123456789ABC";
    expect(linkSlackEntityIds(text)).toBe(text);
  });

  it("skips fenced code blocks, single/multi-backtick and multiline code spans, Markdown links, and URLs", () => {
    const text = [
      "Ping @U01234567 and see:",
      "`@U01234567 #C012345678`",
      "``@U01234567 ` #C012345678``",
      "`line 1\n@U01234567 #C012345678`",
      "```ts\n@U01234567 #C012345678\n```",
      "~~~\n@U01234567 #C012345678\n~~~",
      "[contact @U01234567](https://example.com/#C012345678)",
      "https://example.com/@U01234567#C012345678",
      "[not a link @U01234567]",
      "and #C012345678",
    ].join("\n");
    const expected = [
      "Ping <@U01234567> and see:",
      "`@U01234567 #C012345678`",
      "``@U01234567 ` #C012345678``",
      "`line 1\n@U01234567 #C012345678`",
      "```ts\n@U01234567 #C012345678\n```",
      "~~~\n@U01234567 #C012345678\n~~~",
      "[contact @U01234567](https://example.com/#C012345678)",
      "https://example.com/@U01234567#C012345678",
      "[not a link <@U01234567>]",
      "and <#C012345678>",
    ].join("\n");
    expect(linkSlackEntityIds(text)).toBe(expected);
  });

  it("skips Markdown links with optional titles and still links mentions in malformed links", () => {
    const valid = [
      `[Ask @U01234567](https://example.com "Contact")`,
      `[Ask @U01234567](https://example.com 'Contact #C012345678')`,
      `[Ask @U01234567](https://example.com (Contact @U01234567))`,
      `[Ask @U01234567](https://example.com "Say \\"hi\\" to @U01234567" )`,
      `[Ask @U01234567](https://example.com 'It\\'s #C012345678')`,
      `[Ask @U01234567](https://example.com (see \\) #C012345678))`,
      `[Ask @U01234567](https://example.com "")`,
      `[Ask @U01234567]( https://example.com/Foo_(bar) "Title" )`,
      `[Ask @U01234567](<https://example.com/a b> "Contact")`,
      `[Ask @U01234567](https://example.com )`,
    ].join("\n");
    expect(linkSlackEntityIds(`${valid}\nping @U01234567`)).toBe(`${valid}\nping <@U01234567>`);

    expect(linkSlackEntityIds(`[Ask @U01234567](https://example.com "unclosed)`)).toBe(
      `[Ask <@U01234567>](https://example.com "unclosed)`,
    );
    expect(linkSlackEntityIds(`[Ask @U01234567](https://example.com "Contact" extra)`)).toBe(
      `[Ask <@U01234567>](https://example.com "Contact" extra)`,
    );
    expect(linkSlackEntityIds(`[Ask @U01234567](https://example.com extra)`)).toBe(
      `[Ask <@U01234567>](https://example.com extra)`,
    );
    expect(linkSlackEntityIds(`[Ask @U01234567](https://example.com (nested (paren)))`)).toBe(
      `[Ask <@U01234567>](https://example.com (nested (paren)))`,
    );
    expect(linkSlackEntityIds(`[Ask @U01234567](<https://example.com>"Contact")`)).toBe(
      `[Ask <@U01234567>](<https://example.com>"Contact")`,
    );
    expect(linkSlackEntityIds(`[Ask @U01234567](   )`)).toBe(`[Ask <@U01234567>](   )`);
  });

  it("handles unmatched brackets and backticks in linear time", () => {
    const manyBrackets = `${"[".repeat(20_000)} @U01234567`;
    expect(linkSlackEntityIds(manyBrackets)).toBe(`${"[".repeat(20_000)} <@U01234567>`);

    const manyUnclosedTitles = `${'[a](https://example.com "unclosed'.repeat(5_000)} @U01234567`;
    expect(linkSlackEntityIds(manyUnclosedTitles)).toBe(
      `${'[a](https://example.com "unclosed'.repeat(5_000)} <@U01234567>`,
    );

    const unclosedBacktickAcrossParagraph = "`unclosed\n\n@U01234567";
    expect(linkSlackEntityIds(unclosedBacktickAcrossParagraph)).toBe("`unclosed\n\n<@U01234567>");

    const unclosedFence = "```\n@U01234567";
    expect(linkSlackEntityIds(unclosedFence)).toBe(unclosedFence);
  });
});
