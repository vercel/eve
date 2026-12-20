import type { Answer } from "#protocol/session-events/families/response.js";

export type { Answer };

declare const validatedAnswerBrand: unique symbol;

/** An answer proven to match the strict durable wire schema. */
export type ValidatedAnswer = Answer & { readonly [validatedAnswerBrand]: true };

const ANSWER_KEYS = new Set(["interactionId", "optionId", "text"]);

function validateAnswer(value: unknown): ValidatedAnswer | string {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return "expected an object.";
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!ANSWER_KEYS.has(key)) return `unrecognized key "${key}".`;
  }
  if (typeof record.interactionId !== "string") return "interactionId must be a string.";
  if (record.optionId !== undefined && typeof record.optionId !== "string") {
    return "optionId must be a string.";
  }
  if (record.text !== undefined && typeof record.text !== "string") {
    return "text must be a string.";
  }
  const parsed: { interactionId: string; optionId?: string; text?: string } = {
    interactionId: record.interactionId,
  };
  if (record.optionId !== undefined) parsed.optionId = record.optionId;
  if (record.text !== undefined) parsed.text = record.text;
  return parsed as ValidatedAnswer;
}

function parseSingleAnswer(value: unknown, index?: number): ValidatedAnswer {
  const result = validateAnswer(value);
  if (typeof result === "string") {
    const prefix = index === undefined ? "Invalid answer" : `Invalid answer at index ${index}`;
    throw new TypeError(`${prefix}: ${result}`);
  }
  return result;
}

/** Parses one answer and preserves schema validation in its static type. */
export function parseAnswer(value: unknown): ValidatedAnswer {
  return parseSingleAnswer(value);
}

/** Parses answer arrays whose element types were widened before delivery. */
export function parseAnswers(value: unknown): readonly ValidatedAnswer[] {
  if (!Array.isArray(value)) {
    throw new TypeError("Invalid answers: expected an array.");
  }
  return value.map((item, index) => parseSingleAnswer(item, index));
}

type IsWidenedAnswer<TAnswer extends Answer> = keyof TAnswer extends keyof Answer
  ? keyof Answer extends keyof TAnswer
    ? Answer extends TAnswer
      ? true
      : false
    : false
  : false;

type StrictAnswer<TAnswer extends Answer> = TAnswer extends ValidatedAnswer
  ? TAnswer
  : IsWidenedAnswer<TAnswer> extends true
    ? never
    : TAnswer & { readonly [TKey in Exclude<keyof TAnswer, keyof Answer>]: never };

/** Rejects extra answer keys and imprecise arrays not proven by the strict schema. */
export type StrictAnswers<TAnswers extends readonly Answer[]> = TAnswers & {
  readonly [TIndex in keyof TAnswers]: TAnswers[TIndex] extends Answer
    ? StrictAnswer<TAnswers[TIndex]>
    : TAnswers[TIndex];
};

/** Returns true when a value matches the answer contract. */
export function isAnswer(value: unknown): value is ValidatedAnswer {
  return typeof validateAnswer(value) !== "string";
}

export { APPROVE_OPTION_ID, DENY_OPTION_ID } from "#protocol/interaction-options.js";
