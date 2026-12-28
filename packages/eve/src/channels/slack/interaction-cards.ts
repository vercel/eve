import { sendSlackResponseUrl } from "@chat-adapter/slack/api";
import { escapeSlackText } from "@chat-adapter/slack/format";
import { callSlackApi } from "#channels/slack/api.js";
import { buildAnsweredBlocks, isHitlAction } from "#channels/slack/hitl.js";
import { SLACK_CARD_SUBTEXT_MAX_LENGTH, truncateCardSubtext } from "#channels/slack/limits.js";
import type {
  InteractionHandlerDeps,
  ParsedBlockActionsPayload,
} from "#channels/slack/interactions.js";
import { truncate as truncateWithEllipsis } from "#channel/text.js";

export interface SettledCard {
  readonly label: string;
  readonly text: string;
  readonly userId?: string;
}

function buildSettledHitlMessageBlocks(input: {
  readonly actionId: string;
  readonly card: SettledCard;
  readonly messageBlocks: readonly unknown[];
}): unknown[] {
  const actionBlockIndex = input.messageBlocks.findIndex((block) =>
    blockContainsActionId(block, input.actionId),
  );
  if (actionBlockIndex === -1) {
    return buildAnsweredBlocks({
      promptBlocks: findPromptBlocks(input.messageBlocks),
      answerLabel: input.card.label,
      userId: input.card.userId,
    });
  }

  const actionBlock = input.messageBlocks[actionBlockIndex];
  const answeredBlocks =
    answeredBlocksFromActionBlock({
      answerLabel: input.card.label,
      block: actionBlock,
      userId: input.card.userId,
    }) ??
    buildAnsweredBlocks({
      promptBlocks: promptBlocksFromActionBlock(actionBlock),
      answerLabel: input.card.label,
      userId: input.card.userId,
    });
  return [
    ...input.messageBlocks.slice(0, actionBlockIndex),
    ...answeredBlocks,
    ...input.messageBlocks.slice(actionBlockIndex + 1),
  ];
}

function findPromptBlocks(blocks: readonly unknown[]): unknown[] {
  const promptBlocks: unknown[] = [];
  for (const block of blocks) {
    if (!isObjectRecord(block)) continue;
    const type = block.type;
    if (type === "actions") break;
    if (type === "section" || type === "context" || type === "divider" || type === "image") {
      promptBlocks.push(block);
    }
  }
  return promptBlocks;
}

function blockContainsActionId(block: unknown, actionId: string): boolean {
  if (!isObjectRecord(block)) return false;
  return (
    actionsContainActionId(block.elements, actionId) ||
    actionsContainActionId(block.actions, actionId) ||
    (Array.isArray(block.child_blocks) &&
      block.child_blocks.some((child) => blockContainsActionId(child, actionId)))
  );
}

function actionsContainActionId(actions: unknown, actionId: string): boolean {
  if (!Array.isArray(actions)) return false;
  return actions.some((element) => isObjectRecord(element) && element.action_id === actionId);
}

export function answeredBlocksFromActionBlock(input: {
  readonly answerLabel: string;
  readonly block: unknown;
  readonly userId?: string;
}): unknown[] | undefined {
  if (isObjectRecord(input.block) && input.block.type === "container") {
    const { subtitle: _subtitle, ...container } = withoutContainerActions(input.block);
    const answer = {
      type: "context",
      elements: [{ type: "mrkdwn", text: formatAnsweredCardSubtext(input) }],
    };
    return [{ ...container, child_blocks: [...container.child_blocks, answer] }];
  }
  if (!isObjectRecord(input.block) || input.block.type !== "card") return undefined;

  const { actions: _actions, subtext: _subtext, ...blockWithoutActions } = input.block;
  const answeredCard = {
    ...blockWithoutActions,
    subtext: {
      type: "mrkdwn",
      text: formatAnsweredCardSubtext(input),
      verbatim: false,
    },
  };
  return hasCardContent(answeredCard) ? [answeredCard] : undefined;
}

const ANSWERED_CARD_SUBTEXT_PREFIX = ":white_check_mark: *";
const ANSWERED_CARD_SUBTEXT_SUFFIX = "*";

function formatAnsweredCardSubtext(input: {
  readonly answerLabel: string;
  readonly userId?: string;
}): string {
  const attribution = input.userId === undefined ? "" : ` by <@${input.userId}>`;
  const labelBudget =
    SLACK_CARD_SUBTEXT_MAX_LENGTH -
    ANSWERED_CARD_SUBTEXT_PREFIX.length -
    ANSWERED_CARD_SUBTEXT_SUFFIX.length -
    attribution.length;
  const label = truncateWithEllipsis(escapeSlackText(input.answerLabel), labelBudget);
  return truncateCardSubtext(
    `${ANSWERED_CARD_SUBTEXT_PREFIX}${label}${ANSWERED_CARD_SUBTEXT_SUFFIX}${attribution}`,
  );
}

function withoutContainerActions(
  block: Record<string, unknown>,
): Record<string, unknown> & { child_blocks: unknown[] } {
  const children = Array.isArray(block.child_blocks) ? block.child_blocks : [];
  return {
    ...block,
    child_blocks: children.filter((child) => !isObjectRecord(child) || child.type !== "actions"),
  };
}

function promptBlocksFromActionBlock(block: unknown): unknown[] {
  if (isObjectRecord(block) && block.type === "container") return [withoutContainerActions(block)];
  if (!isObjectRecord(block) || block.type !== "card") return [];

  const { actions: _actions, ...blockWithoutActions } = block;
  return hasCardContent(blockWithoutActions) ? [blockWithoutActions] : [];
}

function hasCardContent(block: Record<string, unknown>): boolean {
  return block.body !== undefined || block.title !== undefined || block.hero_image !== undefined;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export async function settleHitlCard(
  interaction: ParsedBlockActionsPayload,
  deps: InteractionHandlerDeps,
  card: SettledCard,
): Promise<void> {
  const hitlAction = interaction.actions.find((action) => isHitlAction(action.actionId));
  if (!hitlAction?.messageTs) return;

  await updateSettledCard({
    ...(interaction.appId !== undefined && { appId: interaction.appId }),
    blocks: buildSettledHitlMessageBlocks({
      actionId: hitlAction.actionId,
      card,
      messageBlocks: interaction.messageBlocks,
    }),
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
  readonly appId?: string;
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
      promptBlocks: [],
      answerLabel: input.card.label,
      userId: input.card.userId,
    }),
  });
}

async function updateSettledCard(input: {
  readonly appId?: string;
  readonly blocks: unknown[];
  readonly card: SettledCard;
  readonly channelId: string;
  readonly deps: InteractionHandlerDeps;
  readonly installationTeamId?: string;
  readonly messageTs: string;
  readonly responseUrl?: string | undefined;
  readonly threadTs?: string | undefined;
}): Promise<void> {
  if (input.responseUrl !== undefined) {
    await sendSlackResponseUrl(
      input.responseUrl,
      {
        blocks: input.blocks,
        replaceOriginal: true,
        text: input.card.text,
        ...(input.threadTs && input.threadTs !== input.messageTs && { threadTs: input.threadTs }),
      },
      input.deps.api?.fetch !== undefined ? { fetch: input.deps.api.fetch } : undefined,
    );
    return;
  }
  await callSlackApi({
    api: input.deps.api,
    botToken: input.deps.config.credentials?.botToken,
    context: {
      ...(input.appId !== undefined && { appId: input.appId }),
      teamId: input.installationTeamId,
    },
    operation: "chat.update",
    body: {
      channel: input.channelId,
      ts: input.messageTs,
      blocks: input.blocks,
      text: input.card.text,
    },
  });
}
