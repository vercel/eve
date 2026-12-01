import { sendSlackResponseUrl } from "#compiled/@chat-adapter/slack/api.js";
import { escapeSlackText, unescapeSlackText } from "#compiled/@chat-adapter/slack/format.js";
import type { Interaction } from "#channel/interaction-prompts.js";
import { callSlackApi } from "#public/channels/slack/api.js";
import type { BlockKitBlock } from "#public/channels/slack/blocks.js";
import type {
  InteractionHandlerDeps,
  ParsedBlockActionsPayload,
} from "#public/channels/slack/interactions.js";
import {
  SLACK_CARD_SUBTEXT_MAX_LENGTH,
  SLACK_SECTION_TEXT_MAX_LENGTH,
  truncateCardBodyText,
  truncateCardSubtext,
  truncateContainerTitle,
  truncateModalTitle,
  truncatePlainText,
  truncateSectionText,
} from "#public/channels/slack/limits.js";
import type { SlackInteractionCardParts } from "#public/channels/slack/renderers.js";
import type { SlackSessionTarget } from "#public/channels/slack/slackChannel.js";
import { truncate as truncateWithEllipsis } from "#public/channels/text.js";
import { isObject } from "#shared/guards.js";
import { type Answer, parseAnswer, type ValidatedAnswer } from "#shared/input.js";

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
const RADIO_SELECT_OPTION_LIMIT = 6;
const BUTTON_ACTION_ID_RE = /^(?:(?<kind>tool-approval):)?(?<requestId>.+):button:\d+$/u;
const TOOL_INPUT_PREFIX = "*Tool input*\n```\n";
const TOOL_INPUT_SUFFIX = "\n```";
const APPROVAL_PAUSED_TEXT = "I've paused until someone approves or denies.";
const ANSWERED_PREFIX = ":white_check_mark: *";

type SlackInteractionOption = NonNullable<Interaction["request"]["options"]>[number];
type CardButtonOption = Pick<SlackInteractionOption, "id" | "label" | "style">;

/** Slack session a routed HITL widget answers back to. */
export type SlackHitlRoute = SlackSessionTarget;

/** Subset of one Slack interactivity action the HITL decoder reads. Mirrors the relevant fields of `SlackInteractionAction`. */
export interface SlackHitlAction {
  readonly actionId: string;
  /** `value` field on Slack `button` payloads. */
  readonly value?: string;
  /** `selected_option.value` field on radio / static-select payloads. */
  readonly selectedOptionValue?: string;
}

/** Resolved HITL response derived from one Slack interactivity action. Slack-local classification stays beside the eve input response so presentation metadata cannot cross the durable session-inbox boundary. */
export interface DerivedHitlResponse {
  readonly kind?: "tool-approval";
  readonly response: Answer;
  readonly route?: SlackHitlRoute;
}

interface DecodedHitlActionId {
  button: boolean;
  kind?: "tool-approval";
  requestId: string;
  route?: SlackHitlRoute;
}

export interface SettledCard {
  readonly label: string;
  readonly text: string;
  readonly userId?: string;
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

export function answerLabelOf(action: {
  readonly blockId?: string;
  readonly label?: string;
  readonly selectedOptionValue?: string;
}): string | undefined {
  const isUse =
    action.selectedOptionValue === undefined && action.blockId?.startsWith(USE_BLOCK_PREFIX);
  return isUse && action.label?.startsWith(USE_LABEL_PREFIX)
    ? action.label.slice(USE_LABEL_PREFIX.length)
    : action.label;
}

/** Decodes one Slack interactivity action on a widget from {@link renderInteractionBlocks} into an HITL response, or returns `null` when the action does not match an HITL widget eve rendered. */
export const answerFromSlackAction: (action: SlackHitlAction) => DerivedHitlResponse | null = (
  action,
) => decodeHitlResponse(action);

export function decodeHitlResponse(
  action: SlackHitlAction,
): (DerivedHitlResponse & { readonly response: ValidatedAnswer }) | null {
  const decoded = decodeHitlActionId(action.actionId);
  const optionId = action.selectedOptionValue ?? action.value;
  if (!decoded || optionId === undefined || (action.value !== undefined && !decoded.button))
    return null;
  return {
    ...(decoded.kind !== undefined && { kind: decoded.kind }),
    response: parseAnswer({ interactionId: decoded.requestId, optionId }),
    ...(decoded.route !== undefined && { route: decoded.route }),
  };
}

export function isHitlAction(actionId: string): boolean {
  return actionId.startsWith(ANSWER_ACTION_PREFIX);
}

export function isFreeformAction(actionId: string): boolean {
  return actionId.startsWith(HITL_FREEFORM_ACTION_PREFIX);
}

export function decodeFreeformHitlActionId(actionId: string): DecodedHitlActionId | null {
  return isFreeformAction(actionId)
    ? decodeHitlActionId(
        `${ANSWER_ACTION_PREFIX}${actionId.slice(HITL_FREEFORM_ACTION_PREFIX.length)}`,
      )
    : null;
}

export function decodeHitlActionId(actionId: string): DecodedHitlActionId | null {
  if (!actionId.startsWith(ANSWER_ACTION_PREFIX)) return null;
  let encoded = actionId.slice(ANSWER_ACTION_PREFIX.length);
  let route: SlackHitlRoute | undefined;
  if (encoded.startsWith("route:")) {
    encoded = encoded.slice(6);
    const first = encoded.indexOf(":");
    const second = encoded.indexOf(":", first + 1);
    if (first <= 0 || second <= first + 1) return null;
    route = { channelId: encoded.slice(0, first), threadTs: encoded.slice(first + 1, second) };
    encoded = encoded.slice(second + 1);
  } else if (encoded.startsWith("code:")) {
    encoded = encoded.slice(5);
    const end = encoded.indexOf(":");
    if (end <= 0) return null;
    route = { channelId: encoded.slice(0, end), codeChannel: true };
    encoded = encoded.slice(end + 1);
  }
  const button = BUTTON_ACTION_ID_RE.exec(encoded);
  const rawId = button?.groups?.requestId ?? encoded;
  const isApproval = rawId.startsWith("tool-approval:");
  const requestId = isApproval ? rawId.slice("tool-approval:".length) : rawId;
  if (!requestId) return null;
  const kind = button?.groups?.kind === "tool-approval" || isApproval ? "tool-approval" : undefined;
  return {
    button: button !== null,
    ...(kind !== undefined && { kind }),
    requestId,
    ...(route !== undefined && { route }),
  };
}

function encodeHitlActionId(request: Interaction, route?: SlackHitlRoute): string {
  const id = `${request.request.kind === "approval" ? "tool-approval:" : ""}${request.interactionId}`;
  if (!route) return `${ANSWER_ACTION_PREFIX}${id}`;
  return route.codeChannel
    ? `${ANSWER_ACTION_PREFIX}code:${route.channelId}:${id}`
    : `${ANSWER_ACTION_PREFIX}route:${route.channelId}:${route.threadTs}:${id}`;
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
    text: { text: truncateSectionText(escapeSlackText(request.request.prompt)), type: "mrkdwn" },
    type: "section",
  };
  const detailsText = formatToolInputDetails(request);
  const details = detailsText
    ? [{ text: { text: detailsText, type: "mrkdwn" }, type: "section" }]
    : [];
  const actionId = encodeHitlActionId(request, route);
  const options = request.request.options;

  if (options && options.length > 0 && request.request.display === "select") {
    const widget: Record<string, unknown> =
      options.length <= RADIO_SELECT_OPTION_LIMIT
        ? { action_id: actionId, options: options.map(buildOption), type: "radio_buttons" }
        : {
            action_id: actionId,
            options: options.map(buildOption),
            placeholder: { text: "Choose an option", type: "plain_text" },
            type: "static_select",
          };
    const initial = options.find((o) => o.id === request.request.initialOptionId);
    if (!initial) return [prompt, ...details, { elements: [widget], type: "actions" }];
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
        block_id: `${USE_BLOCK_PREFIX}${request.interactionId}`,
        elements: [widget, use],
        type: "actions",
      },
    ];
  }

  if (options && options.length > 0) {
    const preview = renderToolInputPreviewBlock(request);
    if (preview) {
      const buttons = cardButtonOptions(request).map((o, i) => buildCardButton(o, actionId, i));
      const ordered = [
        ...buttons.filter((b) => b.style === "primary"),
        ...buttons.filter((b) => b.style !== "primary"),
      ];
      const title =
        request.request.prompt.replace(/\s+/gu, " ").trim() || (request.call?.name ?? "Approve?");
      return [
        {
          child_blocks: [preview, { elements: ordered, type: "actions" }],
          has_header_divider: true,
          subtitle: { text: APPROVAL_PAUSED_TEXT, type: "mrkdwn" },
          title: { text: truncateContainerTitle(title), type: "plain_text" },
          type: "container",
        },
      ];
    }
    return [
      {
        actions: cardButtonOptions(request).map((o, i) => buildCardButton(o, actionId, i)),
        body: {
          text: truncateCardBodyText(`*${escapeSlackText(request.request.prompt)}*`),
          type: "mrkdwn",
          verbatim: false,
        },
        ...(request.request.kind === "approval" && {
          subtext: { text: APPROVAL_PAUSED_TEXT, type: "mrkdwn" },
        }),
        type: "card",
      },
    ];
  }

  if (request.request.allowFreeform === true || !options || options.length === 0) {
    return [
      prompt,
      ...details,
      {
        elements: [
          {
            action_id: actionId.replace(ANSWER_ACTION_PREFIX, HITL_FREEFORM_ACTION_PREFIX),
            style: "primary",
            text: { text: "Type your answer", type: "plain_text" },
            type: "button",
            value: request.interactionId,
          },
        ],
        type: "actions",
      },
    ];
  }

  return [prompt];
}

export function renderInteractionPostParts(
  request: Interaction,
  route?: SlackHitlRoute,
): SlackInteractionCardParts {
  return {
    controls: {
      blocks: renderInteractionBlocks(request, route),
      text: escapeSlackText(request.request.prompt),
    },
  };
}

export function buildFreeformModalView(input: {
  readonly metadata: HitlFreeformModalMetadata;
  readonly prompt?: string;
}): Record<string, unknown> {
  return {
    blocks: [
      ...(input.prompt
        ? [{ text: { text: truncateSectionText(input.prompt), type: "mrkdwn" }, type: "section" }]
        : []),
      {
        block_id: HITL_FREEFORM_MODAL_BLOCK_ID,
        element: {
          action_id: HITL_FREEFORM_MODAL_ACTION_ID,
          multiline: true,
          placeholder: { text: "Type your answer here...", type: "plain_text" },
          type: "plain_text_input",
        },
        label: { text: "Answer", type: "plain_text" },
        type: "input",
      },
    ],
    callback_id: HITL_FREEFORM_MODAL_CALLBACK_ID,
    close: { text: "Cancel", type: "plain_text" },
    private_metadata: JSON.stringify(input.metadata),
    submit: { text: "Submit", type: "plain_text" },
    title: {
      text: input.prompt ? truncateModalTitle(unescapeSlackText(input.prompt)) : "Your answer",
      type: "plain_text",
    },
    type: "modal",
  };
}

export function buildAnsweredBlocks(input: {
  readonly promptBlocks: readonly unknown[];
  readonly answerLabel: string;
  readonly userId?: string;
}): unknown[] {
  const label = truncateWithEllipsis(
    escapeSlackText(input.answerLabel),
    SLACK_SECTION_TEXT_MAX_LENGTH - ANSWERED_PREFIX.length - 1,
  );
  return [
    ...input.promptBlocks.filter((b) => b !== undefined && b !== null),
    { text: { text: `${ANSWERED_PREFIX}${label}*`, type: "mrkdwn" }, type: "section" },
    ...(input.userId
      ? [
          {
            elements: [{ text: `Answered by <@${input.userId}>`, type: "mrkdwn" }],
            type: "context",
          },
        ]
      : []),
  ];
}

export function answeredBlocksFromActionBlock(input: {
  readonly answerLabel: string;
  readonly block: unknown;
  readonly userId?: string;
}): unknown[] | undefined {
  if (!isObject(input.block)) return undefined;
  const by = input.userId === undefined ? "" : ` by <@${input.userId}>`;
  const budget = SLACK_CARD_SUBTEXT_MAX_LENGTH - ANSWERED_PREFIX.length - 1 - by.length;
  const subtext = truncateCardSubtext(
    `${ANSWERED_PREFIX}${truncateWithEllipsis(escapeSlackText(input.answerLabel), budget)}*${by}`,
  );
  if (input.block.type === "container") {
    const { subtitle: _, ...container } = withoutContainerActions(input.block) as Record<
      string,
      unknown
    > & {
      child_blocks: unknown[];
      subtitle?: unknown;
    };
    return [
      {
        ...container,
        child_blocks: [
          ...container.child_blocks,
          { elements: [{ text: subtext, type: "mrkdwn" }], type: "context" },
        ],
      },
    ];
  }
  if (input.block.type !== "card") return undefined;
  const { actions: _a, subtext: _s, ...rest } = input.block as Record<string, unknown>;
  const answered: Record<string, unknown> = {
    ...rest,
    subtext: { text: subtext, type: "mrkdwn", verbatim: false },
  };
  return answered.body !== undefined ||
    answered.title !== undefined ||
    answered.hero_image !== undefined
    ? [answered]
    : undefined;
}

export async function settleHitlCard(
  interaction: ParsedBlockActionsPayload,
  deps: InteractionHandlerDeps,
  card: SettledCard,
): Promise<void> {
  const hitlAction = interaction.actions.find((a) => isHitlAction(a.actionId));
  if (!hitlAction?.messageTs) return;
  const idx = interaction.messageBlocks.findIndex((b) =>
    blockContainsActionId(b, hitlAction.actionId),
  );
  let blocks: unknown[];
  if (idx === -1) {
    const promptBlocks: unknown[] = [];
    for (const b of interaction.messageBlocks) {
      if (!isObject(b)) continue;
      if (b.type === "actions") break;
      if (
        b.type === "section" ||
        b.type === "context" ||
        b.type === "divider" ||
        b.type === "image"
      ) {
        promptBlocks.push(b);
      }
    }
    blocks = buildAnsweredBlocks({ answerLabel: card.label, promptBlocks, userId: card.userId });
  } else {
    const target = interaction.messageBlocks[idx];
    const promptBlocks =
      isObject(target) && target.type === "container"
        ? [withoutContainerActions(target)]
        : isObject(target) && target.type === "card"
          ? (() => {
              const { actions: _, ...rest } = target;
              return rest.body !== undefined ||
                rest.title !== undefined ||
                rest.hero_image !== undefined
                ? [rest]
                : [];
            })()
          : [];
    const answered =
      answeredBlocksFromActionBlock({
        answerLabel: card.label,
        block: target,
        userId: card.userId,
      }) ?? buildAnsweredBlocks({ answerLabel: card.label, promptBlocks, userId: card.userId });
    blocks = [
      ...interaction.messageBlocks.slice(0, idx),
      ...answered,
      ...interaction.messageBlocks.slice(idx + 1),
    ];
  }
  await updateSettledCard({
    blocks,
    card,
    channelId: interaction.channelId,
    deps,
    installationTeamId: interaction.installationTeamId,
    messageTs: hitlAction.messageTs,
    responseUrl: interaction.ephemeral ? hitlAction.responseUrl : undefined,
    threadTs: interaction.threadTs,
  });
}

export async function settleFreeformCard(input: {
  readonly card: SettledCard;
  readonly channelId: string;
  readonly deps: InteractionHandlerDeps;
  readonly installationTeamId?: string;
  readonly messageTs: string;
  readonly responseUrl?: string;
  readonly threadTs?: string;
}): Promise<void> {
  await updateSettledCard({
    ...input,
    blocks: buildAnsweredBlocks({
      answerLabel: input.card.label,
      promptBlocks: [],
      userId: input.card.userId,
    }),
  });
}

async function updateSettledCard(input: {
  readonly blocks: unknown[];
  readonly card: SettledCard;
  readonly channelId: string;
  readonly deps: InteractionHandlerDeps;
  readonly installationTeamId?: string;
  readonly messageTs: string;
  readonly responseUrl?: string;
  readonly threadTs?: string;
}): Promise<void> {
  if (input.responseUrl !== undefined) {
    await sendSlackResponseUrl(input.responseUrl, {
      blocks: input.blocks,
      replaceOriginal: true,
      text: input.card.text,
      ...(input.threadTs && input.threadTs !== input.messageTs && { threadTs: input.threadTs }),
    });
    return;
  }
  await callSlackApi({
    api: input.deps.api,
    body: {
      blocks: input.blocks,
      channel: input.channelId,
      text: input.card.text,
      ts: input.messageTs,
    },
    botToken: input.deps.config.credentials?.botToken,
    context: { teamId: input.installationTeamId },
    operation: "chat.update",
  });
}

function withoutContainerActions(block: Record<string, unknown>) {
  const children = Array.isArray(block.child_blocks) ? block.child_blocks : [];
  return { ...block, child_blocks: children.filter((c) => !isObject(c) || c.type !== "actions") };
}

function blockContainsActionId(block: unknown, actionId: string): boolean {
  if (!isObject(block)) return false;
  const has = (list: unknown) =>
    Array.isArray(list) && list.some((e) => isObject(e) && e.action_id === actionId);
  return (
    has(block.elements) ||
    has(block.actions) ||
    (Array.isArray(block.child_blocks) &&
      block.child_blocks.some((c) => blockContainsActionId(c, actionId)))
  );
}

function buildCardButton(
  opt: CardButtonOption,
  actionId: string,
  index: number,
): Record<string, unknown> {
  const button: Record<string, unknown> = {
    action_id: `${actionId}:button:${index}`,
    text: { emoji: false, text: truncatePlainText(opt.label), type: "plain_text" },
    type: "button",
    value: opt.id,
  };
  if (opt.style === "primary" || opt.style === "danger") button.style = opt.style;
  return button;
}

function buildOption(opt: SlackInteractionOption): Record<string, unknown> {
  const desc = truncatePlainText(opt.description);
  const option: Record<string, unknown> = {
    text: { text: truncatePlainText(opt.label), type: "plain_text" },
    value: opt.id,
  };
  if (desc) option.description = { text: desc, type: "plain_text" };
  return option;
}

function cardButtonOptions(request: Interaction): CardButtonOption[] {
  const options = request.request.options ?? [];
  const toOpt = (o: SlackInteractionOption): CardButtonOption =>
    o.style === "primary" || o.style === "danger"
      ? { id: o.id, label: o.label, style: o.style }
      : { id: o.id, label: o.label };
  if (request.request.kind !== "approval") return options.map(toOpt);
  const allow = options.find((o) => o.id === "approve");
  const deny = options.find((o) => o.id === "deny");
  return allow && deny
    ? [
        { id: deny.id, label: "Deny" },
        { id: allow.id, label: "Approve", style: "primary" },
      ]
    : options.map(toOpt);
}

function renderToolInputPreviewBlock(request: Interaction): BlockKitBlock | undefined {
  if (request.request.kind !== "approval") return undefined;
  const input = request.call?.input;
  if (input === undefined || input === null) return undefined;
  if (typeof input !== "object" || Array.isArray(input)) {
    return {
      elements: [
        {
          elements: [
            { text: truncateWithEllipsis(JSON.stringify(input, null, 2), 1500), type: "text" },
          ],
          type: "rich_text_preformatted",
        },
      ],
      type: "rich_text",
    };
  }
  const entries = Object.entries(input as Record<string, unknown>).filter(
    ([, v]) => v !== undefined,
  );
  if (entries.length === 0) return undefined;
  const lines: Record<string, unknown>[] = [];
  let budget = 1500;
  let shown = 0;
  for (const [name, value] of entries) {
    if (shown === 10 || budget <= name.length + 3) break;
    budget -= name.length;
    const isText = typeof value === "string" && value.length > 0;
    const text = truncateWithEllipsis(
      isText ? value : JSON.stringify(value),
      Math.min(500, budget),
    );
    budget -= text.length;
    if (shown > 0) lines.push({ text: "\n", type: "text" });
    lines.push(
      { style: { bold: true }, text: name || '""', type: "text" },
      { text: "  ", type: "text" },
      isText ? { type: "text", text } : { type: "text", text, style: { code: true } },
    );
    shown += 1;
  }
  const hidden = entries.length - shown;
  if (hidden > 0) {
    lines.push({
      style: { italic: true },
      text: `\n+${hidden} more field${hidden === 1 ? "" : "s"}`,
      type: "text",
    });
  }
  return { elements: [{ elements: lines, type: "rich_text_section" }], type: "rich_text" };
}

function formatToolInputDetails(request: Interaction): string | undefined {
  if (request.request.kind !== "approval") return undefined;
  const json = JSON.stringify(request.call?.input ?? {}, null, 2);
  if (json === "{}") return undefined;
  const budget =
    SLACK_SECTION_TEXT_MAX_LENGTH - TOOL_INPUT_PREFIX.length - TOOL_INPUT_SUFFIX.length;
  return `${TOOL_INPUT_PREFIX}${truncateWithEllipsis(escapeSlackText(json), budget)}${TOOL_INPUT_SUFFIX}`;
}
