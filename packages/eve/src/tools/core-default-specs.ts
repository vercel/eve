import type { ResumableToolSpec } from "#execution/core/tool-registration.js";
import type { JsonValue } from "#shared/json.js";
import { sleepDurationMs } from "#tools/schema.js";

export interface CoreAskQuestionInput {
  readonly options?: readonly { readonly description: string; readonly label: string }[];
  readonly question: string;
}

export const ASK_QUESTION_SPEC: ResumableToolSpec<
  CoreAskQuestionInput,
  { readonly options?: readonly { readonly description: string; readonly label: string }[] },
  JsonValue
> = {
  onCancel: () => ({ interrupted: true }),
  resume: ({ options }, event) => {
    const a = event.kind === "answer" ? event.answer : undefined;
    if (!a || a.unavailable) return { done: { status: "unavailable" } as JsonValue };
    return {
      done: {
        answer: a.optionId ?? a.text ?? options?.find((o) => o.label === a.optionId)?.label ?? "",
        status: "answered",
      } as JsonValue,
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
            id: o.label,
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
  JsonValue
> = {
  onCancel: () => ({ interrupted: true }),
  resume: ({ seconds }) => ({ done: { waitedSeconds: seconds } }),
  start: ({ seconds }, ctx) => ({
    state: { seconds },
    wait: { wakeAt: ctx.now() + sleepDurationMs(seconds) },
  }),
};
