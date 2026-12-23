import type {
  AgentSessionOpenInput,
  AgentSessionReceipt,
  AgentSessionSendInput,
  OpenedAgentSession,
  StartedAgentSession,
} from "#execution/agent-sessions/start.js";
import type { SessionAuth } from "#context/keys.js";
import type { ToolStubHost } from "#execution/tool-stub-host.js";
import type { ActiveTurnSnapshot } from "#shared/active-turn.js";

export interface RunHook<T> extends AsyncIterable<T> {
  readonly token: string;
  claim(): Promise<boolean>;
  dispose(): Promise<void>;
}

export interface AgentSessionStatusInput extends OpenedAgentSession {
  readonly steeredBy?: SessionAuth["steeredBy"];
}

export interface AgentSessionCancelInput extends OpenedAgentSession {
  readonly steeredBy?: SessionAuth["steeredBy"];
  readonly turnId?: string | null;
}

export interface RunAgentSessions {
  open(input: AgentSessionOpenInput): Promise<StartedAgentSession>;
  send(input: AgentSessionSendInput): Promise<AgentSessionReceipt>;
  status?(input: AgentSessionStatusInput): Promise<ActiveTurnSnapshot>;
  cancelTurn(opened: AgentSessionCancelInput): Promise<void>;
  end(input: { readonly sessions: readonly OpenedAgentSession[] }): Promise<void>;
  stopLate(opened: OpenedAgentSession): Promise<void>;
}

export interface RunHost {
  runId(): string;
  createHook<T>(token?: string): RunHook<T>;
  createRemoteReplyHook<T>(): Promise<RunHook<T>>;
  sleep(ms: number): Promise<void>;
  resumeHook(
    token: string,
    payload: unknown,
    options?: { readonly ifPresent?: boolean },
  ): Promise<void>;
  readonly agentSessions: RunAgentSessions;
  resolveWorkflow?(workflowId: string): unknown;
  readonly toolStubs?: ToolStubHost;
}
