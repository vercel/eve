import { clipVisible, stripAnsi, stripTerminalControls } from "#shared/terminal-text.js";

import type { Block, BlockKind, DisplayBlock } from "./block-types.js";
import type { CommandPresentation } from "./contracts.js";
import type { AgentTUIConversationView } from "./conversation-view.js";
import type { Theme } from "./theme.js";
import { groupToolBlocksForDisplay } from "./tool-block-groups.js";
import { ConversationTranscript, type TranscriptOptions } from "./transcript.js";

export type PreviousBlock = { kind: BlockKind; title?: string; subagentCallId?: string };

export class BlockStream {
  #blocks: Block[] = [];
  readonly #blockById = new Map<string, Block>();
  #pendingCommandEcho: Block | undefined;
  readonly #committedIds = new Set<string>();
  readonly #transcriptBlocks: Block[] = [];
  readonly #committedTranscriptRows: string[] = [];
  #pendingCommittedRows: string[] = [];
  #lastCommitted?: PreviousBlock;
  #updateSequence = 0;

  readonly #transcript = new ConversationTranscript();
  #conversationBlockIds = new Set<string>();
  readonly #steeredMessages: string[] = [];
  #agentHeaderRendered = false;
  #agentHeaderBody?: string;

  get transcript(): ConversationTranscript {
    return this.#transcript;
  }

  get agentHeaderRendered(): boolean {
    return this.#agentHeaderRendered;
  }

  getBlock(id: string): Block | undefined {
    return this.#blockById.get(id);
  }

  push(block: Block, beforePush?: (block: Block) => void): void {
    beforePush?.(block);
    block.updateSeq = ++this.#updateSequence;
    this.#blocks.push(block);
    if (block.id) this.#blockById.set(block.id, block);
  }

  upsert(block: Block, beforePush?: (block: Block) => void): void {
    if (block.id && this.#committedIds.has(block.id)) return;
    const existing = block.id ? this.#blockById.get(block.id) : undefined;
    if (existing !== undefined) {
      Object.assign(existing, block);
      existing.updateSeq = ++this.#updateSequence;
      return;
    }
    this.push(block, beforePush);
  }

  remove(id: string): void {
    this.#blocks = this.#blocks.filter((candidate) => candidate.id !== id);
    this.#blockById.delete(id);
  }

  queueCommittedRows(rows: readonly string[]): void {
    this.#pendingCommittedRows.push(...rows);
  }

  recordAgentHeader(rows: readonly string[], beforePush?: (block: Block) => void): void {
    const body = rows.join("\n");
    if (this.#agentHeaderRendered) {
      if (body !== this.#agentHeaderBody) {
        this.#agentHeaderBody = body;
        this.push({ kind: "agent-header", body, live: false }, beforePush);
      }
      return;
    }
    this.#agentHeaderRendered = true;
    this.#agentHeaderBody = body;
    this.#pendingCommittedRows.push(...rows);
  }

  recordSteeredMessage(text: string): void {
    this.#steeredMessages.push(text);
  }

  pushCommandEcho(body: string, beforePush?: (block: Block) => void): void {
    if (this.#pendingCommandEcho !== undefined) this.settleCommandEcho();
    const block: Block = { kind: "command", body, live: true };
    this.#pendingCommandEcho = block;
    this.push(block, beforePush);
  }

  settleCommandEcho(summary?: string): Block | undefined {
    const block = this.#pendingCommandEcho;
    if (block === undefined) return undefined;
    this.#pendingCommandEcho = undefined;
    block.live = false;
    if (summary !== undefined) block.result = stripTerminalControls(summary);
    return block;
  }

  removePendingCommandEcho(): boolean {
    const block = this.#pendingCommandEcho;
    if (block === undefined) return false;
    this.#pendingCommandEcho = undefined;
    this.#blocks = this.#blocks.filter((candidate) => candidate !== block);
    return true;
  }

  finishCommand(outcome: CommandPresentation, beforePush?: (block: Block) => void): boolean {
    if (outcome.kind === "dismiss") {
      return this.removePendingCommandEcho();
    }
    const echo = this.settleCommandEcho(outcome.summary);
    if (echo !== undefined) echo.status = "done";
    const content = outcome.message === undefined ? "" : stripAnsi(outcome.message);
    if (content.trim().length === 0) {
      return echo !== undefined;
    }
    const result: Block = { kind: "result", body: content, live: false };
    this.push(result, beforePush);
    const echoIndex = echo === undefined ? -1 : this.#blocks.indexOf(echo);
    if (echoIndex !== -1) {
      this.#blocks.pop();
      this.#blocks.splice(echoIndex + 1, 0, result);
    }
    return true;
  }

  applyConversation(
    view: AgentTUIConversationView,
    options: TranscriptOptions,
    beforePush?: (block: Block) => void,
  ): void {
    const projected = this.#transcript.project(view, options);
    const ids = new Set<string>();
    for (const [index, block] of projected.entries()) {
      const id = block.id!;
      if (this.#committedIds.has(id)) continue;
      ids.add(id);
      const existing = this.#blockById.get(id);
      if (existing === block) continue;
      block.updateSeq = ++this.#updateSequence;
      if (existing !== undefined) {
        this.#blocks[this.#blocks.indexOf(existing)] = block;
        this.#blockById.set(id, block);
        continue;
      }
      if (block.kind === "user") {
        const steered = this.#steeredMessages.indexOf(block.body ?? "");
        if (steered !== -1) {
          this.#steeredMessages.splice(steered, 1);
          block.promptOrigin = "steer";
        }
      }
      this.#insertConversationBlock(block, projected.slice(index + 1), beforePush);
    }
    for (const id of this.#conversationBlockIds) {
      if (!ids.has(id)) this.remove(id);
    }
    this.#conversationBlockIds = ids;
  }

  #insertConversationBlock(
    block: Block,
    following: readonly Block[],
    beforePush?: (block: Block) => void,
  ): void {
    const next = following.find((candidate) => this.#blockById.has(candidate.id!));
    const index = next === undefined ? -1 : this.#blocks.indexOf(this.#blockById.get(next.id!)!);
    if (index === -1) {
      this.push(block, beforePush);
      return;
    }
    beforePush?.(block);
    this.#blocks.splice(index, 0, block);
    this.#blockById.set(block.id!, block);
  }

  settleAllAnonymousLogs(): void {
    for (const block of this.#blocks) {
      if (block.kind === "log" && block.id === undefined) block.live = false;
    }
  }

  clearConversation(): void {
    this.#transcript.reset();
    this.#conversationBlockIds = new Set();
    this.#steeredMessages.length = 0;
  }

  appendSessionBoundary(
    options: TranscriptOptions,
    theme: Theme,
    beforePush?: (block: Block) => void,
  ): void {
    const stopped = this.#transcript.stopWorking(options);
    for (const id of this.#conversationBlockIds) {
      const block = this.#blockById.get(id);
      if (block === undefined) continue;
      this.#blockById.delete(id);
      const index = this.#blocks.indexOf(block);
      const { id: _id, ...settled } = block;
      this.#blocks[index] = { ...settled, live: false };
    }
    for (const { id: _id, ...line } of stopped) this.push(line, beforePush);
    this.#committedIds.clear();
    this.clearConversation();

    const body = theme.colors.dim(
      `${theme.glyph.cornerOpen}${theme.glyph.dash.repeat(2)} Session restarted, clear context.`,
    );
    this.push({ kind: "session-boundary", body, live: false }, beforePush);
  }

  reset(): void {
    this.#blocks = [];
    this.#blockById.clear();
    this.#committedIds.clear();
    this.#lastCommitted = undefined;
    this.#committedTranscriptRows.length = 0;
    this.#transcriptBlocks.length = 0;
    this.#agentHeaderRendered = false;
    this.#agentHeaderBody = undefined;
    this.clearConversation();
  }

  commitAndRender(input: {
    readonly width: number;
    readonly height: number;
    readonly startupHeader: readonly string[];
    readonly footer: readonly string[];
    readonly theme: Theme;
    readonly isHiddenLog: (block: Block) => boolean;
    readonly renderBlock: (
      block: DisplayBlock,
      width: number,
      previous: PreviousBlock | undefined,
    ) => string[];
  }): { readonly committed: string[]; readonly liveRows: string[] } {
    const { width, height, startupHeader, footer, theme, isHiddenLog, renderBlock } = input;
    const maxBlockRows = Math.max(0, height - startupHeader.length - footer.length);
    const committed: string[] = this.#pendingCommittedRows.splice(0);
    let previous = this.#lastCommitted;

    const groups = groupToolBlocksForDisplay(this.#blocks);
    let settled = 0;
    while (settled < groups.length && groups[settled]!.display.live === false) settled += 1;

    if (settled > 0) {
      const committedMembers = new Set(groups.slice(0, settled).flatMap((group) => group.members));
      for (let i = this.#blocks.length - 1; i >= 0; i -= 1) {
        if (committedMembers.has(this.#blocks[i]!)) this.#blocks.splice(i, 1);
      }
    }
    for (const group of groups.slice(0, settled)) {
      for (const block of group.members) {
        this.#transcriptBlocks.push(block);
        if (block.id) {
          this.#committedIds.add(block.id);
          this.#blockById.delete(block.id);
        }
      }
      if (isHiddenLog(group.display)) continue;
      const rows = renderBlock(group.display, width, previous);
      previous = previousBlockOf(group.display);
      this.#lastCommitted = previous;
      committed.push(...rows);
      this.#committedTranscriptRows.push(...rows);
    }

    const flat: string[] = [];
    for (const { display: block } of groups.slice(settled)) {
      if (isHiddenLog(block)) continue;
      const rows = renderBlock(block, width, previous);
      previous = previousBlockOf(block);
      flat.push(...rows);
    }

    const liveRows = [
      ...startupHeader,
      ...clipLiveRows(flat, maxBlockRows, width, theme),
      ...footer,
    ];
    return { committed, liveRows };
  }

  rebuildCommitted(
    width: number,
    isHiddenLog: (block: Block) => boolean,
    renderBlock: (
      block: DisplayBlock,
      width: number,
      previous: PreviousBlock | undefined,
    ) => string[],
  ): void {
    this.#committedTranscriptRows.length = 0;
    let previous: PreviousBlock | undefined;
    for (const { display: block } of groupToolBlocksForDisplay(this.#transcriptBlocks, {
      logCoalescing: "runs",
    })) {
      if (isHiddenLog(block)) continue;
      const rows = renderBlock(block, width, previous);
      previous = previousBlockOf(block);
      this.#committedTranscriptRows.push(...rows);
    }
    this.#lastCommitted = previous;
  }

  replayFrames(input: {
    readonly width: number;
    readonly height: number;
    readonly headerRows: readonly string[];
    readonly footer: readonly string[];
    readonly theme: Theme;
    readonly isHiddenLog: (block: Block) => boolean;
    readonly renderBlock: (
      block: DisplayBlock,
      width: number,
      previous: PreviousBlock | undefined,
    ) => string[];
  }): { readonly committed: string[]; readonly liveRows: string[] } {
    const { width, height, headerRows, footer, theme, isHiddenLog, renderBlock } = input;
    const maxBlockRows = Math.max(0, height - footer.length);
    let previous = this.#lastCommitted;
    const flat: string[] = [];
    for (const { display: block } of groupToolBlocksForDisplay(this.#blocks)) {
      if (isHiddenLog(block)) continue;
      const rows = renderBlock(block, width, previous);
      previous = previousBlockOf(block);
      flat.push(...rows);
    }
    return {
      committed: [...headerRows, ...this.#committedTranscriptRows],
      liveRows: [...clipLiveRows(flat, maxBlockRows, width, theme), ...footer],
    };
  }
}

export function previousBlockOf(block: Block): PreviousBlock {
  const previous: PreviousBlock = { kind: block.kind };
  if (block.title !== undefined) previous.title = block.title;
  if (block.subagentCallId !== undefined) previous.subagentCallId = block.subagentCallId;
  return previous;
}

export function leadsWithGap(block: Block, previous: PreviousBlock | undefined): boolean {
  if (
    (block.kind === "tool" || block.kind === "task") &&
    (previous?.kind === "user" || previous?.kind === "assistant" || previous?.kind === "question")
  ) {
    return true;
  }
  if (block.kind === "sandbox" && previous?.kind === "sandbox") {
    return false;
  }
  if (previous?.kind === "sandbox" && block.kind !== "sandbox") return true;
  if (previous?.kind === "log") return true;
  switch (block.kind) {
    case "user":
    case "assistant":
    case "reasoning":
    case "error":
    case "notice":
    case "question":
    case "connection-auth":
    case "sandbox":
    case "log":
    case "command":
    case "warning":
    case "flow":
    case "turn-stats":
    case "session-boundary":
    case "agent-header":
      return true;
    default:
      return false;
  }
}

function clipLiveRows(
  rows: readonly string[],
  maxRows: number,
  width: number,
  theme: Theme,
): string[] {
  if (maxRows <= 0) return [];
  if (rows.length <= maxRows) return [...rows];
  if (maxRows <= 1) {
    return [clipVisible(hiddenRowsMarker(rows.length, theme), width)];
  }
  const visibleTailCount = maxRows - 1;
  const hidden = rows.length - visibleTailCount;
  return [
    clipVisible(hiddenRowsMarker(hidden, theme), width),
    ...rows.slice(rows.length - visibleTailCount),
  ];
}

function hiddenRowsMarker(hidden: number, theme: Theme): string {
  const count = hidden.toLocaleString();
  const noun = hidden === 1 ? "row" : "rows";
  return theme.colors.dim(
    `${theme.glyph.dot} ${theme.glyph.ellipsis} ${count} earlier ${noun} hidden while streaming`,
  );
}
