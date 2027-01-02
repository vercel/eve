import { sessionTables, snapshotState } from "#protocol/session-projection/session-view.js";
import {
  agentCallActivity,
  agentToolSession,
  type ConversationState,
  taskCalls,
} from "#client/conversation-state.js";
import type { EveInteractionPart, EveToolPart, EveMessage } from "#client/message-types.js";
import { activity, callOutputSource } from "#protocol/session-projection/ui-selectors.js";
import type { TaskRow, CallRow, SessionView } from "#protocol/session-projection/tables.js";
import { clipVisible, stripTerminalControls } from "#shared/terminal-text.js";
import type { Block } from "./block-types.js";
import type { Theme } from "../terminal/theme.js";
import type { AgentTUIConversationView, AgentTUIFailure, ToolLabels } from "./conversation-view.js";
import { FileContentCache } from "./file-content-cache.js";
import { signInLabel, waitingLabel, type TaskEntry } from "./task-activity.js";
import { TaskRecords } from "./task-records.js";
import {
  agentDisplayName,
  agentTaskLabel,
  isPanelRoutedTool,
  readWriteFileInput,
  toolBaseName,
  toolDisplayTitle,
  type ToolPresentationContext,
} from "./tool-presentation.js";
import {
  activeToolSteps,
  taskNeedsApproval,
  type AgentActivity,
  authorizationTerminalMessage,
  endLine,
  firstLine,
  followUpLine,
  formatAuthorization,
  isActive,
  isToolCallRow,
  nestedTaskRecord,
  startLine,
  subagentSteps,
  taskCallsById,
  toolBlock,
  toolState,
  userText,
  writeExistedFlag,
  type TaskRecord,
  type ToolState,
} from "./transcript-parts.js";
import type { SubagentDisplayMode, TerminalPartDisplayMode } from "../types.js";
import type { SignInChallenge } from "#protocol/session-events/families/interaction.js";

export interface TranscriptOptions {
  readonly tools: TerminalPartDisplayMode;
  readonly reasoning: TerminalPartDisplayMode;
  readonly subagents: SubagentDisplayMode;
  readonly connectionAuth: TerminalPartDisplayMode;
  readonly subagentNames?: readonly string[];
  readonly diagnosticsPath?: string;
  readonly dot?: string;
}

interface PlacedBlock {
  readonly block: Block;
  readonly after: readonly string[];
}

const PLACEMENT_ANCHORS = 8;

export class ConversationTranscript {
  #memo = new Map<string, { readonly key: readonly unknown[]; readonly block: Block }>();
  readonly #fileContents = new FileContentCache();
  readonly #tasks = new TaskRecords();
  readonly #nestedTasks = new Map<string, TaskRecord>();
  #placed: PlacedBlock[] = [];
  readonly #placedIds = new Set<string>();
  #working: readonly TaskEntry[] = [];

  reset(): void {
    this.#memo = new Map();
    this.#fileContents.clear();
    this.#tasks.clear();
    this.#nestedTasks.clear();
    this.#placed = [];
    this.#placedIds.clear();
    this.#working = [];
  }

  get tasks(): readonly TaskEntry[] {
    return this.#working;
  }

  taskLabel(conversation: ConversationState, taskId: string): string | undefined {
    const task = sessionTables(conversation.view).tasks[taskId];
    if (task === undefined) return undefined;
    const calls = taskCalls(conversation.view, taskId);
    const call = calls.findLast((candidate) => candidate.status !== "settled") ?? calls.at(-1);
    const record = call === undefined ? undefined : this.#tasks.get(call.callId);
    if (record !== undefined)
      return record.kind === "agent" ? agentTaskLabel(record.name) : record.name;
    return task.kind === "agent"
      ? agentTaskLabel(agentDisplayName(stripTerminalControls(task.name)))
      : stripTerminalControls(task.name);
  }

  stopWorking(options: TranscriptOptions): Block[] {
    const lines: Block[] = [];
    for (const record of this.#tasks.values()) {
      if (record.ended) continue;
      record.ended = true;
      lines.push(
        endLine(
          record,
          { outcome: "interrupted", status: "settled" },
          undefined,
          options.dot ?? "·",
        ),
      );
    }
    this.#working = [];
    return lines;
  }

  project(view: AgentTUIConversationView, options: TranscriptOptions): Block[] {
    const { conversation, working } = view;
    const now = Date.now();
    const knownTaskCalls = new Set<string>();
    for (const record of this.#tasks.values()) knownTaskCalls.add(record.callId);
    const blocks: Block[] = [];
    const taskCalls = taskCallsById(conversation);
    const { toolLabels: labels, withdrawn } = view.data;
    const turnFailures = new Map(
      view.failures.flatMap((failure) =>
        failure.turnId === undefined ? [] : [[failure.turnId, failure] as const],
      ),
    );
    const lastOfTurn = new Map<string, number>();
    for (const [index, message] of conversation.messages.entries()) {
      const turnId = message.metadata?.turnId;
      if (turnId !== undefined) lastOfTurn.set(turnId, index);
    }
    const shown = new Set<string>();
    const endTurn = (index: number, turnId: string | undefined): boolean => {
      if (turnId === undefined || lastOfTurn.get(turnId) !== index) return false;
      const failure = turnFailures.get(turnId);
      if (failure === undefined) return false;
      blocks.push(this.#failureBlock(`failure:${turnId}`, failure, options));
      shown.add(turnId);
      return true;
    };

    for (const [messageIndex, message] of conversation.messages.entries()) {
      if (message.role === "user") {
        const block = this.#userBlock(message);
        if (block !== undefined) blocks.push(block);
        endTurn(messageIndex, message.metadata?.turnId);
        continue;
      }
      const tools = message.parts.filter(
        (part): part is EveToolPart =>
          isToolCallRow(part) &&
          (part.state !== "streaming" || working) &&
          part.kind !== "control" &&
          !withdrawn(part.callId) &&
          !taskCalls.has(part.callId) &&
          !isPanelRoutedTool(part.name),
      );
      const states = new Map(tools.map((part) => [part, toolState(part, view.data.view)]));
      const activeSteps = activeToolSteps(states);
      const nested = nestedCalls(message);
      const shownCalls = new Set<string>();
      const showCall = (part: EveToolPart, depth: number): void => {
        if (shownCalls.has(part.callId)) return;
        shownCalls.add(part.callId);
        let block: Block | undefined;
        const taskCall = taskCalls.get(part.callId);
        const state = states.get(part);
        if (taskCall !== undefined) {
          block = this.#taskStartLine(part, taskCall.task, labels, options, now, view.data.view);
        } else if (state !== undefined && options.tools !== "hidden") {
          const cohortActive = activeSteps.has(part.stepIndex);
          block = this.#toolBlock(part, state, cohortActive, labels(part.callId), options, depth);
        }
        if (block !== undefined) blocks.push(block);
        for (const child of nested.inside.get(part.callId) ?? []) {
          showCall(child, block === undefined ? depth : depth + 1);
        }
      };

      for (const [index, part] of message.parts.entries()) {
        if (part.type === "text" || part.type === "reasoning") {
          const block = this.#contentBlock(message, index, options, working);
          if (block !== undefined) blocks.push(block);
        } else if (part.type === "interaction") {
          if (part.request.signIn !== undefined && options.connectionAuth !== "hidden")
            blocks.push(this.#signInBlock(part, part.request.signIn));
        } else if (part.type === "tool" && !nested.callIds.has(part.callId)) {
          showCall(part, 0);
        }
      }
      const turnId = message.metadata?.turnId;
      if (endTurn(messageIndex, turnId)) continue;
      if (
        turnId !== undefined &&
        !turnFailures.has(turnId) &&
        lastOfTurn.get(turnId) === messageIndex &&
        sessionTables(conversation.view).turns[turnId]?.outcome === "cancelled"
      ) {
        blocks.push(
          this.#memoize(`cancelled:${turnId}`, [], () => ({
            kind: "notice",
            body: "Cancelled.",
            live: false,
          })),
        );
      }
    }
    let unplaced = 0;
    for (const failure of view.failures) {
      if (failure.turnId !== undefined && shown.has(failure.turnId)) continue;
      const id =
        failure.turnId === undefined
          ? `failure:session:${unplaced++}`
          : `failure:${failure.turnId}`;
      blocks.push(this.#failureBlock(id, failure, options));
    }

    const placed = this.#placeBlocks(blocks);
    const arrivals = this.#taskActivity(view, taskCalls, options, now);
    for (const block of arrivals) {
      const taskCallId = block.subagentCallId ?? block.id?.match(/^task:([^:]+):/u)?.[1];
      const record = taskCallId === undefined ? undefined : this.#tasks.get(taskCallId);
      const taskCallIds = record === undefined ? undefined : new Set(record.callIds);
      const startId = taskCallId === undefined ? undefined : `task:${taskCallId}:start`;
      const startIndex =
        startId !== undefined && taskCallId !== undefined && !knownTaskCalls.has(taskCallId)
          ? placed.findIndex((candidate) => candidate.id === startId)
          : -1;
      if (startIndex !== -1) {
        let insertAt = startIndex + 1;
        for (let i = startIndex + 1; i < placed.length; i += 1) {
          const candidate = placed[i];
          const candidateCallId =
            candidate?.subagentCallId ?? candidate?.id?.match(/^task:([^:]+):/u)?.[1];
          if (
            candidateCallId !== undefined &&
            (candidateCallId === taskCallId || taskCallIds?.has(candidateCallId) === true)
          ) {
            insertAt = i + 1;
          }
        }
        const after = placed
          .slice(Math.max(0, insertAt - PLACEMENT_ANCHORS), insertAt)
          .map((candidate) => candidate.id!);
        this.#placed.push({ block, after });
        this.#placedIds.add(block.id!);
        placed.splice(insertAt, 0, block);
        continue;
      }
      const after = placed.slice(-PLACEMENT_ANCHORS).map((candidate) => candidate.id!);
      this.#placed.push({ block, after });
      this.#placedIds.add(block.id!);
      placed.push(block);
    }
    return placed;
  }

  #placeBlocks(blocks: readonly Block[]): Block[] {
    const placed = [...blocks];
    for (const { block, after } of this.#placed) {
      let index = placed.length;
      for (let anchor = after.length - 1; anchor >= 0; anchor -= 1) {
        const found = placed.findIndex((candidate) => candidate.id === after[anchor]);
        if (found !== -1) {
          index = found + 1;
          break;
        }
      }
      placed.splice(index, 0, block);
    }
    return placed;
  }

  #taskStartLine(
    part: EveToolPart,
    task: TaskRow,
    labels: (callId: string) => ToolLabels | undefined,
    options: TranscriptOptions,
    now: number,
    view: SessionView,
  ): Block | undefined {
    const visible =
      task.kind === "agent" ? options.subagents !== "hidden" : options.tools !== "hidden";
    if (!visible) return undefined;
    const label = labels(part.callId)?.start;
    const record = this.#tasks.record(part, task, label, now, view);
    return record.callId === part.callId
      ? this.#memoize(`task:${record.callId}:start`, [record], () => startLine(record))
      : this.#memoize(`task:${part.callId}:message`, [record], () =>
          followUpLine(record, part, label),
        );
  }

  #taskActivity(
    view: AgentTUIConversationView,
    taskCalls: ReadonlyMap<string, { task: TaskRow; call: CallRow }>,
    options: TranscriptOptions,
    now: number,
  ): Block[] {
    const { conversation, working } = view;
    const lastTurn = Object.values(sessionTables(conversation.view).turns).at(-1);
    const stopping =
      !working &&
      (view.data.sessionFailed ||
        lastTurn?.outcome === "cancelled" ||
        lastTurn?.outcome === "failed");
    const arrivals: Block[] = [];
    const entries: TaskEntry[] = [];
    const traversal = { remaining: 128 };
    for (const record of this.#tasks.values()) {
      if (record.ended) continue;
      const task = taskCalls.get(record.callId)?.task;
      if (task === undefined) continue;
      const calls = record.callIds.flatMap((id) => {
        const call = taskCalls.get(id)?.call;
        return call === undefined ? [] : [call];
      });
      const call = calls.at(-1)!;
      const activity = this.#agentActivity(record, task, calls, conversation, options, traversal);
      if (options.subagents === "full") {
        for (const row of activity.rows) {
          if (!this.#placedIds.has(row.id!)) arrivals.push(row);
        }
      }
      const settled = calls.every((candidate) => candidate.status === "settled");
      if (settled) record.settledAtMs ??= now;
      const finishing = settled && activity.pending && working;
      if ((settled && !finishing) || (!settled && stopping)) {
        record.ended = true;
        arrivals.push(
          endLine(
            record,
            settled
              ? {
                  ...call,
                  output: callOutputSource(sessionTables(conversation.view), call.callId)?.output,
                }
              : { outcome: "interrupted", status: "settled" },
            activity.tools,
            options.dot ?? "·",
          ),
        );
        continue;
      }
      const entry: TaskEntry = {
        callId: record.callId,
        kind: record.kind,
        name: record.name,
        toolName: record.toolName,
        input: record.input,
        label: record.label,
        purpose: record.purpose,
        children: activity.children,
        omittedTasks: activity.omittedTasks,
        omittedAttention: activity.omittedAttention,
        startedAtMs: record.startedAtMs,
        childTools: new Map(activity.tools.map((block) => [block.id!, block])),
      };
      if (activity.step !== undefined) entry.step = activity.step;
      if (finishing) entry.finishing = true;
      entries.push(entry);
    }
    this.#working = entries;
    return arrivals;
  }

  #agentActivity(
    record: TaskRecord,
    task: TaskRow,
    calls: readonly CallRow[],
    conversation: ConversationState,
    options: TranscriptOptions,
    traversal: { remaining: number },
    depth = 0,
  ): AgentActivity {
    const agent = task.kind === "agent" ? agentToolSession(conversation, task) : undefined;
    const child =
      agent === undefined || agent.observation.status === "not-followed"
        ? undefined
        : agent.observation.conversation;
    if (agent === undefined || child === undefined) return { tools: [], rows: [], pending: false };
    const sent = calls.flatMap((call) => {
      const activity = agentCallActivity(conversation, call.callId);
      return activity.status === "unlinked"
        ? []
        : activity.sessions.filter((session) => session.sessionId === agent.sessionId);
    });
    const pending =
      agent.observation.status === "following" &&
      sent.some((session) => session.deliveries.some(({ status }) => status !== "settled"));
    const turnIds = new Set(sent.flatMap((session) => session.turns.map(({ turnId }) => turnId)));
    const unlinked = !sessionTables(conversation.view).children[agent.sessionId]?.deliveries
      ?.length;
    const messages = child.messages.filter(
      (message) =>
        message.role === "assistant" &&
        message.metadata?.turnId !== undefined &&
        (unlinked || turnIds.has(message.metadata.turnId)),
    );
    const childTasks = taskCallsById(child);
    const ordered: Array<{ order: number; block: Block; settled: boolean }> = [];
    const tools: Block[] = [];
    const children: TaskEntry[] = [];
    const shownChildTasks = new Set<string>();
    let omittedTasks = 0;
    let omittedAttention = false;
    let order = 0;
    for (const message of messages) {
      for (const part of message.parts) {
        order += 1;
        if (!isToolCallRow(part) || part.kind === "control") continue;
        const childTask = childTasks.get(part.callId);
        const state = toolState(part, sessionTables(child.view));
        const id = `subagent:${record.callId}:tool:${part.callId}`;
        const block = this.#memoize(id, [part, state.status, record.name], () => {
          const context = this.#presentationContext(part.callId, part, state, options, {
            isSubagent: childTask?.task.kind === "agent",
          });
          return {
            ...toolBlock(part, state, context),
            kind: "subagent-tool",
            subagentCallId: record.callId,
            agentName: record.name,
            depth: 1,
            live: false,
          };
        });
        const childVisible =
          childTask?.task.kind === "agent"
            ? options.subagents !== "hidden"
            : options.tools !== "hidden";
        if (childTask !== undefined && childTask.call.status !== "settled" && childVisible) {
          if (shownChildTasks.has(childTask.task.taskId)) continue;
          shownChildTasks.add(childTask.task.taskId);
          if (depth >= 8 || traversal.remaining <= 0) {
            omittedTasks += 1;
            omittedAttention ||=
              state.status === "approval" || taskNeedsApproval(child, childTask.task);
            continue;
          }
          traversal.remaining -= 1;
          const key = `${record.callId}/${part.callId}`;
          let nested = this.#nestedTasks.get(key);
          if (nested === undefined) {
            nested = nestedTaskRecord(key, part, childTask.task, block);
            this.#nestedTasks.set(key, nested);
          }
          const activity = this.#agentActivity(
            nested,
            childTask.task,
            taskCalls(child.view, childTask.task.taskId).filter(
              (call) => call.status !== "settled",
            ),
            child,
            options,
            traversal,
            depth + 1,
          );
          children.push({
            ...nested,
            step: activity.step,
            children: activity.children,
            omittedTasks: activity.omittedTasks,
            omittedAttention: activity.omittedAttention,
            childTools: new Map(activity.tools.map((tool) => [tool.id!, tool])),
          });
        } else {
          tools.push(block);
        }
        ordered.push({ order, block, settled: !isActive(state.status) });
      }
    }
    const steps = subagentSteps(messages);
    for (const step of steps) {
      if (!step.finalized) continue;
      const id = `subagent:${record.callId}:step:${step.key}`;
      const block = this.#memoize(id, [step.reasoning, step.message, record.name], () => {
        const row: Block = {
          kind: "subagent-step",
          subagentCallId: record.callId,
          agentName: record.name,
          depth: 1,
          body: step.message,
          live: false,
        };
        if (step.reasoning.length > 0) row.reasoning = step.reasoning;
        return row;
      });
      ordered.push({ order: step.order, block, settled: true });
    }
    const rows = ordered
      .filter((row) => row.settled)
      .sort((left, right) => left.order - right.order)
      .map((row) => row.block);
    const latest = steps.at(-1);
    const result: AgentActivity = {
      tools,
      rows,
      children,
      omittedTasks,
      omittedAttention,
      pending,
    };
    if (latest !== undefined) result.step = firstLine(latest.message) ?? "Thinking";
    return result;
  }

  #memoize(id: string, key: readonly unknown[], build: () => Block): Block {
    const cached = this.#memo.get(id);
    if (cached !== undefined && sameKey(cached.key, key)) return cached.block;
    const block = { ...build(), id };
    this.#memo.set(id, { key, block });
    return block;
  }

  #userBlock(message: EveMessage): Block | undefined {
    const body = stripTerminalControls(userText(message));
    if (body.trim().length === 0) return undefined;
    const id = `user:${message.id}`;
    return this.#memoize(id, [body], () => ({ kind: "user", body, live: false }));
  }

  #contentBlock(
    message: EveMessage,
    index: number,
    options: TranscriptOptions,
    working: boolean,
  ): Block | undefined {
    const part = message.parts[index];
    if (part?.type !== "text" && part?.type !== "reasoning") return undefined;
    if (part.type === "reasoning" && options.reasoning !== "full") return undefined;
    const body = stripTerminalControls(part.text).trim();
    if (body.length === 0) return undefined;
    const live = part.state === "streaming" && working;
    const id = `${part.type}:${part.id ?? `${message.id}:${index}`}`;
    return this.#memoize(id, [body, live], () =>
      part.type === "text" ? { kind: "assistant", body, live } : { kind: "reasoning", body, live },
    );
  }

  #signInBlock(part: EveInteractionPart, signIn: SignInChallenge): Block {
    return this.#memoize(`connection-auth:${part.interactionId}`, [part], () => {
      const state = part.outcome ?? "required";
      const terminalMessage = authorizationTerminalMessage(state);
      return {
        kind: "connection-auth",
        title: `${stripTerminalControls(signIn.displayName ?? signIn.name)} · authorization · ${state}`,
        ...formatAuthorization(part, signIn, terminalMessage),
        preformatted: true,
        live: terminalMessage === undefined,
      };
    });
  }

  #toolBlock(
    part: EveToolPart,
    state: ToolState,
    cohortActive: boolean,
    labels: ToolLabels | undefined,
    options: TranscriptOptions,
    depth: number,
  ): Block {
    const live = cohortActive || isActive(state.status);
    return this.#memoize(
      `tool:${part.callId}`,
      [
        part,
        state.status,
        live,
        options.tools,
        options.subagentNames,
        labels?.start,
        labels?.complete,
        depth,
      ],
      () => {
        const context = this.#presentationContext(part.callId, part, state, options, {
          label: labels?.start,
          completeLabel: labels?.complete,
        });
        return {
          ...toolBlock(part, state, context),
          kind: "tool",
          live,
          expanded: options.tools === "full",
          ...(depth > 0 && { depth }),
        };
      },
    );
  }

  #failureBlock(id: string, failure: AgentTUIFailure, options: TranscriptOptions): Block {
    const { message, hint, detail } = failure;
    return this.#memoize(id, [message, hint, detail], () => {
      const block: Block = {
        kind: "error",
        title: "Error",
        body: stripTerminalControls(message),
        live: false,
      };
      if (hint !== undefined) block.hint = stripTerminalControls(hint);
      if (detail !== undefined) {
        block.detail =
          options.diagnosticsPath === undefined
            ? stripTerminalControls(detail)
            : `details: ${options.diagnosticsPath}`;
      }
      return block;
    });
  }

  #presentationContext(
    callId: string,
    part: EveToolPart,
    state: ToolState,
    options: TranscriptOptions,
    extra: {
      readonly isSubagent?: boolean;
      readonly label?: string | undefined;
      readonly completeLabel?: string | undefined;
    } = {},
  ): ToolPresentationContext | undefined {
    if (state.output !== undefined) this.#fileContents.observeRead(state.output);
    if (toolBaseName(part.name) === "edit_file") {
      for (const path of [pathField(part.input), pathField(state.output)]) {
        if (path !== undefined) this.#fileContents.forget(path);
      }
    }
    const context: {
      previousContent?: string;
      existed?: boolean;
      isSubagent?: boolean;
      label?: string;
      completeLabel?: string;
    } = {};
    if (
      extra.isSubagent === true ||
      part.kind === "agent" ||
      options.subagentNames?.includes(toolBaseName(part.name)) === true
    ) {
      context.isSubagent = true;
    }
    if (extra.label !== undefined) context.label = extra.label;
    if (extra.completeLabel !== undefined) context.completeLabel = extra.completeLabel;
    const write = readWriteFileInput(part.name, part.input);
    if (write !== undefined) {
      const previous = this.#fileContents.observeWrite({ ...write, callId });
      if (previous !== undefined) context.previousContent = previous;
      const existed = writeExistedFlag(state.output);
      if (existed !== undefined) context.existed = existed;
    }
    return Object.keys(context).length > 0 ? context : undefined;
  }
}

function pathField(value: unknown): string | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const path = (value as Record<string, unknown>)["path"];
  return typeof path === "string" && path.length > 0 ? path : undefined;
}

export function turnActivity(view: AgentTUIConversationView, tasks: readonly TaskEntry[]): string {
  if (view.resuming === true) return "Loading session";
  const current = activity(view.data.view);
  switch (current.kind) {
    case "calling":
      return "Running";
    case "compacting":
      return "Compacting";
    case "waiting-on-tasks":
      return waitingLabel(
        tasks.length > 0
          ? tasks
          : current.tasks.map((task) => {
              const sanitized = stripTerminalControls(task.name);
              const kind = task.kind === "agent" ? ("agent" as const) : ("tool" as const);
              return {
                kind,
                name: kind === "agent" ? agentDisplayName(sanitized) : toolDisplayTitle(sanitized),
                toolName: task.name,
              };
            }),
      );
    case "waiting-on-interaction": {
      const signIns = current.interactions.flatMap((row) =>
        row.request.signIn === undefined ? [] : [row.request.signIn],
      );
      return signIns.length > 0
        ? signInLabel(signIns.map((signIn) => signIn.displayName ?? signIn.name))
        : "Waiting for input";
    }
    default: {
      const { previews } = snapshotState(view.conversation.view);
      return Object.values(previews.parts).some((part) => part.kind === "text") ||
        Object.keys(previews.calls).length > 0
        ? "Generating"
        : "Thinking";
    }
  }
}

function nestedCalls(message: EveMessage): {
  readonly inside: ReadonlyMap<string, readonly EveToolPart[]>;
  readonly callIds: ReadonlySet<string>;
} {
  const calls = message.parts.filter((part): part is EveToolPart => part.type === "tool");
  const shown = new Set(calls.map((part) => part.callId));
  const inside = new Map<string, EveToolPart[]>();
  const callIds = new Set<string>();
  for (const part of calls) {
    const parent = part.parentCallId;
    if (parent === undefined || parent === part.callId || !shown.has(parent)) continue;
    callIds.add(part.callId);
    const siblings = inside.get(parent);
    if (siblings === undefined) inside.set(parent, [part]);
    else siblings.push(part);
  }
  return { inside, callIds };
}

function sameKey(left: readonly unknown[], right: readonly unknown[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

export function clipLiveRows(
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

export function hiddenRowsMarker(hidden: number, theme: Theme): string {
  const count = hidden.toLocaleString();
  const noun = hidden === 1 ? "row" : "rows";
  return theme.colors.dim(
    `${theme.glyph.dot} ${theme.glyph.ellipsis} ${count} earlier ${noun} hidden while streaming`,
  );
}
