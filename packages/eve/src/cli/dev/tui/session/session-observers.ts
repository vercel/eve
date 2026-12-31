import type { ConversationState } from "#client/conversation-state.js";
import type { SessionStreamEvent } from "#client/index.js";
import { task } from "#protocol/session-projection/public-view.js";
import type { SessionView } from "#protocol/session-projection/session-view.js";
import { isTaskAdmissionRefused } from "#protocol/task-tools.js";

import type { DevDiagnostics } from "../../diagnostics.js";
import type { TuiFailure } from "../transcript/conversation-view.js";
import { formatFailureDetail, formatFailureMessage } from "./errors.js";
import { isSelfModificationAgent } from "../transcript/tool-presentation.js";
import { isTerminalToolCallPart } from "../transcript/transcript-parts.js";

export class SessionObservers {
  readonly #diagnostics?: DevDiagnostics;
  readonly #appRoot?: string;

  readonly #pendingRegistrySetups: string[] = [];
  #activeRegistrySetup?: string;
  readonly #handledHandoffs = new Set<string>();
  #reportedError?: Error;
  #recordedFailures = 0;
  readonly #recordedAgentToolFailures = new Set<string>();
  readonly #callNames = new Map<string, string>();

  constructor(options: { readonly diagnostics?: DevDiagnostics; readonly appRoot?: string }) {
    this.#diagnostics = options.diagnostics;
    this.#appRoot = options.appRoot;
  }

  reset(): void {
    this.#pendingRegistrySetups.length = 0;
    this.#activeRegistrySetup = undefined;
    this.#handledHandoffs.clear();
    this.#reportedError = undefined;
    this.#recordedFailures = 0;
    this.#recordedAgentToolFailures.clear();
    this.#callNames.clear();
  }

  get hasPendingRegistrySetups(): boolean {
    return this.#pendingRegistrySetups.length > 0;
  }

  shiftRegistrySetup(): string | undefined {
    return this.#pendingRegistrySetups.shift();
  }

  setActiveRegistrySetup(address: string | undefined): void {
    this.#activeRegistrySetup = address;
  }

  isReportedError(error: unknown): boolean {
    return error === this.#reportedError;
  }

  markReportedError(error: Error | undefined): boolean {
    if (error === undefined || error === this.#reportedError) return false;
    this.#reportedError = error;
    return true;
  }

  queueRegistryHandoffs(conversation: ConversationState): void {
    if (this.#appRoot === undefined) return;
    for (const { callId, address } of registryHandoffs(conversation)) {
      if (this.#handledHandoffs.has(callId)) continue;
      this.#handledHandoffs.add(callId);
      if (this.#activeRegistrySetup === address || this.#pendingRegistrySetups.includes(address)) {
        continue;
      }
      this.#pendingRegistrySetups.push(address);
    }
  }

  recordAgentToolFailures(conversation: ConversationState): void {
    const diagnostics = this.#diagnostics;
    if (diagnostics === undefined) return;
    for (const agent of Object.values(conversation.agents)) {
      if (agent.observation.status === "not-followed") continue;
      for (const message of agent.observation.conversation?.messages ?? []) {
        for (const part of message.parts) {
          if (part.type !== "tool" || part.state !== "failed") continue;
          if (this.#recordedAgentToolFailures.has(part.callId)) continue;
          this.#recordedAgentToolFailures.add(part.callId);
          diagnostics.append({
            source: "tool",
            summary: `${part.name} failed (subagent ${agent.name})`,
            detail: part.error?.message ?? "Failed.",
          });
        }
      }
    }
  }

  recordEvent(event: SessionStreamEvent, getView: () => SessionView): void {
    const diagnostics = this.#diagnostics;
    if (diagnostics === undefined) return;
    switch (event.type) {
      case "call.requested":
        this.#callNames.set(event.data.callId, event.data.capability.name);
        if (event.data.capability.kind === "tool") {
          diagnostics.recordToolCall(event.data.capability.name);
        }
        break;
      case "call.settled": {
        const name = this.#callNames.get(event.data.callId) ?? event.data.callId;
        if (isTaskAdmissionRefused(event.data)) {
          diagnostics.append({
            source: "tool",
            summary: `${name} was refused for the model to retry`,
            detail: event.data.error?.message ?? "Refused.",
          });
        } else if (event.data.outcome === "failed") {
          diagnostics.append({
            source: "tool",
            summary: `${name} failed`,
            detail: event.data.error?.message ?? "Tool failed.",
          });
        }
        break;
      }
      case "task.ended":
        if (event.data.outcome === "failed") {
          diagnostics.append({
            source: "tool",
            summary: `${task(getView(), event.data.taskId)?.name ?? "A task"} ended with an error`,
            detail: event.data.error?.message ?? "Task failed.",
          });
        }
        break;
      case "child.opened":
        if ("callId" in event.data.owner) {
          diagnostics.recordSubagentDispatch(event.data.owner.callId);
        }
        break;
      case "usage.recorded":
        diagnostics.recordStepUsage(event.data.usage);
        break;
    }
  }

  recordFailures(failures: readonly TuiFailure[]): void {
    if (failures.length < this.#recordedFailures) this.#recordedFailures = 0;
    for (const { error } of failures.slice(this.#recordedFailures)) {
      const message = formatFailureMessage(error);
      const entry = {
        detail: formatFailureDetail(error) ?? message,
        source: "workflow" as const,
        summary: `Error: ${message}`,
      };
      this.#diagnostics?.append(error.hint === undefined ? entry : { ...entry, hint: error.hint });
    }
    this.#recordedFailures = failures.length;
  }
}

function registryHandoffs(
  conversation: ConversationState,
): Array<{ readonly callId: string; readonly address: string }> {
  const handoffs: Array<{ callId: string; address: string }> = [];
  const collect = (state: ConversationState, subagentName: string) => {
    for (const message of state.messages) {
      for (const part of message.parts) {
        if (!isTerminalToolCallPart(part) || part.state !== "completed") continue;
        const address = registryHandoffAddress(subagentName, part.name, part.output);
        if (address !== undefined) handoffs.push({ callId: part.callId, address });
      }
    }
  };
  for (const agent of Object.values(conversation.agents)) {
    if (agent.observation.status === "not-followed") continue;
    const child = agent.observation.conversation;
    if (child !== undefined) collect(child, agent.target ?? agent.name);
  }
  return handoffs;
}

export function registryHandoffAddress(
  subagentName: string,
  toolName: string | undefined,
  output: unknown,
): string | undefined {
  const isPackagedChild = isSelfModificationAgent(subagentName) && toolName === "registry_add";
  if (!isPackagedChild || typeof output !== "object" || output === null) {
    return undefined;
  }
  const result = output as { address?: unknown; status?: unknown };
  return result.status === "needs-terminal" && typeof result.address === "string"
    ? result.address
    : undefined;
}
