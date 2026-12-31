import { generateText, type ModelMessage } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";

import { createCoreSession, memory } from "#embed/core-session.js";
import { moveToolResultFilesToUserMessages } from "#execution/model-port/call/request.js";
import { encodeSandboxRef } from "#shared/attachments/sandbox-refs.js";
import { isInjectedMessage, type EveModelMessage } from "#shared/eve-message.js";
import { defineHarness } from "#shared/harness-definition.js";
import { isModelCallError } from "#shared/model-error.js";
import { awaitsProviderToolResult } from "#shared/provider-tool-history.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import {
  foldCompactionSummaryMessages,
  fromAiSdkMessage,
  fromAiSdkMessages,
  toAiSdkMessage,
  toAiSdkMessages,
} from "./message-codec.js";

describe("EveModelMessage <-> AI SDK ModelMessage codec", () => {
  it("round-trips all 4 roles, user kind/metadata, text, reasoning with signature, tool-call, and tool-result variants", () => {
    const messages: ModelMessage[] = [
      { content: "You are concise.", role: "system" },
      {
        content: "Review the release brief.",
        kind: "user",
        metadata: { "eve.turnId": "turn_1" },
        role: "user",
      } as ModelMessage,
      {
        content: [
          {
            providerOptions: { anthropic: { signature: "sig-abc" } },
            text: "Checking the diff first.",
            type: "reasoning",
          },
          { text: "Let me look that up.", type: "text" },
          {
            input: { query: "release" },
            providerExecuted: false,
            toolCallId: "call_1",
            toolName: "search",
            type: "tool-call",
          },
          {
            input: { q: "eve" },
            providerExecuted: true,
            toolCallId: "srv_1",
            toolName: "web_search",
            type: "tool-call",
          },
          {
            output: { type: "json", value: { hits: 2 } },
            toolCallId: "srv_1",
            toolName: "web_search",
            type: "tool-result",
          },
        ],
        role: "assistant",
      },
      {
        content: [
          {
            output: { type: "text", value: "Found 3 items." },
            toolCallId: "call_1",
            toolName: "search",
            type: "tool-result",
          },
          {
            output: { type: "json", value: { ok: true, count: 3 } },
            toolCallId: "call_2",
            toolName: "metrics",
            type: "tool-result",
          },
          {
            output: { type: "error-text", value: "Timeout" },
            toolCallId: "call_3",
            toolName: "fetch",
            type: "tool-result",
          },
          {
            output: { type: "error-json", value: { code: "E_PERM" } },
            toolCallId: "call_4",
            toolName: "deploy",
            type: "tool-result",
          },
          {
            output: { reason: "User rejected.", type: "execution-denied" },
            toolCallId: "call_5",
            toolName: "delete",
            type: "tool-result",
          },
        ],
        role: "tool",
      },
    ];

    const eve = fromAiSdkMessages(messages);
    const jsonRoundTripped = JSON.parse(JSON.stringify(eve)) as EveModelMessage[];

    expect(jsonRoundTripped[1]).toEqual({
      content: "Review the release brief.",
      kind: "user",
      metadata: { "eve.turnId": "turn_1" },
      role: "user",
    });
    expect(jsonRoundTripped[2]).toEqual({
      content: [
        { signature: "sig-abc", text: "Checking the diff first.", type: "reasoning" },
        { text: "Let me look that up.", type: "text" },
        {
          callId: "call_1",
          input: { query: "release" },
          providerExecuted: false,
          toolName: "search",
          type: "tool-call",
        },
        {
          callId: "srv_1",
          input: { q: "eve" },
          providerExecuted: true,
          toolName: "web_search",
          type: "tool-call",
        },
        {
          callId: "srv_1",
          output: { hits: 2 },
          toolName: "web_search",
          type: "tool-result",
        },
      ],
      role: "assistant",
    });
    expect(jsonRoundTripped[3]).toEqual({
      content: [
        { callId: "call_1", output: "Found 3 items.", toolName: "search", type: "tool-result" },
        {
          callId: "call_2",
          output: { count: 3, ok: true },
          toolName: "metrics",
          type: "tool-result",
        },
        {
          callId: "call_3",
          isError: true,
          output: "Timeout",
          toolName: "fetch",
          type: "tool-result",
        },
        {
          callId: "call_4",
          isError: true,
          output: { code: "E_PERM" },
          toolName: "deploy",
          type: "tool-result",
        },
        {
          callId: "call_5",
          isError: true,
          output: "User rejected.",
          outputKind: "execution-denied",
          toolName: "delete",
          type: "tool-result",
        },
      ],
      role: "tool",
    });

    expect(toAiSdkMessages(jsonRoundTripped)).toEqual(messages);
  });

  it("maps base64, url, sandbox blob, and provider reference file sources plus multimodal tool results cleanly", () => {
    const sandboxRef = encodeSandboxRef({
      mediaType: "image/png",
      path: "/workspace/chart.png",
      size: 512,
    });
    const messages: ModelMessage[] = [
      {
        content: [
          {
            data: new Uint8Array([1, 2, 3]),
            filename: "bytes.bin",
            mediaType: "application/octet-stream",
            type: "file",
          },
          {
            data: new URL("https://example.com/report.pdf"),
            filename: "report.pdf",
            mediaType: "application/pdf",
            type: "file",
          },
          { data: sandboxRef, mediaType: "image/png", type: "file" },
          {
            image: new URL("https://example.com/photo.jpg"),
            mediaType: "image/jpeg",
            type: "image",
          },
          {
            data: { anthropic: "file_anth", openai: "file-xyz" } as never,
            mediaType: "application/pdf",
            type: "file",
          },
        ],
        role: "user",
      },
      {
        content: [
          {
            output: {
              type: "content",
              value: [
                { text: "Screenshot captured.", type: "text" },
                {
                  data: { data: "AQID", type: "data" },
                  mediaType: "image/png",
                  type: "file",
                },
                {
                  data: { type: "url", url: new URL("https://example.com/shot.png") },
                  mediaType: "image/png",
                  type: "file",
                },
                {
                  data: { type: "url", url: sandboxRef },
                  filename: "chart.png",
                  mediaType: "image/png",
                  type: "file",
                },
                {
                  data: {
                    reference: { anthropic: "file_img_a", openai: "file-img-1" },
                    type: "reference",
                  },
                  mediaType: "image/png",
                  type: "file",
                },
                {
                  data: { data: "AAAA", type: "data" },
                  filename: "doc.pdf",
                  mediaType: "application/pdf",
                  type: "file",
                },
                {
                  data: { type: "url", url: new URL("https://example.com/doc.pdf") },
                  mediaType: "application/pdf",
                  type: "file",
                },
              ],
            },
            toolCallId: "call_mm",
            toolName: "screenshot",
            type: "tool-result",
          },
        ],
        role: "tool",
      },
    ];

    const eve = JSON.parse(JSON.stringify(fromAiSdkMessages(messages))) as EveModelMessage[];
    expect(eve[0]).toEqual({
      content: [
        {
          filename: "bytes.bin",
          mediaType: "application/octet-stream",
          source: { data: "AQID", kind: "base64" },
          type: "file",
        },
        {
          filename: "report.pdf",
          mediaType: "application/pdf",
          source: { kind: "url", url: "https://example.com/report.pdf" },
          type: "file",
        },
        {
          mediaType: "image/png",
          source: { kind: "blob", ref: sandboxRef.href },
          type: "file",
        },
        {
          mediaType: "image/jpeg",
          source: { kind: "url", url: "https://example.com/photo.jpg" },
          type: "file",
        },
        {
          mediaType: "application/pdf",
          source: {
            kind: "provider",
            references: { anthropic: "file_anth", openai: "file-xyz" },
          },
          type: "file",
        },
      ],
      role: "user",
    });

    const back = toAiSdkMessages(eve);
    expect(back[0]).toEqual({
      content: [
        {
          data: "AQID",
          filename: "bytes.bin",
          mediaType: "application/octet-stream",
          type: "file",
        },
        {
          data: new URL("https://example.com/report.pdf"),
          filename: "report.pdf",
          mediaType: "application/pdf",
          type: "file",
        },
        { data: new URL(sandboxRef.href), mediaType: "image/png", type: "file" },
        { data: new URL("https://example.com/photo.jpg"), mediaType: "image/jpeg", type: "file" },
        {
          data: { reference: { anthropic: "file_anth", openai: "file-xyz" }, type: "reference" },
          mediaType: "application/pdf",
          type: "file",
        },
      ],
      role: "user",
    });
    expect(back[1]).toEqual(messages[1]);
    expect(fromAiSdkMessages(back)).toEqual(eve);
  });

  it("preserves provider-opaque parts (OpenAI compaction record, encrypted reasoning, custom blocks, and message providerOptions) losslessly", () => {
    const messages: ModelMessage[] = [
      {
        content: "Cached system prompt.",
        providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
        role: "system",
      },
      {
        content: [
          {
            providerOptions: {
              openai: { itemId: "rs_1", reasoningEncryptedContent: "enc-payload" },
            },
            text: "",
            type: "reasoning",
          },
          {
            kind: "openai.compaction",
            providerOptions: { openai: { encryptedContent: "cmp-payload", itemId: "cmp_1" } },
            type: "custom",
          } as never,
          { text: "Summary complete.", type: "text" },
        ],
        providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
        role: "assistant",
      },
    ];

    const eve = JSON.parse(JSON.stringify(fromAiSdkMessages(messages))) as EveModelMessage[];
    expect(eve[0]?.role).toBe("system");
    expect(eve[1]?.role).toBe("assistant");
    const parts = eve[1]!.content;
    expect(Array.isArray(parts)).toBe(true);
    if (Array.isArray(parts)) {
      expect(parts[0]).toMatchObject({ provider: "openai", type: "provider-opaque" });
      expect(parts[1]).toMatchObject({
        kind: "openai.compaction",
        provider: "openai",
        type: "provider-opaque",
      });
      expect(parts[2]).toEqual({ text: "Summary complete.", type: "text" });
    }
    expect(toAiSdkMessages(eve)).toEqual(messages);
  });

  it("tags signed Anthropic compaction blocks with kind: anthropic.compaction and round-trips losslessly", () => {
    const messages: ModelMessage[] = [
      {
        content: [
          {
            providerOptions: { anthropic: { signature: "sig_1", type: "compaction" } },
            text: "Summary of earlier turns.",
            type: "text",
          },
        ],
        role: "assistant",
      },
    ];

    const eve = JSON.parse(JSON.stringify(fromAiSdkMessages(messages))) as EveModelMessage[];
    expect(eve).toEqual([
      {
        content: [
          {
            kind: "anthropic.compaction",
            payload: {
              providerOptions: { anthropic: { signature: "sig_1", type: "compaction" } },
              text: "Summary of earlier turns.",
              type: "text",
            },
            provider: "anthropic",
            type: "provider-opaque",
          },
        ],
        role: "assistant",
      },
    ]);
    expect(toAiSdkMessages(eve)).toEqual(messages);
  });

  it("round-trips provider file references as tagged references without base64 interpretation and preserves legacy string fileIds without guessing provider", () => {
    const direct: EveModelMessage = {
      content: [
        {
          filename: "spec.pdf",
          mediaType: "application/pdf",
          source: { kind: "provider", references: { openai: "file-direct-123" } },
          type: "file",
        },
      ],
      role: "user",
    };

    const sdk = toAiSdkMessage(direct);
    expect(sdk).toEqual({
      content: [
        {
          data: { reference: { openai: "file-direct-123" }, type: "reference" },
          filename: "spec.pdf",
          mediaType: "application/pdf",
          type: "file",
        },
      ],
      role: "user",
    });
    expect(fromAiSdkMessage(sdk)).toEqual(direct);

    const legacyToolMsg: ModelMessage = {
      content: [
        {
          output: {
            type: "content",
            value: [
              { fileId: "file-img-1", type: "image-file-id" },
              { fileId: "file-doc-1", type: "file-id" },
              { fileId: { openai: "file-map-1" }, type: "file-id" },
              { providerReference: { anthropic: "file_ref_1" }, type: "file-reference" },
              { providerReference: { google: "files/img-2" }, type: "image-file-reference" },
            ],
          },
          toolCallId: "call_legacy_refs",
          toolName: "read_refs",
          type: "tool-result",
        },
      ],
      role: "tool",
    };

    const eve = fromAiSdkMessage(legacyToolMsg);
    expect(eve).toEqual({
      content: [
        {
          callId: "call_legacy_refs",
          output: [
            {
              payload: { fileId: "file-img-1", type: "image-file-id" },
              provider: "ai-sdk",
              type: "provider-opaque",
            },
            {
              payload: { fileId: "file-doc-1", type: "file-id" },
              provider: "ai-sdk",
              type: "provider-opaque",
            },
            {
              mediaType: "application/octet-stream",
              source: { kind: "provider", references: { openai: "file-map-1" } },
              type: "file",
            },
            {
              mediaType: "application/octet-stream",
              source: { kind: "provider", references: { anthropic: "file_ref_1" } },
              type: "file",
            },
            {
              mediaType: "image/*",
              source: { kind: "provider", references: { google: "files/img-2" } },
              type: "file",
            },
          ],
          outputKind: "content",
          toolName: "read_refs",
          type: "tool-result",
        },
      ],
      role: "tool",
    });

    const encodedLegacy = toAiSdkMessage(eve);
    expect(encodedLegacy).toEqual({
      content: [
        {
          output: {
            type: "content",
            value: [
              { fileId: "file-img-1", type: "image-file-id" },
              { fileId: "file-doc-1", type: "file-id" },
              {
                data: { reference: { openai: "file-map-1" }, type: "reference" },
                mediaType: "application/octet-stream",
                type: "file",
              },
              {
                data: { reference: { anthropic: "file_ref_1" }, type: "reference" },
                mediaType: "application/octet-stream",
                type: "file",
              },
              {
                data: { reference: { google: "files/img-2" }, type: "reference" },
                mediaType: "image/*",
                type: "file",
              },
            ],
          },
          toolCallId: "call_legacy_refs",
          toolName: "read_refs",
          type: "tool-result",
        },
      ],
      role: "tool",
    });
    expect(fromAiSdkMessage(encodedLegacy)).toEqual(eve);
  });

  it("is idempotent on JSON tool outputs shaped like internal tags and preserves output.providerOptions and file-url.mediaType", () => {
    const messages: ModelMessage[] = [
      {
        content: [
          {
            output: { type: "json", value: { type: "json", value: 1 } },
            toolCallId: "c1",
            toolName: "nested_json",
            type: "tool-result",
          },
          {
            output: {
              type: "json",
              value: { parts: [{ text: "hi", type: "text" }], type: "content" },
            },
            toolCallId: "c2",
            toolName: "looks_like_content",
            type: "tool-result",
          },
          {
            output: {
              providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
              type: "text",
              value: "cached output",
            } as never,
            toolCallId: "c3",
            toolName: "cached_tool",
            type: "tool-result",
          },
          {
            output: {
              type: "content",
              value: [
                {
                  data: { type: "url", url: new URL("https://example.com/manual.pdf") },
                  mediaType: "application/pdf",
                  type: "file",
                },
              ],
            },
            toolCallId: "c4",
            toolName: "read_doc",
            type: "tool-result",
          },
        ],
        role: "tool",
      },
    ];

    const first = fromAiSdkMessages(messages);
    const back = toAiSdkMessages(first);
    expect(back).toEqual(messages);
    expect(fromAiSdkMessages(back)).toEqual(first);
  });

  it("rejects forbidden URL schemes and strips prototype-pollution keys during codec round-trip", () => {
    expect(() =>
      toAiSdkMessage({
        content: [
          {
            mediaType: "text/plain",
            source: { kind: "url", url: "file:///etc/passwd" },
            type: "file",
          },
        ],
        role: "user",
      }),
    ).toThrow('Unsupported file URL protocol "file:"');

    const polluted = JSON.parse(
      '{"role":"assistant","content":[{"type":"provider-opaque","provider":"custom","payload":{"type":"custom","kind":"custom.note","__proto__":{"polluted":true},"ok":1}}]}',
    ) as EveModelMessage;
    const decoded = toAiSdkMessage(polluted);
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
    expect(decoded).toEqual({
      content: [{ kind: "custom.note", ok: 1, type: "custom" }],
      role: "assistant",
    });

    const pollutedRef = JSON.parse(
      '{"role":"user","content":[{"type":"file","mediaType":"application/pdf","source":{"kind":"provider","references":{"__proto__":"bad","openai":"file-safe"}}}]}',
    ) as EveModelMessage;
    expect(toAiSdkMessage(pollutedRef)).toEqual({
      content: [
        {
          data: { reference: { openai: "file-safe" }, type: "reference" },
          mediaType: "application/pdf",
          type: "file",
        },
      ],
      role: "user",
    });
  });

  it("preserves awaitsProviderToolResult detection across canonical and provider-opaque tool parts", () => {
    const pendingOpaque: ModelMessage[] = [
      {
        content: [
          {
            input: { q: "eve" },
            providerExecuted: true,
            providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
            toolCallId: "srv_opaque",
            toolName: "web_search",
            type: "tool-call",
          },
          { input: {}, toolCallId: "local_1", toolName: "ping", type: "tool-call" },
        ],
        role: "assistant",
      },
      {
        content: [
          {
            output: { type: "text", value: "pong" },
            toolCallId: "local_1",
            toolName: "ping",
            type: "tool-result",
          },
        ],
        role: "tool",
      },
    ];
    expect(awaitsProviderToolResult(fromAiSdkMessages(pendingOpaque))).toBe(true);

    const answeredByOpaque: ModelMessage[] = [
      {
        content: [
          {
            input: { q: "eve" },
            providerExecuted: true,
            toolCallId: "srv_1",
            toolName: "web_search",
            type: "tool-call",
          },
          {
            output: { type: "text", value: "hits" },
            providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
            toolCallId: "srv_1",
            toolName: "web_search",
            type: "tool-result",
          },
        ],
        role: "assistant",
      },
      {
        content: [
          {
            output: { type: "text", value: "done" },
            toolCallId: "local_1",
            toolName: "ping",
            type: "tool-result",
          },
        ],
        role: "tool",
      },
    ];
    expect(awaitsProviderToolResult(fromAiSdkMessages(answeredByOpaque))).toBe(false);
  });

  it("rejects empty or invalid provider file references early with structured request_rejected error", () => {
    const invalidReferences: readonly Readonly<Record<string, string>>[] = [{}, { openai: "" }];
    for (const references of invalidReferences) {
      let caught: unknown;
      try {
        toAiSdkMessage({
          content: [
            {
              mediaType: "application/pdf",
              source: { kind: "provider", references },
              type: "file",
            },
          ],
          role: "user",
        });
      } catch (error) {
        caught = error;
      }
      expect(isModelCallError(caught)).toBe(true);
      if (isModelCallError(caught)) {
        expect(caught.retryable).toBe(false);
        expect(caught.reason).toEqual({ kind: "request_rejected" });
      }
    }
  });

  it("converts encoded provider references and multimodal tool results through real AI SDK prompt conversion and media relocation", async () => {
    const model = new MockLanguageModelV4({
      doGenerate: async () => ({
        content: [{ text: "ok", type: "text" }],
        finishReason: { raw: "stop", unified: "stop" },
        usage: {
          inputTokens: { cacheRead: 0, cacheWrite: 0, noCache: 1, total: 1 },
          outputTokens: { reasoning: 0, text: 1, total: 1 },
        },
        warnings: [],
      }),
      modelId: "gpt-5",
      provider: "openai.responses",
    });

    const eveMessages: EveModelMessage[] = [
      {
        content: [
          {
            filename: "brief.pdf",
            mediaType: "application/pdf",
            source: { kind: "provider", references: { openai: "file-brief-1" } },
            type: "file",
          },
        ],
        role: "user",
      },
      {
        content: [{ callId: "c1", input: {}, toolName: "capture", type: "tool-call" }],
        role: "assistant",
      },
      {
        content: [
          {
            callId: "c1",
            output: [
              { text: "Captured", type: "text" },
              {
                filename: "shot.png",
                mediaType: "image/png",
                source: { data: "AQID", kind: "base64" },
                type: "file",
              },
              {
                mediaType: "application/pdf",
                source: { kind: "provider", references: { openai: "file-tool-2" } },
                type: "file",
              },
            ],
            outputKind: "content",
            toolName: "capture",
            type: "tool-result",
          },
        ],
        role: "tool",
      },
    ];

    const encoded = toAiSdkMessages(eveMessages);
    await generateText({ messages: encoded, model });

    const prompt = model.doGenerateCalls[0]?.prompt;
    expect(prompt).toBeDefined();
    expect(prompt?.[0]).toEqual({
      content: [
        {
          data: { reference: { openai: "file-brief-1" }, type: "reference" },
          filename: "brief.pdf",
          mediaType: "application/pdf",
          providerOptions: undefined,
          type: "file",
        },
      ],
      providerOptions: undefined,
      role: "user",
    });
    expect(prompt?.[2]).toEqual({
      content: [
        {
          output: {
            type: "content",
            value: [
              { providerOptions: undefined, text: "Captured", type: "text" },
              {
                data: { data: "AQID", type: "data" },
                filename: "shot.png",
                mediaType: "image/png",
                providerOptions: undefined,
                type: "file",
              },
              {
                data: { reference: { openai: "file-tool-2" }, type: "reference" },
                filename: undefined,
                mediaType: "application/pdf",
                providerOptions: undefined,
                type: "file",
              },
            ],
          },
          providerOptions: undefined,
          toolCallId: "c1",
          toolName: "capture",
          type: "tool-result",
        },
      ],
      role: "tool",
    });

    const relocated = moveToolResultFilesToUserMessages(encoded);
    expect(relocated).toHaveLength(4);
    expect(relocated[3]?.role).toBe("user");
    expect(Array.isArray(relocated[3]?.content)).toBe(true);
    if (Array.isArray(relocated[3]?.content)) {
      expect(relocated[3].content).toHaveLength(3);
      expect(relocated[3].content[1]).toEqual({
        data: { data: "AQID", type: "data" },
        filename: "shot.png",
        mediaType: "image/png",
        type: "file",
      });
      expect(relocated[3].content[2]).toEqual({
        data: { reference: { openai: "file-tool-2" }, type: "reference" },
        mediaType: "application/pdf",
        type: "file",
      });
    }
  });

  it("round-trips custom kind, runtime-owned injected origin, and summary across all 4 roles and filters injected messages from conversation history", () => {
    const messages: EveModelMessage[] = [
      {
        content: "Workspace rule",
        kind: "policy",
        origin: "injected",
        role: "system",
        summary: true,
      },
      {
        content: "cwd: /workspace",
        kind: "environment",
        origin: "injected",
        role: "user",
      },
      {
        content: "Injected user-kind note",
        kind: "user",
        origin: "injected",
        role: "user",
      },
      {
        content: "Real user turn",
        kind: "user",
        role: "user",
      },
      {
        content: "Prior summary",
        kind: "compaction",
        origin: "injected",
        role: "assistant",
        summary: true,
      },
      {
        content: "Real assistant reply",
        role: "assistant",
      },
      {
        content: [{ callId: "c1", output: "ok", toolName: "ping", type: "tool-result" }],
        kind: "synthetic",
        origin: "injected",
        role: "tool",
        summary: true,
      },
    ];

    const sdk = toAiSdkMessages(messages);
    expect(sdk[1]).toEqual({
      content: "cwd: /workspace",
      kind: "context.instruction",
      metadata: { "eve.kind": "environment", "eve.origin": "injected" },
      role: "user",
    });
    expect(sdk[2]).toEqual({
      content: "Injected user-kind note",
      kind: "user",
      metadata: { "eve.origin": "injected" },
      role: "user",
    });
    expect(fromAiSdkMessages(sdk)).toEqual(messages);

    expect(messages.map(isInjectedMessage)).toEqual([true, true, true, false, true, false, true]);
    expect(
      messages.filter((m) => !isInjectedMessage(m) && (m.role !== "user" || m.kind === "user")),
    ).toEqual([
      { content: "Real user turn", kind: "user", role: "user" },
      { content: "Real assistant reply", role: "assistant" },
    ]);
  });

  it("preserves raw eve-blob:// strings as blob refs without widening url protocols", () => {
    const blobUri =
      "eve-blob://attachment/session-1/eve-blob-01j00000000000000000000000?bytes=4&sha256=deadbeef";
    const spilledUser: ModelMessage = {
      content: [
        {
          data: blobUri,
          filename: "report.pdf",
          mediaType: "application/pdf",
          type: "file",
        },
      ],
      role: "user",
    };

    const eve = fromAiSdkMessage(spilledUser);
    expect(eve).toEqual({
      content: [
        {
          filename: "report.pdf",
          mediaType: "application/pdf",
          source: { kind: "blob", ref: blobUri },
          type: "file",
        },
      ],
      role: "user",
    });
    expect(toAiSdkMessage(eve)).toEqual(spilledUser);

    expect(() =>
      toAiSdkMessage({
        content: [
          {
            mediaType: "application/pdf",
            source: { kind: "url", url: blobUri },
            type: "file",
          },
        ],
        role: "user",
      }),
    ).toThrow(/Unsupported file URL protocol "eve-blob:"/);
  });

  it("classifies eve-blob:// image-url and file-url tool content as blob refs", () => {
    const blobUri =
      "eve-blob://attachment/session-1/eve-blob-01j00000000000000000000000?bytes=4&sha256=deadbeef";
    const toolResult: ModelMessage = {
      content: [
        {
          output: {
            type: "content",
            value: [
              { type: "image-url", url: blobUri },
              { mediaType: "application/pdf", type: "file-url", url: blobUri },
            ],
          },
          toolCallId: "call_1",
          toolName: "inspect",
          type: "tool-result",
        },
      ],
      role: "tool",
    };

    expect(fromAiSdkMessage(toolResult)).toEqual({
      content: [
        {
          output: [
            { mediaType: "image/*", source: { kind: "blob", ref: blobUri }, type: "file" },
            {
              mediaType: "application/pdf",
              source: { kind: "blob", ref: blobUri },
              type: "file",
            },
          ],
          callId: "call_1",
          outputKind: "content",
          toolName: "inspect",
          type: "tool-result",
        },
      ],
      role: "tool",
    });
  });

  it("round-trips an eve-blob:// file inside tool-result content as a blob-ref url, not base64 data", () => {
    const blobUri =
      "eve-blob://attachment/session-1/eve-blob-01j00000000000000000000000?bytes=4&sha256=deadbeef";
    const eve: EveModelMessage = {
      content: [
        {
          callId: "call_1",
          output: [
            {
              filename: "chart.png",
              mediaType: "image/png",
              source: { kind: "blob", ref: blobUri },
              type: "file",
            },
          ],
          outputKind: "content",
          toolName: "screenshot",
          type: "tool-result",
        },
      ],
      role: "tool",
    };

    const sdk = toAiSdkMessage(eve);
    expect(
      (sdk.content as { output: { type: "content"; value: { data: unknown }[] } }[])[0]?.output
        ?.value?.[0]?.data,
    ).toEqual({ type: "url", url: new URL(blobUri) });

    expect(fromAiSdkMessage(sdk)).toEqual(eve);
  });

  it("folds leading context.compaction onto an immediately following user message on wire projection without altering default round-trip", () => {
    const filePart = {
      filename: "diagram.png",
      mediaType: "image/png",
      source: { data: "AQID", kind: "base64" as const },
      type: "file" as const,
    };
    const messages: EveModelMessage[] = [
      {
        content: "Compacted summary of earlier work.",
        kind: "context.compaction",
        metadata: { compactionSource: "custom" },
        role: "user",
        summary: true,
      },
      {
        content: [{ text: "Continue with this diagram.", type: "text" }, filePart],
        kind: "user",
        metadata: { "eve.turn": "turn_2" },
        role: "user",
      },
      { content: "Acknowledged.", role: "assistant" },
    ];

    const durable = toAiSdkMessages(messages);
    expect(durable).toHaveLength(3);
    expect(durable[0]).toMatchObject({
      content: "Compacted summary of earlier work.",
      kind: "context.compaction",
      role: "user",
      summary: true,
    });

    const wire = toAiSdkMessages(messages, { foldCompactionSummary: true });
    expect(wire).toHaveLength(2);
    expect(wire[0]).toEqual({
      content: [
        { text: "Compacted summary of earlier work.", type: "text" },
        { text: "Continue with this diagram.", type: "text" },
        {
          data: "AQID",
          filename: "diagram.png",
          mediaType: "image/png",
          type: "file",
        },
      ],
      kind: "user",
      metadata: { compactionSource: "custom", "eve.turn": "turn_2" },
      role: "user",
    });
    expect(wire[1]).toEqual({ content: "Acknowledged.", role: "assistant" });
  });

  it("leaves non-compaction adjacent user turns and compaction followed by assistant untouched", () => {
    const adjacentNormal: ModelMessage[] = [
      { content: "Brief", kind: "context.instruction", role: "user" } as ModelMessage,
      { content: "Question", kind: "user", role: "user" } as ModelMessage,
    ];
    expect(foldCompactionSummaryMessages(adjacentNormal)).toEqual(adjacentNormal);

    const compactionThenAssistant: ModelMessage[] = [
      { content: "Summary", kind: "context.compaction", role: "user" } as ModelMessage,
      { content: "Previous reply", role: "assistant" },
      { content: "Next question", kind: "user", role: "user" } as ModelMessage,
    ];
    expect(foldCompactionSummaryMessages(compactionThenAssistant)).toEqual(compactionThenAssistant);

    const trailingCompaction: ModelMessage[] = [
      { content: "Hello", kind: "user", role: "user" } as ModelMessage,
      { content: "Reply", role: "assistant" },
      { content: "Summarize.", kind: "context.compaction", role: "user" } as ModelMessage,
    ];
    expect(foldCompactionSummaryMessages(trailingCompaction)).toEqual(trailingCompaction);
  });

  it("folds leading context.compaction onto the first kept user message on the wire while keeping durable history pure", async () => {
    const seenHistoryShapes: Array<readonly string[]> = [];
    const scripted = createScriptedModel(["First reply.", "Second reply."]);
    const session = createCoreSession({
      agent: {
        harness: defineHarness({
          compact: async (ctx) => {
            const history = await ctx.getHistory();
            seenHistoryShapes.push(
              history.map((m) => (m.role === "user" ? `user:${m.kind ?? ""}` : m.role)),
            );
            if (!ctx.requested) return undefined;
            const keptUser = history.find((m) => m.role === "user" && m.kind === "user");
            return [
              {
                content: "Compacted summary.",
                kind: "context.compaction",
                role: "user",
                summary: true,
              },
              ...(keptUser ? [keptUser] : []),
            ];
          },
        }),
        model: scripted.model,
      },
      storage: memory(),
    });

    await session.send("Original request.");
    await session.compact();
    await session.send("Follow-up question.");

    expect(seenHistoryShapes.at(-1)).toEqual(["user:context.compaction", "user:user", "user:user"]);
    const secondCallPrompt = scripted.calls[1]!.prompt;
    const nonSystem = secondCallPrompt.filter((m) => m.role !== "system");
    expect(nonSystem[0]).toEqual({
      content: [
        { text: "Compacted summary.", type: "text" },
        { text: "Original request.", type: "text" },
      ],
      role: "user",
    });
    expect(nonSystem.some((m) => m.role === "assistant")).toBe(false);
  });

  it("does not fold non-user framework messages into context.compaction summaries", () => {
    const messages = [
      toAiSdkMessage({
        content: "Compacted summary.",
        kind: "context.compaction",
        role: "user",
        summary: true,
      }),
      toAiSdkMessage({
        content: "Client context: page=/settings",
        kind: "context.instruction",
        role: "user",
      }),
      toAiSdkMessage({ content: "State snapshot", kind: "context.state", role: "user" }),
      toAiSdkMessage({ content: "Loaded memory", kind: "memory.load", role: "user" }),
      toAiSdkMessage({ content: "Actual user prompt", kind: "user", role: "user" }),
    ];

    const folded = foldCompactionSummaryMessages(messages).map(fromAiSdkMessage);

    expect(folded).toHaveLength(5);
    expect(folded[0]).toMatchObject({ content: "Compacted summary.", kind: "context.compaction" });
    expect(folded[1]).toMatchObject({
      content: "Client context: page=/settings",
      kind: "context.instruction",
    });
    expect(folded[2]).toMatchObject({ content: "State snapshot", kind: "context.state" });
    expect(folded[3]).toMatchObject({ content: "Loaded memory", kind: "memory.load" });
    expect(folded[4]).toMatchObject({ content: "Actual user prompt", kind: "user" });
  });

  it("deep-freezes decoded messages, caches frozen round-trips, and avoids stale cache hits on mutable caller objects", () => {
    const sdk: ModelMessage = { content: [{ text: "hello", type: "text" }], role: "user" };
    const decodedFirst = fromAiSdkMessage(sdk);
    expect(Object.isFrozen(decodedFirst)).toBe(true);
    expect(Object.isFrozen(decodedFirst.content)).toBe(true);
    expect(Object.isFrozen((decodedFirst.content as readonly unknown[])[0])).toBe(true);
    expect(fromAiSdkMessage(sdk)).toBe(decodedFirst);
    expect(fromAiSdkMessages([sdk])[0]).toBe(decodedFirst);

    const encodedFirst = toAiSdkMessage(decodedFirst);
    expect(Object.isFrozen(encodedFirst)).toBe(true);
    expect(toAiSdkMessage(decodedFirst)).toBe(encodedFirst);
    expect(toAiSdkMessages([decodedFirst])[0]).toBe(encodedFirst);
    expect(encodedFirst).not.toBe(sdk);

    const mutable: { content: string; role: "user" } = { content: "first", role: "user" };
    expect(toAiSdkMessage(mutable).content).toBe("first");
    mutable.content = "mutated";
    expect(toAiSdkMessage(mutable).content).toBe("mutated");
  });

  it("round-trips delegated message origin while preserving user kind", () => {
    const sdk = {
      content: "Inspect https://delegated.example/doc",
      kind: "user",
      metadata: { "eve.origin": "delegated" },
      role: "user",
    } as ModelMessage;
    const decoded = fromAiSdkMessage(sdk);
    expect(decoded).toMatchObject({
      content: "Inspect https://delegated.example/doc",
      kind: "user",
      origin: "delegated",
      role: "user",
    });
    expect(toAiSdkMessage(decoded)).toMatchObject({
      content: "Inspect https://delegated.example/doc",
      kind: "user",
      metadata: { "eve.origin": "delegated" },
      role: "user",
    });
  });
});
