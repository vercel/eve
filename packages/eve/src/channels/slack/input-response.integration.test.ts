// @linux-only: Slack answer/card protocol
import { describe, expect, it } from "vitest";

import { REQUESTER_ONLY_QUESTION_FEEDBACK } from "#approval/requester-only.js";
import { withChannelConversation } from "#testing/channel-conformance/harness.js";
import { slackDriver } from "#testing/channel-conformance/slack-driver.js";
import { defineSlackRenderer } from "#channels/slack/renderers.js";

const PROMPT = "What should the review cover?";
const REPLY = "Mostly the billing migration";
const DAY_PROMPT = "Which day works for the review?";

describe("slackChannel onAnswers", () => {
  it("keeps a typed thread reply from answering a question the hook would refuse", async () => {
    const driver = slackDriver("shared", { onAnswers: () => null });
    await withChannelConversation(driver, async (conversation) => {
      await conversation.say(`Use ask_question and set question to: "${PROMPT}"`);
      await conversation.waitForQuestion(PROMPT);
      await conversation.say(REPLY);
      await conversation.waitForRest();
      const shared = await conversation.sharedText();
      expect(shared, `ask_question took the typed reply: ${shared}`).not.toContain(
        '"status":"answered"',
      );
      await conversation.waitForReplyTo(REPLY);
    });
  });
});

describe("slackChannel interactionCard", () => {
  it("answers a press on a renderer's nested controls and shows the renderer's answered card", async () => {
    const nested = defineSlackRenderer({
      interactionCard(card, next) {
        const parts = next(card);
        const { answer, request, status } = card.interaction;
        if (status === "open" && answer === undefined) {
          const blocks = [{ child_blocks: parts.controls.blocks, type: "container" }];
          return { ...parts, controls: { ...parts.controls, blocks } };
        }
        const text = `${request.prompt} Picked ${answer?.optionId} with <@${card.answeredBy}>`;
        return {
          controls: { blocks: [{ text: { text, type: "mrkdwn" }, type: "section" }], text },
        };
      },
    });
    const driver = slackDriver("shared", { renderers: [nested] });
    await withChannelConversation(driver, async (conversation) => {
      await conversation.say(
        `Use ask_question and set question to: "${DAY_PROMPT}" with label "Saturday" and label "Sunday".`,
      );
      const options = await conversation.waitForQuestion(DAY_PROMPT);
      await conversation.press(options.find((option) => option.label === "Saturday")!);
      expect(await conversation.waitForToolResult("ask_question")).toEqual({
        answer: "Saturday",
        status: "answered",
      });
      const shown = await conversation.shownPrompt(DAY_PROMPT);
      expect(shown.options).toEqual([]);
      expect(shown.text).toContain(`Picked Saturday with ${conversation.personShownAs[0]}`);
    });
  });

  it("refuses another user's press on ask_question in a shared thread and lets the requester answer", async () => {
    const driver = slackDriver("shared");
    await withChannelConversation(driver, async (conversation) => {
      await conversation.say(
        `Use ask_question and set question to: "${DAY_PROMPT}" with label "Saturday" and label "Sunday".`,
      );
      const options = await conversation.waitForQuestion(DAY_PROMPT);
      const saturday = options.find((option) => option.label === "Saturday")!;
      const sunday = options.find((option) => option.label === "Sunday")!;

      await conversation.press(saturday, "bob");
      await conversation.waitForShown(REQUESTER_ONLY_QUESTION_FEEDBACK);
      const stillOpen = await conversation.shownPrompt(DAY_PROMPT);
      expect(stillOpen.options.map((option) => option.label)).toEqual(["Saturday", "Sunday"]);

      await conversation.press(sunday, "alice");
      expect(await conversation.waitForToolResult("ask_question")).toEqual({
        answer: "Sunday",
        status: "answered",
      });
    });
  });
});
