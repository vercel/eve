import {
  isProgressPulseVisible,
  PROGRESS_PULSE_ASCII_GLYPH,
  PROGRESS_PULSE_GLYPH,
} from "#cli/ui/progress-pulse.js";
import { readGatewayServiceTier } from "../gateway-service-tier.js";
import { clipVisible, renderInputText, renderInputWithBlockCursor } from "#shared/terminal-text.js";

import type { AgentTUIAgentHeader } from "../contracts.js";
import type { AgentTUIConversationView, TokenUsage } from "../transcript/conversation-view.js";
import { renderAttentionRows } from "../transcript/blocks.js";
import type { renderTransientDrawer } from "../modals/flow-drawer.js";
import {
  formatAssistantResponseStats,
  formatTokenFlow,
  formatTurnDuration,
} from "./format-metrics.js";
import {
  layoutPromptInput,
  promptInputBudget,
  visibleLine,
  type LineState,
} from "../terminal/line-editor.js";
import { renderMessageQueueRows, type MessageQueue } from "../composer/message-queue.js";
import type { RemoteConnectionSnapshot } from "./remote-connection-types.js";
import { flowMessageRows, type FlowPanelLine } from "../setup/setup-panel.js";
import { buildStatusLine, type DevBuildStatus } from "./status-line.js";
import type { Theme } from "../terminal/theme.js";
import { turnActivity } from "../transcript/transcript.js";
import type { TaskEntry } from "../transcript/task-activity.js";
import type { TurnClock } from "./turn-clock.js";
import type { AssistantResponseStatsMode, LogDisplayMode } from "../types.js";
import type { VercelStatusSnapshot } from "./vercel-status.js";

const STATUS_LINE_LEFT_PADDING = "  ";

export type StartupPhase =
  | "installing"
  | "starting"
  | "compiling"
  | "connecting"
  | "loading"
  | "updating";

export interface PromptInputRowsInput {
  readonly text: string;
  readonly cursor: number;
  readonly width: number;
  readonly theme: Theme;
  readonly caretVisible: boolean;
  readonly ghost: string;
  readonly maxRows: number;
  placeholder?: string;
  inert?: boolean;
}

export function promptInputRows({
  text,
  cursor,
  width,
  theme,
  caretVisible,
  ghost,
  maxRows,
  placeholder,
  inert,
}: PromptInputRowsInput): string[] {
  const c = theme.colors;
  const budget = promptInputBudget(width);

  if (text.length === 0 && placeholder !== undefined) {
    const body = renderInputWithBlockCursor({
      ...visibleLine({ text: placeholder, cursor: 0 }, budget, theme.glyph.ellipsis),
      visible: caretVisible,
      inverse: c.inverse,
      render: (segment) => c.dim(renderInputText(segment)),
    });
    return [clipVisible(`${theme.glyph.prompt} ${body}`, width), ""];
  }

  const layout = layoutPromptInput({ text, cursor }, budget);
  const visibleCount = Math.min(Math.max(1, maxRows), layout.rows.length);
  const top = Math.max(
    0,
    Math.min(layout.caretRow - visibleCount + 1, layout.rows.length - visibleCount),
  );
  const promptGlyph =
    inert === true
      ? c.dim(theme.glyph.prompt)
      : text.startsWith("/")
        ? theme.glyph.user
        : theme.glyph.prompt;
  const ellipsis = c.dim(theme.glyph.ellipsis);
  const out: string[] = [];
  for (let r = top; r < top + visibleCount; r += 1) {
    const row = layout.rows[r]!;
    let gutter = r === 0 ? promptGlyph : " ";
    if (r === top && top > 0) gutter = ellipsis;
    else if (r === top + visibleCount - 1 && top + visibleCount < layout.rows.length) {
      gutter = ellipsis;
    }

    let body: string;
    if (r === layout.caretRow) {
      const lineBudget = layout.caretOffset < row.text.length ? Math.max(1, width - 2) : budget;
      const { before, under, after } = visibleLine(
        { text: row.text, cursor: layout.caretOffset },
        lineBudget,
        theme.glyph.ellipsis,
      );
      body = renderInputWithBlockCursor({
        before,
        under,
        after,
        visible: caretVisible,
        inverse: c.inverse,
        render: renderInputText,
      });
      if (ghost.length > 0 && layout.rows.length === 1) body += ghost;
    } else {
      body = renderInputText(row.text);
    }
    out.push(clipVisible(`${gutter} ${body}`, width));
  }
  out.push("");
  return out;
}

export function progressPulseGlyph(startedAtMs: number, unicode: boolean): string {
  const glyph = unicode ? PROGRESS_PULSE_GLYPH : PROGRESS_PULSE_ASCII_GLYPH;
  return isProgressPulseVisible(Date.now() - startedAtMs) ? glyph : " ";
}

export function turnStatsBody(settled: { elapsedMs: number } & TokenUsage, theme: Theme): string {
  const { inputTokens, outputTokens } = settled;
  const flow =
    inputTokens === 0 && outputTokens === 0
      ? ""
      : ` (${formatTokenFlow({ inputTokens, outputTokens }, theme.glyph)})`;
  return `${formatTurnDuration(settled.elapsedMs)}${flow}`;
}

export interface FooterState {
  readonly width: number;
  readonly height: number;
  readonly theme: Theme;
  readonly transientPanel?: (width: number) => ReturnType<typeof renderTransientDrawer>;
  readonly hitlDrawer?: (width: number) => ReturnType<typeof renderTransientDrawer>;
  readonly setupFlowDrawer?: () => ReturnType<typeof renderTransientDrawer> | undefined;
  readonly setupFlowLines?: readonly FlowPanelLine[];
  readonly setupFlowStatusText?: string;
  readonly setupAttention?: string;
  readonly startupPhase?: StartupPhase;
  readonly startupStartedAt: number;
  readonly hasStartupEditor: boolean;
  readonly view?: AgentTUIConversationView;
  readonly tasks: readonly TaskEntry[];
  readonly taskPanelRows: (width: number, maxRows?: number) => string[];
  readonly startupQueue: MessageQueue;
  readonly flowlessStatus?: string;
  readonly cancelRequested: boolean;
  readonly inputActive: boolean;
  readonly inputText: string;
  readonly inputCursor: number;
  readonly draft: LineState;
  readonly caretVisible: boolean;
  readonly exitArmed: boolean;
  readonly promptPlaceholderActive: boolean;
  readonly hasUserMessage: boolean;
  readonly initialPromptPlaceholder: string;
  readonly inlineHint?: string;
  readonly typeaheadRows: readonly string[];
  readonly turnClock: TurnClock;
  readonly usage: TokenUsage;
  readonly lastTurnStats?: { elapsedMs: number } & TokenUsage;
  readonly assistantResponseStats: AssistantResponseStatsMode;
  readonly devBuildStatus?: DevBuildStatus;
  readonly logLevelHintActive: boolean;
  readonly logs: LogDisplayMode;
  readonly agentHeader?: AgentTUIAgentHeader;
  readonly vercelStatus?: VercelStatusSnapshot;
  readonly remoteConnection?: RemoteConnectionSnapshot;
  readonly customOverlayRows?: readonly string[];
  readonly renderAbovePrompt?: (defaultRows: string[]) => string[];
  readonly renderPrompt?: (defaultRows: string[]) => string[];
  readonly renderStatusLine?: (defaultLines: string[]) => string[];
}

export function renderFooter(state: FooterState): string[] {
  const { width, height, theme } = state;
  const c = theme.colors;
  const rows: string[] = [""];

  if (state.transientPanel !== undefined) {
    const drawer = state.transientPanel(width);
    return [...drawer.rows, ...drawer.controls];
  }

  if (state.hitlDrawer !== undefined) {
    const drawer = state.hitlDrawer(width);
    const available = height - drawer.rows.length - drawer.controls.length - 1;
    const activity = available >= 4 ? state.taskPanelRows(width, available + 1) : [];
    return [...activity.slice(0, -1), ...drawer.rows, ...drawer.controls].map((row) =>
      clipVisible(row, width),
    );
  }

  if (state.customOverlayRows !== undefined && state.customOverlayRows.length > 0) {
    return state.customOverlayRows.map((row) => clipVisible(row, width));
  }

  const setupDrawer = state.setupFlowDrawer?.();
  if (setupDrawer !== undefined) {
    rows.length = 0;
    rows.push(...setupDrawer.rows);
    if (setupDrawer.controls.length > 0) rows.push(...setupDrawer.controls);
    pushRemoteStatusLine(rows, width, theme, state.remoteConnection);
    return rows;
  }

  if (state.setupFlowLines !== undefined) {
    rows.push(
      ...flowMessageRows(state.setupFlowLines, theme).map((row) =>
        row.length === 0 ? "" : clipVisible(` ${row}`, width),
      ),
    );
  }

  if (state.startupPhase === undefined && state.setupAttention !== undefined) {
    rows.push(...renderAttentionRows(state.setupAttention, width, theme), "");
  }

  const working =
    state.view?.working === true &&
    state.view.resuming !== true &&
    state.flowlessStatus === undefined;
  const taskRows = state.taskPanelRows(width);
  if (taskRows.length > 0) rows.push(...taskRows);

  const queueRows = renderMessageQueueRows({
    view: state.startupQueue.view(),
    width,
    theme,
  });
  if (queueRows.length > 0) rows.push(...queueRows, "");

  if (working) {
    if (taskRows.length === 0) rows.push(streamingTurnBar(state));
    if (state.cancelRequested) {
      rows.push(
        clipVisible(
          `${c.yellow(theme.glyph.dotActive)} ${c.dim("Cancelling turn… · Esc again to start a new session")}`,
          width,
        ),
      );
    }
    if (taskRows.length === 0 || state.cancelRequested) rows.push("");
  }

  if (state.renderAbovePrompt !== undefined) {
    const transformed = state.renderAbovePrompt(rows);
    rows.length = 0;
    rows.push(...transformed);
  }

  if (state.inputActive) {
    if (state.exitArmed) {
      rows.push(clipVisible(c.dim("Press Ctrl+C again to exit"), width), "");
    }
    const ghost = state.inlineHint ? c.dim(` ${state.inlineHint}`) : "";
    const statusRows: string[] = [];
    pushStatusLine(statusRows, state);
    const maxPromptRows = Math.max(
      1,
      height -
        1 -
        rows.length -
        1 -
        state.typeaheadRows.length -
        statusRows.length -
        (state.typeaheadRows.length > 0 ? 2 : 0),
    );
    const promptRows: PromptInputRowsInput = {
      text: state.inputText,
      cursor: state.inputCursor,
      width,
      theme,
      caretVisible: state.caretVisible,
      ghost,
      maxRows: maxPromptRows,
    };
    if (state.promptPlaceholderActive && state.inputText.length === 0) {
      promptRows.placeholder = state.hasStartupEditor
        ? "Message · Enter to queue"
        : state.hasUserMessage || working
          ? ""
          : state.initialPromptPlaceholder;
    }
    const basePromptRows = promptInputRows(promptRows);
    const renderedPromptRows =
      state.renderPrompt !== undefined ? state.renderPrompt(basePromptRows) : basePromptRows;
    if (state.typeaheadRows.length > 0 && renderedPromptRows.at(-1) === "") {
      renderedPromptRows.pop();
    }
    rows.push(...renderedPromptRows);
    if (state.typeaheadRows.length > 0) rows.push(c.dim(theme.glyph.dash.repeat(width)));
    rows.push(...state.typeaheadRows);
    if (state.typeaheadRows.length > 0 && statusRows.length > 0) {
      rows.push(c.dim(theme.glyph.dash.repeat(width)));
    }
    rows.push(...statusRows);
    return rows;
  }

  if (working || state.draft.text.length > 0) {
    if (taskRows.length === 0 && rows.at(-1) !== "") rows.push("");
    const prompt: PromptInputRowsInput = {
      text: state.draft.text,
      cursor: state.draft.cursor,
      width,
      theme,
      caretVisible: true,
      ghost: "",
      maxRows: 4,
      inert: working,
    };
    if (working && state.draft.text.length === 0) prompt.placeholder = "";
    rows.push(...promptInputRows(prompt));
    pushStatusLine(rows, state);
    return rows;
  }

  const statusText = state.flowlessStatus ?? "Ready";
  const meta = statusMeta(state);
  const icon = c.dim(theme.glyph.dot);
  const line = meta
    ? `${icon} ${statusText}  ${c.dim(theme.glyph.dot)}  ${meta}`
    : `${icon} ${statusText}`;
  rows.push(clipVisible(line, width));
  pushStatusLine(rows, state);
  return rows;
}

function streamingTurnBar(state: FooterState): string {
  const { theme, width } = state;
  const c = theme.colors;
  const startedAtMs = state.turnClock.startedAtMs ?? Date.now();
  const elapsedMs = Math.max(0, Date.now() - startedAtMs);
  const marker = elapsedMs % 1000 < 500 ? (theme.unicode ? "•" : "*") : " ";
  const elapsed = elapsedMs < 1000 ? "0s" : formatTurnDuration(Math.floor(elapsedMs / 1000) * 1000);
  const activity = state.view === undefined ? "Thinking" : turnActivity(state.view, state.tasks);
  const label = `${activity} (${elapsed})`;
  const { inputTokens, outputTokens } = state.turnClock.usage(state.usage);
  const tokens =
    inputTokens > 0 || outputTokens > 0
      ? c.dim(` (${formatTokenFlow({ inputTokens, outputTokens }, theme.glyph)})`)
      : "";
  return clipVisible(`${marker} ${label}${tokens}`, width);
}

function pushStatusLine(rows: string[], state: FooterState): void {
  const { width, theme } = state;
  if (state.startupPhase !== undefined) {
    const labels: Record<StartupPhase, string> = {
      installing: "Installing dependencies…",
      starting: "Starting agent…",
      compiling: "Compiling agent…",
      connecting: "Reading saved connection…",
      loading: "Loading session…",
      updating: "Loading selected model…",
    };
    const label = state.setupFlowStatusText ?? labels[state.startupPhase];
    const pulse = progressPulseGlyph(state.startupStartedAt, theme.unicode);
    rows.push(clipVisible(theme.colors.dim(`${pulse} ${label}`), width));
    return;
  }
  const padding = state.remoteConnection === undefined ? "" : STATUS_LINE_LEFT_PADDING;
  const contentWidth = Math.max(1, width - padding.length);
  const input: Parameters<typeof buildStatusLine>[0] = {
    theme,
    width: contentWidth,
  };
  if (state.devBuildStatus !== undefined) input.devBuild = state.devBuildStatus;
  if (state.logLevelHintActive) input.logLevel = state.logs;
  const agentModel = state.agentHeader?.info?.agent.model;
  if (agentModel?.routing.kind === "dynamic") {
    const modelId = state.view?.data.modelId;
    input.dynamicModel = true;
    if (modelId !== undefined) input.model = modelId;
  } else if (agentModel?.id !== undefined) {
    input.model = agentModel.id;
  }
  if (agentModel?.reasoning !== undefined && agentModel.reasoning !== "provider-default") {
    input.reasoning = agentModel.reasoning;
  }
  if (readGatewayServiceTier(agentModel?.providerOptions).kind === "priority") {
    input.fastMode = true;
  }
  if (agentModel?.endpoint !== undefined) input.endpoint = agentModel.endpoint;
  if (state.vercelStatus !== undefined) input.vercel = state.vercelStatus;
  if (state.remoteConnection !== undefined) input.remote = state.remoteConnection;
  const line = buildStatusLine(input);
  const defaultLines = line === undefined ? [] : [clipVisible(`${padding}${line}`, width)];
  const finalLines =
    state.renderStatusLine !== undefined ? state.renderStatusLine(defaultLines) : defaultLines;
  for (const row of finalLines) rows.push(clipVisible(row, width));
}

function pushRemoteStatusLine(
  rows: string[],
  width: number,
  theme: Theme,
  remoteConnection: RemoteConnectionSnapshot | undefined,
): void {
  if (remoteConnection === undefined) return;
  const contentWidth = Math.max(1, width - STATUS_LINE_LEFT_PADDING.length);
  const line = buildStatusLine({
    remote: remoteConnection,
    theme,
    width: contentWidth,
  });
  if (line !== undefined) {
    rows.push("", clipVisible(`${STATUS_LINE_LEFT_PADDING}${line}`, width));
  }
}

function statusMeta(state: FooterState): string {
  const turn = state.lastTurnStats;
  if (turn === undefined) return "";
  const stats = formatAssistantResponseStats(
    {
      totalTokens: turn.inputTokens + turn.outputTokens,
      outputTokens: turn.outputTokens,
      tokensPerSecond: turn.elapsedMs > 0 ? turn.outputTokens / (turn.elapsedMs / 1000) : undefined,
    },
    state.assistantResponseStats,
  );
  return stats ? state.theme.colors.dim(stats) : "";
}
