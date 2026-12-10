import type { LanguageModelV3CallOptions, LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { z } from "#compiled/zod/index.js";

import { createChannelAddress } from "#channel/channel-address.js";
import type { Runtime } from "#channel/types.js";
import { createAgent } from "#embed/create-agent.js";
import { createCoreSession, memory } from "#embed/core-session.js";
import { createStoredLineStore } from "#hosts/fenced/session-lines.js";
import type { SessionStorage } from "#hosts/fenced/storage.js";
import { createSession } from "#hosts/local/dev-session.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { createStreamChecker } from "#protocol/session-events/checker.js";
import { isStoredLine } from "#protocol/session-events/envelope.js";
import {
  emptySessionView,
  foldEvents,
  openInteractions,
} from "#protocol/session-projection/public-view.js";
import { textStreamResult, toolCallStreamResult } from "#testing/approval-resume.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { always } from "#tools/approval/policies.js";
import { defineTool } from "#tools/definition.js";

export type TrajectoryCommand =
  | { readonly kind: "send"; readonly mode: "approval" | "text" | "tool" }
  | { readonly kind: "answer"; readonly decision: "approve" | "deny" }
  | { readonly kind: "clear" };

export interface TrajectorySummary {
  readonly completedTurns: number;
  readonly failedTurns: number;
  readonly interactionOutcomes: readonly string[];
  readonly openInteractions: number;
  readonly replies: readonly string[];
  readonly streamViolations: readonly string[];
  readonly toolRuns: { readonly deploy: number; readonly ping: number };
}

interface Rng {
  next(): number;
  int(min: number, maxInclusive: number): number;
  pick<T>(items: readonly T[]): T;
}

function createRng(seed: number): Rng {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    int: (min, maxInclusive) => min + Math.floor(next() * (maxInclusive - min + 1)),
    next,
    pick: (items) => items[Math.floor(next() * items.length)]!,
  };
}

export function generateTrajectory(seed: number, length?: number): TrajectoryCommand[] {
  const rng = createRng(seed);
  const count = length ?? rng.int(4, 7);
  const commands: TrajectoryCommand[] = [];
  let pendingApproval = false;
  let started = false;
  for (let i = 0; i < count; i += 1) {
    if (pendingApproval) {
      const roll = rng.next();
      if (roll < 0.7) {
        commands.push({
          decision: rng.pick(["approve", "deny"] as const),
          kind: "answer",
        });
        pendingApproval = false;
      } else {
        commands.push({ kind: "send", mode: "text" });
        pendingApproval = false;
      }
      continue;
    }
    const roll = rng.next();
    if (!started || roll < 0.3) {
      commands.push({ kind: "send", mode: "text" });
      started = true;
    } else if (roll < 0.6) {
      commands.push({ kind: "send", mode: "tool" });
      started = true;
    } else if (roll < 0.85) {
      commands.push({ kind: "send", mode: "approval" });
      pendingApproval = true;
      started = true;
    } else {
      commands.push({ kind: "clear" });
    }
  }
  if (pendingApproval) {
    commands.push({ decision: rng.pick(["approve", "deny"] as const), kind: "answer" });
  }
  return commands;
}

function decideScriptedAction(
  prompt: readonly { readonly role: string; readonly content: unknown }[],
):
  | { readonly kind: "text"; readonly text: string }
  | {
      readonly kind: "tool";
      readonly id: string;
      readonly input: Record<string, string>;
      readonly name: string;
    } {
  let latestUserIndex = -1;
  for (let i = prompt.length - 1; i >= 0; i -= 1) {
    if (prompt[i]!.role === "user") {
      latestUserIndex = i;
      break;
    }
  }
  const latestUser = latestUserIndex >= 0 ? JSON.stringify(prompt[latestUserIndex]!.content) : "";
  const match = /cmd:(text|tool|approval):(\d+)/.exec(latestUser);
  if (!match) return { kind: "text", text: "default-reply" };
  const [, mode, id] = match;
  if (mode === "text") return { kind: "text", text: `text-reply:${id}` };
  const toolName = mode === "approval" ? "deploy" : "ping";
  const callId = `${toolName}-${id}`;
  const tail = prompt.slice(latestUserIndex + 1);
  const settled = tail.find(
    (message) =>
      message.role === "tool" &&
      Array.isArray(message.content) &&
      message.content.some(
        (part) =>
          typeof part === "object" &&
          part !== null &&
          "toolCallId" in part &&
          part.toolCallId === callId,
      ),
  );
  if (settled === undefined) {
    return { id: callId, input: { id: id! }, kind: "tool", name: toolName };
  }
  const resultText = JSON.stringify(settled.content);
  const outcome = resultText.includes('"ok":true') ? "done" : "blocked";
  return { kind: "text", text: `${toolName}-${outcome}:${id}` };
}

async function checkStoredLines(storage: SessionStorage, sessionId: string): Promise<string[]> {
  const store = createStoredLineStore(storage);
  const checker = createStreamChecker();
  const decoder = new TextDecoder();
  const violations: string[] = [];
  let checked = 0;
  for await (const chunk of store.readable(sessionId)) {
    const line: unknown = JSON.parse(decoder.decode(chunk));
    if (!isStoredLine(line)) {
      violations.push(`non-stored line at position ${checked}`);
    } else {
      for (const v of checker.check(line, checked)) {
        violations.push(`${v.rule}@${checked}: ${v.message}`);
      }
    }
    checked += 1;
  }
  if (checked === 0) {
    violations.push(`expected at least one stored line for session ${sessionId}`);
  }
  return violations;
}

function summarizeEvents(
  events: readonly SessionStreamEvent[],
  toolRuns: { readonly deploy: number; readonly ping: number },
  streamViolations: readonly string[],
): TrajectorySummary {
  const view = foldEvents(emptySessionView(), events);
  let completedTurns = 0;
  let failedTurns = 0;
  const replies: string[] = [];
  const interactionOutcomes: string[] = [];

  for (const event of events) {
    if (event.type === "turn.settled") {
      if (event.data.outcome === "completed") completedTurns += 1;
      else if (event.data.outcome === "failed") failedTurns += 1;
    } else if (
      event.type === "content.completed" &&
      event.data.kind === "text" &&
      event.data.phase === "reply" &&
      typeof event.data.value === "string"
    ) {
      replies.push(event.data.value);
    } else if (event.type === "interaction.settled") {
      interactionOutcomes.push(event.data.outcome);
    }
  }

  return {
    completedTurns,
    failedTurns,
    interactionOutcomes,
    openInteractions: openInteractions(view).length,
    replies,
    streamViolations,
    toolRuns,
  };
}

export async function runOnFencedHost(
  commands: readonly TrajectoryCommand[],
): Promise<TrajectorySummary> {
  const toolRuns = { deploy: 0, ping: 0 };
  const { model } = createScriptedModel((opts: LanguageModelV3CallOptions) => {
    const action = decideScriptedAction(opts.prompt);
    return action.kind === "text"
      ? action.text
      : { toolCall: { id: action.id, input: action.input, name: action.name } };
  });

  const storage = memory();
  const session = createCoreSession({
    agent: {
      instructions: "Follow commands.",
      model,
      modelContextWindowTokens: 128_000,
      name: "diff-fenced",
      tools: {
        deploy: defineTool({
          approval: () => "user-approval",
          description: "Deploy release.",
          execute: async ({ id }) => {
            toolRuns.deploy += 1;
            return { deployed: id, ok: true };
          },
          inputSchema: z.object({ id: z.string() }),
        }),
        ping: defineTool({
          description: "Ping target.",
          execute: async ({ id }) => {
            toolRuns.ping += 1;
            return { ok: true, pinged: id };
          },
          inputSchema: z.object({ id: z.string() }),
        }),
      },
    },
    storage,
  });

  try {
    let serial = 0;
    for (const command of commands) {
      if (command.kind === "send") {
        serial += 1;
        await session.send(`cmd:${command.mode}:${serial}`);
      } else if (command.kind === "answer") {
        const open = await session.pending();
        if (open.length > 0) {
          await session.answer(open[0]!.interactionId, { optionId: command.decision });
        }
      } else {
        await session.clear();
      }
    }

    const events: SessionStreamEvent[] = [];
    for await (const event of session.stream({ follow: false })) {
      events.push(event);
    }
    const streamViolations = await checkStoredLines(storage, session.sessionId);
    return summarizeEvents(events, toolRuns, streamViolations);
  } finally {
    session.close();
  }
}

export async function runOnLocalHost(
  commands: readonly TrajectoryCommand[],
): Promise<TrajectorySummary> {
  const toolRuns = { deploy: 0, ping: 0 };
  const model = markMockModel(
    new MockLanguageModelV4({
      doStream: async (options: LanguageModelV4CallOptions) => {
        const action = decideScriptedAction(options.prompt);
        return action.kind === "text"
          ? textStreamResult(action.text)
          : toolCallStreamResult({
              input: JSON.stringify(action.input),
              toolCallId: action.id,
              toolName: action.name,
            });
      },
      modelId: "diff-local",
      provider: "eve-test",
    }),
  );

  const agent = await createAgent({
    instructions: "Follow commands.",
    model,
    modelContextWindowTokens: 128_000,
    name: "diff-local",
    sandbox: JustBashSandbox.environment(),
    tools: {
      deploy: defineTool({
        approval: always(),
        description: "Deploy release.",
        execute: async ({ id }: { readonly id: string }) => {
          toolRuns.deploy += 1;
          return { deployed: id, ok: true };
        },
        inputSchema: {
          properties: { id: { type: "string" } },
          required: ["id"],
          type: "object",
        },
      }),
      ping: defineTool({
        description: "Ping target.",
        execute: async ({ id }: { readonly id: string }) => {
          toolRuns.ping += 1;
          return { ok: true, pinged: id };
        },
        inputSchema: {
          properties: { id: { type: "string" } },
          required: ["id"],
          type: "object",
        },
      }),
    },
  });

  const storage = memory();
  const session = await createSession(agent, { storage });
  try {
    let serial = 0;
    for (const command of commands) {
      if (command.kind === "send") {
        serial += 1;
        await (await session.send(`cmd:${command.mode}:${serial}`)).result();
      } else if (command.kind === "answer") {
        const open = await session.pending();
        if (open.length > 0) {
          await (
            await session.respond([
              { interactionId: open[0]!.interactionId, optionId: command.decision },
            ])
          ).result();
        }
      } else {
        await (await session.clear()).result();
      }
    }

    const events: SessionStreamEvent[] = [];
    for await (const event of session.stream({ follow: false })) {
      events.push(event);
    }
    const streamViolations = await checkStoredLines(storage, session.id);
    return summarizeEvents(events, toolRuns, streamViolations);
  } finally {
    await (await session.end()).result().catch(() => {});
  }
}

export async function runOnRuntimeHost(
  runtime: Runtime,
  continuationToken: string,
  commands: readonly TrajectoryCommand[],
  toolRuns: { readonly deploy: number; readonly ping: number },
  settle: () => Promise<void>,
): Promise<TrajectorySummary> {
  const address = createChannelAddress({
    adapter: { kind: "http" },
    channelName: "diff",
    continuationToken,
    runtime,
  });
  let sessionId: string | undefined;
  let serial = 0;

  for (const command of commands) {
    if (command.kind === "send") {
      serial += 1;
      const result = await (
        await address.send(`cmd:${command.mode}:${serial}`, { auth: null })
      ).result();
      sessionId ??= result.sessionId;
    } else if (command.kind === "answer") {
      if (sessionId === undefined) continue;
      const events = await readAllEvents(runtime, sessionId);
      const open = openInteractions(foldEvents(emptySessionView(), events));
      if (open.length > 0) {
        await (
          await address.respond(
            [{ interactionId: open[0]!.interactionId, optionId: command.decision }],
            { auth: null },
          )
        ).result();
      }
    } else if (sessionId !== undefined) {
      await (await address.clear({ auth: null })).result();
    }
  }

  await settle();
  if (sessionId === undefined) {
    return summarizeEvents([], toolRuns, []);
  }
  const [events, violations] = await Promise.all([
    readAllEvents(runtime, sessionId),
    checkRuntimeLines(runtime, sessionId),
  ]);
  return summarizeEvents(events, toolRuns, violations);
}

async function readAllEvents(runtime: Runtime, sessionId: string): Promise<SessionStreamEvent[]> {
  const events: SessionStreamEvent[] = [];
  const reader = (await runtime.getEventStream(sessionId, { follow: false })).getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      events.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return events;
}

async function checkRuntimeLines(runtime: Runtime, sessionId: string): Promise<string[]> {
  const checker = createStreamChecker();
  const violations: string[] = [];
  const reader = (await runtime.getLineStream(sessionId, { follow: false })).getReader();
  let position = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const line: unknown =
        value instanceof Uint8Array ? JSON.parse(new TextDecoder().decode(value)) : value;
      if (isStoredLine(line)) {
        for (const v of checker.check(line, position)) {
          violations.push(`${v.rule}@${position}: ${v.message}`);
        }
      }
      position += 1;
    }
  } finally {
    reader.releaseLock();
  }
  return violations;
}

export async function shrinkDivergence(
  commands: readonly TrajectoryCommand[],
  diverges: (candidate: readonly TrajectoryCommand[]) => Promise<boolean>,
): Promise<readonly TrajectoryCommand[]> {
  let best = [...commands];
  let chunkSize = Math.max(1, Math.floor(best.length / 2));
  while (chunkSize >= 1 && best.length > 1) {
    let shrunk = false;
    for (let start = 0; start < best.length; start += chunkSize) {
      const candidate = [...best.slice(0, start), ...best.slice(start + chunkSize)];
      if (candidate.length === 0) continue;
      if (await diverges(candidate)) {
        best = candidate;
        shrunk = true;
        break;
      }
    }
    if (!shrunk) chunkSize = Math.floor(chunkSize / 2);
  }
  return best;
}

export { decideScriptedAction };
