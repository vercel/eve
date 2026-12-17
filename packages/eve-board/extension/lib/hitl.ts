/**
 * The Board message contract for human-in-the-loop prompts: an `eve-interaction@1` card that an
 * agent posts when it pauses, and an `eve-interaction-answer@1` block a person's click posts back.
 * Both ride in a typed JSON fence beside plain prose, so a reader that doesn't know the schemas
 * (the CLI, Slack sync) still shows a numbered prompt and a typed reply still answers it.
 */

export const INTERACTION_SCHEMA = "eve-interaction";
/** The name of the Board schema for an answer block. */
export const INTERACTION_ANSWER_SCHEMA = "eve-interaction-answer";
/** The version of both interaction schemas. */
export const INTERACTION_SCHEMA_VERSION = 1;

/** What a card asks for. */
export type InteractionCardKind = "sign-in" | "approval" | "question" | "budget";
/** How a settled card ended. */
export type InteractionCardOutcome =
  | "answered"
  | "approved"
  | "denied"
  | "completed"
  | "cancelled"
  | "expired";

/** A choice a person can click on a card. */
export interface InteractionCardOption {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly style?: "primary" | "danger" | "default";
}

/** How a card ended, who answered, and when. */
export interface InteractionCardSettlement {
  readonly outcome: InteractionCardOutcome;
  readonly optionId?: string;
  readonly label?: string;
  readonly text?: string;
  readonly answeredBy?: string;
  readonly settledAt?: string;
}

/** The data of an `eve-interaction@1` block. */
export interface InteractionCard {
  readonly interactionId: string;
  readonly kind: InteractionCardKind;
  readonly status: "open" | "settled";
  readonly title: string;
  readonly description?: string;
  readonly agent?: string;
  readonly forPrincipal?: string;
  readonly allowFreeform?: boolean;
  readonly options?: readonly InteractionCardOption[];
  readonly signIn?: {
    readonly provider: string;
    readonly url?: string;
    readonly userCode?: string;
    readonly expiresAt?: string;
    readonly privateChannel?: string;
  };
  readonly budget?: {
    readonly metric?: string;
    readonly used?: number;
    readonly limit?: number;
    readonly unit?: string;
  };
  readonly settlement?: InteractionCardSettlement;
}

/** The data of an `eve-interaction-answer@1` block. */
export interface InteractionAnswer {
  readonly interactionId: string;
  readonly optionId?: string;
  readonly text?: string;
}

const text = { type: "string" } as const;
const name = { type: "string", minLength: 1 } as const;

/** The JSON Schema to register as `eve-interaction@1`. */
export const INTERACTION_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["interactionId", "kind", "status", "title"],
  properties: {
    interactionId: name,
    kind: { type: "string", enum: ["sign-in", "approval", "question", "budget"] },
    status: { type: "string", enum: ["open", "settled"] },
    title: name,
    description: text,
    agent: text,
    forPrincipal: text,
    allowFreeform: { type: "boolean" },
    options: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "label"],
        properties: {
          id: name,
          label: name,
          description: text,
          style: { type: "string", enum: ["primary", "danger", "default"] },
        },
      },
    },
    signIn: {
      type: "object",
      additionalProperties: false,
      required: ["provider"],
      properties: {
        provider: name,
        url: text,
        userCode: text,
        expiresAt: text,
        privateChannel: text,
      },
    },
    budget: {
      type: "object",
      additionalProperties: false,
      properties: {
        metric: text,
        used: { type: "number" },
        limit: { type: "number" },
        unit: text,
      },
    },
    settlement: {
      type: "object",
      additionalProperties: false,
      required: ["outcome"],
      properties: {
        outcome: {
          type: "string",
          enum: ["answered", "approved", "denied", "completed", "cancelled", "expired"],
        },
        optionId: text,
        label: text,
        text,
        answeredBy: text,
        settledAt: text,
      },
    },
  },
} as const;

/** The JSON Schema to register as `eve-interaction-answer@1`. */
export const INTERACTION_ANSWER_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["interactionId"],
  properties: { interactionId: name, optionId: name, text },
} as const;

/** The part of a Board handle (`@vercel/board`'s) that registers schemas. */
export interface SchemaRegistry {
  createSchema(input: {
    readonly name: string;
    readonly version: number;
    readonly description?: string;
    readonly schema: Record<string, unknown>;
  }): Promise<unknown>;
}

/**
 * Registers both schemas on a board. Registering the same definition again is a no-op, so call it
 * at setup. It needs `manage` at `*`; the channel itself never registers schemas.
 */
export async function ensureInteractionSchemas(board: SchemaRegistry): Promise<void> {
  await board.createSchema({
    name: INTERACTION_SCHEMA,
    version: INTERACTION_SCHEMA_VERSION,
    description: "A question, approval, sign-in, or budget prompt an agent asks a person.",
    schema: INTERACTION_JSON_SCHEMA,
  });
  await board.createSchema({
    name: INTERACTION_ANSWER_SCHEMA,
    version: INTERACTION_SCHEMA_VERSION,
    description: "A person's answer to an eve-interaction prompt, such as a button click.",
    schema: INTERACTION_ANSWER_JSON_SCHEMA,
  });
}

const CARD_FENCE = `${INTERACTION_SCHEMA}@${INTERACTION_SCHEMA_VERSION}`;
const ANSWER_FENCE = `${INTERACTION_ANSWER_SCHEMA}@${INTERACTION_SCHEMA_VERSION}`;
const TITLE_LIMIT = 300;
const DESCRIPTION_LIMIT = 4_000;

const escapeFenceBackticks = (json: string) => json.replaceAll("`", "\\u0060");

function fenced(schema: string, data: object): string {
  const json = escapeFenceBackticks(JSON.stringify(data, null, 2));
  return `\`\`\`json#${schema}\n${json}\n\`\`\``;
}

const unfenced = (prose: string) => prose.replaceAll(/^```json#/gmu, "```json #");

/**
 * The numbered prose a reader without the schemas sees: the title, the description, the options.
 * A line a person or agent wrote that opens a typed block is broken so it can't stand in for the card.
 */
export function renderInteractionProse(card: InteractionCard): string {
  const lines = [`**${card.title}**`];
  if (card.description !== undefined && card.description.length > 0) {
    lines.push(card.description);
  }
  if (card.status === "settled") {
    lines.push(settlementLine(card));
    return unfenced(lines.join("\n"));
  }
  const signIn = card.signIn;
  if (signIn?.url !== undefined) lines.push(signIn.url);
  if (signIn?.userCode !== undefined) lines.push(`Code: ${signIn.userCode}`);
  if (signIn !== undefined && signIn.url === undefined && signIn.privateChannel !== undefined) {
    lines.push(`Open the sign-in link in ${signIn.privateChannel}, then reply here.`);
  }
  const options = card.options ?? [];
  if (options.length > 0) lines.push("");
  options.forEach((option, index) => {
    const description = option.description ? ` - ${option.description}` : "";
    lines.push(`${index + 1}. ${option.label}${description}`);
  });
  if (card.allowFreeform === true && options.length > 0) {
    lines.push("", "You can also reply with a custom answer.");
  }
  return unfenced(lines.join("\n"));
}

function settlementLine(card: InteractionCard): string {
  const { settlement } = card;
  if (settlement === undefined) return "Settled.";
  const by = settlement.answeredBy === undefined ? "" : ` by ${settlement.answeredBy}`;
  const detail = settlement.label ?? settlement.text;
  switch (settlement.outcome) {
    case "approved":
      return `Approved${by}.`;
    case "denied":
      return `Denied${by}.`;
    case "answered":
      return detail === undefined ? `Answered${by}.` : `Answered${by}: ${detail}`;
    case "completed":
      return "Connected.";
    case "expired":
      return "Expired.";
    case "cancelled":
      return "Cancelled.";
  }
}

/** The Board message text for a card: prose, then the typed `eve-interaction@1` fence. Nothing is clipped. */
export function renderInteractionMessage(card: InteractionCard): string {
  return `${renderInteractionProse(card)}\n\n${fenced(CARD_FENCE, card)}`;
}

/**
 * Whether a card can show its request in full: it matches the card schema, the title and
 * description fit a card's fields, and the whole message fits `messageLimit`. A card that doesn't fit must not be posted, because a
 * person approving from a cut-off prompt consents to targets they never saw. It goes as the
 * prompt's plain text instead, which a reader can scroll in full.
 */
export function fitsCard(card: InteractionCard, messageLimit: number): boolean {
  return (
    isInteractionCard(card) &&
    card.title.length <= TITLE_LIMIT &&
    (card.description?.length ?? 0) <= DESCRIPTION_LIMIT &&
    renderInteractionMessage(card).length <= messageLimit
  );
}

/** The card with its answer recorded, in place of the open card. A sign-in card drops its description, which only said how to finish signing in. */
export function settleInteractionCard(
  card: InteractionCard,
  settlement: InteractionCardSettlement,
): InteractionCard {
  const { description, signIn, ...rest } = card;
  return {
    ...rest,
    ...(card.kind !== "sign-in" && description !== undefined && { description }),
    status: "settled",
    ...(signIn !== undefined && { signIn: { provider: signIn.provider } }),
    settlement,
  };
}

function blocksOf(message: string, schema: string): unknown[] {
  const found: unknown[] = [];
  const pattern = /^```json#([^\s]+)[^\S\n]*\n([\s\S]*?)\n```[^\S\n]*$/gmu;
  for (const match of message.matchAll(pattern)) {
    if (match[1] !== schema) continue;
    try {
      found.push(JSON.parse(match[2] ?? ""));
    } catch {}
  }
  return found;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The `eve-interaction-answer@1` block in a message, or `undefined` for an ordinary message. */
export function parseInteractionAnswer(message: string): InteractionAnswer | undefined {
  for (const block of blocksOf(message, ANSWER_FENCE)) {
    if (!isRecord(block) || typeof block.interactionId !== "string" || block.interactionId === "") {
      continue;
    }
    const optionId =
      typeof block.optionId === "string" && block.optionId !== "" ? block.optionId : undefined;
    const text = typeof block.text === "string" ? block.text : undefined;
    if (optionId === undefined && text === undefined) continue;
    return {
      interactionId: block.interactionId,
      ...(optionId !== undefined && { optionId }),
      ...(text !== undefined && { text }),
    };
  }
  return undefined;
}

const oneOf = (values: readonly string[]) => (value: unknown) =>
  typeof value === "string" && values.includes(value);
const isString = (value: unknown) => typeof value === "string";
const isName = (value: unknown) => typeof value === "string" && value !== "";
const isNumber = (value: unknown) => typeof value === "number";
const optional = (value: unknown, valid: (value: unknown) => boolean) =>
  value === undefined || valid(value);
const fieldsAre = (value: unknown, fields: Record<string, (value: unknown) => boolean>) =>
  isRecord(value) && Object.entries(fields).every(([key, valid]) => valid(value[key]));

const isOption = (value: unknown) =>
  fieldsAre(value, {
    id: isName,
    label: isName,
    description: (field) => optional(field, isString),
    style: (field) => optional(field, oneOf(["primary", "danger", "default"])),
  });

function isInteractionCard(block: unknown): block is InteractionCard {
  return fieldsAre(block, {
    interactionId: isName,
    kind: oneOf(["sign-in", "approval", "question", "budget"]),
    status: oneOf(["open", "settled"]),
    title: isName,
    description: (field) => optional(field, isString),
    agent: (field) => optional(field, isString),
    forPrincipal: (field) => optional(field, isString),
    allowFreeform: (field) => optional(field, (flag) => typeof flag === "boolean"),
    options: (field) =>
      optional(field, (list) => Array.isArray(list) && list.every((entry) => isOption(entry))),
    signIn: (field) =>
      optional(field, (signIn) =>
        fieldsAre(signIn, {
          provider: isName,
          url: (entry) => optional(entry, isString),
          userCode: (entry) => optional(entry, isString),
          expiresAt: (entry) => optional(entry, isString),
          privateChannel: (entry) => optional(entry, isString),
        }),
      ),
    budget: (field) =>
      optional(field, (budget) =>
        fieldsAre(budget, {
          metric: (entry) => optional(entry, isString),
          used: (entry) => optional(entry, isNumber),
          limit: (entry) => optional(entry, isNumber),
          unit: (entry) => optional(entry, isString),
        }),
      ),
    settlement: (field) =>
      optional(field, (settlement) =>
        fieldsAre(settlement, {
          outcome: oneOf(["answered", "approved", "denied", "completed", "cancelled", "expired"]),
          optionId: (entry) => optional(entry, isString),
          label: (entry) => optional(entry, isString),
          text: (entry) => optional(entry, isString),
          answeredBy: (entry) => optional(entry, isString),
          settledAt: (entry) => optional(entry, isString),
        }),
      ),
  });
}

/** The `eve-interaction@1` card in a message, or `undefined` when it has none. */
export function parseInteractionCard(message: string): InteractionCard | undefined {
  for (const block of blocksOf(message, CARD_FENCE)) {
    if (isInteractionCard(block)) return block;
  }
  return undefined;
}

/** The message text for a plain reader once the schemas are missing: the prose and how to reply. */
export function renderInteractionFallback(card: InteractionCard): string {
  const prose = renderInteractionProse(card);
  return card.status === "settled" || card.kind === "sign-in"
    ? prose
    : `${prose}\n\nReply in this thread to answer.`;
}
