import type { AgentInfoResult } from "#client/index.js";
import type { ModelAccessChange } from "#shared/model-connection.js";

import type { AgentTUIConversationView } from "./transcript/conversation-view.js";
import type { AgentTreeNode } from "./composer/agent-switcher.js";
import type { PromptCommand, PromptCommandSpec } from "./composer/prompt-commands.js";
import type { RemoteConnectionSnapshot } from "./session/remote-connection-types.js";
import type { SetupFlowRenderer } from "./setup/setup-flow.js";
import type { TraceViewerRenderer } from "./traces/trace-viewer-session.js";
import type { LogDisplayMode } from "./types.js";
import type { VercelStatusSnapshot, VercelStatusEffect } from "./session/vercel-status.js";

export type TerminalInput = {
  isTTY?: boolean;
  on(event: "data", listener: (chunk: Buffer) => void): TerminalInput;
  off(event: "data", listener: (chunk: Buffer) => void): TerminalInput;
  resume(): TerminalInput;
  pause(): TerminalInput;
  setRawMode?: (mode: boolean) => TerminalInput;
};

export type TerminalOutput = {
  isTTY?: boolean;
  columns?: number;
  rows?: number;
  write(
    chunk: string | Uint8Array,
    encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
    callback?: (error?: Error | null) => void,
  ): boolean;
  on(event: "resize", listener: () => void): TerminalOutput;
  off(event: "resize", listener: () => void): TerminalOutput;
};

export type AgentTUISessionOptions = {
  title?: string;
  initialDraft?: string;
  signal?: AbortSignal;
};

export type AgentTUIInput =
  | { type: "submit"; text: string; agentId?: string }
  | { type: "cancel"; agentId?: string }
  | { type: "close-agent"; agentId: string }
  | { type: "interrupt" };

export type AgentTUIInputContext = {
  position?: { index: number; total: number };
  requester?: string;
  taskId?: string;
};

export type AgentTUIToolApprovalRequest = {
  approvalId: string;
  toolCallId: string;
  toolName: string;
  prompt: string;
  input: unknown;
  context?: AgentTUIInputContext;
};

export type AgentTUIToolApprovalResponse = {
  approved: boolean;
  reason?: string;
};

export type AgentTUIInputOption = {
  id: string;
  label: string;
  description?: string;
  style?: "primary" | "danger" | "default";
};

export type AgentTUIInputQuestion = {
  requestId: string;
  prompt: string;
  display: "select" | "text";
  options?: ReadonlyArray<AgentTUIInputOption>;
  initialOptionId?: string;
  allowFreeform?: boolean;
  context?: AgentTUIInputContext;
};

export type AgentTUIInputQuestionResponse = {
  optionId?: string;
  text?: string;
};

export type AgentTUIAgentHeader = {
  name: string;
  serverUrl: string;
  info?: AgentInfoResult;
  localDevelopment?: boolean;
};

export type CommandPresentation =
  | { kind: "dismiss" }
  | { kind: "result"; message?: string; summary?: string };

export interface PromptCommandOutcome {
  message?: string;
  failed?: true;
  summary?: string;
  effect?: VercelStatusEffect | ModelAccessChange;
  cancelled?: true;
}

export interface PromptCommandHandlerContext {
  readonly renderer: AgentTUIRenderer;
  readonly title: string;
  readonly initialModelStep?: "provider";
  readonly settleOutcome?: (outcome: PromptCommandOutcome) => Promise<PromptCommandOutcome>;
  readonly withExclusiveTerminal?: <T>(task: () => Promise<T>) => Promise<T>;
}

export interface PromptCommandHandler {
  handle(
    command: Extract<PromptCommand, { type: "extension" }>,
    context: PromptCommandHandlerContext,
  ): Promise<PromptCommandOutcome | undefined>;
}

export type AgentTUIRenderer = {
  renderAgentHeader?(header: AgentTUIAgentHeader): void;
  setStartupPhase?(
    phase: "starting" | "compiling" | "connecting" | "loading" | "updating" | undefined,
  ): void;
  setQueuedMessages?(messages: readonly string[]): void;
  renderNotice?(text: string): void;
  restoreDraft?(
    text: string,
    options?: { readonly merge?: boolean; readonly notice?: boolean },
  ): void;
  renderSessionBoundary?(): void;
  renderSetupWarning?(text: string): void;
  clearSetupWarning?(): void;
  renderCommandInvocation?(text: string): void;
  finishCommand?(outcome: CommandPresentation): void;
  choosePromptCommand?(commands: readonly PromptCommandSpec[]): Promise<string | undefined>;
  showInfoPanel?(text: string): Promise<void>;
  readonly setupFlow?: SetupFlowRenderer;
  readonly traceViewer?: TraceViewerRenderer;
  readInput?(options?: AgentTUISessionOptions): Promise<AgentTUIInput | undefined>;
  renderConversation?(view: AgentTUIConversationView): void;
  setAgentTree?(nodes: readonly AgentTreeNode[]): void;
  setFocusedChildView?(agentId: string, view: AgentTUIConversationView | undefined): void;
  onAgentFocusChange?(listener: (agentId: string) => void): void;
  openAgentSwitcher?(): void;
  clearCancelRequested?(agentId?: string): void;
  renderError?(title: string, message: string): void;
  setSessionId?(sessionId: string): void;
  readToolApproval?(
    request: AgentTUIToolApprovalRequest,
    options?: AgentTUISessionOptions,
  ): Promise<AgentTUIToolApprovalResponse>;
  readInputQuestion?(
    question: AgentTUIInputQuestion,
    options?: AgentTUISessionOptions,
  ): Promise<AgentTUIInputQuestionResponse | undefined>;
  logDisplayMode?(): LogDisplayMode;
  setLogDisplayMode?(mode: LogDisplayMode): void;
  flushDelayedDevBuildErrors?(): void;
  setVercelStatus?(status: VercelStatusSnapshot): void;
  setRemoteConnectionStatus?(status: RemoteConnectionSnapshot): void;
  reset?(): void;
  shutdown?(): void;
  requestInterrupt?(): void;
  exitRequested?(): boolean;
};
