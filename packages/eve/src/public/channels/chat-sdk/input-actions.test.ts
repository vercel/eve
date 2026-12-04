import { describe, expect, it } from "vitest";

import type { Interaction } from "#channel/interaction-prompts.js";
import type { ButtonElement, CardElement } from "#compiled/chat/index.js";
import { decodeInputAction, renderInteractions } from "#public/channels/chat-sdk/input-actions.js";

function cardTextOf(card: CardElement): string {
  return card.children
    .flatMap((child) => (child.type === "text" ? [child.content] : []))
    .join("\n");
}

function cardButtonsOf(card: CardElement): ButtonElement[] {
  return card.children.flatMap((child) =>
    child.type === "actions"
      ? child.children.filter((item): item is ButtonElement => item.type === "button")
      : [],
  );
}

function interaction(overrides: Partial<Interaction["request"]> = {}): Interaction {
  return {
    call: { callId: "call_1", input: {}, name: "ask_question" },
    interactionId: "req_1",
    request: {
      kind: "question",
      prompt: "Choose an option",
      ...overrides,
    },
    status: "open",
    stepIndex: 0,
    turnId: "turn_0",
  };
}

describe("renderInteractions", () => {
  it("shows full option descriptions in the rendered card and preserves button routing", () => {
    const warning = `${"A".repeat(90)} IMPORTANT: selecting this option loses data.`;
    const rendered = renderInteractions(
      [
        interaction({
          allowFreeform: true,
          display: "select",
          options: [
            { description: warning, id: "one", label: "Option one" },
            { description: "No data is lost.", id: "two", label: "Option two" },
          ],
        }),
      ],
      "eve_input:",
    );
    const cardText = cardTextOf(rendered.card);
    const buttons = cardButtonsOf(rendered.card);

    expect(cardText).toContain("Choose an option");
    expect(cardText).toContain(warning);
    expect(cardText).toContain("No data is lost.");
    expect(rendered.fallbackText).toContain(warning);
    expect(rendered.fallbackText).toContain("No data is lost.");
    expect(buttons.map((button) => button.label)).toEqual(["Option one", "Option two"]);
    expect(decodeInputAction(buttons[0]!.id, "eve_input:", buttons[0]!.value)).toEqual({
      interactionId: "req_1",
      optionId: "one",
    });
  });

  it("leaves descriptionless cards unchanged with only the prompt text before actions", () => {
    const rendered = renderInteractions(
      [
        interaction({
          display: "confirmation",
          kind: "approval",
          options: [
            { id: "approve", label: "Approve", style: "primary" },
            { id: "cancel", label: "Cancel", style: "danger" },
          ],
          prompt: "Approve deploy?",
        }),
      ],
      "eve_input:",
    );

    expect(rendered.card.children[0]).toMatchObject({ content: "Approve deploy?", type: "text" });
    expect(rendered.card.children[1]?.type).toBe("actions");
  });

  it("keeps option descriptions inside the card text budget even when the prompt is long", () => {
    const warning = "IMPORTANT: selecting this option loses data.";
    const rendered = renderInteractions(
      [
        interaction({
          display: "select",
          options: [
            { description: warning, id: "one", label: "Option one" },
            { description: "No data is lost.", id: "two", label: "Option two" },
          ],
          prompt: "P".repeat(3500),
        }),
      ],
      "eve_input:",
    );
    const first = rendered.card.children[0];
    const firstText = first?.type === "text" ? first.content : "";

    expect(firstText.length).toBeLessThanOrEqual(3000);
    expect(firstText).toContain(warning);
    expect(firstText).toContain("No data is lost.");
  });
});
