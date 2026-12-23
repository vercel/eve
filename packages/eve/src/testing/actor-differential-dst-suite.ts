import { z } from "zod";

import { createCoreAgent } from "#embed/core-agent.js";
import { memory } from "#embed/core-session.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { createFencedActorRuntime } from "#hosts/fenced/fenced-actor.js";
import { deriveSessionStatus, loadHistoryChunks } from "#hosts/fenced/session-record.js";
import { createWorldActorRuntime } from "#hosts/world/world-actor.js";
import { openInteractions } from "#protocol/session-projection/selectors.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { createSimulatedWorld } from "#testing/simulated-world.js";
import { defineTool } from "#tools/definition.js";

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export type DifferentialOp =
  | { readonly deliveryId: string; readonly kind: "deliver"; readonly text: string }
  | { readonly kind: "cancel"; readonly turnId?: string }
  | { readonly kind: "approve"; readonly decision: "allow" | "deny" }
  | { readonly kind: "wake" };

export interface DifferentialProjection {
  readonly openInteractionCount: number;
  readonly status: string;
  readonly transcript: readonly string[];
  readonly turnStatuses: readonly string[];
  readonly usageTotal: number;
}

export function generateDifferentialTrace(seed: number): readonly DifferentialOp[] {
  const next = mulberry32(seed);
  const ops: DifferentialOp[] = [];
  const stepCount = 5 + Math.floor(next() * 5);
  for (let i = 0; i < stepCount; i += 1) {
    const roll = next();
    if (i === 0 || roll < 0.45) {
      const needsApproval = next() < 0.35;
      ops.push({
        deliveryId: `del-${seed}-${i}`,
        kind: "deliver",
        text: needsApproval ? `approve:${i}` : `hello:${i}`,
      });
    } else if (roll < 0.65) {
      ops.push({
        decision: next() < 0.7 ? "allow" : "deny",
        kind: "approve",
      });
    } else if (roll < 0.85) {
      ops.push({
        kind: "cancel",
        ...(next() < 0.5 && { turnId: "turn_stale_999" }),
      });
    } else {
      ops.push({ kind: "wake" });
    }
  }
  return ops;
}

function createDifferentialAgent() {
  let callIndex = 0;
  return createCoreAgent({
    defaultTools: false,
    id: "diff-dst-agent",
    instructions: "Deterministic differential DST agent.",
    model: createScriptedModel(({ prompt }) => {
      callIndex += 1;
      const lastUser = [...prompt].reverse().find((m) => m.role === "user");
      const lastTool = prompt.at(-1)?.role === "tool";
      if (lastTool) {
        return `settled:${callIndex}`;
      }
      const text =
        lastUser !== undefined && Array.isArray(lastUser.content)
          ? lastUser.content.map((p) => (p.type === "text" ? p.text : "")).join(" ")
          : typeof lastUser?.content === "string"
            ? lastUser.content
            : "";
      if (text.includes("approve:")) {
        return {
          toolCall: {
            id: `tc-${callIndex}`,
            input: { tag: text.trim() },
            name: "gated",
          },
        };
      }
      return `reply:${text.trim()}`;
    }).model,
    modelContextWindowTokens: 128_000,
    name: "diff-dst-agent",
    tools: {
      gated: defineTool({
        approval: () => "user-approval",
        description: "Approval-gated tool.",
        execute: async ({ tag }: { tag: string }) => ({ approved: tag }),
        inputSchema: z.object({ tag: z.string() }),
      }),
    },
  });
}

async function runTraceOnActor(
  kind: "fenced" | "world",
  sessionId: string,
  ops: readonly DifferentialOp[],
): Promise<DifferentialProjection> {
  let clock = 1_700_000_000_000;
  const now = () => {
    clock += 10;
    return clock;
  };
  const agent = createDifferentialAgent();
  const storage = kind === "fenced" ? memory() : undefined;
  const fencedRuntime =
    kind === "fenced"
      ? createFencedActorRuntime({
          harness: agent.harness,
          now,
          resolveModel: agent.resolveModel,
          storage: storage!,
        })
      : undefined;
  const worldRuntime =
    kind === "world"
      ? createWorldActorRuntime({
          harness: agent.harness,
          now,
          resolveModel: agent.resolveModel,
          world: createSimulatedWorld({ now }).world,
        })
      : undefined;
  const runtime = (fencedRuntime ?? worldRuntime)!;

  let lastOpenIds: readonly string[] = [];
  let opIndex = 0;
  for (const op of ops) {
    opIndex += 1;
    if (op.kind === "deliver") {
      const res = await runtime.deliver(sessionId, {
        deliveries: [{ deliveryId: op.deliveryId, parts: [{ kind: "text", text: op.text }] }],
        message: op.text,
      });
      lastOpenIds = res.openInteractionIds;
    } else if (op.kind === "approve") {
      const interactionId = lastOpenIds[0];
      if (interactionId !== undefined) {
        const ansDeliveryId = `ans-${sessionId}-${opIndex}`;
        const res = await runtime.deliver(sessionId, {
          answers: [
            {
              deliveryId: ansDeliveryId,
              interactionId,
              responseId: `resp-${sessionId}-${opIndex}`,
              text: op.decision === "allow" ? "approve" : "deny",
            },
          ],
          deliveries: [{ deliveryId: ansDeliveryId, parts: [] }],
        });
        lastOpenIds = res.openInteractionIds;
      }
    } else if (op.kind === "cancel") {
      const res = await runtime.cancel(
        sessionId,
        op.turnId !== undefined ? { turnId: op.turnId } : undefined,
      );
      if (res !== undefined) lastOpenIds = res.openInteractionIds;
    } else if (op.kind === "wake") {
      await runtime.wake(sessionId);
    }
  }

  const record = await runtime.getRecord(sessionId);
  const history =
    record === undefined
      ? []
      : worldRuntime !== undefined
        ? await worldRuntime.history(sessionId)
        : await loadHistoryChunks(storage!, record.historyChunkIds);
  const projectionView = storedProjection(record?.state).view;
  const openIds = openInteractions(projectionView).map((request) => request.interactionId);
  const status = record === undefined ? "idle" : deriveSessionStatus(record, openIds.length, clock);
  const transcript = history.map((msg) => {
    const content =
      typeof msg.content === "string"
        ? msg.content
        : Array.isArray(msg.content)
          ? msg.content
              .map(
                (part: {
                  readonly text?: string;
                  readonly toolName?: string;
                  readonly type: string;
                }) =>
                  part.type === "text"
                    ? (part.text ?? "")
                    : part.type === "tool-call"
                      ? `call:${part.toolName ?? ""}`
                      : part.type === "tool-result"
                        ? `result:${part.toolName ?? ""}`
                        : part.type,
              )
              .join("|")
          : "";
    return `${msg.role}:${content}`;
  });
  const turnStatuses = Object.values(projectionView.turns).map((turn) => turn.status);
  const usageTotal =
    (projectionView.usage.total.inputTokens ?? 0) + (projectionView.usage.total.outputTokens ?? 0);
  return {
    openInteractionCount: openIds.length,
    status,
    transcript,
    turnStatuses,
    usageTotal,
  };
}

export async function runActorDifferentialSeed(seed: number): Promise<{
  readonly fenced: DifferentialProjection;
  readonly world: DifferentialProjection;
}> {
  const ops = generateDifferentialTrace(seed);
  const sessionId = `diff-dst-${seed}`;
  const [fenced, world] = await Promise.all([
    runTraceOnActor("fenced", sessionId, ops),
    runTraceOnActor("world", sessionId, ops),
  ]);
  return { fenced, world };
}
