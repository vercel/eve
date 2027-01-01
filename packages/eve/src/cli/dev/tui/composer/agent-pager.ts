import { stripPromptControlCharacters, type TerminalKey } from "../terminal/key-stream.js";
import { EMPTY_LINE, type LineState } from "../terminal/line-editor.js";
import type { Theme } from "../terminal/theme.js";
import { ViewportScroll } from "../terminal/viewport.js";
import { BlockStream, type PreviousBlock } from "../transcript/block-stream.js";
import type { Block, DisplayBlock } from "../transcript/block-types.js";
import { tuiSessionData, type AgentTUIConversationView } from "../transcript/conversation-view.js";
import type { TaskEntry } from "../transcript/task-activity.js";
import type { TranscriptOptions } from "../transcript/transcript.js";
import {
  clampAgentIndex,
  filterAgentNodes,
  renderAgentBreadcrumb,
  renderAgentRailRows,
  ROOT_AGENT_ID,
  type AgentTreeNode,
} from "./agent-switcher.js";

interface SwitcherState {
  readonly originId: string;
  query: string;
  selectedIndex: number;
  closeArmedId?: string;
}

export class AgentPager {
  readonly viewport = new ViewportScroll();
  readonly childBlocks = new BlockStream();
  readonly #scrollByAgent = new Map<string, number | undefined>();
  readonly #draftByAgent = new Map<string, LineState>();
  readonly #cancellingAgents = new Set<string>();
  #agentTree: readonly AgentTreeNode[] = [];
  #activeAgentId = ROOT_AGENT_ID;
  #renderedChildId?: string;
  #focusedChildView?: { readonly id: string; readonly view: AgentTUIConversationView };
  #switcher?: SwitcherState;
  #onFocusChange?: (agentId: string) => void;

  get activeAgentId(): string {
    return this.#activeAgentId;
  }

  get switcherOpen(): boolean {
    return this.#switcher !== undefined;
  }

  get hasMultipleAgents(): boolean {
    return this.#agentTree.length > 1;
  }

  get hasWorkingActivity(): boolean {
    return (
      this.#focusedChildView?.view.working === true ||
      this.#agentTree.some((node) => node.id !== ROOT_AGENT_ID && node.status === "working")
    );
  }

  onFocusChange(listener: (agentId: string) => void): void {
    this.#onFocusChange = listener;
  }

  displayedAgentId(): string {
    if (this.#switcher !== undefined) {
      const filtered = filterAgentNodes(this.#agentTree, this.#switcher.query);
      const target = filtered[clampAgentIndex(filtered, this.#switcher.selectedIndex)];
      if (target !== undefined) return target.id;
    }
    return this.#activeAgentId;
  }

  activeNode(): AgentTreeNode | undefined {
    if (this.#activeAgentId === ROOT_AGENT_ID) return undefined;
    return this.#agentTree.find((node) => node.id === this.#activeAgentId);
  }

  isCancelling(agentId: string): boolean {
    return this.#cancellingAgents.has(agentId);
  }

  markCancelling(agentId: string): void {
    if (agentId !== ROOT_AGENT_ID) this.#cancellingAgents.add(agentId);
  }

  clearCancelling(agentId: string): void {
    this.#cancellingAgents.delete(agentId);
  }

  clearDraft(agentId: string): void {
    this.#draftByAgent.set(agentId, EMPTY_LINE);
  }

  setAgentTree(
    nodes: readonly AgentTreeNode[],
    currentDraft: LineState = EMPTY_LINE,
  ): { readonly restoredDraft?: LineState } {
    this.#agentTree = nodes;
    for (const id of this.#cancellingAgents) {
      if (nodes.find((node) => node.id === id)?.status !== "working") {
        this.#cancellingAgents.delete(id);
      }
    }
    let restoredDraft: LineState | undefined;
    if (
      this.#activeAgentId !== ROOT_AGENT_ID &&
      !nodes.some((node) => node.id === this.#activeAgentId)
    ) {
      const switched = this.switchTo(ROOT_AGENT_ID, currentDraft);
      if (switched.changed) restoredDraft = switched.draft;
    }
    if (this.#switcher !== undefined) {
      const filtered = filterAgentNodes(nodes, this.#switcher.query);
      this.#switcher.selectedIndex = clampAgentIndex(filtered, this.#switcher.selectedIndex);
    }
    return restoredDraft === undefined ? {} : { restoredDraft };
  }

  setFocusedChildView(agentId: string, view: AgentTUIConversationView | undefined): boolean {
    if (view === undefined) {
      if (this.#focusedChildView?.id === agentId) this.#focusedChildView = undefined;
      return false;
    }
    this.#focusedChildView = { id: agentId, view };
    return this.#activeAgentId === agentId;
  }

  get hasActiveSubagents(): boolean {
    return this.#agentTree.some(
      (node) =>
        node.id !== ROOT_AGENT_ID && (node.status === "working" || node.status === "approval"),
    );
  }

  openSwitcher(options?: { readonly railVisible?: boolean }): boolean {
    if (this.#agentTree.length === 0) return false;
    const activeIndex = Math.max(
      0,
      this.#agentTree.findIndex((node) => node.id === this.#activeAgentId),
    );
    const railVisible = options?.railVisible ?? this.hasActiveSubagents;
    const selectedIndex =
      railVisible && this.#activeAgentId === ROOT_AGENT_ID && this.#agentTree.length > 1
        ? 1
        : activeIndex;
    this.#scrollByAgent.set(this.#activeAgentId, this.viewport.anchorTop);
    this.#switcher = { originId: this.#activeAgentId, query: "", selectedIndex };
    return true;
  }

  switchTo(
    targetId: string,
    currentDraft: LineState,
  ): { readonly changed: boolean; readonly draft: LineState } {
    if (targetId === this.#activeAgentId) {
      return { changed: false, draft: currentDraft };
    }
    this.#scrollByAgent.set(this.#activeAgentId, this.viewport.anchorTop);
    if (this.activeNode()?.readOnly !== true) {
      this.#draftByAgent.set(this.#activeAgentId, currentDraft);
    }
    this.#activeAgentId = targetId;
    if (this.#focusedChildView?.id !== targetId) this.#focusedChildView = undefined;
    this.#onFocusChange?.(targetId);
    this.viewport.setAnchor(this.#scrollByAgent.get(targetId));
    return { changed: true, draft: this.#draftByAgent.get(targetId) ?? EMPTY_LINE };
  }

  handleSwitcherKey(
    key: TerminalKey,
    currentDraft: LineState,
    callbacks: {
      readonly onSwitch: (draft: LineState) => void;
      readonly onCloseAgent: (agentId: string) => void;
      readonly onPaint: () => void;
    },
  ): void {
    const switcher = this.#switcher;
    if (switcher === undefined) return;
    const filtered = filterAgentNodes(this.#agentTree, switcher.query);

    if (key.type !== "backspace" && switcher.closeArmedId !== undefined) {
      switcher.closeArmedId = undefined;
    }

    switch (key.type) {
      case "up":
      case "ctrl-p": {
        if (filtered.length > 0) {
          const current = clampAgentIndex(filtered, switcher.selectedIndex);
          if (current === 0) {
            this.#switcher = undefined;
            callbacks.onPaint();
            return;
          }
          switcher.selectedIndex = current - 1;
          this.viewport.setAnchor(this.#scrollByAgent.get(filtered[switcher.selectedIndex]!.id));
          callbacks.onPaint();
        }
        return;
      }
      case "down":
      case "ctrl-n": {
        if (filtered.length > 0) {
          const current = clampAgentIndex(filtered, switcher.selectedIndex);
          if (current + 1 < filtered.length) {
            switcher.selectedIndex = current + 1;
            this.viewport.setAnchor(this.#scrollByAgent.get(filtered[switcher.selectedIndex]!.id));
            callbacks.onPaint();
          }
        }
        return;
      }
      case "enter": {
        const chosen =
          filtered[clampAgentIndex(filtered, switcher.selectedIndex)]?.id ?? switcher.originId;
        this.#switcher = undefined;
        const result = this.switchTo(chosen, currentDraft);
        if (result.changed) callbacks.onSwitch(result.draft);
        else callbacks.onPaint();
        return;
      }
      case "escape":
      case "ctrl-c": {
        this.#switcher = undefined;
        callbacks.onPaint();
        return;
      }
      case "backspace": {
        if (switcher.query.length > 0) {
          switcher.query = switcher.query.slice(0, -1);
          switcher.selectedIndex = 0;
          callbacks.onPaint();
          return;
        }
        const target = filtered[clampAgentIndex(filtered, switcher.selectedIndex)];
        if (target === undefined || target.id === ROOT_AGENT_ID || target.readOnly) return;
        if (switcher.closeArmedId === target.id) {
          switcher.closeArmedId = undefined;
          this.#switcher = undefined;
          if (this.#activeAgentId === target.id) {
            const result = this.switchTo(ROOT_AGENT_ID, currentDraft);
            if (result.changed) callbacks.onSwitch(result.draft);
          } else {
            callbacks.onPaint();
          }
          callbacks.onCloseAgent(target.id);
        } else {
          switcher.closeArmedId = target.id;
          callbacks.onPaint();
        }
        return;
      }
      case "text": {
        const clean = stripPromptControlCharacters(key.value);
        if (clean.length > 0) {
          switcher.query += clean;
          switcher.selectedIndex = 0;
          callbacks.onPaint();
        }
        return;
      }
      default:
        return;
    }
  }

  handleScrollKey(key: TerminalKey, height: number): boolean {
    if (
      key.type === "mouse" &&
      key.action === "press" &&
      (key.button === 64 || key.button === 65)
    ) {
      return key.button === 64 ? this.viewport.scrollUp(3) : this.viewport.scrollDown(3);
    }
    if (key.type === "page-up") {
      return this.viewport.scrollUp(Math.max(1, Math.floor(height / 2)));
    }
    if (key.type === "page-down") {
      return this.viewport.scrollDown(Math.max(1, Math.floor(height / 2)));
    }
    return false;
  }

  resolveChildView(displayedId: string): AgentTUIConversationView | undefined {
    if (displayedId === ROOT_AGENT_ID) return undefined;
    if (this.#focusedChildView?.id === displayedId) return this.#focusedChildView.view;
    const node = this.#agentTree.find((candidate) => candidate.id === displayedId);
    if (node === undefined) return undefined;
    const data = tuiSessionData(node.conversation);
    const failures = data.failures.map(({ error, turnId }) => {
      const item: { message: string; turnId?: string } = { message: error.message };
      if (turnId !== undefined) item.turnId = turnId;
      return item;
    });
    return {
      conversation: node.conversation,
      data,
      failures,
      working: node.status === "working",
    };
  }

  renderChildRows(input: {
    readonly displayedId: string;
    readonly width: number;
    readonly transcriptOptions: TranscriptOptions;
    readonly isHiddenLog: (block: Block) => boolean;
    readonly renderBlock: (
      block: DisplayBlock,
      width: number,
      previous: PreviousBlock | undefined,
    ) => string[];
  }): string[] | undefined {
    const view = this.resolveChildView(input.displayedId);
    if (view === undefined) return undefined;
    if (this.#renderedChildId !== input.displayedId) {
      this.childBlocks.reset();
      this.#renderedChildId = input.displayedId;
    }
    this.childBlocks.applyConversation(view, input.transcriptOptions);
    return this.childBlocks.renderAllRows({
      width: input.width,
      headerRows: [],
      isHiddenLog: input.isHiddenLog,
      renderBlock: input.renderBlock,
    });
  }

  renderPassiveRailRows(input: {
    readonly width: number;
    readonly maxRows?: number;
    readonly hideSubagents?: boolean;
    readonly theme: Theme;
    readonly rootTasks: readonly TaskEntry[];
    readonly fallbackRootView?: AgentTUIConversationView;
  }): string[] {
    if (this.#switcher !== undefined || this.displayedAgentId() !== ROOT_AGENT_ID) return [];
    const now = Date.now();
    const activeChildren =
      input.hideSubagents === true
        ? []
        : this.#agentTree.filter(
            (node) =>
              node.id !== ROOT_AGENT_ID &&
              (node.status === "working" || node.status === "approval"),
          );
    const activeToolTasks: AgentTreeNode[] = [];
    for (const task of input.rootTasks) {
      if (task.kind === "agent") continue;
      const elapsedMs = task.startedAtMs > 0 ? Math.max(0, now - task.startedAtMs) : undefined;
      const fallbackConversation =
        this.#agentTree[0]?.conversation ?? input.fallbackRootView?.conversation;
      if (fallbackConversation === undefined) continue;
      activeToolTasks.push({
        id: task.callId,
        name: task.name,
        depth: 1,
        status: "working",
        ...(task.purpose !== undefined && { activity: task.purpose }),
        ...(elapsedMs !== undefined && { elapsedMs }),
        conversation: fallbackConversation,
        readOnly: true,
      });
    }
    if (activeChildren.length === 0 && activeToolTasks.length === 0) return [];
    const rootNode = this.#agentTree[0];
    const passiveNodes: AgentTreeNode[] = [
      ...(rootNode !== undefined ? [rootNode] : []),
      ...activeChildren,
      ...activeToolTasks,
    ];
    const rowBudget = input.maxRows === undefined ? 7 : Math.max(1, Math.min(7, input.maxRows - 3));
    return [
      ...renderAgentRailRows({
        nodes: passiveNodes,
        activeAgentId: this.#activeAgentId,
        title: activeChildren.length > 0 ? "Agents" : "Tasks",
        selecting: false,
        showAgentsHint: this.#agentTree.length > 1,
        width: input.width,
        maxRows: rowBudget,
        theme: input.theme,
      }),
      "",
    ];
  }

  renderSwitcherRows(width: number, theme: Theme): string[] | undefined {
    const switcher = this.#switcher;
    if (switcher === undefined) return undefined;
    return renderAgentRailRows({
      nodes: filterAgentNodes(this.#agentTree, switcher.query),
      selecting: true,
      selectedIndex: switcher.selectedIndex,
      query: switcher.query,
      ...(switcher.closeArmedId !== undefined && { closeArmedId: switcher.closeArmedId }),
      width,
      theme,
    });
  }

  renderBreadcrumb(
    width: number,
    theme: Theme,
    activeView: AgentTUIConversationView | undefined,
  ): string | undefined {
    const activeNode = this.activeNode();
    if (activeNode === undefined) return undefined;
    return renderAgentBreadcrumb({
      rootName: this.#agentTree[0]?.name ?? "main",
      agentName: activeNode.name,
      readOnly: activeNode.readOnly,
      working: activeView?.working === true || activeNode.status === "working",
      width,
      theme,
    });
  }

  reset(): void {
    this.childBlocks.reset();
    this.#renderedChildId = undefined;
    this.#focusedChildView = undefined;
    this.#agentTree = [];
    if (this.#activeAgentId !== ROOT_AGENT_ID) {
      this.#activeAgentId = ROOT_AGENT_ID;
      this.#onFocusChange?.(ROOT_AGENT_ID);
    }
    this.#cancellingAgents.clear();
    this.#switcher = undefined;
    this.#scrollByAgent.clear();
    this.#draftByAgent.clear();
    this.viewport.setAnchor(undefined);
  }
}
