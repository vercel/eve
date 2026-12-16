import { optionStyle } from "#channel/interaction-prompts.js";
import { isAbortError } from "#client/session-store-helpers.js";
import { APPROVE_OPTION_ID, DENY_OPTION_ID } from "#protocol/interaction-options.js";
import type { InteractionOption } from "#protocol/session-events/families/interaction.js";
import { openInteractions } from "#protocol/session-projection/public-view.js";
import type { SessionView } from "#protocol/session-projection/session-view.js";
import type { Interaction } from "#protocol/session-projection/ui-selectors.js";
import type { Answer } from "#shared/input.js";

import type {
  AgentTUIInputContext,
  AgentTUIInputOption,
  AgentTUIInputQuestion,
  AgentTUIRenderer,
  AgentTUIToolApprovalRequest,
} from "../contracts.js";

export class HitlAdapter {
  readonly #renderer: AgentTUIRenderer;
  readonly #dismissed = new Set<string>();
  readonly #answered = new Set<string>();

  constructor(renderer: AgentTUIRenderer) {
    this.#renderer = renderer;
  }

  reset(): void {
    this.#dismissed.clear();
    this.#answered.clear();
  }

  answerable(view: SessionView): readonly Interaction[] {
    return openInteractions(view).filter(
      (input) =>
        input.request.kind !== "sign-in" &&
        !this.#dismissed.has(input.interactionId) &&
        !this.#answered.has(input.interactionId),
    );
  }

  async answerAll(input: {
    readonly title: string;
    readonly getView: () => SessionView;
    readonly sendAnswer: (answer: Answer) => Promise<unknown>;
    readonly isDisposed: () => boolean;
    readonly onError: (error: unknown) => void;
  }): Promise<void> {
    for (let answered = 0; ; answered += 1) {
      const inputs = this.answerable(input.getView());
      const current = inputs[0];
      if (current === undefined) return;
      const context = inputContext(current, answered + 1, answered + inputs.length);
      const response = await this.#readAnswer(current, context, input.title);
      if (response === undefined) {
        this.#dismissed.add(current.interactionId);
        continue;
      }
      this.#answered.add(current.interactionId);
      void input.sendAnswer(response).catch((error: unknown) => {
        this.#answered.delete(current.interactionId);
        if (input.isDisposed() || isAbortError(error)) return;
        input.onError(error);
      });
    }
  }

  async #readAnswer(
    request: Interaction,
    context: AgentTUIInputContext | undefined,
    title: string,
  ): Promise<Answer | undefined> {
    if (request.request.kind === "approval") {
      if (!this.#renderer.readToolApproval) {
        throw new Error(
          "Tool approval was requested, but the renderer does not support tool approval input.",
        );
      }
      const response = await this.#renderer.readToolApproval(
        toAgentTUIToolApprovalRequest(request, context),
        { title },
      );
      return {
        interactionId: request.interactionId,
        optionId: response.approved ? APPROVE_OPTION_ID : DENY_OPTION_ID,
      };
    }
    if (!this.#renderer.readInputQuestion) {
      throw new Error(
        "An interactive question was requested, but the renderer does not support input questions.",
      );
    }
    const response = await this.#renderer.readInputQuestion(
      toAgentTUIInputQuestion(request, context),
      { title },
    );
    if (response === undefined) return undefined;
    return {
      interactionId: request.interactionId,
      ...(response.optionId !== undefined && { optionId: response.optionId }),
      ...(response.text !== undefined && { text: response.text }),
    } satisfies Answer;
  }
}

function inputContext(
  input: Interaction,
  index: number,
  total: number,
): AgentTUIInputContext | undefined {
  const context: AgentTUIInputContext = {};
  if (total > 1) context.position = { index, total };
  if (input.taskId !== undefined) context.taskId = input.taskId;
  return context.position === undefined && context.taskId === undefined ? undefined : context;
}

function toAgentTUIToolApprovalRequest(
  request: Interaction,
  context: AgentTUIInputContext | undefined,
): AgentTUIToolApprovalRequest {
  const approval: AgentTUIToolApprovalRequest = {
    approvalId: request.interactionId,
    toolCallId: request.call?.callId ?? request.interactionId,
    toolName: request.call?.name ?? request.request.kind,
    prompt: request.request.prompt,
    input: request.call?.input ?? {},
  };
  if (context !== undefined) approval.context = context;
  return approval;
}

function toAgentTUIInputQuestion(
  request: Interaction,
  context: AgentTUIInputContext | undefined,
): AgentTUIInputQuestion {
  const display: "select" | "text" =
    request.request.display === "text"
      ? "text"
      : request.request.display === "select"
        ? "select"
        : request.request.options !== undefined && request.request.options.length > 0
          ? "select"
          : "text";

  const question: AgentTUIInputQuestion = {
    requestId: request.interactionId,
    prompt: request.request.prompt,
    display,
  };

  if (request.request.options !== undefined) {
    question.options = request.request.options.map((option: InteractionOption) => {
      const out: AgentTUIInputOption = { id: option.id, label: option.label };
      if (option.description !== undefined) out.description = option.description;
      const style = optionStyle(option);
      if (style !== undefined) out.style = style;
      return out;
    });
  }

  if (request.request.display === "select" && request.request.initialOptionId !== undefined) {
    question.initialOptionId = request.request.initialOptionId;
  }
  if (request.request.allowFreeform !== undefined) {
    question.allowFreeform = request.request.allowFreeform;
  }
  if (context !== undefined) question.context = context;

  return question;
}
