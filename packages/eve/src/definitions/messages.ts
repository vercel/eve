import type { ModelMessage } from "ai";

import { type Announcement, announcementDigest } from "#harness/announcements.js";
import {
  createFrameworkUserMessage,
  type HarnessModelMessage,
  isUserModelMessage,
  turnAnchorOf,
} from "#harness/messages.js";
import { awaitsProviderToolResult } from "#harness/provider-tool-history.js";
import type { AnchoredEntry, CallRecord } from "./definition.js";

export function announce(
  draft: CallRecord,
  currentInput: ReadonlySet<HarnessModelMessage>,
  announcements: Readonly<Record<string, Announcement>>,
): CallRecord {
  if (awaitsProviderToolResult(draft.record)) return draft;
  const added: HarnessModelMessage[] = [];
  let announced = draft.historyState.announcements;
  let messages = draft.historyState.messages;
  let changed = false;
  for (const [key, announcement] of Object.entries(announcements)) {
    const previous = announced?.[key];
    if ((previous ?? announcement.initial) === announcement.value) continue;
    const content = announcement.render(previous);
    const { [key]: _said, ...others } = messages ?? {};
    messages = others;
    if (content !== undefined) {
      const message = createFrameworkUserMessage(
        announcement.kind ?? "context.state",
        content,
        announcement.metadata,
      );
      added.push(message);
      messages = { ...messages, [key]: announcementDigest(message.kind, message.content) };
    }
    announced = { ...announced, [key]: announcement.value };
    changed = true;
  }
  if (!changed) return draft;
  const at = draft.record.findIndex((message) => currentInput.has(message));
  const index = at === -1 ? draft.record.length : at;
  return {
    ...draft,
    historyState: { ...draft.historyState, announcements: announced, messages },
    record: [...draft.record.slice(0, index), ...added, ...draft.record.slice(index)],
  };
}

export function anchorPositions(messages: readonly ModelMessage[]): {
  readonly anchored: ReadonlyMap<string, number>;
  readonly positionOf: (turnId: string) => number;
} {
  const anchored = new Map<string, number>();
  messages.forEach((message, index) => {
    const turnId = isUserModelMessage(message) ? turnAnchorOf(message) : undefined;
    if (turnId !== undefined && !anchored.has(turnId)) anchored.set(turnId, index);
  });
  const unanchored = checkpointLength(messages);
  return { anchored, positionOf: (turnId) => anchored.get(turnId) ?? unanchored };
}

export function placeAnchored(
  messages: readonly HarnessModelMessage[],
  entries: readonly AnchoredEntry[],
): HarnessModelMessage[] {
  if (entries.length === 0) return [...messages];
  const { positionOf } = anchorPositions(messages);
  const at = entries.map(({ turnId }) => positionOf(turnId));
  const placed: HarnessModelMessage[] = [];
  for (let index = 0; index <= messages.length; index += 1) {
    entries.forEach((entry, entryIndex) => {
      if (at[entryIndex] === index) placed.push(entry.message);
    });
    if (index < messages.length) placed.push(messages[index]!);
  }
  return placed;
}

function checkpointLength(messages: readonly ModelMessage[]): number {
  const [marker, summary] = messages;
  return marker !== undefined &&
    isUserModelMessage(marker) &&
    marker.kind === "context.compaction" &&
    summary?.role === "assistant"
    ? 2
    : 0;
}
