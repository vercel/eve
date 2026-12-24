import type { ToolResultPart } from "ai";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { connectionToolModelOutput } from "#connections/runtime/tool-result.js";
import { createCoreSession, memory } from "#embed/core-session.js";
import { createToolOutputBudgetHarness } from "#execution/core/tool-output-budget-harness.js";
import {
  boundToolModelOutput,
  DEFAULT_TOOL_OUTPUT_MAX_BYTES,
  validateToolOutputMaxBytes,
} from "#execution/tool-port/output-budget.js";
import { SKILL_TOOL_NAME } from "#protocol/catalog-tools.js";
import { utf8ByteLength } from "#shared/bytes.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";
import type { ToolModelOutput } from "#tools/model-output.js";

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function findToolResultPart(
  prompt: readonly { readonly role: string; readonly content: unknown }[],
  callId: string,
): { readonly output: ToolResultPart["output"]; readonly toolCallId: string } | undefined {
  for (const message of prompt) {
    if (message.role !== "tool" || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (
        typeof part === "object" &&
        part !== null &&
        (part as { readonly type?: unknown }).type === "tool-result" &&
        (part as { readonly toolCallId?: unknown }).toolCallId === callId
      ) {
        return part as { readonly output: ToolResultPart["output"]; readonly toolCallId: string };
      }
    }
  }
  return undefined;
}

describe("output-budget", () => {
  it("validates maxBytes and defaults to 100,000 bytes", () => {
    expect(DEFAULT_TOOL_OUTPUT_MAX_BYTES).toBe(100_000);
    expect(validateToolOutputMaxBytes(undefined)).toBe(100_000);
    expect(validateToolOutputMaxBytes(1024)).toBe(1024);
    expect(validateToolOutputMaxBytes(Number.POSITIVE_INFINITY)).toBe(Number.POSITIVE_INFINITY);

    for (const bad of [0, -1, -100, 1.5, Number.NaN, Number.NEGATIVE_INFINITY]) {
      expect(() => validateToolOutputMaxBytes(bad)).toThrow(RangeError);
      expect(() => createToolOutputBudgetHarness({ maxBytes: bad })).toThrow(RangeError);
    }
  });

  it("passes small text, json, content, and execution-denied outputs through unchanged", () => {
    const text: ToolModelOutput = { type: "text", value: "hello world" };
    const errorText: ToolModelOutput = { type: "error-text", value: "failed" };
    const json: ToolModelOutput = { type: "json", value: { ok: true, items: [1, 2, 3] } };
    const errorJson: ToolResultPart["output"] = {
      type: "error-json",
      value: { code: "E_FAIL", retryable: false },
    };
    const content: ToolModelOutput = {
      type: "content",
      value: [
        { type: "text", text: "summary" },
        {
          type: "file",
          data: { type: "data", data: "aGVsbG8=" },
          mediaType: "image/png",
          filename: "shot.png",
        },
      ],
    };
    const denied: ToolResultPart["output"] = {
      type: "execution-denied",
      reason: "x".repeat(5_000),
    };

    expect(boundToolModelOutput(text, 256)).toBe(text);
    expect(boundToolModelOutput(errorText, 256)).toBe(errorText);
    expect(boundToolModelOutput(json, 256)).toBe(json);
    expect(boundToolModelOutput(errorJson, 256)).toBe(errorJson);
    expect(boundToolModelOutput(content, 256)).toBe(content);
    expect(boundToolModelOutput(denied, 64)).toBe(denied);
  });

  it("truncates oversized text and error-text with head + tail and a single notice within maxBytes", () => {
    const headMarker = "HEAD_START_";
    const tailMarker = "_TAIL_END";
    const huge = `${headMarker}${"a".repeat(60_000)}${tailMarker}`;

    const bounded = boundToolModelOutput({ type: "text", value: huge }, 512);
    expect(bounded.type).toBe("text");
    if (bounded.type === "text") {
      expect(utf8ByteLength(bounded.value)).toBeLessThanOrEqual(512);
      expect(bounded.value.startsWith(headMarker)).toBe(true);
      expect(bounded.value.endsWith(tailMarker)).toBe(true);
      expect(bounded.value).toContain("truncated");
      expect(bounded.value).toContain("budget 512 bytes");
    }

    const boundedErr = boundToolModelOutput({ type: "error-text", value: huge }, 512);
    expect(boundedErr.type).toBe("error-text");
    if (boundedErr.type === "error-text") {
      expect(utf8ByteLength(boundedErr.value)).toBeLessThanOrEqual(512);
      expect(boundedErr.value.startsWith(headMarker)).toBe(true);
      expect(boundedErr.value.endsWith(tailMarker)).toBe(true);
    }
  });

  it("converts oversized json and error-json to bounded text/error-text while preserving small json", () => {
    const small: ToolModelOutput = { type: "json", value: { ok: true, count: 42 } };
    expect(boundToolModelOutput(small, 512)).toBe(small);

    const bigJson: ToolModelOutput = {
      type: "json",
      value: { prefix: "START", data: "z".repeat(2_000), suffix: "FINISH" },
    };
    const boundedJson = boundToolModelOutput(bigJson, 300);
    expect(boundedJson.type).toBe("text");
    if (boundedJson.type === "text") {
      expect(utf8ByteLength(boundedJson.value)).toBeLessThanOrEqual(300);
      expect(boundedJson.value).toContain("START");
      expect(boundedJson.value).toContain("FINISH");
      expect(boundedJson.value).toContain("truncated");
    }

    const bigErrJson: ToolResultPart["output"] = {
      type: "error-json",
      value: { error: "BOOM", trace: "t".repeat(2_000), end: "LAST" },
    };
    const boundedErrJson = boundToolModelOutput(bigErrJson, 300);
    expect(boundedErrJson.type).toBe("error-text");
    if (boundedErrJson.type === "error-text") {
      expect(utf8ByteLength(boundedErrJson.value)).toBeLessThanOrEqual(300);
      expect(boundedErrJson.value).toContain("BOOM");
      expect(boundedErrJson.value).toContain("LAST");
      expect(boundedErrJson.value).toContain("truncated");
    }
  });

  it("shares one window and one notice across multi-part content text while preserving file/media parts", () => {
    const fileA = {
      type: "file" as const,
      data: { type: "data" as const, data: "iVBORw0KGgo=" },
      mediaType: "image/png",
      filename: "first.png",
    };
    const fileB = {
      type: "file" as const,
      data: { type: "url" as const, url: "https://example.com/report.pdf" },
      mediaType: "application/pdf",
      filename: "report.pdf",
    };
    const output: ToolModelOutput = {
      type: "content",
      value: [
        { type: "text", text: `PART0_${"a".repeat(200)}` },
        fileA,
        { type: "text", text: `PART1_${"b".repeat(1_000)}` },
        { type: "text", text: `PART2_${"c".repeat(1_000)}` },
        fileB,
        { type: "text", text: `${"d".repeat(200)}_PART3` },
      ],
    };

    const bounded = boundToolModelOutput(output, 400);
    expect(bounded.type).toBe("content");
    if (bounded.type === "content") {
      const files = bounded.value.filter((part) => part.type === "file");
      expect(files).toEqual([fileA, fileB]);

      const texts = bounded.value.filter((part) => part.type === "text");
      const combined = texts.map((part) => part.text).join("");
      expect(utf8ByteLength(combined)).toBeLessThanOrEqual(400);
      expect(combined.startsWith("PART0_")).toBe(true);
      expect(combined.endsWith("_PART3")).toBe(true);
      expect(combined.match(/truncated/gu)?.length).toBe(1);
    }

    const exactFirstPart: ToolModelOutput = {
      type: "content",
      value: [
        { type: "text", text: `A_HEAD_${"a".repeat(93)}` },
        { type: "text", text: `${"b".repeat(93)}_B_TAIL` },
      ],
    };
    const boundedExact = boundToolModelOutput(exactFirstPart, 100);
    expect(boundedExact.type).toBe("content");
    if (boundedExact.type === "content") {
      const combined = boundedExact.value
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("");
      expect(utf8ByteLength(combined)).toBeLessThanOrEqual(100);
      expect(combined.startsWith("A_HEAD_")).toBe(true);
      expect(combined.endsWith("_B_TAIL")).toBe(true);
      expect(combined).toContain("truncated");
    }
  });

  it("never splits multi-byte UTF-8 sequences or UTF-16 surrogate pairs and respects tight limits", () => {
    const emojis = "🚀".repeat(500);
    const cjk = "漢".repeat(500);
    const mixed = `é${emojis}€${cjk}😀`;

    for (const limit of [1, 5, 11, 24, 120, 255, 256, 257, 513]) {
      const bounded = boundToolModelOutput({ type: "text", value: mixed }, limit);
      expect(bounded.type).toBe("text");
      if (bounded.type === "text") {
        expect(utf8ByteLength(bounded.value)).toBeLessThanOrEqual(limit);
        expect(hasLoneSurrogate(bounded.value)).toBe(false);
        expect(
          new TextDecoder("utf-8", { fatal: true }).decode(new TextEncoder().encode(bounded.value)),
        ).toBe(bounded.value);
      }
    }
  });
});

describe("tool-output-budget harness (createCoreSession)", () => {
  const bigStringPayload = `HEAD_PLAIN_${"p".repeat(120_000)}_TAIL_PLAIN`;
  const bigJsonPayload = { start: "JSON_HEAD", body: "j".repeat(120_000), end: "JSON_TAIL" };
  const bigAuthoredPayload = `AUTHORED_HEAD_${"a".repeat(120_000)}_AUTHORED_TAIL`;
  const bigMcpPayload = [
    { type: "text", text: `MCP_HEAD_${"m".repeat(65_000)}` },
    { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
    { type: "text", text: `${"n".repeat(65_000)}_MCP_TAIL` },
  ];

  const tools = {
    authored: defineTool({
      description: "Returns custom toModelOutput.",
      execute: async () => ({ raw: bigAuthoredPayload }),
      inputSchema: z.object({}),
      toModelOutput: (out) => ({ type: "text", value: out.raw }),
    }),
    bigJson: defineTool({
      description: "Returns large JSON.",
      execute: async () => bigJsonPayload,
      inputSchema: z.object({}),
    }),
    mcpLike: defineTool({
      description: "Simulates MCP connection tool output.",
      execute: async () => bigMcpPayload,
      inputSchema: z.object({}),
      toModelOutput: connectionToolModelOutput,
    }),
    plain: defineTool({
      description: "Returns large plain string.",
      execute: async () => bigStringPayload,
      inputSchema: z.object({}),
    }),
  };

  it("bounds model-facing text by default (100 KB) across plain, JSON, authored toModelOutput, and MCP outputs while preserving full raw call.settled events", async () => {
    const scripted = createScriptedModel([
      {
        toolCalls: [
          { id: "c-plain", input: {}, name: "plain" },
          { id: "c-json", input: {}, name: "bigJson" },
          { id: "c-authored", input: {}, name: "authored" },
          { id: "c-mcp", input: {}, name: "mcpLike" },
        ],
      },
      "All done.",
    ]);
    const session = createCoreSession({
      agent: {
        defaultTools: false,
        instructions: "Call tools.",
        model: scripted.model,
        modelContextWindowTokens: 512_000,
        tools,
      },
      sessionId: "budget-default-100k",
      storage: memory(),
    });
    try {
      const outcome = await session.send("Run all.");
      expect(outcome.settledTurn?.output).toBe("All done.");

      const settledByCallId = new Map<string, unknown>();
      for await (const event of session.stream({ follow: false })) {
        if (event.type === "call.settled") {
          settledByCallId.set(event.data.callId, event.data.output);
        }
      }
      expect(settledByCallId.get("c-plain")).toBe(bigStringPayload);
      expect(settledByCallId.get("c-json")).toEqual(bigJsonPayload);
      expect(settledByCallId.get("c-authored")).toEqual({ raw: bigAuthoredPayload });
      expect(settledByCallId.get("c-mcp")).toEqual(bigMcpPayload);

      const secondPrompt = scripted.calls[1]!.prompt;

      const plainPart = findToolResultPart(secondPrompt, "c-plain");
      expect(plainPart?.output.type).toBe("text");
      if (plainPart?.output.type === "text") {
        expect(utf8ByteLength(plainPart.output.value)).toBeLessThanOrEqual(
          DEFAULT_TOOL_OUTPUT_MAX_BYTES,
        );
        expect(plainPart.output.value.startsWith("HEAD_PLAIN_")).toBe(true);
        expect(plainPart.output.value.endsWith("_TAIL_PLAIN")).toBe(true);
        expect(plainPart.output.value).toContain("truncated");
      }

      const jsonPart = findToolResultPart(secondPrompt, "c-json");
      expect(jsonPart?.output.type).toBe("text");
      if (jsonPart?.output.type === "text") {
        expect(utf8ByteLength(jsonPart.output.value)).toBeLessThanOrEqual(
          DEFAULT_TOOL_OUTPUT_MAX_BYTES,
        );
        expect(jsonPart.output.value).toContain("JSON_HEAD");
        expect(jsonPart.output.value).toContain("JSON_TAIL");
      }

      const authoredPart = findToolResultPart(secondPrompt, "c-authored");
      expect(authoredPart?.output.type).toBe("text");
      if (authoredPart?.output.type === "text") {
        expect(utf8ByteLength(authoredPart.output.value)).toBeLessThanOrEqual(
          DEFAULT_TOOL_OUTPUT_MAX_BYTES,
        );
        expect(authoredPart.output.value.startsWith("AUTHORED_HEAD_")).toBe(true);
        expect(authoredPart.output.value.endsWith("_AUTHORED_TAIL")).toBe(true);
      }

      const mcpPart = findToolResultPart(secondPrompt, "c-mcp");
      expect(mcpPart?.output.type).toBe("content");
      if (mcpPart?.output.type === "content") {
        const textCombined = mcpPart.output.value
          .filter((p) => p.type === "text")
          .map((p) => p.text)
          .join("");
        expect(utf8ByteLength(textCombined)).toBeLessThanOrEqual(DEFAULT_TOOL_OUTPUT_MAX_BYTES);
        expect(textCombined.startsWith("MCP_HEAD_")).toBe(true);
        expect(textCombined.endsWith("_MCP_TAIL")).toBe(true);
        expect(mcpPart.output.value.some((p) => p.type !== "text")).toBe(true);
      }
    } finally {
      await session.close();
    }
  });

  it("allows createToolOutputBudgetHarness to lower, raise, or disable (Infinity) the default cap additively", async () => {
    const lowerScripted = createScriptedModel([
      { toolCall: { id: "c-low", input: {}, name: "plain" } },
      "Lowered.",
    ]);
    const lowerSession = createCoreSession({
      agent: {
        defaultTools: false,
        harness: createToolOutputBudgetHarness({ maxBytes: 256 }),
        instructions: "Call.",
        model: lowerScripted.model,
        modelContextWindowTokens: 128_000,
        tools: { plain: tools.plain },
      },
      sessionId: "budget-override-lower",
      storage: memory(),
    });
    try {
      await lowerSession.send("Go.");
      const part = findToolResultPart(lowerScripted.calls[1]!.prompt, "c-low");
      expect(part?.output.type).toBe("text");
      if (part?.output.type === "text") {
        expect(utf8ByteLength(part.output.value)).toBeLessThanOrEqual(256);
        expect(part.output.value).toContain("budget 256 bytes");
      }
    } finally {
      await lowerSession.close();
    }

    const raisedScripted = createScriptedModel([
      { toolCall: { id: "c-raise", input: {}, name: "plain" } },
      "Raised.",
    ]);
    const raisedSession = createCoreSession({
      agent: {
        defaultTools: false,
        harness: createToolOutputBudgetHarness({ maxBytes: 150_000 }),
        instructions: "Call.",
        model: raisedScripted.model,
        modelContextWindowTokens: 512_000,
        tools: { plain: tools.plain },
      },
      sessionId: "budget-override-raise",
      storage: memory(),
    });
    try {
      await raisedSession.send("Go.");
      const part = findToolResultPart(raisedScripted.calls[1]!.prompt, "c-raise");
      expect(part?.output).toEqual({ type: "text", value: bigStringPayload });
    } finally {
      await raisedSession.close();
    }

    const infScripted = createScriptedModel([
      { toolCall: { id: "c-inf", input: {}, name: "plain" } },
      "Unlimited.",
    ]);
    const infSession = createCoreSession({
      agent: {
        defaultTools: false,
        harness: createToolOutputBudgetHarness({ maxBytes: Number.POSITIVE_INFINITY }),
        instructions: "Call.",
        model: infScripted.model,
        modelContextWindowTokens: 128_000,
        tools: { plain: tools.plain },
      },
      sessionId: "budget-override-infinity",
      storage: memory(),
    });
    try {
      await infSession.send("Go.");
      const part = findToolResultPart(infScripted.calls[1]!.prompt, "c-inf");
      expect(part?.output).toEqual({ type: "text", value: bigStringPayload });
    } finally {
      await infSession.close();
    }
  });

  it("disables the default tool-output budget when harness: false (extends: false) is set", async () => {
    const scripted = createScriptedModel([
      { toolCall: { id: "c-disabled", input: {}, name: "plain" } },
      "Uncapped.",
    ]);
    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness: false,
        instructions: "Call.",
        model: scripted.model,
        modelContextWindowTokens: 128_000,
        tools: { plain: tools.plain },
      },
      sessionId: "budget-extends-false",
      storage: memory(),
    });
    try {
      await session.send("Go.");
      const part = findToolResultPart(scripted.calls[1]!.prompt, "c-disabled");
      expect(part?.output).toEqual({ type: "text", value: bigStringPayload });
    } finally {
      await session.close();
    }
  });

  it("exempts eve__skill from truncation under both defaultCoreHarness and tight custom budgets while still truncating regular tools", async () => {
    const skillPayload = `SKILL_HEAD_${"s".repeat(120_000)}_SKILL_TAIL`;
    const skillAndRegularTools = {
      [SKILL_TOOL_NAME]: defineTool({
        description: "Loads authored skill instructions.",
        execute: async () => skillPayload,
        inputSchema: z.object({}),
      }),
      plain: defineTool({
        description: "Returns a large regular payload.",
        execute: async () => skillPayload,
        inputSchema: z.object({}),
      }),
    };

    const defaultScripted = createScriptedModel([
      {
        toolCalls: [
          { id: "c-skill-default", input: {}, name: SKILL_TOOL_NAME },
          { id: "c-plain-default", input: {}, name: "plain" },
        ],
      },
      "Default checked.",
    ]);
    const defaultSession = createCoreSession({
      agent: {
        defaultTools: false,
        instructions: "Call both.",
        model: defaultScripted.model,
        modelContextWindowTokens: 512_000,
        tools: skillAndRegularTools,
      },
      sessionId: "budget-exempt-skill-default",
      storage: memory(),
    });
    try {
      await defaultSession.send("Run default.");
      const prompt = defaultScripted.calls[1]!.prompt;
      const skillPart = findToolResultPart(prompt, "c-skill-default");
      expect(skillPart?.output).toEqual({ type: "text", value: skillPayload });

      const plainPart = findToolResultPart(prompt, "c-plain-default");
      expect(plainPart?.output.type).toBe("text");
      if (plainPart?.output.type === "text") {
        expect(utf8ByteLength(plainPart.output.value)).toBeLessThanOrEqual(
          DEFAULT_TOOL_OUTPUT_MAX_BYTES,
        );
        expect(plainPart.output.value).toContain("truncated");
      }
    } finally {
      await defaultSession.close();
    }

    const tightScripted = createScriptedModel([
      {
        toolCalls: [
          { id: "c-skill-tight", input: {}, name: SKILL_TOOL_NAME },
          { id: "c-plain-tight", input: {}, name: "plain" },
        ],
      },
      "Tight checked.",
    ]);
    const tightSession = createCoreSession({
      agent: {
        defaultTools: false,
        harness: createToolOutputBudgetHarness({ maxBytes: 1_000 }),
        instructions: "Call both.",
        model: tightScripted.model,
        modelContextWindowTokens: 512_000,
        tools: skillAndRegularTools,
      },
      sessionId: "budget-exempt-skill-tight",
      storage: memory(),
    });
    try {
      await tightSession.send("Run tight.");
      const prompt = tightScripted.calls[1]!.prompt;
      const skillPart = findToolResultPart(prompt, "c-skill-tight");
      expect(skillPart?.output).toEqual({ type: "text", value: skillPayload });

      const plainPart = findToolResultPart(prompt, "c-plain-tight");
      expect(plainPart?.output.type).toBe("text");
      if (plainPart?.output.type === "text") {
        expect(utf8ByteLength(plainPart.output.value)).toBeLessThanOrEqual(1_000);
        expect(plainPart.output.value).toContain("budget 1000 bytes");
      }
    } finally {
      await tightSession.close();
    }
  });
});
