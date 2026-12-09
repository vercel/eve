import { isDeepStrictEqual } from "node:util";
import { describe, expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";

import { createCoreSession, memory, type CoreSessionHandle } from "#embed/core-session.js";
import { defineBuiltinDurableTool } from "#execution/core-actors/durable-tools.js";
import type { ActorDeliverResult } from "#execution/core-actors/fenced-actor.js";
import { eventsOf } from "#harness/publication.js";
import { createDurableSleepTool } from "#internal/testing/durable-sleep-tool.js";
import { createScriptedModel, type ScriptedTurn } from "#internal/testing/scripted-model.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { createStreamChecker } from "#protocol/session-events/checker.js";
import type { StoredLine } from "#protocol/session-events/envelope.js";
import { linesOf } from "#protocol/session-lines.js";
import {
  foldSession,
  initialSessionProjection,
  type SessionProjection,
} from "#protocol/session-projection.js";
import { copyView, emptySessionView, foldLine } from "#protocol/session-projection/fold.js";
import { defineTool } from "#tools/definition.js";

interface SeededRng {
  next(): number;
  int(min: number, maxInclusive: number): number;
  bool(probability?: number): boolean;
  pick<T>(items: readonly T[]): T;
}

function createRng(seed: number): SeededRng {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    bool(probability = 0.5) {
      return next() < probability;
    },
    int(min, maxInclusive) {
      return min + Math.floor(next() * (maxInclusive - min + 1));
    },
    next,
    pick<T>(items: readonly T[]): T {
      return items[Math.floor(next() * items.length)]!;
    },
  };
}

async function shrinkSequence<T>(
  sequence: readonly T[],
  fails: (candidate: readonly T[]) => boolean | Promise<boolean>,
): Promise<readonly T[]> {
  let best = [...sequence];
  let chunkSize = Math.max(1, Math.floor(best.length / 2));
  while (chunkSize >= 1 && best.length > 1) {
    let shrank = false;
    for (let start = 0; start < best.length; start += chunkSize) {
      const candidate = [...best.slice(0, start), ...best.slice(start + chunkSize)];
      if (candidate.length === 0) continue;
      if (await fails(candidate)) {
        best = candidate;
        shrank = true;
        break;
      }
    }
    if (!shrank) chunkSize = Math.floor(chunkSize / 2);
  }
  return best;
}

async function verifyAsyncProperty<T>(input: {
  readonly baseSeed: number;
  readonly check: (sequence: readonly T[], seed: number) => Promise<void>;
  readonly generate: (rng: SeededRng) => readonly T[];
  readonly runs: number;
}): Promise<void> {
  for (let i = 0; i < input.runs; i += 1) {
    const seed = input.baseSeed + i * 7919;
    const sequence = input.generate(createRng(seed));
    try {
      await input.check(sequence, seed);
    } catch (initialError) {
      const initialMessage =
        initialError instanceof Error ? initialError.message : String(initialError);
      const minimal = await shrinkSequence(sequence, async (candidate) => {
        try {
          await input.check(candidate, seed);
          return false;
        } catch (candidateError) {
          const candidateMessage =
            candidateError instanceof Error ? candidateError.message : String(candidateError);
          return candidateMessage === initialMessage;
        }
      });
      let shrunkMessage = initialMessage;
      try {
        await input.check(minimal, seed);
      } catch (shrunkError) {
        shrunkMessage = shrunkError instanceof Error ? shrunkError.message : String(shrunkError);
      }
      const message =
        shrunkMessage === initialMessage
          ? initialMessage
          : `${initialMessage} (shrunk: ${shrunkMessage})`;
      throw new Error(
        `Trajectory invariant failed (seed=${seed}, run=${i}, originalLen=${sequence.length}, shrunkLen=${minimal.length}): ${message}\nShrunk sequence: ${JSON.stringify(minimal)}`,
      );
    }
  }
}

type TypedStoredLine = StoredLine<SessionEvent, SessionEvent>;

function applyLines(
  projection: SessionProjection,
  startView: ReturnType<typeof emptySessionView>,
  lines: readonly TypedStoredLine[],
  startPosition: number,
): SessionProjection {
  let current = projection;
  let view = startView;
  for (let position = startPosition; position < lines.length; position += 1) {
    const line = lines[position]!;
    const events: readonly SessionEvent[] = "facts" in line ? line.facts : [line.progress];
    if ("facts" in line) {
      foldLine(view, line, position, { retention: "operational" });
    } else {
      view = { ...view, position: Math.max(view.position, position + 1) };
    }
    current = foldSession({ ...current, view }, events);
  }
  return current;
}

function foldFromScratch(lines: readonly TypedStoredLine[]): SessionProjection {
  return applyLines(initialSessionProjection(), emptySessionView(), lines, 0);
}

function foldChunked(lines: readonly TypedStoredLine[], splitAt: number): SessionProjection {
  const first = foldFromScratch(lines.slice(0, splitAt));
  return applyLines(first, copyView(first.view), lines, splitAt);
}

type RealCommand =
  | {
      readonly kind: "send";
      readonly mode: "durable_sleep" | "poll_job" | "text" | "tool_approval" | "tool_auto";
    }
  | {
      readonly decision: "approve" | "deny";
      readonly kind: "answer";
      readonly target: "open" | "stale";
    }
  | { readonly kind: "drift_deploy" }
  | { readonly kind: "wake"; readonly advanceMs: number }
  | { readonly kind: "restart" }
  | { readonly kind: "interrupt_and_resume" };

interface DeployExecutionRecord {
  readonly target: string;
  readonly version: number;
}

interface RealRunSummary {
  readonly deployExecutions: readonly DeployExecutionRecord[];
  readonly lines: readonly TypedStoredLine[];
  readonly driftedInteractionIds: ReadonlySet<string>;
  readonly driftRefusals: number;
  readonly pollStepRunsByJob: ReadonlyMap<string, number>;
}

function settledOutcomes(lines: readonly TypedStoredLine[]): ReadonlyMap<string, string> {
  const outcomes = new Map<string, string>();
  for (const line of lines) {
    if (!("facts" in line)) continue;
    for (const fact of line.facts) {
      if (fact.type === "call.settled") outcomes.set(fact.data.callId, fact.data.outcome);
    }
  }
  return outcomes;
}

async function runRealSessionTrajectory(
  commands: readonly RealCommand[],
  seed: number,
): Promise<RealRunSummary> {
  const storage = memory();
  const sessionId = `traj-${seed}`;
  const sleepBuiltIn = createDurableSleepTool();
  const deployExecutions: DeployExecutionRecord[] = [];
  const pollStepRunsByJob = new Map<string, number>();
  const lines: TypedStoredLine[] = [];
  const checker = createStreamChecker();
  const violations: string[] = [];

  let clock = 10_000;
  let deployVersion = 1;
  let seq = 0;
  let openInteractions: string[] = [];
  const openInteractionVersion = new Map<string, number>();
  const settledInteractions: string[] = [];
  const driftedInteractionIds = new Set<string>();
  let approvedDeployCount = 0;
  let driftRefusals = 0;
  let queuedMode: Extract<RealCommand, { readonly kind: "send" }>["mode"] = "text";
  let pendingCall = false;
  let activeAbortController: AbortController | undefined;

  const nextModelStep = (): ScriptedTurn => {
    if (activeAbortController !== undefined) {
      const controller = activeAbortController;
      activeAbortController = undefined;
      controller.abort();
      return { error: Object.assign(new Error("Request aborted"), { name: "AbortError" }) };
    }
    if (pendingCall) {
      pendingCall = false;
      return `Completed ${queuedMode} #${seq}`;
    }
    seq += 1;
    if (queuedMode === "text") return `Reply #${seq}`;
    pendingCall = true;
    const calls: Record<
      Exclude<Extract<RealCommand, { readonly kind: "send" }>["mode"], "text">,
      ScriptedTurn
    > = {
      durable_sleep: { toolCall: { id: `slp-${seq}`, input: { ms: 2_000 }, name: "sleep" } },
      poll_job: { toolCall: { id: `job-${seq}`, input: { jobId: `j-${seq}` }, name: "poll_job" } },
      tool_approval: {
        toolCall: { id: `dep-${seq}`, input: { target: `env-${seq}` }, name: "deploy" },
      },
      tool_auto: {
        toolCall: { id: `auto-${seq}`, input: { key: `k-${seq}` }, name: "read_status" },
      },
    };
    return calls[queuedMode];
  };

  const openSession = (): CoreSessionHandle => {
    const versionAtOpen = deployVersion;
    const { model } = createScriptedModel(() => nextModelStep());
    return createCoreSession({
      agent: {
        instructions: "Trajectory test agent.",
        model,
        modelContextWindowTokens: 128_000,
        name: "trajectory-agent",
        tools: {
          deploy: defineTool({
            approval: () => "user-approval",
            description: `Deploy release v${versionAtOpen}.`,
            execute: async ({ target }) => {
              deployExecutions.push({ target, version: versionAtOpen });
              return { deployed: target, version: versionAtOpen };
            },
            inputSchema: z.object({ target: z.string() }),
          }),
          poll_job: defineBuiltinDurableTool({
            description: "Poll a background job durably.",
            inputSchema: z.object({ jobId: z.string() }),
            run: async ({ jobId }: { readonly jobId: string }, ctx) => {
              const ticket = await ctx.step("init", () => {
                pollStepRunsByJob.set(jobId, (pollStepRunsByJob.get(jobId) ?? 0) + 1);
                return `ticket-${jobId}`;
              });
              await ctx.sleep(1_500);
              return { done: true, ticket };
            },
          }),
          read_status: defineTool({
            description: "Read current status.",
            execute: async ({ key }) => ({ key, ok: true }),
            inputSchema: z.object({ key: z.string() }),
          }),
          sleep: sleepBuiltIn.tool,
        },
      },
      now: () => clock,
      onEvent: (publication) => {
        if (!Array.isArray(publication)) return;
        for (const line of linesOf(eventsOf(publication), new Date(clock).toISOString())) {
          const position = lines.length;
          for (const violation of checker.check(line, position)) {
            violations.push(`${position} ${violation.rule}: ${violation.message}`);
          }
          lines.push(line as TypedStoredLine);
        }
      },
      sessionId,
      storage,
    });
  };

  let session = openSession();

  const syncResult = (result: ActorDeliverResult | undefined): void => {
    if (result === undefined) return;
    const nextOpen = [...result.openInteractionIds];
    for (const previous of openInteractions) {
      if (!nextOpen.includes(previous) && !settledInteractions.includes(previous)) {
        settledInteractions.push(previous);
      }
    }
    for (const id of nextOpen) {
      if (!openInteractionVersion.has(id)) {
        openInteractionVersion.set(id, deployVersion);
      }
    }
    openInteractions = nextOpen;
    if (result.status === "idle") {
      pendingCall = false;
    }
  };

  for (const command of commands) {
    if (command.kind === "send") {
      if (openInteractions.length > 0) continue;
      queuedMode = command.mode;
      pendingCall = false;
      syncResult(await session.send(`cmd:${command.mode}:${seq}`));
      continue;
    }

    if (command.kind === "drift_deploy") {
      deployVersion += 1;
      for (const id of openInteractions) {
        driftedInteractionIds.add(id);
      }
      session = openSession();
      continue;
    }

    if (command.kind === "restart") {
      session = openSession();
      continue;
    }

    if (command.kind === "wake") {
      clock += command.advanceMs;
      syncResult(await session.wake());
      continue;
    }

    if (command.kind === "interrupt_and_resume") {
      if (openInteractions.length > 0) continue;
      const controller = new AbortController();
      activeAbortController = controller;
      queuedMode = "text";
      pendingCall = false;
      try {
        syncResult(await session.send("interrupted", { abortSignal: controller.signal }));
      } catch {
        pendingCall = false;
      }
      activeAbortController = undefined;
      queuedMode = "text";
      pendingCall = false;
      syncResult(await session.send("resumed-after-interrupt"));
      continue;
    }

    if (command.kind === "answer") {
      const targetId =
        command.target === "open"
          ? openInteractions[0]
          : (settledInteractions[0] ?? "stale-interaction-id");
      if (targetId === undefined) continue;
      const beforeCount = deployExecutions.length;
      const offeredVersion = openInteractionVersion.get(targetId);
      const drifted =
        command.target === "open" &&
        offeredVersion !== undefined &&
        offeredVersion !== deployVersion;

      syncResult(await session.answer(targetId, { optionId: command.decision }));

      const delta = deployExecutions.length - beforeCount;
      if (command.target === "stale" || command.decision === "deny" || drifted) {
        expect(delta).toBe(0);
        if (drifted && command.decision === "approve") driftRefusals += 1;
      } else {
        approvedDeployCount += 1;
        expect(delta).toBe(1);
        expect(deployExecutions[deployExecutions.length - 1]!.version).toBe(offeredVersion);
      }
    }
  }

  expect(deployExecutions.length).toBe(approvedDeployCount);
  for (const [jobId, count] of pollStepRunsByJob) {
    expect(
      count,
      `durable step init for ${jobId} must not re-run after its receipt commits`,
    ).toBeLessThanOrEqual(1);
  }

  expect(lines.length).toBeGreaterThan(0);
  expect(violations).toEqual([]);
  const splitAt = Math.max(1, Math.floor(lines.length / 2));
  expect(isDeepStrictEqual(foldFromScratch(lines), foldChunked(lines, splitAt))).toBe(true);

  return {
    deployExecutions,
    driftRefusals,
    driftedInteractionIds,
    lines,
    pollStepRunsByJob,
  };
}

function generateRealTrajectory(rng: SeededRng): RealCommand[] {
  const length = rng.int(6, 14);
  const commands: RealCommand[] = [];
  for (let i = 0; i < length; i += 1) {
    const roll = rng.next();
    if (i === 0 || roll < 0.34) {
      commands.push({
        kind: "send",
        mode: rng.pick([
          "text",
          "tool_auto",
          "tool_approval",
          "durable_sleep",
          "poll_job",
        ] as const),
      });
    } else if (roll < 0.58) {
      commands.push({
        decision: rng.pick(["approve", "deny"] as const),
        kind: "answer",
        target: rng.bool(0.25) ? "stale" : "open",
      });
    } else if (roll < 0.72) {
      commands.push({ kind: "drift_deploy" });
    } else if (roll < 0.84) {
      commands.push({ advanceMs: rng.pick([500, 2_500, 5_000] as const), kind: "wake" });
    } else if (roll < 0.93) {
      commands.push({ kind: "restart" });
    } else {
      commands.push({ kind: "interrupt_and_resume" });
    }
  }
  return commands;
}

describe("kernel property-based trajectory verifier", () => {
  it("preserves stream contract, approval/version-drift safety, durable memoization, and fold associativity across 18 randomized real sessions", async () => {
    const covered = { approvedExecutions: 0, driftRefusals: 0, durableResumes: 0 };
    await verifyAsyncProperty({
      baseSeed: 20261205,
      check: async (commands, seed) => {
        const summary = await runRealSessionTrajectory(commands, seed);
        covered.approvedExecutions += summary.deployExecutions.length;
        covered.driftRefusals += summary.driftRefusals;
        for (const [callId, outcome] of settledOutcomes(summary.lines)) {
          if (/^(?:job|slp)-/.test(callId) && outcome === "completed") covered.durableResumes += 1;
        }
      },
      generate: generateRealTrajectory,
      runs: 18,
    });
    expect(covered.approvedExecutions).toBeGreaterThanOrEqual(1);
    expect(covered.driftRefusals).toBeGreaterThanOrEqual(1);
    expect(covered.durableResumes).toBeGreaterThanOrEqual(1);
  });

  it("never executes an approved tool whose declaration drifted between offer and answer", async () => {
    await verifyAsyncProperty<RealCommand>({
      baseSeed: 991001,
      check: async (commands, seed) => {
        const summary = await runRealSessionTrajectory(commands, seed);
        expect(summary.deployExecutions).toHaveLength(0);
        expect(summary.driftedInteractionIds.size).toBeGreaterThanOrEqual(1);
        expect(JSON.stringify(summary.lines)).toContain("changed since it was offered");
      },
      generate: (rng) => [
        { kind: "send", mode: "tool_approval" },
        { kind: "drift_deploy" },
        ...(rng.bool() ? ([{ kind: "restart" }] as const) : []),
        { decision: "approve", kind: "answer", target: "open" },
        { decision: "approve", kind: "answer", target: "stale" },
      ],
      runs: 8,
    });
  });

  it("preserves durable sleep/wake and restart recovery across real memory() sessions", async () => {
    await verifyAsyncProperty<RealCommand>({
      baseSeed: 551199,
      check: async (commands, seed) => {
        const summary = await runRealSessionTrajectory(commands, seed);
        expect(summary.pollStepRunsByJob.size).toBeGreaterThan(0);
        for (const runs of summary.pollStepRunsByJob.values()) {
          expect(runs).toBe(1);
        }
        expect(settledOutcomes(summary.lines).get("job-1")).toBe("completed");
      },
      generate: (rng) => [
        { kind: "send", mode: "poll_job" },
        ...(rng.bool() ? ([{ kind: "restart" }] as const) : []),
        { advanceMs: 500, kind: "wake" },
        { kind: "restart" },
        { advanceMs: 2_000, kind: "wake" },
        { kind: "send", mode: "text" },
      ],
      runs: 8,
    });
  });

  it("flags a committed stream that loses a fact the real session committed", async () => {
    const { lines } = await runRealSessionTrajectory(
      [
        { kind: "send", mode: "tool_approval" },
        { decision: "approve", kind: "answer", target: "open" },
      ],
      7,
    );
    const without = (type: string) =>
      lines.map((line) =>
        "facts" in line
          ? { ...line, facts: line.facts.filter((fact) => fact.type !== type) }
          : line,
      );
    for (const type of ["session.started", "turn.started", "call.requested"]) {
      const checker = createStreamChecker();
      const violations = without(type).flatMap((line, position) =>
        "facts" in line && line.facts.length === 0 ? [] : checker.check(line, position),
      );
      expect(violations.length, `dropping ${type}`).toBeGreaterThan(0);
    }
  });

  it("shrinks a failing trajectory to a minimal counterexample", async () => {
    const sequence = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    expect(
      await shrinkSequence(sequence, (candidate) => candidate.includes(4) && candidate.includes(9)),
    ).toEqual([4, 9]);
  });
});
