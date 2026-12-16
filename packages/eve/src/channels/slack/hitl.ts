import {
  truncateCardBodyText,
  SLACK_SECTION_TEXT_MAX_LENGTH,
  truncateContainerTitle,
  truncateModalTitle,
  truncatePlainText,
  truncateSectionText,
} from "#channels/slack/limits.js";
import { escapeSlackText, unescapeSlackText } from "#compiled/@chat-adapter/slack/format.js";
import type { BlockKitBlock } from "#channels/slack/blocks.js";
import type { SlackInteractionCardParts } from "#channels/slack/renderers.js";
import { type Answer, parseAnswer, type ValidatedAnswer } from "#shared/input.js";
import type { Interaction } from "#channel/interaction-prompts.js";
import { truncate as truncateWithEllipsis } from "#channel/text.js";
import type { SlackSessionTarget } from "#channels/slack/types.js";

/**
 * Wire-format prefix every framework HITL widget mints onto its
 * `action_id`. Exposed so end-user adapters that render their own
 * interactive widgets can avoid collisions.
 */
export const ANSWER_ACTION_PREFIX = "eve_input:";

export const HITL_FREEFORM_ACTION_PREFIX = "eve_input_freeform:";

export const HITL_FREEFORM_MODAL_CALLBACK_ID = "eve_input_freeform_submit";

export const HITL_FREEFORM_MODAL_BLOCK_ID = "eve_freeform_block";

export const HITL_FREEFORM_MODAL_ACTION_ID = "eve_freeform_text";

export const HITL_VIEW_INPUT_ACTION_PREFIX = "eve_input_view:";

const USE_BLOCK_PREFIX = "eve_use:";
const USE_LABEL_PREFIX = "Use ";

export function answerLabelOf(action: {
  readonly blockId?: string;
  readonly label?: string;
  readonly selectedOptionValue?: string;
}): string | undefined {
  const { blockId, label, selectedOptionValue } = action;
  const isUseButton =
    selectedOptionValue === undefined && blockId?.startsWith(USE_BLOCK_PREFIX) === true;
  return isUseButton && label?.startsWith(USE_LABEL_PREFIX)
    ? label.slice(USE_LABEL_PREFIX.length)
    : label;
}

const HITL_ROUTE_PREFIX = `${ANSWER_ACTION_PREFIX}route:`;
const HITL_CODE_CHANNEL_ROUTE_PREFIX = `${ANSWER_ACTION_PREFIX}code:`;

/** Slack session a routed HITL widget answers back to. */
export type SlackHitlRoute = SlackSessionTarget;

const RADIO_SELECT_OPTION_LIMIT = 6;
const CARD_ACTION_LIMIT = 3;
const CARD_BUTTON_LABEL_MAX_LENGTH = 24;
const BUTTON_ACTION_ID_RE = /^(?:(?<kind>tool-approval):)?(?<requestId>.+):button:\d+$/u;
const TOOL_INPUT_PREFIX = "*Tool input*\n```\n";
const TOOL_INPUT_SUFFIX = "\n```";
const TOOL_INPUT_PREVIEW_MAX_LENGTH = 3000;
const TOOL_INPUT_PREVIEW_MAX_FIELDS = 10;
const VIEW_INPUT_LABEL = "View full input";
const TOOL_INPUT_MODAL_TITLE = "Tool input";
const SLACK_MODAL_MAX_BLOCKS = 100;
const APPROVAL_PAUSED_TEXT = "I've paused until someone approves or denies.";
const ANSWERED_TEXT_PREFIX = ":white_check_mark: *";
const ANSWERED_TEXT_SUFFIX = "*";

type SlackInteractionOption = NonNullable<Interaction["request"]["options"]>[number];
type CardButtonOption = Pick<SlackInteractionOption, "id" | "label" | "style">;

/**
 * Subset of one Slack interactivity action the HITL decoder reads.
 * Mirrors the relevant fields of `SlackInteractionAction`.
 */
export interface SlackHitlAction {
  readonly actionId: string;
  /** `value` field on Slack `button` payloads. */
  readonly value?: string;
  /** `selected_option.value` field on radio / static-select payloads. */
  readonly selectedOptionValue?: string;
}

/**
 * Resolved HITL response derived from one Slack interactivity action.
 * Slack-local classification stays beside the eve input response so
 * presentation metadata cannot cross the durable session-inbox boundary.
 */
export interface DerivedHitlResponse {
  readonly kind?: "tool-approval";
  readonly response: Answer;
  readonly route?: SlackHitlRoute;
}

interface ValidatedHitlResponse extends DerivedHitlResponse {
  readonly response: ValidatedAnswer;
}

interface DecodedHitlActionId {
  button: boolean;
  kind?: "tool-approval";
  requestId: string;
  route?: SlackHitlRoute;
}

/**
 * Decodes one Slack interactivity action on a widget from
 * {@link renderInteractionBlocks} into an HITL response, or returns `null`
 * when the action does not match an HITL widget eve rendered.
 */
export const answerFromSlackAction: (action: SlackHitlAction) => DerivedHitlResponse | null = (
  action,
) => decodeHitlResponse(action);

export function decodeHitlResponse(action: SlackHitlAction): ValidatedHitlResponse | null {
  const decoded = decodeHitlActionId(action.actionId);
  if (decoded === null) return null;
  const optionId = action.selectedOptionValue ?? action.value;
  if (optionId === undefined || (action.value !== undefined && !decoded.button)) return null;
  const derived: {
    kind?: "tool-approval";
    response: ValidatedAnswer;
    route?: SlackHitlRoute;
  } = { response: parseAnswer({ interactionId: decoded.requestId, optionId }) };
  if (decoded.kind !== undefined) derived.kind = decoded.kind;
  if (decoded.route !== undefined) derived.route = decoded.route;
  return derived;
}

function splitEncodedRequest(value: string): {
  readonly kind?: "tool-approval";
  readonly requestId: string;
} {
  const prefix = "tool-approval:";
  return value.startsWith(prefix)
    ? { kind: "tool-approval", requestId: value.slice(prefix.length) }
    : { requestId: value };
}

export function isHitlAction(actionId: string): boolean {
  return actionId.startsWith(ANSWER_ACTION_PREFIX);
}

export function decodeHitlActionId(actionId: string): DecodedHitlActionId | null {
  if (!actionId.startsWith(ANSWER_ACTION_PREFIX)) return null;
  let encoded = actionId.slice(ANSWER_ACTION_PREFIX.length);
  let route: SlackHitlRoute | undefined;
  if (encoded.startsWith("route:")) {
    encoded = encoded.slice("route:".length);
    const first = encoded.indexOf(":");
    const second = encoded.indexOf(":", first + 1);
    if (first <= 0 || second <= first + 1) return null;
    route = { channelId: encoded.slice(0, first), threadTs: encoded.slice(first + 1, second) };
    encoded = encoded.slice(second + 1);
  } else if (encoded.startsWith("code:")) {
    encoded = encoded.slice("code:".length);
    const end = encoded.indexOf(":");
    if (end <= 0) return null;
    route = { channelId: encoded.slice(0, end), codeChannel: true };
    encoded = encoded.slice(end + 1);
  }
  const button = BUTTON_ACTION_ID_RE.exec(encoded);
  const request = splitEncodedRequest(button?.groups?.requestId ?? encoded);
  if (!request.requestId) return null;
  const kind = button?.groups?.kind === "tool-approval" ? "tool-approval" : request.kind;
  const decoded: DecodedHitlActionId = {
    button: button !== null,
    requestId: request.requestId,
  };
  if (kind !== undefined) decoded.kind = kind;
  if (route !== undefined) decoded.route = route;
  return decoded;
}

function encodeHitlActionId(request: Interaction, route?: SlackHitlRoute): string {
  const requestIdentity = `${request.request.kind === "approval" ? "tool-approval:" : ""}${request.interactionId}`;
  if (route === undefined) return `${ANSWER_ACTION_PREFIX}${requestIdentity}`;
  return route.codeChannel === true
    ? `${HITL_CODE_CHANNEL_ROUTE_PREFIX}${route.channelId}:${requestIdentity}`
    : `${HITL_ROUTE_PREFIX}${route.channelId}:${route.threadTs}:${requestIdentity}`;
}

/**
 * Renders one `Interaction` as Block Kit blocks. Clicks on the rendered
 * widgets decode with {@link answerFromSlackAction}:
 *
 * - `display === "select"` with ≤ {@link RADIO_SELECT_OPTION_LIMIT}
 *   options → `radio_buttons`. Single-click answer, options stay
 *   visible.
 * - `display === "select"` with more options → `static_select`
 *   dropdown so the picker stays scrollable.
 * - Either select with an `initialOptionId` starts on that option and adds
 *   a "Use <label>" button that submits it.
 * - A tool approval whose call has input → one `container` holding the
 *   prompt, a bounded preview of the input, and the buttons, so what is
 * - A tool approval whose call has input → one `container` holding the
 *   prompt, a bounded preview of the input, and the buttons, so what is
 *   being approved and the controls read as a single card. When the preview
 *   shortens anything, a "View full input" button opens the complete input
 *   in a modal.
 * - Anything else with options → Slack `card` blocks with action
 *   buttons. Best for visually distinct choices (allow / cancel /
 *   cancel).
 * - No options (or `allowFreeform: true`) → a single "Type your answer"
 *   button that opens a Slack modal with a plain_text_input. The modal
 *   submission comes back as a `view_submission` webhook the channel
 *   resolves into an {@link Answer} carrying `text`.
 *
 * Always emits at least the prompt section.
 */
export function renderInteractionBlocks(
  request: Interaction,
  route?: SlackHitlRoute,
): BlockKitBlock[] {
  const prompt = {
    text: { text: truncateSectionText(escapeSlackText(request.request.prompt)), type: "mrkdwn" },
    type: "section",
  };
  const details = renderInteractionDetailBlocks(request);
  const actionId = encodeHitlActionId(request, route);

  const options = request.request.options;
  const acceptsFreeform =
    request.request.allowFreeform === true || !options || options.length === 0;

  if (
    options &&
    options.length > 0 &&
    (request.request.display === "select" || !fitsCard(options))
  ) {
    const widget: Record<string, unknown> =
      options.length <= RADIO_SELECT_OPTION_LIMIT
        ? { type: "radio_buttons", action_id: actionId, options: options.map(buildOption) }
        : {
            type: "static_select",
            action_id: actionId,
            options: options.map(buildOption),
            placeholder: { type: "plain_text", text: "Choose an option" },
          };
    const initial = options.find((option) => option.id === request.request.initialOptionId);
    if (initial === undefined) return [prompt, ...details, { type: "actions", elements: [widget] }];
    widget.initial_option = buildOption(initial);
    const use = buildCardButton(
      { id: initial.id, label: `${USE_LABEL_PREFIX}${initial.label}`, style: "primary" },
      actionId,
      0,
    );
    return [
      prompt,
      ...details,
      {
        type: "actions",
        block_id: `${USE_BLOCK_PREFIX}${request.interactionId}`,
        elements: [widget, use],
      },
    ];
  }

  if (options && options.length > 0) {
    const preview = renderToolInputPreview(request);
    return preview === undefined
      ? [renderInteractionCardBlock(request, actionId)]
      : [renderApprovalContainerBlock(request, actionId, preview)];
  }

  if (acceptsFreeform) {
    const freeformActionId = actionId.replace(ANSWER_ACTION_PREFIX, HITL_FREEFORM_ACTION_PREFIX);
    return [
      prompt,
      ...details,
      {
        type: "actions",
        elements: [
          {
            type: "button",
            action_id: freeformActionId,
            text: { type: "plain_text", text: "Type your answer" },
            style: "primary",
            value: request.interactionId,
          },
        ],
      },
    ];
  }

  return [prompt];
}

function fitsCard(options: readonly SlackInteractionOption[]): boolean {
  return (
    options.length <= CARD_ACTION_LIMIT &&
    options.every(
      (option) =>
        option.description === undefined && option.label.length <= CARD_BUTTON_LABEL_MAX_LENGTH,
    )
  );
}

export function renderInteractionPostParts(
  request: Interaction,
  route?: SlackHitlRoute,
): SlackInteractionCardParts {
  const blocks = renderInteractionBlocks(request, route);
  return { controls: { blocks, text: escapeSlackText(request.request.prompt) } };
}

export type HitlFreeformModalMetadata = SlackSessionTarget & {
  readonly continuationToken: string;
  readonly installationTeamId?: string;
  readonly messageChannelId?: string;
  readonly messageThreadTs?: string;
  readonly messageTs: string;
  readonly requestId: string;
  readonly responseUrl?: string;
};

export function buildFreeformModalView(input: {
  readonly metadata: HitlFreeformModalMetadata;
  readonly prompt?: string;
}): Record<string, unknown> {
  const title = input.prompt ? truncateModalTitle(unescapeSlackText(input.prompt)) : "Your answer";
  const promptBlocks = input.prompt
    ? [{ type: "section", text: { type: "mrkdwn", text: truncateSectionText(input.prompt) } }]
    : [];
  return {
    type: "modal",
    callback_id: HITL_FREEFORM_MODAL_CALLBACK_ID,
    private_metadata: JSON.stringify(input.metadata),
    title: { type: "plain_text", text: title },
    submit: { type: "plain_text", text: "Submit" },
    close: { type: "plain_text", text: "Cancel" },
    blocks: [
      ...promptBlocks,
      {
        type: "input",
        block_id: HITL_FREEFORM_MODAL_BLOCK_ID,
        element: {
          type: "plain_text_input",
          action_id: HITL_FREEFORM_MODAL_ACTION_ID,
          multiline: true,
          placeholder: { type: "plain_text", text: "Type your answer here..." },
        },
        label: { type: "plain_text", text: "Answer" },
      },
    ],
  };
}

export function isFreeformAction(actionId: string): boolean {
  return actionId.startsWith(HITL_FREEFORM_ACTION_PREFIX);
}

export function decodeFreeformHitlActionId(actionId: string): DecodedHitlActionId | null {
  if (!isFreeformAction(actionId)) return null;
  return decodeHitlActionId(
    `${ANSWER_ACTION_PREFIX}${actionId.slice(HITL_FREEFORM_ACTION_PREFIX.length)}`,
  );
}

export function isViewInputAction(actionId: string): boolean {
  return actionId.startsWith(HITL_VIEW_INPUT_ACTION_PREFIX);
}

export function decodeViewInputActionId(actionId: string): DecodedHitlActionId | null {
  if (!isViewInputAction(actionId)) return null;
  return decodeHitlActionId(
    `${ANSWER_ACTION_PREFIX}${actionId.slice(HITL_VIEW_INPUT_ACTION_PREFIX.length)}`,
  );
}

export function buildToolInputModalView(
  request: Interaction | null | undefined,
): Record<string, unknown> {
  const blocks =
    request === null
      ? [plainSection("Loading…")]
      : request === undefined
        ? [plainSection("This request is no longer available.")]
        : toolInputModalBlocks(request);
  return {
    type: "modal",
    title: { type: "plain_text", text: TOOL_INPUT_MODAL_TITLE },
    close: { type: "plain_text", text: "Close" },
    blocks,
  };
}

function toolInputModalBlocks(request: Interaction): BlockKitBlock[] {
  const input = request.call?.input;
  const fields: [string | undefined, unknown][] =
    typeof input === "object" && input !== null && !Array.isArray(input)
      ? Object.entries(input as Record<string, unknown>).filter(([, value]) => value !== undefined)
      : [[undefined, input ?? null]];
  const blocks: BlockKitBlock[] = [];
  if (request.call?.name) {
    blocks.push({
      type: "context",
      elements: [{ type: "plain_text", text: truncatePlainText(request.call.name), emoji: false }],
    });
  }
  for (const [name, value] of fields) {
    if (name !== undefined) {
      blocks.push({
        type: "section",
        text: { type: "mrkdwn", text: `*${truncateSectionText(escapeSlackText(name || '""'))}*` },
      });
    }
    const text = typeof value === "string" ? value || '""' : JSON.stringify(value, null, 2);
    for (const part of splitText(text, SLACK_SECTION_TEXT_MAX_LENGTH))
      blocks.push(plainSection(part));
  }
  if (blocks.length <= SLACK_MODAL_MAX_BLOCKS) return blocks;
  return [
    ...blocks.slice(0, SLACK_MODAL_MAX_BLOCKS - 1),
    {
      type: "context",
      elements: [{ type: "plain_text", text: "The rest of the input is too long to show here." }],
    },
  ];
}

function plainSection(text: string): BlockKitBlock {
  return { type: "section", expand: true, text: { type: "plain_text", text, emoji: false } };
}

function splitText(text: string, size: number): string[] {
  const parts: string[] = [];
  let part = "";
  for (const char of text) {
    if (part.length + char.length > size) {
      parts.push(part);
      part = "";
    }
    part += char;
  }
  parts.push(part);
  return parts;
}

function buildCardButton(
  opt: CardButtonOption,
  actionId: string,
  index: number,
): Record<string, unknown> {
  const button: Record<string, unknown> = {
    type: "button",
    text: { type: "plain_text", text: truncatePlainText(opt.label), emoji: false },
    action_id: `${actionId}:button:${index}`,
    value: opt.id,
  };
  if (opt.style === "primary" || opt.style === "danger") {
    button.style = opt.style;
  }
  return button;
}

function buildOption(opt: SlackInteractionOption): Record<string, unknown> {
  const option: Record<string, unknown> = {
    text: { text: truncatePlainText(opt.label), type: "plain_text" },
    value: opt.id,
  };
  const description = truncatePlainText(opt.description);
  if (description && description.length > 0) {
    option.description = { text: description, type: "plain_text" };
  }
  return option;
}

function renderInteractionCardBlock(
  request: Interaction,
  actionId: string,
): Record<string, unknown> {
  const card: Record<string, unknown> = {
    type: "card",
    body: {
      type: "mrkdwn",
      text: truncateCardBodyText(`*${escapeSlackText(request.request.prompt)}*`),
      verbatim: false,
    },
    actions: cardButtonOptions(request).map((opt, index) => buildCardButton(opt, actionId, index)),
  };
  if (isApprovalRequest(request)) {
    card.subtext = { type: "mrkdwn", text: APPROVAL_PAUSED_TEXT };
  }
  return card;
}

function renderApprovalContainerBlock(
  request: Interaction,
  actionId: string,
  preview: ToolInputPreview,
): BlockKitBlock {
  const buttons = cardButtonOptions(request).map((opt, index) =>
    buildCardButton(opt, actionId, index),
  );
  const primaryFirst = [
    ...buttons.filter((button) => button.style === "primary"),
    ...buttons.filter((button) => button.style !== "primary"),
  ];
  if (preview.shortened) {
    primaryFirst.push({
      type: "button",
      text: { type: "plain_text", text: VIEW_INPUT_LABEL, emoji: false },
      action_id: actionId.replace(ANSWER_ACTION_PREFIX, HITL_VIEW_INPUT_ACTION_PREFIX),
      value: request.interactionId,
    });
  }
  const prompt = request.request.prompt.replace(/\s+/gu, " ").trim();
  return {
    type: "container",
    title: {
      type: "plain_text",
      text: truncateContainerTitle(prompt || (request.call?.name ?? "Approve?")),
    },
    subtitle: { type: "mrkdwn", text: APPROVAL_PAUSED_TEXT },
    has_header_divider: true,
    child_blocks: [preview.block, { type: "actions", elements: primaryFirst }],
  };
}

function cardButtonOptions(request: Interaction): CardButtonOption[] {
  return (request.request.options ?? []).map(toCardButtonOption);
}

function toCardButtonOption(option: SlackInteractionOption): CardButtonOption {
  const result: CardButtonOption = { id: option.id, label: option.label };
  if (option.style === "primary" || option.style === "danger") {
    return { ...result, style: option.style };
  }
  return result;
}

export function buildAnsweredBlocks(input: {
  readonly promptBlocks: readonly unknown[];
  readonly answerLabel: string;
  readonly userId?: string;
}): unknown[] {
  const blocks: unknown[] = [];
  for (const promptBlock of input.promptBlocks) {
    if (promptBlock !== undefined && promptBlock !== null) {
      blocks.push(promptBlock);
    }
  }
  const answerLabel = truncateWithEllipsis(
    escapeSlackText(input.answerLabel),
    SLACK_SECTION_TEXT_MAX_LENGTH - ANSWERED_TEXT_PREFIX.length - ANSWERED_TEXT_SUFFIX.length,
  );
  blocks.push({
    type: "section",
    text: { type: "mrkdwn", text: `${ANSWERED_TEXT_PREFIX}${answerLabel}${ANSWERED_TEXT_SUFFIX}` },
  });
  if (input.userId && input.userId.length > 0) {
    blocks.push({
      type: "context",
      elements: [{ type: "mrkdwn", text: `Answered by <@${input.userId}>` }],
    });
  }
  return blocks;
}

function renderInteractionDetailBlocks(request: Interaction): BlockKitBlock[] {
  const details = formatToolInputDetails(request);
  return details === undefined
    ? []
    : [{ type: "section", text: { type: "mrkdwn", text: details } }];
}

type RichTextElement = Record<string, unknown>;

interface ToolInputPreview {
  readonly block: BlockKitBlock;
  readonly shortened: boolean;
}

function renderToolInputPreview(request: Interaction): ToolInputPreview | undefined {
  if (!isApprovalRequest(request)) return undefined;
  const input = request.call?.input;
  if (input === undefined || input === null) return undefined;

  if (typeof input !== "object" || Array.isArray(input)) {
    const json = JSON.stringify(input, null, 2);
    const text = truncateWithEllipsis(json, TOOL_INPUT_PREVIEW_MAX_LENGTH);
    return {
      block: richText([{ type: "rich_text_preformatted", elements: [plainText(text)] }]),
      shortened: text !== json,
    };
  }

  const entries = Object.entries(input as Record<string, unknown>).filter(
    ([, value]) => value !== undefined,
  );
  if (entries.length === 0) return undefined;

  const fields = entries.slice(0, TOOL_INPUT_PREVIEW_MAX_FIELDS).map(([name, value]) => {
    const isText = typeof value === "string" && value.length > 0;
    return {
      name: truncatePlainText(name || '""'),
      isText,
      raw: isText ? value : JSON.stringify(value),
    };
  });
  const nameLength = fields.reduce((total, field) => total + field.name.length, 0);
  const cap = fairShareCap(
    fields.map((field) => field.raw.length),
    TOOL_INPUT_PREVIEW_MAX_LENGTH - nameLength,
  );
  const lines: RichTextElement[] = [];
  let shortened = false;
  for (const [index, { name, isText, raw }] of fields.entries()) {
    const text = truncateWithEllipsis(raw, Math.max(cap, "...".length));
    shortened ||= text !== raw;
    if (index > 0) lines.push(plainText("\n"));
    lines.push({ ...plainText(name), style: { bold: true } }, plainText("  "));
    lines.push(isText ? plainText(text) : { ...plainText(text), style: { code: true } });
  }
  const hidden = entries.length - fields.length;
  if (hidden > 0) {
    lines.push({
      ...plainText(`\n+${hidden} more field${hidden === 1 ? "" : "s"}`),
      style: { italic: true },
    });
  }
  return {
    block: richText([{ type: "rich_text_section", elements: lines }]),
    shortened: shortened || hidden > 0,
  };
}

function fairShareCap(lengths: readonly number[], budget: number): number {
  const sorted = lengths.toSorted((a, b) => a - b);
  let remaining = budget;
  for (const [index, length] of sorted.entries()) {
    const share = Math.floor(remaining / (sorted.length - index));
    if (length > share) return share;
    remaining -= length;
  }
  return Number.POSITIVE_INFINITY;
}

function richText(elements: RichTextElement[]): BlockKitBlock {
  return { type: "rich_text", elements };
}

function plainText(text: string): RichTextElement {
  return { type: "text", text };
}

function formatToolInputDetails(request: Interaction): string | undefined {
  if (!isApprovalRequest(request)) return undefined;

  const json = JSON.stringify(request.call?.input ?? {}, null, 2);
  if (json === "{}") return undefined;
  const escaped = escapeSlackText(json);

  const bodyBudget =
    SLACK_SECTION_TEXT_MAX_LENGTH - TOOL_INPUT_PREFIX.length - TOOL_INPUT_SUFFIX.length;
  const body = truncateWithEllipsis(escaped, bodyBudget);
  return `${TOOL_INPUT_PREFIX}${body}${TOOL_INPUT_SUFFIX}`;
}

function isApprovalRequest(request: Interaction): boolean {
  return request.request.kind === "approval";
}
