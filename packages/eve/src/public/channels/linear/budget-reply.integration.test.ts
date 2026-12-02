import { describe, expect, it } from "vitest";

import {
  PLAIN_TOOL,
  withChannelConversation,
  type PlatformCall,
} from "#internal/testing/channel-conformance/harness.js";
import { linearDriver } from "#internal/testing/channel-conformance/linear-driver.js";

const ONE_TOKEN_BUDGET = {
  limits: {
    sessionUsage: ({ window }: { readonly window: { readonly inputTokens: number } }) =>
      window.inputTokens >= 1,
  },
};

const BUDGET_PROMPT =
  "This session has hit its usage limit. This is a guardrail against defective " +
  "long-running sessions. If session activity looks fine, just approve to keep going.";

const LOOK_UP_NOTES = `Use ${PLAIN_TOOL} to find Bob's review notes.`;

interface LinearActivityInput {
  readonly content?: { readonly body: string; readonly type: string };
  readonly signal?: string;
  readonly signalMetadata?: {
    readonly options?: readonly { readonly label: string; readonly value: string }[];
  };
}

function recordedActivities(calls: readonly PlatformCall[]): readonly LinearActivityInput[] {
  return calls.flatMap((call) => {
    if (call.method !== "AgentActivityCreate") return [];
    const input = (call.body as { readonly variables?: { readonly input?: LinearActivityInput } })
      .variables?.input;
    return input === undefined ? [] : [input];
  });
}

function recordedElicitations(calls: readonly PlatformCall[]): readonly LinearActivityInput[] {
  return recordedActivities(calls).filter((activity) => activity.content?.type === "elicitation");
}

function recordingLinearDriver() {
  const driver = linearDriver();
  const calls: PlatformCall[] = [];
  return {
    calls,
    driver: {
      ...driver,
      createChannel: (record: (call: PlatformCall) => void) =>
        driver.createChannel((call) => {
          calls.push(call);
          record(call);
        }),
    },
  };
}

describe("Linear budget prompt unexpected replies", () => {
  it("re-emits the select elicitation after unrelated freeform replies and recovers on Approve", async () => {
    const { calls, driver } = recordingLinearDriver();
    await withChannelConversation(
      driver,
      async (conversation) => {
        await conversation.say(LOOK_UP_NOTES);
        await conversation.waitForQuestion(BUDGET_PROMPT);
        expect(recordedElicitations(calls)).toHaveLength(1);

        await conversation.say("What happened?");
        const afterFirst = await conversation.waitForQuestion(BUDGET_PROMPT);
        expect(afterFirst.map((option) => option.label).sort()).toEqual(["Approve", "Stop"]);
        expect(await conversation.replyCount()).toBe(0);

        const firstReminder = recordedElicitations(calls).at(-1);
        expect(firstReminder?.content?.body).toContain("Choose Approve or Stop");
        expect(firstReminder?.signal).toBe("select");
        expect(firstReminder?.signalMetadata?.options).toEqual([
          { label: "Approve", value: "approve" },
          { label: "Stop", value: "deny" },
        ]);

        await conversation.say("Are you still there?");
        const afterSecond = await conversation.waitForQuestion(BUDGET_PROMPT);
        expect(afterSecond.map((option) => option.label).sort()).toEqual(["Approve", "Stop"]);
        expect(recordedElicitations(calls)).toHaveLength(3);
        expect(await conversation.replyCount()).toBe(0);

        await conversation.say("Approve");
        await conversation.waitForReplyTo("What happened?");
        expect(conversation.runsOf(PLAIN_TOOL)).toBe(1);
      },
      ONE_TOKEN_BUDGET,
    );
  });

  it("does not approve on an ambiguous reply and stays recoverable after Stop", async () => {
    const { calls, driver } = recordingLinearDriver();
    await withChannelConversation(
      driver,
      async (conversation) => {
        await conversation.say(LOOK_UP_NOTES);
        await conversation.waitForQuestion(BUDGET_PROMPT);

        await conversation.say("yes");
        const afterAmbiguous = await conversation.waitForQuestion(BUDGET_PROMPT);
        expect(afterAmbiguous.map((option) => option.label).sort()).toEqual(["Approve", "Stop"]);
        expect(recordedElicitations(calls)).toHaveLength(2);
        expect(recordedElicitations(calls).at(-1)?.signal).toBe("select");
        expect(await conversation.replyCount()).toBe(0);

        await conversation.say("Stop");
        await conversation.say("Try again after stop");
        const askedAgain = await conversation.waitForQuestion(BUDGET_PROMPT);
        expect(askedAgain.map((option) => option.label).sort()).toEqual(["Approve", "Stop"]);
        expect(await conversation.replyCount()).toBe(0);

        await conversation.say("Approve");
        await conversation.waitForReplyTo("Try again after stop");
      },
      ONE_TOKEN_BUDGET,
    );
  });
});
