import { describe, expect, it } from "vitest";

import { splitMessageText, truncate } from "#channel/text.js";
import { splitDiscordMessageContent } from "#channels/discord/api.js";
import { splitGitHubCommentBody } from "#channels/github/limits.js";
import { splitTeamsMessageText } from "#channels/teams/api.js";
import { splitTelegramMessageText } from "#channels/telegram/api.js";

function mulberry32(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    int: (min: number, maxInclusive: number) => min + Math.floor(next() * (maxInclusive - min + 1)),
    pick: <T>(items: readonly T[]) => items[Math.floor(next() * items.length)]!,
  };
}

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function hasBalancedFences(chunk: string): boolean {
  let open: { readonly char: string; readonly len: number } | undefined;
  for (const line of chunk.split(/\r?\n/)) {
    const match = /^[ \t]{0,3}(`{3,}|~{3,})([^\r\n]*)$/.exec(line);
    if (match === null) continue;
    const marker = match[1]!;
    const info = match[2] ?? "";
    if (open === undefined) {
      if (marker[0] === "`" && info.includes("`")) continue;
      open = { char: marker[0]!, len: marker.length };
    } else if (marker[0] === open.char && marker.length >= open.len && info.trim().length === 0) {
      open = undefined;
    }
  }
  return open === undefined;
}

describe("truncate", () => {
  it("never exceeds maxLength for maxLength <= 3 or <= 0", () => {
    expect(truncate("abcdef", 0)).toBe("");
    expect(truncate("abcdef", -5)).toBe("");
    expect(truncate("abcdef", 1).length).toBeLessThanOrEqual(1);
    expect(truncate("abcdef", 2).length).toBeLessThanOrEqual(2);
    expect(truncate("abcdef", 3).length).toBeLessThanOrEqual(3);
    expect(truncate("ab", 3)).toBe("ab");
  });

  it("never splits surrogate pairs, ZWJ emoji, or combining marks", () => {
    const inputs = [
      "hello 🎉🎉🎉 world",
      "family 👨‍👩‍👧‍👦👨‍👩‍👧‍👦 end",
      "cafe\u0301e\u0301e\u0301e\u0301",
      "flags 🇺🇸🇯🇵🇬🇧🇩🇪",
    ];
    for (const input of inputs) {
      for (let max = 1; max <= input.length; max += 1) {
        const result = truncate(input, max);
        expect(result.length).toBeLessThanOrEqual(max);
        expect(hasLoneSurrogate(result)).toBe(false);
        expect(result.endsWith("\u200d...")).toBe(false);
      }
    }
  });
});

describe("splitMessageText", () => {
  it("throws RangeError for non-positive or non-integer maxLength", () => {
    expect(() => splitMessageText("hello", 0)).toThrow(RangeError);
    expect(() => splitMessageText("hello", -10)).toThrow(RangeError);
    expect(() => splitMessageText("hello", 1.5)).toThrow(RangeError);
    expect(() => splitMessageText("hello", Number.NaN)).toThrow(RangeError);
  });

  it("preserves balanced backtick and tilde fences with language tags across splits", () => {
    const tsBlock = [
      "```typescript",
      ...Array.from({ length: 12 }, (_, i) => `const line${i} = "value_${i}";`),
      "```",
    ].join("\n");
    const tsChunks = splitMessageText(tsBlock, 80);
    expect(tsChunks.length).toBeGreaterThan(1);
    for (const chunk of tsChunks) {
      expect(chunk.length).toBeLessThanOrEqual(80);
      expect(hasBalancedFences(chunk)).toBe(true);
    }
    expect(tsChunks[1]!.startsWith("```typescript\n")).toBe(true);

    const tildeBlock = [
      "~~~python",
      ...Array.from({ length: 12 }, (_, i) => `item_${i} = ${i}`),
      "~~~",
    ].join("\n");
    const tildeChunks = splitMessageText(tildeBlock, 60);
    expect(tildeChunks.length).toBeGreaterThan(1);
    for (const chunk of tildeChunks) {
      expect(chunk.length).toBeLessThanOrEqual(60);
      expect(hasBalancedFences(chunk)).toBe(true);
    }
    expect(tildeChunks[1]!.startsWith("~~~python\n")).toBe(true);
  });

  it("splits long unbreakable lines with emoji without lone surrogates", () => {
    const longEmoji = "👨‍👩‍👧‍👦".repeat(20) + "🎉".repeat(30);
    const chunks = splitMessageText(longEmoji, 25);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(25);
      expect(hasLoneSurrogate(chunk)).toBe(false);
    }
    expect(chunks.join("")).toBe(longEmoji);
  });

  it("satisfies length, grapheme, and balanced-fence properties across seeded inputs", () => {
    const tokens = [
      "alpha",
      "beta",
      "longunbreakabletoken1234567890",
      "🎉",
      "👨‍👩‍👧‍👦",
      "e\u0301",
      "🇺🇸",
      " ",
      "\n",
      "\n\n",
    ];
    for (let seed = 1; seed <= 50; seed += 1) {
      const rng = mulberry32(seed * 997 + 13);
      const parts: string[] = [];
      const count = rng.int(15, 50);
      for (let i = 0; i < count; i += 1) {
        if (i === 5) {
          parts.push("\n```js\n");
          for (let line = 0; line < rng.int(3, 8); line += 1) {
            parts.push(`  const v${line} = "${rng.pick(tokens)}";\n`);
          }
          parts.push("```\n");
        } else if (i === 20) {
          parts.push("\n~~~sh\n");
          for (let line = 0; line < rng.int(2, 6); line += 1) {
            parts.push(`echo ${line} ${rng.pick(tokens)}\n`);
          }
          parts.push("~~~\n");
        } else {
          parts.push(rng.pick(tokens));
        }
      }
      const text = parts.join("");
      const maxLength = rng.int(32, 140);
      const preferBlankLine = seed % 2 === 0;
      const chunks = splitMessageText(text, maxLength, { preferBlankLine });
      expect(chunks.length).toBeGreaterThan(0);
      for (const chunk of chunks) {
        expect(chunk.length, `seed=${seed}`).toBeLessThanOrEqual(maxLength);
        expect(hasLoneSurrogate(chunk), `seed=${seed}`).toBe(false);
        expect(hasBalancedFences(chunk), `seed=${seed}`).toBe(true);
      }
    }
  });

  it("enforces platform caps across Discord, Teams, Telegram, and GitHub wrappers", () => {
    const sample = `${"🎉".repeat(600)}\n\n\`\`\`ts\n${"const x = 1;\n".repeat(400)}\`\`\`\n`;
    for (const chunk of splitDiscordMessageContent(sample)) {
      expect(chunk.length).toBeLessThanOrEqual(2_000);
      expect(hasLoneSurrogate(chunk)).toBe(false);
      expect(hasBalancedFences(chunk)).toBe(true);
    }
    for (const chunk of splitTeamsMessageText(sample)) {
      expect(chunk.length).toBeLessThanOrEqual(28_000);
      expect(hasLoneSurrogate(chunk)).toBe(false);
      expect(hasBalancedFences(chunk)).toBe(true);
    }
    for (const chunk of splitTelegramMessageText(sample)) {
      expect(chunk.length).toBeLessThanOrEqual(4_096);
      expect(hasLoneSurrogate(chunk)).toBe(false);
      expect(hasBalancedFences(chunk)).toBe(true);
    }
    const hugeGitHub = "a".repeat(70_000);
    const ghChunks = splitGitHubCommentBody(hugeGitHub);
    expect(ghChunks.length).toBe(2);
    for (const chunk of ghChunks) {
      expect(chunk.length).toBeLessThanOrEqual(65_536);
      expect(hasLoneSurrogate(chunk)).toBe(false);
    }
  });

  it("does not amplify chunks when a fence opener approaches maxLength", () => {
    const maxLength = 200;
    const longFence = `\`\`\`${"x".repeat(maxLength - 6)}\n${"a".repeat(5_000)}\n\`\`\``;
    const chunks = splitMessageText(longFence, maxLength);
    expect(chunks.length).toBeLessThanOrEqual(Math.ceil(longFence.length / (maxLength / 2)) + 2);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(maxLength);
      expect(hasLoneSurrogate(chunk)).toBe(false);
    }
  });

  it("does not treat lines with embedded bare carriage returns as fences or stall on long fence runs", () => {
    const hostile = `${"`".repeat(40_000)}\rsuffix\n${"a".repeat(30_000)}`;
    const chunks = splitGitHubCommentBody(hostile);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(65_536);
      expect(chunk.startsWith("```")).toBe(chunk === chunks[0]);
    }
  });

  it("trims trailing horizontal whitespace inside open fences in linear time on long tab runs", () => {
    const hostile = `\`\`\`txt\n${"\t".repeat(40_000)}x${"\t".repeat(40_000)}y\n\`\`\``;
    const chunks = splitGitHubCommentBody(hostile);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(65_536);
      expect(hasBalancedFences(chunk)).toBe(true);
    }
  });

  it("enforces maxLength even when a single grapheme cluster exceeds the budget", () => {
    const zalgo = `a${"\u0301".repeat(2_000)}b`;
    const chunks = splitDiscordMessageContent(zalgo);
    expect(chunks.map((chunk) => chunk.length)).toEqual([2_000, 2]);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(2_000);
      expect(hasLoneSurrogate(chunk)).toBe(false);
    }
  });

  it("preserves GitHub's half-budget minimum split guard for short leading headings", () => {
    const body = `Summary:\n${"a".repeat(70_000)}`;
    const chunks = splitGitHubCommentBody(body);
    expect(chunks).toHaveLength(2);
    expect(chunks[0]!.length).toBe(65_536);
    expect(chunks[1]!.length).toBe(body.length - 65_536);
  });

  it("splits multi-megabyte replies in linear time without scanning the entire suffix per chunk", () => {
    const huge = "a".repeat(4 * 1024 * 1024);
    const chunks = splitDiscordMessageContent(huge);
    expect(chunks.length).toBe(Math.ceil(huge.length / 2_000));
    expect(chunks[0]!.length).toBe(2_000);
  });

  it("preserves regional-indicator flag pairing parity across long flag runs", () => {
    const flags = `xy${"🇺🇸".repeat(1_000)}`;
    const chunks = splitDiscordMessageContent(flags);
    expect(chunks[0]!.endsWith("🇺🇸")).toBe(true);
    expect(chunks[1]!.startsWith("🇺🇸")).toBe(true);
    expect(chunks.join("")).toBe(flags);

    const truncated = truncate(`xy${"🇺🇸".repeat(200)}`, 403, "");
    expect(truncated.endsWith("🇺🇸")).toBe(true);
    expect(truncated.length).toBe(402);
  });

  it("does not treat tab-indented lines as Markdown code fences", () => {
    const body = `\t\`\`\`js\n${"\tconst x = 1;\n".repeat(6_000)}`;
    const chunks = splitGitHubCommentBody(body);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks[0]!.endsWith("\n```")).toBe(false);
    expect(chunks[1]!.startsWith("```js\n")).toBe(false);
  });
});
