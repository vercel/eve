import type { SessionAuth } from "#context/session-context.js";
import type { AgentSessionContext } from "#execution/agent-sessions/context.js";
import type { RunHost } from "#execution/run-host.js";
import type {
  WorkflowToolRunAskDecision,
  WorkflowToolRunMessage,
  WorkflowToolRunRef,
} from "#execution/tools/workflow/messages.js";
import type { ToolAnswer } from "#tools/definition.js";

export type WorkflowToolRunBodyMessage = Exclude<
  WorkflowToolRunMessage,
  { readonly kind: "outcome" }
>;

export interface WorkflowToolRunInbox {
  readonly sent: number;
  send(message: WorkflowToolRunBodyMessage): Promise<void>;
}

export interface WorkflowToolRunAsksPort {
  open(send: (requestId: string) => () => Promise<void>): {
    readonly answer: Promise<ToolAnswer>;
    readonly requestId: string;
  };
  withdraw(requestId: string): void;
  withdrawAll(): void;
  flush(): Promise<void>;
  settle(decision: WorkflowToolRunAskDecision): void;
  cancelAll(): void;
}

export interface WorkflowToolRunContext {
  readonly agentContext: AgentSessionContext;
  readonly asks: WorkflowToolRunAsksPort;
  readonly auth: SessionAuth;
  readonly control: string;
  readonly from: WorkflowToolRunRef;
  readonly host: RunHost;
  readonly owner: WorkflowToolRunInbox;
}
