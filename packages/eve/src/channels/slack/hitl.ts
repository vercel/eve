import {
  truncateCardBodyText,
  SLACK_SECTION_TEXT_MAX_LENGTH,
  truncateContainerTitle,
  truncateModalTitle,
  truncatePlainText,
  truncateSectionText,
} from "#channels/slack/limits.js";
import {
  escapeSlackText,
  markdownBoldToSlackMrkdwn,
  unescapeSlackText,
} from "@chat-adapter/slack/format";
import type { BlockKitBlock } from "#channels/slack/blocks.js";
import type { ButtonStyle } from "#channels/slack/cards.js";
import type { SlackInteractionCard, SlackInteractionCardParts } from "#channels/slack/renderers.js";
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
const HITL_TOKEN_ROUTE_PREFIX = `${ANSWER_ACTION_PREFIX}tok:`;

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
const APPROVAL_PAUSED_TEXT = "I've paused until someone approves or denies.";
const ANSWERED_TEXT_PREFIX = ":white_check_mark: *";
const ANSWERED_TEXT_SUFFIX = "*";

type SlackInteractionOption = NonNullable<Interaction["request"]["options"]>[number];
type CardButtonOption = Pick<SlackInteractionOption, "id" | "label" | "style">;

/** Per-option presentation overrides for {@link renderInteractionControls}. */
export interface SlackInteractionOptionOverride {
  /** Replacement label for the button or select option. */
  readonly label?: string;
  /** Replacement description for a select option, or `""` to omit it. */
  readonly description?: string;
  /** Replacement button style; `"default"` clears any color style. */
  readonly style?: ButtonStyle;
}

/** Presentation overrides for {@link renderInteractionControls}. */
export interface SlackInteractionControlOptions {
  /**
   * Per-option overrides keyed by option `id` (such as `"approve"` or `"deny"`).
   * Updates labels, select descriptions, and button styles without changing eve's
   * control kind, action IDs, or values.
   */
  readonly options?: Readonly<Record<string, SlackInteractionOptionOverride>>;
  /** Label and style overrides for the freeform `"Type your answer"` button. */
  readonly freeform?: {
    readonly label?: string;
    readonly style?: ButtonStyle;
  };
  /** Placeholder text for a `static_select` dropdown (defaults to `"Choose an option"`). */
  readonly placeholder?: string;
}

type SlackControlPlainText = {
  readonly type: "plain_text";
  readonly text: string;
  readonly emoji?: boolean;
};

type SlackControlSelectOption = {
  readonly text: { readonly type: "plain_text"; readonly text: string };
  readonly value: string;
  readonly description?: { readonly type: "plain_text"; readonly text: string };
};

type SlackControlButton = {
  readonly type: "button";
  readonly action_id: string;
  readonly text: SlackControlPlainText;
  readonly value: string;
  readonly style?: "primary" | "danger";
};

/** One interactive Slack Block Kit element emitted by {@link renderInteractionControls}. */
export type SlackInteractionControlElement =
  | SlackControlButton
  | {
      readonly type: "radio_buttons";
      readonly action_id: string;
      readonly options: readonly SlackControlSelectOption[];
      readonly initial_option?: SlackControlSelectOption;
    }
  | {
      readonly type: "static_select";
      readonly action_id: string;
      readonly options: readonly SlackControlSelectOption[];
      readonly placeholder: { readonly type: "plain_text"; readonly text: string };
      readonly initial_option?: SlackControlSelectOption;
    };

/**
 * Slack Block Kit `actions` block holding eve's interaction controls,
 * assignable to {@link BlockKitBlock}.
 */
export type SlackInteractionActionsBlock = {
  readonly type: "actions";
  readonly block_id?: string;
  readonly elements: readonly SlackInteractionControlElement[];
};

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
  } else if (encoded.startsWith("tok:")) {
    encoded = encoded.slice("tok:".length);
    const first = encoded.indexOf(":");
    const second = encoded.indexOf(":", first + 1);
    const third = encoded.indexOf(":", second + 1);
    if (first <= 0 || second <= first + 1 || third <= second + 1) return null;
    const channelId = encoded.slice(0, first);
    const threadTs = encoded.slice(first + 1, second);
    let continuationToken: string;
    try {
      continuationToken = decodeURIComponent(encoded.slice(second + 1, third));
    } catch {
      return null;
    }
    if (continuationToken.length === 0) return null;
    route =
      threadTs === "-"
        ? { channelId, codeChannel: true, continuationToken }
        : { channelId, continuationToken, threadTs: threadTs === "_" ? "" : threadTs };
    encoded = encoded.slice(third + 1);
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
  if (route.continuationToken !== undefined && route.continuationToken.length > 0) {
    const threadPart =
      route.codeChannel === true ? "-" : route.threadTs.length > 0 ? route.threadTs : "_";
    return `${HITL_TOKEN_ROUTE_PREFIX}${route.channelId}:${threadPart}:${encodeURIComponent(route.continuationToken)}:${requestIdentity}`;
  }
  return route.codeChannel === true
    ? `${HITL_CODE_CHANNEL_ROUTE_PREFIX}${route.channelId}:${requestIdentity}`
    : `${HITL_ROUTE_PREFIX}${route.channelId}:${route.threadTs}:${requestIdentity}`;
}

/**
 * Renders eve's interactive controls for one open, unanswered interaction as a
 * Slack Block Kit `actions` block, independent of eve's default card layout.
 * Returns `null` once the interaction is answered or settled, or for sign-ins.
 *
 * Inside a Slack renderer's `interactionCard(card, next)` hook, pass `card` so
 * direct-message, ephemeral, code-channel, and custom-keyed routes are preserved
 * automatically.
 */
export function renderInteractionControls(
  card: SlackInteractionCard,
  options?: SlackInteractionControlOptions,
): SlackInteractionActionsBlock | null;
export function renderInteractionControls(
  request: Interaction,
  options?: SlackInteractionControlOptions & { readonly route?: SlackHitlRoute },
): SlackInteractionActionsBlock | null;
export function renderInteractionControls(
  target: SlackInteractionCard | Interaction,
  options?: SlackInteractionControlOptions & { readonly route?: SlackHitlRoute },
): SlackInteractionActionsBlock | null {
  const isCard = "interaction" in target;
  const request = isCard ? target.interaction : target;
  if (
    request.request.kind === "sign-in" ||
    request.status !== "open" ||
    request.answer !== undefined
  ) {
    return null;
  }
  const route = isCard ? target.route : options?.route;
  return buildInteractionControls(request, route, options);
}

function buildInteractionControls(
  request: Interaction,
  route?: SlackHitlRoute,
  overrides?: SlackInteractionControlOptions,
): SlackInteractionActionsBlock | null {
  const actionId = encodeHitlActionId(request, route);
  const options = request.request.options;
  const acceptsFreeform =
    request.request.allowFreeform === true || !options || options.length === 0;

  if (
    options &&
    options.length > 0 &&
    (request.request.display === "select" || !fitsCard(options))
  ) {
    const builtOptions = options.map((option) =>
      buildOption(option, optionOverrideOf(overrides, option.id)),
    );
    const initial = options.find((option) => option.id === request.request.initialOptionId);
    const initialOverride =
      initial === undefined ? undefined : optionOverrideOf(overrides, initial.id);
    const initialOption = initial === undefined ? undefined : buildOption(initial, initialOverride);
    const widget: SlackInteractionControlElement =
      options.length <= RADIO_SELECT_OPTION_LIMIT
        ? {
            type: "radio_buttons",
            action_id: actionId,
            options: builtOptions,
            ...(initialOption !== undefined && { initial_option: initialOption }),
          }
        : {
            type: "static_select",
            action_id: actionId,
            options: builtOptions,
            placeholder: {
              type: "plain_text",
              text: truncatePlainText(resolveLabel("Choose an option", overrides?.placeholder)),
            },
            ...(initialOption !== undefined && { initial_option: initialOption }),
          };
    if (initial === undefined) return { type: "actions", elements: [widget] };
    const initialLabel = resolveLabel(initial.label, initialOverride?.label);
    const useStyle = resolveButtonStyle("primary", initialOverride?.style);
    const use = buildCardButton(
      {
        id: initial.id,
        label: `${USE_LABEL_PREFIX}${initialLabel}`,
        ...(useStyle !== undefined && { style: useStyle }),
      },
      actionId,
      0,
    );
    return {
      type: "actions",
      block_id: `${USE_BLOCK_PREFIX}${request.interactionId}`,
      elements: [widget, use],
    };
  }

  if (options && options.length > 0) {
    const buttons = options.map((option, index) => {
      const override = optionOverrideOf(overrides, option.id);
      const style = resolveButtonStyle(option.style, override?.style);
      return buildCardButton(
        {
          id: option.id,
          label: resolveLabel(option.label, override?.label),
          ...(style !== undefined && { style }),
        },
        actionId,
        index,
      );
    });
    return { type: "actions", elements: buttons };
  }

  if (acceptsFreeform) {
    const freeformActionId = actionId.replace(ANSWER_ACTION_PREFIX, HITL_FREEFORM_ACTION_PREFIX);
    const label = truncatePlainText(resolveLabel("Type your answer", overrides?.freeform?.label));
    const style = resolveButtonStyle("primary", overrides?.freeform?.style);
    return {
      type: "actions",
      elements: [
        {
          type: "button",
          action_id: freeformActionId,
          text: { type: "plain_text", text: label },
          ...(style !== undefined && { style }),
          value: request.interactionId,
        },
      ],
    };
  }

  return null;
}

function optionOverrideOf(
  overrides: SlackInteractionControlOptions | undefined,
  optionId: string,
): SlackInteractionOptionOverride | undefined {
  const map = overrides?.options;
  return map !== undefined && Object.hasOwn(map, optionId) ? map[optionId] : undefined;
}

function resolveLabel(base: string, override?: string): string {
  return override !== undefined && override.length > 0 ? override : base;
}

function resolveButtonStyle(
  base: CardButtonOption["style"],
  override?: ButtonStyle,
): "primary" | "danger" | undefined {
  const style = override ?? base;
  return style === "primary" || style === "danger" ? style : undefined;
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
 *   being approved and the controls read as a single card.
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
    text: { text: truncateSectionText(formatPromptMrkdwn(request.request.prompt)), type: "mrkdwn" },
    type: "section",
  };
  const details = renderInteractionDetailBlocks(request);
  const controls = buildInteractionControls(request, route);
  if (controls === null) return [prompt];

  const options = request.request.options;
  const usesButtonsCard =
    options !== undefined &&
    options.length > 0 &&
    request.request.display !== "select" &&
    fitsCard(options);
  if (!usesButtonsCard) return [prompt, ...details, controls];

  const buttons = controls.elements as readonly SlackControlButton[];
  const input = renderToolInputPreviewBlock(request);
  return input === undefined
    ? [renderInteractionCardBlock(request, buttons)]
    : [renderApprovalContainerBlock(request, buttons, input)];
}

function formatPromptMrkdwn(prompt: string): string {
  return markdownBoldToSlackMrkdwn(escapeSlackText(prompt));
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
  return { controls: { blocks, text: formatPromptMrkdwn(request.request.prompt) } };
}

export type HitlFreeformModalMetadata = SlackSessionTarget & {
  readonly appId?: string;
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
    ? [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: truncateSectionText(markdownBoldToSlackMrkdwn(input.prompt)),
          },
        },
      ]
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

function buildCardButton(
  opt: CardButtonOption,
  actionId: string,
  index: number,
): SlackControlButton {
  const button: {
    type: "button";
    text: SlackControlPlainText;
    action_id: string;
    value: string;
    style?: "primary" | "danger";
  } = {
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

function buildOption(
  opt: SlackInteractionOption,
  override?: SlackInteractionOptionOverride,
): SlackControlSelectOption {
  const label = resolveLabel(opt.label, override?.label);
  const rawDescription =
    override?.description !== undefined ? override.description : opt.description;
  const description = truncatePlainText(rawDescription);
  const option: {
    text: { readonly type: "plain_text"; readonly text: string };
    value: string;
    description?: { readonly type: "plain_text"; readonly text: string };
  } = {
    text: { text: truncatePlainText(label), type: "plain_text" },
    value: opt.id,
  };
  if (description && description.length > 0) {
    option.description = { text: description, type: "plain_text" };
  }
  return option;
}

function renderInteractionCardBlock(
  request: Interaction,
  buttons: readonly SlackControlButton[],
): Record<string, unknown> {
  const escaped = escapeSlackText(request.request.prompt);
  const formatted = markdownBoldToSlackMrkdwn(escaped);
  const bodyText = formatted === escaped ? `*${escaped}*` : formatted;
  const card: Record<string, unknown> = {
    type: "card",
    body: {
      type: "mrkdwn",
      text: truncateCardBodyText(bodyText),
      verbatim: false,
    },
    actions: buttons,
  };
  if (isApprovalRequest(request)) {
    card.subtext = { type: "mrkdwn", text: APPROVAL_PAUSED_TEXT };
  }
  return card;
}

function renderApprovalContainerBlock(
  request: Interaction,
  buttons: readonly SlackControlButton[],
  input: BlockKitBlock,
): BlockKitBlock {
  const primaryFirst = [
    ...buttons.filter((button) => button.style === "primary"),
    ...buttons.filter((button) => button.style !== "primary"),
  ];
  const prompt = request.request.prompt.replace(/\s+/gu, " ").trim();
  return {
    type: "container",
    title: {
      type: "plain_text",
      text: truncateContainerTitle(prompt || (request.call?.name ?? "Approve?")),
    },
    subtitle: { type: "mrkdwn", text: APPROVAL_PAUSED_TEXT },
    has_header_divider: true,
    child_blocks: [input, { type: "actions", elements: primaryFirst }],
  };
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

function renderToolInputPreviewBlock(request: Interaction): BlockKitBlock | undefined {
  if (!isApprovalRequest(request)) return undefined;
  const input = request.call?.input;
  if (input === undefined || input === null) return undefined;

  if (typeof input !== "object" || Array.isArray(input)) {
    const json = JSON.stringify(input, null, 2);
    const text = truncateWithEllipsis(json, TOOL_INPUT_PREVIEW_MAX_LENGTH);
    return richText([{ type: "rich_text_preformatted", elements: [plainText(text)] }]);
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
  for (const [index, { name, isText, raw }] of fields.entries()) {
    const text = truncateWithEllipsis(raw, Math.max(cap, "...".length));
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
  return richText([{ type: "rich_text_section", elements: lines }]);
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
