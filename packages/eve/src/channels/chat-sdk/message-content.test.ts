import { describe, expect, it } from "vitest";

import { Message, parseMarkdown } from "chat";
import { messageContentOf } from "#channels/chat-sdk/message-content.js";

describe("messageContentOf", () => {
  it("notes an attachment without a download in place, keeping the other parts", () => {
    const mixed = new Message({
      attachments: [
        { name: "pasted", type: "image" },
        {
          mimeType: "application/pdf",
          name: "a.pdf",
          type: "file",
          url: "https://example.com/a.pdf",
        },
      ],
      author: {
        fullName: "Test User",
        isBot: false,
        isMe: false,
        userId: "user-1",
        userName: "alice",
      },
      formatted: parseMarkdown("see both"),
      id: "message-3",
      isMention: true,
      metadata: { dateSent: new Date("2026-01-01T00:00:00.000Z"), edited: false },
      raw: { text: "see both" },
      text: "see both",
      threadId: "test:C01:1700000000.000001",
    });

    expect(messageContentOf(mixed)).toEqual([
      { text: "see both", type: "text" },
      {
        text: "Attachment pasted was not retrieved: the platform did not provide a download for it.",
        type: "text",
      },
      expect.objectContaining({ filename: "a.pdf", type: "file" }),
    ]);
  });

  it("enforces configured uploadPolicy.maxBytes when provided", () => {
    const message = new Message({
      attachments: [
        {
          mimeType: "text/plain",
          name: "small.txt",
          size: 100,
          type: "file",
          url: "https://example.com/small.txt",
        },
        {
          mimeType: "text/plain",
          name: "large.txt",
          size: 101,
          type: "file",
          url: "https://example.com/large.txt",
        },
      ],
      author: {
        fullName: "Test User",
        isBot: false,
        isMe: false,
        userId: "user-1",
        userName: "alice",
      },
      formatted: parseMarkdown("files"),
      id: "message-4",
      isMention: true,
      metadata: { dateSent: new Date("2026-01-01T00:00:00.000Z"), edited: false },
      raw: { text: "files" },
      text: "files",
      threadId: "test:C01:1700000000.000001",
    });

    expect(messageContentOf(message, { uploadPolicy: { maxBytes: 100 } })).toEqual([
      { text: "files", type: "text" },
      expect.objectContaining({ filename: "small.txt", type: "file" }),
      {
        text: "Attachment large.txt was not retrieved: it is over the upload limit.",
        type: "text",
      },
    ]);
  });
});
