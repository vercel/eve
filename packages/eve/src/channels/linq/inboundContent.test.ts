import { EventEmitter } from "node:events";
import http, { type ClientRequest, type IncomingMessage, type RequestOptions } from "node:http";
import https from "node:https";
import { Readable } from "node:stream";

import { afterEach, describe, expect, it, vi } from "vitest";

import { Message } from "#compiled/chat/index.js";
import { linqQuotedMessage, rehydrateLinqAttachment } from "#channels/linq/inboundContent.js";

afterEach(() => vi.restoreAllMocks());

function mockHttpsResponse(response: {
  readonly body?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly status?: number;
}) {
  const capturedHeaders: Array<RequestOptions["headers"]> = [];
  const spy = vi.spyOn(https, "request").mockImplementation((...args: unknown[]) => {
    const options = (
      typeof args[1] === "object" && args[1] !== null ? args[1] : {}
    ) as RequestOptions;
    const onResponse = (typeof args[1] === "function" ? args[1] : args[2]) as
      | ((res: IncomingMessage) => void)
      | undefined;
    capturedHeaders.push(options.headers);
    const req = Object.assign(new EventEmitter(), {
      destroyed: false,
      destroy() {
        this.destroyed = true;
        return this;
      },
      end() {
        const rawHeaders: string[] = [];
        for (const [key, value] of Object.entries(response.headers ?? {})) {
          rawHeaders.push(key, value);
        }
        const body = response.body ?? "";
        const res = Object.assign(Readable.from(body.length > 0 ? [Buffer.from(body)] : []), {
          complete: true,
          rawHeaders,
          statusCode: response.status ?? 200,
          statusMessage: "",
        }) as IncomingMessage;
        onResponse?.(res);
        return this;
      },
    }) as ClientRequest;
    return req;
  });
  return { capturedHeaders, spy };
}

describe("Linq attachment downloads", () => {
  it.each(["http://files.example/photo.png", "https://localhost/photo.png"])(
    "refuses a non-public-HTTPS destination without fetching: %s",
    async (url) => {
      const httpSpy = vi.spyOn(http, "request");
      const httpsSpy = vi.spyOn(https, "request");
      const attachment = rehydrateLinqAttachment({ type: "image", url });

      await expect(attachment.fetchData!()).rejects.toThrow();
      expect(httpSpy).not.toHaveBeenCalled();
      expect(httpsSpy).not.toHaveBeenCalled();
    },
  );

  it("preserves the upload-limit explanation for oversized downloads", async () => {
    mockHttpsResponse({
      headers: { "content-length": String(25 * 1024 * 1024 + 1) },
    });
    const attachment = rehydrateLinqAttachment({
      type: "image",
      url: "https://files.example/photo.png",
    });

    await expect(attachment.fetchData!()).rejects.toMatchObject({
      name: "EveAttachmentError",
      message: "it is over the 25 MB upload limit.",
    });
  });

  it("downloads public HTTPS attachments as bytes without credentials", async () => {
    const { capturedHeaders } = mockHttpsResponse({ body: "photo" });
    const attachment = rehydrateLinqAttachment({
      type: "image",
      url: "https://files.example/photo.png",
    });

    await expect(attachment.fetchData!()).resolves.toEqual(Buffer.from("photo"));
    expect(
      new Headers(capturedHeaders[0] as Record<string, string> | undefined).has("authorization"),
    ).toBe(false);
  });
});

function message(raw: unknown, overrides: { isMe?: boolean; text?: string } = {}): Message {
  return new Message({
    attachments: [],
    formatted: { type: "root", children: [] },
    metadata: { dateSent: new Date(0), edited: false },
    author: {
      fullName: "User",
      isBot: false,
      isMe: overrides.isMe ?? false,
      userId: "user",
      userName: "user",
    },
    id: "message-id",
    raw,
    text: overrides.text ?? "hello",
    threadId: "linq:chat-id",
  });
}

describe("linqQuotedMessage", () => {
  it("returns nothing for a message that is not a reply", async () => {
    const fetchMessage = vi.fn();
    await expect(linqQuotedMessage({ fetchMessage }, message({ reply_to: null }))).resolves.toBe(
      undefined,
    );
    expect(fetchMessage).not.toHaveBeenCalled();
  });

  it("fetches the replied-to message's text and author", async () => {
    const fetchMessage = vi.fn(async () => message({}, { isMe: true, text: "Dinner at 7?" }));
    const reply = message({ reply_to: { message_id: "target-id", part_index: 0 } });

    await expect(linqQuotedMessage({ fetchMessage }, reply)).resolves.toEqual({
      fromAgent: true,
      id: "target-id",
      text: "Dinner at 7?",
    });
    expect(fetchMessage).toHaveBeenCalledWith("linq:chat-id", "target-id");
  });

  it("reports the reply without text when the lookup fails", async () => {
    const fetchMessage = vi.fn(async () => {
      throw new Error("Linq API unavailable");
    });
    const reply = message({ reply_to: { message_id: "target-id" } });

    await expect(linqQuotedMessage({ fetchMessage }, reply)).resolves.toEqual({ id: "target-id" });
  });

  it("stops waiting for a slow lookup", async () => {
    vi.useFakeTimers();
    try {
      const fetchMessage = vi.fn(() => new Promise<Message | null>(() => {}));
      const quoted = linqQuotedMessage(
        { fetchMessage },
        message({ reply_to: { message_id: "target-id" } }),
      );
      await vi.advanceTimersByTimeAsync(3000);
      await expect(quoted).resolves.toEqual({ id: "target-id" });
    } finally {
      vi.useRealTimers();
    }
  });
});
