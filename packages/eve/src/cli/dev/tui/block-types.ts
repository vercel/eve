import type { ToolDetailLine } from "./line-diff.js";
import type { ToolGroupPresentation } from "./tool-presentation.js";

export type TaskKind = "agent" | "tool";

export type ToolStatus = "running" | "done" | "error" | "denied" | "approval";

export type BlockKind =
  | "user"
  | "assistant"
  | "reasoning"
  | "tool"
  | "error"
  | "notice"
  | "warning"
  | "result"
  | "flow"
  | "command"
  | "question"
  | "task"
  | "subagent-step"
  | "subagent-tool"
  | "connection-auth"
  | "sandbox"
  | "log"
  | "turn-stats"
  | "session-boundary"
  | "agent-header";

export interface Block {
  kind: BlockKind;
  id?: string;
  depth?: number;
  live?: boolean;

  title?: string;
  doneTitle?: string;
  subtitle?: string;
  body?: string;
  promptOrigin?: "steer" | "queue";
  reasoning?: string;
  result?: string;
  detail?: string;
  hint?: string;

  status?: ToolStatus;
  link?: string;
  preformatted?: boolean;
  expanded?: boolean;
  logVisibility?: "summary" | "all-only";
  logLevel?: "error" | "warn" | "info" | "debug";
  toolInput?: unknown;
  toolOutput?: unknown;
  toolName?: string;
  toolGroup?: ToolGroupPresentation;
  detailLines?: readonly ToolDetailLine[];
  keepDetailWhenDone?: boolean;
  subagentCallId?: string;
  parentCallId?: string;
  agentName?: string;
  taskKind?: TaskKind;
  updateSeq?: number;
}

export interface DisplayBlock extends Block {
  toolGroupItems?: readonly ToolGroupItem[];
  elided?: number;
}

export interface ToolGroupItem {
  readonly text: string;
  readonly result?: string;
}

export interface RenderBlockContext {
  activityPulse: string;
  setupFlowOpen?: boolean;
  transientPanelOpen?: boolean;
  renderMarkdown?: boolean;
  previous?: { kind: BlockKind; title?: string; subagentCallId?: string };
}
