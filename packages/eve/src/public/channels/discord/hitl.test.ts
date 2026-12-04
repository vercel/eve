import { describe, expect, it, vi } from "vitest";

import { defaultEvents } from "#public/channels/discord/defaults.js";
import {
  DISCORD_HITL_FREEFORM_TEXT_INPUT_ID,
  buildFreeformModalResponse,
  deriveComponentAnswers,
  deriveModalAnswers,
  isDiscordFreeformComponent,
  renderInteractionComponents,
} from "#public/channels/discord/hitl.js";
import type {
  DiscordComponentInteraction,
  DiscordModalSubmitInteraction,
} from "#public/channels/discord/inbound.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { emptySessionView, foldLine } from "#protocol/session-projection/fold.js";
import type { Interaction } from "#protocol/session-projection/reader.js";
import { snapshotOf } from "#protocol/session-projection/session-view.js";

const BASE_COMPONENT: Omit<
  DiscordComponentInteraction,
  "componentType" | "customId" | "messageId" | "type" | "values"
> = {
  applicationId: "APP1",
  channelId: "C01",
  id: "I01",
  raw: {},
  token: "tok",
  user: { id: "U01", isBot: false, username: "ada" },
};

function request(
  overrides: Partial<Interaction["request"]> &
    Partial<Pick<Interaction, "interactionId" | "call">> = {},
): Interaction {
  const {
    interactionId = "call_1",
    call = { callId: "call_1", name: "ask_question", input: {} },
    ...request
  } = overrides;
  return {
    interactionId,
    call,
    status: "open",
    turnId: "turn_0",
    stepIndex: 0,
    request: { prompt: "Choose one", kind: "question", ...request },
  };
}

describe("renderInteractionComponents", () => {
  it("renders select requests as a string select and decodes selected values", () => {
    const components = renderInteractionComponents(
      request({
        display: "select",
        options: [
          { id: "weekly", label: "Weekly" },
          { id: "daily", label: "Daily" },
        ],
      }),
    );
    const select = (components[0] as { components: Array<{ custom_id: string }> }).components[0]!;

    expect(
      deriveComponentAnswers({
        ...BASE_COMPONENT,
        componentType: 3,
        customId: select.custom_id,
        messageId: "M01",
        type: 3,
        values: ["weekly"],
      }),
    ).toEqual([{ optionId: "weekly", interactionId: "call_1" }]);
  });

  it("preselects initialOptionId and adds a button that submits it while its id fits", () => {
    const render = (id: string) =>
      renderInteractionComponents(
        request({
          display: "select",
          options: [
            { id: "billing", label: "Billing" },
            { id, label: "Platform" },
          ],
          initialOptionId: id,
        }),
      ) as Array<{ components: Array<Record<string, unknown>> }>;

    const [select, use] = render("platform");
    expect(select!.components[0]!.options).toEqual([
      { label: "Billing", value: "billing" },
      { default: true, label: "Platform", value: "platform" },
    ]);
    expect(use!.components[0]).toMatchObject({ label: "Use Platform", style: 1 });
    expect(
      deriveComponentAnswers({
        ...BASE_COMPONENT,
        componentType: 2,
        customId: use!.components[0]!.custom_id as string,
        messageId: "M01",
        type: 3,
        values: [],
      }),
    ).toEqual([{ optionId: "platform", interactionId: "call_1" }]);

    const long = render("x".repeat(100));
    expect(long).toHaveLength(1);
    expect(long[0]!.components[0]!.options).toContainEqual(
      expect.objectContaining({ default: true }),
    );
  });

  it("refuses a select option id that Discord would truncate", () => {
    const render = (id: string) =>
      renderInteractionComponents(
        request({
          display: "select",
          options: [
            { id, label: "Long" },
            { id: "b", label: "B" },
          ],
        }),
      );

    expect(() => render("x".repeat(100))).not.toThrow();
    expect(() => render("x".repeat(101))).toThrow(
      "discordChannel: select option ids must be at most 100 characters",
    );
  });

  it("renders freeform requests as a modal-opening button", () => {
    const components = renderInteractionComponents(request({ allowFreeform: true }));
    const customId = (components[0] as { components: Array<{ custom_id: string }> }).components[0]!
      .custom_id;

    expect(isDiscordFreeformComponent(customId)).toBe(true);
    expect(buildFreeformModalResponse({ customId, prompt: "Tell me more" })).toMatchObject({
      data: {
        title: "Tell me more",
      },
      type: 9,
    });
  });
});

describe("deriveModalAnswers", () => {
  it("decodes freeform modal submissions", () => {
    const customId = (
      renderInteractionComponents(request({ allowFreeform: true }))[0] as {
        components: Array<{ custom_id: string }>;
      }
    ).components[0]!.custom_id;
    const modalResponse = buildFreeformModalResponse({ customId, prompt: "Answer" });
    const modalCustomId = (modalResponse.data as { custom_id: string }).custom_id;

    const interaction: DiscordModalSubmitInteraction = {
      ...BASE_COMPONENT,
      customId: modalCustomId,
      messageId: "M01",
      textInputs: { [DISCORD_HITL_FREEFORM_TEXT_INPUT_ID]: "freeform answer" },
      type: 5,
    };

    expect(deriveModalAnswers(interaction)).toEqual([
      { interactionId: "call_1", text: "freeform answer" },
    ]);
  });
});

async function postDiscordInteraction(req: Interaction["request"]): Promise<{
  readonly components?: readonly { readonly components?: readonly Record<string, unknown>[] }[];
  readonly content?: string;
}> {
  const view = emptySessionView();
  const opened = {
    data: {
      interactionId: "req_1",
      request: req,
      subject: { callId: "call_1", turnId: "turn_0" },
    },
    type: "interaction.opened",
  } as SessionEvent;
  foldLine(
    view,
    {
      at: "2026-01-01T00:00:00.000Z",
      facts: [
        { data: {}, type: "session.started" } as SessionEvent,
        { data: { deliveryId: "d_1" }, type: "delivery.admitted" } as SessionEvent,
        {
          data: { cause: { deliveryId: "d_1" }, follows: null, turnId: "turn_0" },
          type: "turn.started",
        } as SessionEvent,
        opened,
      ],
    },
    0,
  );
  let posted: {
    readonly components?: readonly { readonly components?: readonly Record<string, unknown>[] }[];
    readonly content?: string;
  } = {};
  const post = vi.fn(async (body: typeof posted) => {
    posted = body;
    return { id: "M_1" };
  });
  await defaultEvents["interaction.opened"]!(
    opened as never,
    {
      channel: { discord: { post, startTyping: vi.fn() }, state: {} },
      view: snapshotOf(view),
    } as never,
  );
  return posted;
}

describe("Discord interaction message content", () => {
  it("echoes full option descriptions in message content when a select option overflows 100 chars", async () => {
    const warning = `${"A".repeat(90)} IMPORTANT: selecting this option loses data.`;
    const posted = await postDiscordInteraction({
      allowFreeform: true,
      display: "select",
      kind: "question",
      options: [
        { description: warning, id: "one", label: "Option one" },
        { description: "No data is lost.", id: "two", label: "Option two" },
      ],
      prompt: "Choose an option",
    });
    const select = posted.components?.[0]?.components?.[0] as {
      readonly custom_id: string;
      readonly options: readonly { readonly description?: string; readonly value: string }[];
    };

    expect(posted.content).toContain("Choose an option");
    expect(posted.content).toContain(warning);
    expect(posted.content).toContain("No data is lost.");
    expect(posted.content!.length).toBeLessThanOrEqual(2000);
    expect(select.options[0]?.description?.length).toBeLessThanOrEqual(100);
    expect(
      deriveComponentAnswers({
        ...BASE_COMPONENT,
        componentType: 3,
        customId: select.custom_id,
        messageId: "M_1",
        type: 3,
        values: [select.options[0]!.value],
      }),
    ).toEqual([{ interactionId: "req_1", optionId: "one" }]);
  });

  it("keeps message content prompt-only when all select options fit within Discord's 100-char limit", async () => {
    const posted = await postDiscordInteraction({
      allowFreeform: true,
      display: "select",
      kind: "question",
      options: [
        { description: "Short description.", id: "one", label: "Option one" },
        { description: "No data is lost.", id: "two", label: "Option two" },
      ],
      prompt: "Choose an option",
    });

    expect(posted.content).toBe("Choose an option");
  });

  it("echoes option descriptions for button prompts and stays within Discord's 2000-char limit", async () => {
    const warning = "IMPORTANT: selecting this option loses data.";
    const posted = await postDiscordInteraction({
      kind: "question",
      options: [
        { description: warning, id: "one", label: "Option one" },
        { description: "No data is lost.", id: "two", label: "Option two" },
      ],
      prompt: "P".repeat(1950),
    });

    expect(posted.content!.length).toBeLessThanOrEqual(2000);
    expect(posted.content).toContain(warning);
    expect(posted.content).toContain("No data is lost.");
  });
});
