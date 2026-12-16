import type { ModelMessage } from "ai";
import { describe, expect, it } from "vitest";

import { fromAiSdkMessages, toAiSdkMessages } from "#execution/model-port/message-codec.js";
import { encodeSandboxRef } from "#shared/attachments/sandbox-refs.js";
import { stripInlineImages } from "./strip-inline-images.js";

describe("stripInlineImages", () => {
  it("replaces user, assistant, and tool-result images with text and keeps other parts", () => {
    const ref = encodeSandboxRef({
      height: 2234,
      mediaType: "image/png",
      path: "/workspace/.eve/attachments/abc/retina.png",
      size: 1024,
      width: 3456,
    });
    const messages: ModelMessage[] = [
      {
        content: [
          { text: "Compare these.", type: "text" },
          { data: ref, mediaType: "image/png", type: "file" },
          {
            data: new Uint8Array([1]),
            filename: "thumb.png",
            mediaType: "image/png",
            type: "file",
          },
          { image: new URL("https://example.com/a.jpg"), type: "image" },
          {
            data: new Uint8Array([1]),
            filename: "report.pdf",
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
                { text: "Screenshot taken.", type: "text" },
                { data: "AAAA", mediaType: "image/png", type: "image-data" },
              ],
            },
            toolCallId: "call-1",
            toolName: "screenshot",
            type: "tool-result",
          },
        ],
        role: "tool",
      },
    ];

    expect(stripInlineImages(messages)).toEqual([
      {
        content: [
          { text: "Compare these.", type: "text" },
          {
            text: "Omitted image /workspace/.eve/attachments/abc/retina.png (image/png): rejected by the model provider.",
            type: "text",
          },
          {
            text: "Omitted image thumb.png (image/png): rejected by the model provider.",
            type: "text",
          },
          { text: "Omitted image file (image): rejected by the model provider.", type: "text" },
          messages[0]!.content[4],
        ],
        role: "user",
      },
      {
        content: [
          {
            output: {
              type: "content",
              value: [
                { text: "Screenshot taken.", type: "text" },
                {
                  text: "Omitted image file (image/png): rejected by the model provider.",
                  type: "text",
                },
              ],
            },
            toolCallId: "call-1",
            toolName: "screenshot",
            type: "tool-result",
          },
        ],
        role: "tool",
      },
    ]);
  });

  it("returns messages without images unchanged", () => {
    const messages: ModelMessage[] = [
      { content: "Hello.", role: "user" },
      { content: [{ text: "Hi.", type: "text" }], role: "assistant" },
    ];
    const stripped = stripInlineImages(messages);
    expect(stripped[0]).toBe(messages[0]);
    expect(stripped[1]).toBe(messages[1]);
  });

  it("strips canonical EveMessage sandbox blobs, provider-opaque images, and content tool results", () => {
    const ref = encodeSandboxRef({
      mediaType: "image/png",
      path: "/workspace/shot.png",
      size: 512,
    });
    const sdkMessages: ModelMessage[] = [
      {
        content: [
          { data: ref, mediaType: "image/png", type: "file" },
          {
            data: ref,
            mediaType: "image/png",
            providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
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
                { text: "Captured", type: "text" },
                { data: "AQID", mediaType: "image/png", type: "image-data" },
              ],
            },
            toolCallId: "c1",
            toolName: "shot",
            type: "tool-result",
          },
          {
            output: {
              type: "content",
              value: [
                { text: "Captured", type: "text" },
                { data: "AQID", mediaType: "image/png", type: "image-data" },
              ],
            },
            providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
            toolCallId: "c2",
            toolName: "shot_cached",
            type: "tool-result",
          },
        ],
        role: "tool",
      },
    ];

    const stripped = stripInlineImages(fromAiSdkMessages(sdkMessages));
    expect(stripped[0]).toEqual({
      content: [
        {
          text: "Omitted image /workspace/shot.png (image/png): rejected by the model provider.",
          type: "text",
        },
        {
          text: "Omitted image /workspace/shot.png (image/png): rejected by the model provider.",
          type: "text",
        },
      ],
      role: "user",
    });
    expect(stripped[1]?.role).toBe("tool");
    expect(toAiSdkMessages([stripped[1]!])).toEqual([
      {
        content: [
          {
            output: {
              type: "content",
              value: [
                { text: "Captured", type: "text" },
                {
                  text: "Omitted image file (image/png): rejected by the model provider.",
                  type: "text",
                },
              ],
            },
            toolCallId: "c1",
            toolName: "shot",
            type: "tool-result",
          },
          {
            output: {
              type: "content",
              value: [
                { text: "Captured", type: "text" },
                {
                  text: "Omitted image file (image/png): rejected by the model provider.",
                  type: "text",
                },
              ],
            },
            providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
            toolCallId: "c2",
            toolName: "shot_cached",
            type: "tool-result",
          },
        ],
        role: "tool",
      },
    ]);
  });
});
