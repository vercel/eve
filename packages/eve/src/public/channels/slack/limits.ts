import { plainStatusText } from "#channel/reasoning-status.js";
import { truncate as truncateWithEllipsis } from "#public/channels/text.js";

export const SLACK_TYPING_STATUS_MAX_LENGTH = 50;
export const SLACK_BLOCK_KIT_PLAIN_TEXT_MAX_LENGTH = 75;
export const SLACK_SECTION_TEXT_MAX_LENGTH = 3000;
export const SLACK_CARD_BODY_TEXT_MAX_LENGTH = 200;
export const SLACK_CARD_SUBTEXT_MAX_LENGTH = 200;
export const SLACK_MESSAGE_TEXT_MAX_LENGTH = 40000;
export const SLACK_MARKDOWN_TEXT_MAX_LENGTH = 12000;
export const SLACK_MAX_BLOCKS_PER_MESSAGE = 50;
export const SLACK_CONTAINER_TITLE_MAX_LENGTH = 150;
export const SLACK_MODAL_TITLE_MAX_LENGTH = 24;

export function truncateTypingStatus(status: string): string {
  const normalized = plainStatusText(status);
  if (normalized.length <= SLACK_TYPING_STATUS_MAX_LENGTH) return normalized;
  const cut = normalized.slice(0, SLACK_TYPING_STATUS_MAX_LENGTH - 3);
  const space = cut.lastIndexOf(" ");
  return `${(space > SLACK_TYPING_STATUS_MAX_LENGTH / 2 ? cut.slice(0, space) : cut).trimEnd()}...`;
}

export function truncatePlainText(value: string): string;
export function truncatePlainText(value: string | undefined): string | undefined;
export function truncatePlainText(value: string | undefined): string | undefined {
  return value === undefined
    ? undefined
    : truncateWithEllipsis(value, SLACK_BLOCK_KIT_PLAIN_TEXT_MAX_LENGTH);
}

export const truncateSectionText = (value: string): string =>
  truncateWithEllipsis(value, SLACK_SECTION_TEXT_MAX_LENGTH);
export const truncateCardBodyText = (value: string): string =>
  truncateWithEllipsis(value, SLACK_CARD_BODY_TEXT_MAX_LENGTH);
export const truncateCardSubtext = (value: string): string =>
  truncateWithEllipsis(value, SLACK_CARD_SUBTEXT_MAX_LENGTH);
export const truncateMessageText = (value: string): string =>
  truncateWithEllipsis(value, SLACK_MESSAGE_TEXT_MAX_LENGTH);
export const truncateContainerTitle = (value: string): string =>
  truncateWithEllipsis(value, SLACK_CONTAINER_TITLE_MAX_LENGTH);
export const truncateModalTitle = (value: string): string =>
  truncateWithEllipsis(value, SLACK_MODAL_TITLE_MAX_LENGTH);
