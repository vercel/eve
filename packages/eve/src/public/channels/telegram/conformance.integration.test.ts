import { expect, it } from "vitest";
import { describeChannelConformance } from "#internal/testing/channel-conformance/conformance.js";
import {
  SIGN_IN_TOOLS,
  withChannelConversation,
} from "#internal/testing/channel-conformance/harness.js";
import { telegramDriver } from "#internal/testing/channel-conformance/telegram-driver.js";
import { defaultTelegramAuth } from "#public/channels/telegram/index.js";

describeChannelConformance("telegram");

it("shares the chat session but only reveals a later turn's sign-in to its requester", async () => {
  const code = SIGN_IN_TOOLS.read_calendar.userCode!;
  await withChannelConversation(
    telegramDriver(),
    async (conversation) => {
      await conversation.say("Let's plan the review.", "alice");
      await conversation.waitForReplyTo("Let's plan the review.");
      await conversation.say("Use read_calendar to check when the team is free.", "bob");
      await conversation.waitForSignIn();
      await conversation.waitForShown("The requester must sign in to resume.");
      const authorize = (await conversation.shownOptions()).find(
        ({ label }) => label === "Authorize",
      );
      expect(authorize).toBeDefined();

      await conversation.press(authorize!, "alice");
      expect(await conversation.shownTexts()).toContain(
        "Only the requester can authorize this connection.",
      );
      expect((await conversation.shownTexts()).join("\n")).not.toContain(code);

      await conversation.press(authorize!, "bob");
      await conversation.waitForShown(`Code: ${code}`);
      expect(await conversation.sharedText()).not.toContain(code);
      await conversation.completeSignIn();
      expect(await conversation.waitForToolResult("read_calendar")).toEqual({ signedIn: true });
    },
    { host: "in-process", waitTimeoutMs: 3_000 },
  );
});

it.each(["reply", "button"] as const)(
  "answers a proactive Telegram session by %s",
  async (method) => {
    const driver = telegramDriver();
    const prompt = "When is the team free?";
    await withChannelConversation(
      driver,
      async (conversation) => {
        const options = await conversation.waitForQuestion(prompt);
        if (method === "reply") {
          await conversation.say("Saturday");
        } else {
          const saturday = options.find(({ label }) => label === "Saturday");
          expect(saturday).toBeDefined();
          await conversation.press(saturday!);
        }
        expect(await conversation.waitForToolResult("ask_question")).toMatchObject({
          answer: "Saturday",
          status: "answered",
        });
      },
      {
        host: "in-process",
        waitTimeoutMs: 3_000,
        proactive: {
          auth: defaultTelegramAuth({
            chat: { id: String(driver.chatId), type: "supergroup" },
            from: { id: driver.personId, isBot: false },
            messageId: "0",
          }),
          message: `Use ask_question and set question to: "${prompt}"${method === "button" ? ' with label "Saturday" and label "Sunday"' : ""}.`,
          target: { chatId: driver.chatId, conversationId: "team-review" },
        },
      },
    );
  },
);
