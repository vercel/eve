import type { ModelMessage } from "ai";
import { describe, expect, it } from "vitest";

import { encodeSandboxRef } from "#shared/attachments/sandbox-refs.js";
import type { EveMessage } from "#shared/eve-message.js";
import { awaitsProviderToolResult } from "#shared/provider-tool-history.js";
import {
  fromAiSdkMessage,
  fromAiSdkMessages,
  toAiSdkMessage,
  toAiSdkMessages,
} from "./message-codec.js";

describe("EveMessage <-> AI SDK ModelMessage codec", () => {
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
    const jsonRoundTripped = JSON.parse(JSON.stringify(eve)) as EveMessage[];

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

  it("maps base64, url, sandbox blob, and provider file sources plus multimodal tool results cleanly", () => {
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
            data: { openai: "file-xyz" } as never,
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
                { data: "AQID", mediaType: "image/png", type: "image-data" },
                { type: "image-url", url: "https://example.com/shot.png" },
                { fileId: "file-img-1", type: "image-file-id" },
                {
                  data: "AAAA",
                  filename: "doc.pdf",
                  mediaType: "application/pdf",
                  type: "file-data",
                },
                { type: "file-url", url: "https://example.com/doc.pdf" },
                { fileId: "file-doc-1", type: "file-id" },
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

    const eve = JSON.parse(JSON.stringify(fromAiSdkMessages(messages))) as EveMessage[];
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
          source: { id: '{"openai":"file-xyz"}', kind: "provider" },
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
        { data: { openai: "file-xyz" }, mediaType: "application/pdf", type: "file" },
      ],
      role: "user",
    });
    expect(back[1]).toEqual(messages[1]);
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

    const eve = JSON.parse(JSON.stringify(fromAiSdkMessages(messages))) as EveMessage[];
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

    const eve = JSON.parse(JSON.stringify(fromAiSdkMessages(messages))) as EveMessage[];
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

  it("translates direct EveMessage provider file IDs without JSON wrapping", () => {
    const msg: EveMessage = {
      content: [
        {
          filename: "spec.pdf",
          mediaType: "application/pdf",
          source: { id: "file-direct-123", kind: "provider" },
          type: "file",
        },
      ],
      role: "user",
    };

    const sdk = toAiSdkMessage(msg);
    expect(sdk).toEqual({
      content: [
        {
          data: "file-direct-123",
          filename: "spec.pdf",
          mediaType: "application/pdf",
          type: "file",
        },
      ],
      role: "user",
    });
    expect(fromAiSdkMessage(sdk)).toEqual({
      content: [
        {
          filename: "spec.pdf",
          mediaType: "application/pdf",
          source: { data: "file-direct-123", kind: "base64" },
          type: "file",
        },
      ],
      role: "user",
    });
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
                  mediaType: "application/pdf",
                  type: "file-url",
                  url: "https://example.com/manual.pdf",
                } as never,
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
    ) as EveMessage;
    const decoded = toAiSdkMessage(polluted);
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
    expect(decoded).toEqual({
      content: [{ kind: "custom.note", ok: 1, type: "custom" }],
      role: "assistant",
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
});
