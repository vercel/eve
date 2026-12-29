import type { BlockKitBlock } from "#channels/slack/blocks.js";
import type {
  SlackFindActionsOptions,
  SlackSimulatedAction,
  SlackSimulatedMessage,
} from "#channels/slack/testing/types.js";
import { isObject, readNonEmptyString } from "#shared/guards.js";

interface SlackTextNode {
  readonly text: string;
  readonly type?: string;
}

interface SlackOptionNode {
  readonly text: SlackTextNode;
  readonly value: string;
}

function readTextNode(value: unknown): SlackTextNode | undefined {
  if (!isObject(value)) return undefined;
  const text = readNonEmptyString(value.text);
  if (text === undefined) return undefined;
  const type = readNonEmptyString(value.type);
  return type === undefined ? { text } : { text, type };
}

function readOptions(value: unknown): SlackOptionNode[] {
  if (!Array.isArray(value)) return [];
  const options: SlackOptionNode[] = [];
  for (const entry of value) {
    if (!isObject(entry)) continue;
    const text = readTextNode(entry.text);
    const optionValue = readNonEmptyString(entry.value);
    if (text !== undefined && optionValue !== undefined) {
      options.push({ text, value: optionValue });
    }
  }
  return options;
}

function extractElementActions(
  element: unknown,
  blockId: string | undefined,
  message: SlackSimulatedMessage,
  rootBlocks: readonly BlockKitBlock[],
  output: SlackSimulatedAction[],
): void {
  if (!isObject(element)) return;
  const type = readNonEmptyString(element.type);
  const actionId = readNonEmptyString(element.action_id);
  if (type === undefined || actionId === undefined) return;
  const isEphemeral = message.ephemeralUserId !== undefined;

  if (type === "button") {
    const textNode = readTextNode(element.text);
    if (textNode === undefined) return;
    const value = readNonEmptyString(element.value);
    output.push({
      actionId,
      ...(blockId !== undefined && { blockId }),
      channelId: message.channelId,
      ...(message.ephemeralUserId !== undefined && { ephemeralUserId: message.ephemeralUserId }),
      isEphemeral,
      label: textNode.text,
      messageBlocks: rootBlocks,
      messageTs: message.ts,
      payload: {
        action_id: actionId,
        ...(blockId !== undefined && { block_id: blockId }),
        text: textNode,
        type: "button",
        ...(value !== undefined && { value }),
      },
      ...(message.threadTs !== undefined && { threadTs: message.threadTs }),
      type: "button",
      ...(value !== undefined && { value }),
    });
    return;
  }

  if (type === "static_select" || type === "radio_buttons") {
    for (const option of readOptions(element.options)) {
      output.push({
        actionId,
        ...(blockId !== undefined && { blockId }),
        channelId: message.channelId,
        ...(message.ephemeralUserId !== undefined && { ephemeralUserId: message.ephemeralUserId }),
        isEphemeral,
        label: option.text.text,
        messageBlocks: rootBlocks,
        messageTs: message.ts,
        payload: {
          action_id: actionId,
          ...(blockId !== undefined && { block_id: blockId }),
          selected_option: option,
          type,
        },
        ...(message.threadTs !== undefined && { threadTs: message.threadTs }),
        type,
        value: option.value,
      });
    }
  }
}

function walkBlocks(
  blocks: readonly unknown[],
  message: SlackSimulatedMessage,
  rootBlocks: readonly BlockKitBlock[],
  output: SlackSimulatedAction[],
): void {
  for (const block of blocks) {
    if (!isObject(block)) continue;
    const blockId = readNonEmptyString(block.block_id);
    if (Array.isArray(block.elements)) {
      for (const element of block.elements) {
        extractElementActions(element, blockId, message, rootBlocks, output);
      }
    }
    if (Array.isArray(block.actions)) {
      for (const element of block.actions) {
        extractElementActions(element, blockId, message, rootBlocks, output);
      }
    }
    if (block.accessory !== undefined) {
      extractElementActions(block.accessory, blockId, message, rootBlocks, output);
    }
    if (Array.isArray(block.child_blocks)) {
      walkBlocks(block.child_blocks, message, rootBlocks, output);
    }
    if (Array.isArray(block.blocks)) {
      walkBlocks(block.blocks, message, rootBlocks, output);
    }
  }
}

export function extractMessageActions(message: SlackSimulatedMessage): SlackSimulatedAction[] {
  const blocks = message.blocks;
  if (blocks === undefined || blocks.length === 0) return [];
  const actions: SlackSimulatedAction[] = [];
  walkBlocks(blocks, message, blocks, actions);
  return actions;
}

export function matchesActionQuery(
  action: SlackSimulatedAction,
  query: SlackFindActionsOptions,
): boolean {
  if (query.actionId !== undefined && action.actionId !== query.actionId) return false;
  if (query.value !== undefined && action.value !== query.value) return false;
  if (query.label !== undefined) {
    if (typeof query.label === "string") {
      if (action.label !== query.label) return false;
    } else {
      const pattern =
        query.label.global || query.label.sticky
          ? new RegExp(query.label.source, query.label.flags.replace(/[gy]/gu, ""))
          : query.label;
      if (!pattern.test(action.label)) return false;
    }
  }
  return true;
}
