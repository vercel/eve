import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  callTelegramApi,
  downloadTelegramFile,
  editTelegramMessageText,
  resolveTelegramBotToken,
  sendTelegramChatAction,
  sendTelegramMessage,
  splitTelegramMessageText,
  telegramContinuationToken,
} from "#channels/telegram/api.js";

describe("resolveTelegramBotToken", () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
  });

  it.each(["", "   "])(
    "rejects empty or whitespace static, callback, and env tokens (%j)",
    async (blank) => {
      await expect(resolveTelegramBotToken(blank)).rejects.toThrow("TELEGRAM_BOT_TOKEN");
      await expect(resolveTelegramBotToken(() => blank)).rejects.toThrow("TELEGRAM_BOT_TOKEN");
      await expect(resolveTelegramBotToken(async () => blank)).rejects.toThrow(
        "TELEGRAM_BOT_TOKEN",
      );
      vi.stubEnv("TELEGRAM_BOT_TOKEN", blank);
      await expect(resolveTelegramBotToken()).rejects.toThrow("TELEGRAM_BOT_TOKEN");
    },
  );

  it("preserves non-empty tokens verbatim", async () => {
    await expect(resolveTelegramBotToken(" 123:ABC ")).resolves.toBe(" 123:ABC ");
    await expect(resolveTelegramBotToken(async () => " 456:DEF ")).resolves.toBe(" 456:DEF ");
  });
});

describe("telegramContinuationToken", () => {
  it("builds a channel-local token from chat, topic, and conversation ids", () => {
    expect(telegramContinuationToken({ chatId: 123 })).toBe("123::");
    expect(
      telegramContinuationToken({
        chatId: "-1001",
        conversationId: 88,
        messageThreadId: 7,
      }),
    ).toBe("-1001:7:88");
  });
});

describe("callTelegramApi", () => {
  it("posts JSON to the bot API with the resolved token", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true, result: true }), {
        headers: { "content-type": "application/json" },
      }),
    );

    await callTelegramApi({
      apiBaseUrl: "https://telegram.example",
      body: { chat_id: "C1", text: "hello" },
      botToken: "bot-token",
      fetch: fetchMock,
      method: "sendMessage",
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "https://telegram.example/botbot-token/sendMessage",
      expect.objectContaining({
        body: JSON.stringify({ chat_id: "C1", text: "hello" }),
        method: "POST",
      }),
    );
  });

  it("keeps the Telegram token delimiter unescaped in the API path", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true })));

    await callTelegramApi({
      apiBaseUrl: "https://telegram.example",
      botToken: "123456:ABCDEF",
      fetch: fetchMock,
      method: "getMe",
    });

    expect(fetchMock.mock.calls[0]![0]).toBe("https://telegram.example/bot123456:ABCDEF/getMe");
  });
});

describe("sendTelegramMessage", () => {
  it("extracts the posted message id and chat id from Telegram's response", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: true,
          result: { message_id: 42, chat: { id: -1001 } },
        }),
      ),
    );

    const posted = await sendTelegramMessage({
      body: { text: "hello" },
      chatId: -1001,
      credentials: { botToken: "bot-token" },
      fetch: fetchMock,
    });

    expect(posted).toMatchObject({ chatId: "-1001", id: "42" });
  });

  it("includes Telegram's error description when delivery fails", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ description: "Bad Request: bot is not an administrator" }), {
        status: 400,
      }),
    );

    await expect(
      sendTelegramMessage({
        body: { text: "hello" },
        chatId: -1001,
        credentials: { botToken: "bot-token" },
        fetch: fetchMock,
      }),
    ).rejects.toThrow(
      "Telegram sendMessage failed with HTTP 400: Bad Request: bot is not an administrator",
    );
  });

  it("extracts recognized chat types from Telegram's response", async () => {
    for (const chatType of ["channel", "group", "private", "supergroup"] as const) {
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            ok: true,
            result: { message_id: 42, chat: { id: -1001, type: chatType } },
          }),
        ),
      );

      const posted = await sendTelegramMessage({
        body: { text: "hello" },
        chatId: -1001,
        credentials: { botToken: "bot-token" },
        fetch: fetchMock,
      });

      expect(posted).toMatchObject({ chatType });
    }
  });

  it("ignores missing and unrecognized chat types from Telegram's response", async () => {
    for (const chat of [{ id: -1001 }, { id: -1001, type: "bot" }]) {
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            ok: true,
            result: { message_id: 42, chat },
          }),
        ),
      );

      const posted = await sendTelegramMessage({
        body: { text: "hello" },
        chatId: -1001,
        credentials: { botToken: "bot-token" },
        fetch: fetchMock,
      });

      expect(posted.chatType).toBeUndefined();
    }
  });
});

describe("editTelegramMessageText", () => {
  it("sends the replacement text and removes reply markup when omitted", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true })));

    await editTelegramMessageText({
      chatId: "C1",
      credentials: { botToken: "bot-token" },
      fetch: fetchMock,
      messageId: "42",
      text: "Notion connected.",
    });

    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    expect(JSON.parse(String(init.body))).toEqual({
      chat_id: "C1",
      message_id: 42,
      text: "Notion connected.",
    });
  });
});

describe("sendTelegramChatAction", () => {
  it("passes message_thread_id when supplied", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true })));

    await sendTelegramChatAction({
      action: "typing",
      chatId: "-1001",
      credentials: { botToken: "bot-token" },
      fetch: fetchMock,
      messageThreadId: 10,
    });

    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    expect(JSON.parse(String(init.body))).toEqual({
      action: "typing",
      chat_id: "-1001",
      message_thread_id: 10,
    });
  });
});

describe("splitTelegramMessageText", () => {
  it("keeps short content intact and splits long content at Telegram's cap", () => {
    expect(splitTelegramMessageText("short")).toEqual(["short"]);

    const chunks = splitTelegramMessageText(`${"a".repeat(4090)}\n${"b".repeat(20)}`);
    expect(chunks).toHaveLength(2);
    expect(chunks[0]!.length).toBeLessThanOrEqual(4096);
    expect(chunks[1]).toBe("bbbbbbbbbbbbbbbbbbbb");
  });
});

describe("downloadTelegramFile", () => {
  it("encodes path segments, disables redirects, and passes a timeout signal", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("ok"));

    await downloadTelegramFile({
      apiBaseUrl: "https://telegram.example",
      credentials: { botToken: "123:ABC" },
      fetch: fetchMock,
      filePath: "documents/my report 2026.pdf",
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "https://telegram.example/file/bot123:ABC/documents/my%20report%202026.pdf",
      {
        redirect: "error",
        signal: expect.any(AbortSignal),
      },
    );
  });

  it.each([
    "",
    "/documents/report.pdf",
    "documents/report.pdf/",
    "documents//report.pdf",
    ".",
    "..",
    "documents/../secret.pdf",
    "./report.pdf",
    "documents\\report.pdf",
    "documents/report.pdf?download=1",
    "documents/report.pdf#section",
    "documents/report.pdf\0.png",
  ])("rejects invalid filePath %j before calling fetch", async (filePath) => {
    const fetchMock = vi.fn();

    await expect(
      downloadTelegramFile({
        apiBaseUrl: "https://telegram.example",
        credentials: { botToken: "123:ABC" },
        fetch: fetchMock,
        filePath,
      }),
    ).rejects.toThrow("Telegram file_path is invalid.");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
