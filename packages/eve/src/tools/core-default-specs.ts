import type { ResumableToolSpec } from "#execution/core/tool-registration.js";
import { sleepDurationMs } from "#tools/schema.js";

export type CoreAskQuestionOption = {
  readonly description: string;
  readonly id?: string;
  readonly label: string;
};

export interface CoreAskQuestionInput {
  readonly options?: readonly CoreAskQuestionOption[];
  readonly question: string;
}

export type CoreAskQuestionOutput =
  | { answer: string; status: "answered" }
  | { interrupted: true }
  | { status: "expired" }
  | { status: "unavailable" };

export type CoreSleepOutput = { waitedSeconds: number } | { interrupted: true };

export const ASK_QUESTION_SPEC: ResumableToolSpec<
  CoreAskQuestionInput,
  { readonly options?: readonly CoreAskQuestionOption[] },
  CoreAskQuestionOutput
> = {
  onCancel: () => ({ interrupted: true }),
  resume: ({ options }, event) => {
    const a = event.kind === "answer" ? event.answer : undefined;
    if (a?.expired) return { done: { status: "expired" } };
    if (!a || a.unavailable) return { done: { status: "unavailable" } };
    const chosen = options?.find((o) => (o.id ?? o.label) === a.optionId);
    const answer =
      a.text !== undefined
        ? a.text
        : a.optionId !== undefined
          ? chosen !== undefined
            ? (chosen.id ?? chosen.label)
            : a.optionId
          : "";
    return {
      done: {
        answer,
        status: "answered",
      },
    };
  },
  start: ({ options, question }) => ({
    state: options ? { options } : {},
    wait: {
      ask: {
        allowFreeform: true,
        display: options === undefined ? "text" : "select",
        ...(options && {
          options: options.map((o) => ({
            description: o.description,
            id: o.id ?? o.label,
            label: o.label,
          })),
        }),
        prompt: question,
      },
    },
  }),
};

export const SLEEP_SPEC: ResumableToolSpec<
  { readonly seconds: number },
  { readonly seconds: number },
  CoreSleepOutput
> = {
  onCancel: () => ({ interrupted: true }),
  resume: ({ seconds }) => ({ done: { waitedSeconds: seconds } }),
  start: ({ seconds }, ctx) => ({
    state: { seconds },
    wait: { wakeAt: ctx.now() + sleepDurationMs(seconds) },
  }),
};
