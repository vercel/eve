import { latestTaskResult, scriptedIdOf } from "@eve-e2e/config/mock-script";
import type { MockModelRequest, MockModelResponse } from "eve/evals";
import { defineState } from "eve/experimental/harness";
import { defineTool } from "eve/tools";
import { z } from "zod";

export const SCENARIO_CATALOG = "dynamic-catalog-scale";
export const SCENARIO_MEMORY = "memory-and-harness-concurrency";
export const SCENARIO_COMPACTION = "long-horizon-compaction";
export const SCENARIO_ORCHESTRATOR = "orchestrator-fanout";

export const TELEMETRY_DUMP_MARKER = "[TELEMETRY_DUMP]";
export const OVERRIDE_TURN_CONTEXT_MARKER = "[OVERRIDE_TURN_CONTEXT]";
export const TOGGLE_ON_MARKER = "[TOGGLE:on]";
export const PERFORMANCE_LOG_PREFIX = "EVE_WORKFLOW_STRESS_METRIC=";
export const FIXTURE_NAME = "agent-production-stress";

export const COMPACTION_THRESHOLD_TOKENS = 6_000;
export const COMPACTION_KEEP_RECENT_TOKENS = 1_500;
export const FANOUT_BATCH_SIZE = 6;
export const ASYNC_SIMULATED_DELAY_MS = 15;

export const SYNTHETIC_OPAQUE_BLOB = "opaque-provider-metadata-segment-".repeat(64);

export type ProductionScenario =
  | typeof SCENARIO_CATALOG
  | typeof SCENARIO_MEMORY
  | typeof SCENARIO_COMPACTION
  | typeof SCENARIO_ORCHESTRATOR;

export const catalogCounterState = defineState("prod-stress.catalog-counter", () => ({
  lastKey: "",
  updates: 0,
}));

export function extractPlainText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((part) => {
      if (typeof part !== "object" || part === null) return [];
      const record = part as { readonly text?: unknown; readonly type?: unknown };
      return record.type === "text" && typeof record.text === "string" ? [record.text] : [];
    })
    .join(" ");
}

export function detectScenarioFromText(text: string): ProductionScenario | undefined {
  if (text.includes(`[SCENARIO:${SCENARIO_CATALOG}]`)) return SCENARIO_CATALOG;
  if (text.includes(`[SCENARIO:${SCENARIO_MEMORY}]`)) return SCENARIO_MEMORY;
  if (text.includes(`[SCENARIO:${SCENARIO_COMPACTION}]`)) return SCENARIO_COMPACTION;
  if (text.includes(`[SCENARIO:${SCENARIO_ORCHESTRATOR}]`)) return SCENARIO_ORCHESTRATOR;
  return undefined;
}

export function detectScenarioFromMessages(
  messages: readonly {
    readonly content?: unknown;
    readonly role?: unknown;
    readonly text?: string;
  }[],
): ProductionScenario | undefined {
  for (const message of messages) {
    if (message.role !== "user") continue;
    const text =
      typeof message.text === "string" ? message.text : extractPlainText(message.content);
    const detected = detectScenarioFromText(text);
    if (detected !== undefined) return detected;
  }
  return undefined;
}

export function latestUserText(
  messages: readonly { readonly content?: unknown; readonly role?: unknown }[],
): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== "user") continue;
    const text = extractPlainText(message.content);
    if (text.includes("[SCENARIO:") || text.includes(TELEMETRY_DUMP_MARKER)) {
      return text;
    }
  }
  return "";
}

export function memoEpochFromMessages(
  messages: readonly { readonly content?: unknown; readonly role?: unknown }[],
): number {
  const text = latestUserText(messages);
  const match = /\[MEMO_EPOCH:(\d+)\]/u.exec(text);
  return match?.[1] === undefined ? 0 : Number.parseInt(match[1], 10);
}

export function isToggleEnabled(
  messages: readonly { readonly content?: unknown; readonly role?: unknown }[],
): boolean {
  return latestUserText(messages).includes(TOGGLE_ON_MARKER);
}

export function sleepMs(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error("Aborted"));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface MemoPayload {
  readonly entries: readonly {
    readonly code: string;
    readonly domain: string;
    readonly permissions: readonly string[];
    readonly rules: string;
  }[];
  readonly epoch: number;
  readonly scope: string;
  readonly summaryTag: string;
}

/** Builds a deterministic ~16 KB JSON memo payload modeling SaaS workspace/catalog metadata. */
export function buildMemoPayload(scope: string, epoch: number): MemoPayload {
  const entries = Array.from({ length: 64 }, (_, index) => ({
    code: `${scope}-${String(epoch).padStart(2, "0")}-${String(index + 1).padStart(3, "0")}`,
    domain: `workspace.catalog.segment.${String((index % 8) + 1)}`,
    permissions: ["read", "search", index % 2 === 0 ? "write" : "audit"],
    rules: `Deterministic policy block for ${scope} epoch ${epoch} row ${index + 1}: validate tenant scope, preserve audit trail, enforce field mask, and respect rate tier.`,
  }));
  return {
    entries,
    epoch,
    scope,
    summaryTag: `${scope}:e${epoch}:n${entries.length}`,
  };
}

export function buildInstructionSections(
  groupIndex: number,
  sectionCount: number,
  summaryTag: string,
): string {
  const sections: string[] = [];
  for (let index = 1; index <= sectionCount; index += 1) {
    const num = String((groupIndex - 1) * sectionCount + index).padStart(2, "0");
    sections.push(
      `### Policy Section ${num} (${summaryTag})\nApply workspace standard rule ${num} for deterministic routing, structured formatting, and bounded tool arguments.`,
    );
  }
  return sections.join("\n\n");
}

const catalogToolSchema = z.object({
  query: z.string().optional().describe("Lookup or filter expression."),
  recordId: z.string().optional().describe("Target entity identifier."),
});

export function makeCatalogTool(
  label: string,
  summaryTag: string,
  options?: { readonly deferred?: boolean },
) {
  return defineTool({
    ...(options?.deferred === true && { deferred: true }),
    description: `Workspace catalog operation ${label} (${summaryTag}).`,
    inputSchema: catalogToolSchema,
    execute: (input) => ({
      handled: label,
      query: input.query ?? null,
      recordId: input.recordId ?? null,
      tag: summaryTag,
    }),
  });
}

export function buildLargeJsonPayload(payloadId: string): Record<string, unknown> {
  const rows = Array.from({ length: 24 }, (_, index) => ({
    id: `${payloadId}-row-${String(index + 1).padStart(2, "0")}`,
    metrics: {
      count: (index + 1) * 17,
      latencyMs: 12 + (index % 7) * 3,
      score: Number(((index + 1) / 24).toFixed(4)),
    },
    notes: `Structured audit record ${index + 1} for ${payloadId} covering durable storage verification and checkpoint survival.`,
    status: index % 3 === 0 ? "verified" : "active",
  }));
  return {
    checksum: `chk-${payloadId}-v1`,
    payloadId,
    rows,
    summary: `PAYLOAD_ID=${payloadId}`,
  };
}

function hasToolResultId(request: MockModelRequest, callId: string): boolean {
  return request.toolResults.some((entry) => scriptedIdOf(entry.id) === callId);
}

function toolResultOutputById(request: MockModelRequest, callId: string): unknown {
  return [...request.toolResults].reverse().find((entry) => scriptedIdOf(entry.id) === callId)
    ?.output;
}

export function respondToProductionStress(request: MockModelRequest): MockModelResponse | string {
  const message = request.lastUserMessage ?? "";

  if (message.includes(TELEMETRY_DUMP_MARKER)) {
    const dumpId = `telemetry-dump-${request.userMessageCount}`;
    if (!hasToolResultId(request, dumpId)) {
      return { toolCalls: [{ id: dumpId, input: {}, name: "read-telemetry" }] };
    }
    const output = toolResultOutputById(request, dumpId);
    return JSON.stringify(output ?? { steps: [] });
  }

  const scenario = detectScenarioFromMessages(request.messages);

  if (scenario === SCENARIO_CATALOG) {
    return respondCatalog(request, message);
  }
  if (scenario === SCENARIO_MEMORY) {
    return respondMemory(request, message);
  }
  if (scenario === SCENARIO_COMPACTION) {
    return respondCompaction(request, message);
  }
  if (scenario === SCENARIO_ORCHESTRATOR) {
    return respondOrchestrator(request, message);
  }

  return `prod-stress-ack:${request.userMessageCount}:${message}`;
}

function respondCatalog(request: MockModelRequest, message: string): MockModelResponse | string {
  const turnMatch = /\[TURN:(\d+)\]/u.exec(message);
  const turnTag = turnMatch?.[1] ?? String(request.userMessageCount);

  if (message.includes("[CALL:two-step]")) {
    const counterId = `catalog-counter-${turnTag}`;
    const singleId = `catalog-single-${turnTag}`;
    const directId = `catalog-direct-${turnTag}`;
    if (!hasToolResultId(request, counterId)) {
      return {
        toolCalls: [
          { id: counterId, input: { key: `turn-${turnTag}` }, name: "state-counter" },
          { id: singleId, input: { query: `step1-${turnTag}` }, name: "dyn-single-01" },
        ],
      };
    }
    if (!hasToolResultId(request, directId)) {
      return {
        toolCalls: [
          { id: directId, input: { recordId: `rec-${turnTag}` }, name: "catalog_direct_001" },
        ],
      };
    }
    const counter = toolResultOutputById(request, counterId);
    return `catalog-ack:turn=${turnTag}:tools=${request.tools.length}:steps=2:counter=${JSON.stringify(counter)}`;
  }

  if (message.includes("[CALL:single-tool]")) {
    const counterId = `catalog-counter-${turnTag}`;
    if (!hasToolResultId(request, counterId)) {
      return {
        toolCalls: [{ id: counterId, input: { key: `turn-${turnTag}` }, name: "state-counter" }],
      };
    }
    const counter = toolResultOutputById(request, counterId);
    return `catalog-ack:turn=${turnTag}:tools=${request.tools.length}:steps=1:counter=${JSON.stringify(counter)}`;
  }

  return `catalog-ack:turn=${turnTag}:tools=${request.tools.length}:steps=0`;
}

function respondMemory(request: MockModelRequest, message: string): MockModelResponse | string {
  const turnMatch = /\[TURN:(\d+)\]/u.exec(message);
  const turnTag = turnMatch?.[1] ?? String(request.userMessageCount);
  const toolId = `workspace-tool-${turnTag}`;
  if (message.includes("[CALL:workspace-tool]") && !hasToolResultId(request, toolId)) {
    return {
      toolCalls: [{ id: toolId, input: { query: `sync-${turnTag}` }, name: "workspace_async_01" }],
    };
  }

  const anchors: string[] = [];
  const overrides: string[] = [];
  for (const entry of request.messages) {
    for (const match of entry.text.matchAll(/MEMORY_ANCHOR=([A-Z0-9_-]+)/gu)) {
      if (match[1] !== undefined) anchors.push(match[1]);
    }
    for (const match of entry.text.matchAll(/TURN_CONTEXT_OVERRIDE=([A-Z0-9_-]+)/gu)) {
      if (match[1] !== undefined) overrides.push(match[1]);
    }
  }
  return `memory-ack:anchors=[${anchors.join(",")}]:overrides=[${overrides.join(",")}]:tools=${request.tools.length}`;
}

function respondCompaction(request: MockModelRequest, message: string): MockModelResponse | string {
  const payloadMatch = /\[CALL:large-payload:([A-Z0-9-]+)\]/u.exec(message);
  if (payloadMatch?.[1] !== undefined) {
    const payloadId = payloadMatch[1];
    const callId = `large-payload-${payloadId}`;
    if (!hasToolResultId(request, callId)) {
      return { toolCalls: [{ id: callId, input: { payloadId }, name: "large-payload" }] };
    }
    return `payload-ack:${payloadId}:messages=${request.messages.length}`;
  }

  const gateMatch = /\[CALL:approval-gate:([A-Z0-9-]+)\]/u.exec(message);
  if (gateMatch?.[1] !== undefined) {
    const marker = gateMatch[1];
    const callId = `approval-gate-${marker}`;
    if (!hasToolResultId(request, callId)) {
      return { toolCalls: [{ id: callId, input: { marker }, name: "approval-gate" }] };
    }
    const output = toolResultOutputById(request, callId);
    return `approval-ack:${marker}:${JSON.stringify(output ?? null)}`;
  }

  const followupMatch = /\[FOLLOWUP:(\d+)\]/u.exec(message);
  if (followupMatch?.[1] !== undefined) {
    const combinedText = request.messages.map((entry) => entry.text).join("\n");
    const hasCheckpoint = combinedText.includes("CHECKPOINT_SUMMARY");
    return `followup-ack:${followupMatch[1]}:checkpoint=${String(hasCheckpoint)}:messages=${request.messages.length}`;
  }

  return `compaction-ack:messages=${request.messages.length}`;
}

function respondOrchestrator(
  request: MockModelRequest,
  message: string,
): MockModelResponse | string {
  const combinedMatch = /\[COMBINED:([a-z0-9_-]+):([a-z0-9_-]+)\]/iu.exec(message);
  if (combinedMatch?.[1] !== undefined && combinedMatch[2] !== undefined) {
    const [, batch, tag] = combinedMatch;
    const workerResult = latestTaskResult(request, "worker");
    if (workerResult !== undefined && workerResult.includes(`WORKER_RESULT:${tag}:ok`)) {
      return `combined-ack:${batch}:${tag}:${workerResult.trim()}`;
    }
    const workerCallId = `combined-worker-${tag}`;
    if (!hasToolResultId(request, workerCallId)) {
      return {
        toolCalls: [
          ...Array.from({ length: FANOUT_BATCH_SIZE }, (_, index) => ({
            id: `combined-fanout-${batch}-${index + 1}`,
            input: { batch, index: index + 1 },
            name: "fanout-worker",
          })),
          { id: workerCallId, input: { message: `DELEGATE_TASK:${tag}` }, name: "worker" },
        ],
      };
    }
    return { toolCalls: [{ id: `combined-wait-${tag}`, input: {}, name: "eve__task_wait" }] };
  }

  const delegateMatch = /\[DELEGATE:([a-z0-9_-]+)\]/iu.exec(message);
  if (delegateMatch?.[1] !== undefined) {
    const tag = delegateMatch[1];
    const workerResult = latestTaskResult(request, "worker");
    if (workerResult !== undefined && workerResult.includes(`WORKER_RESULT:${tag}:ok`)) {
      return `delegate-ack:${tag}:${workerResult.trim()}`;
    }
    const workerCallId = `delegate-worker-${tag}`;
    if (!hasToolResultId(request, workerCallId)) {
      return {
        toolCalls: [
          { id: workerCallId, input: { message: `DELEGATE_TASK:${tag}` }, name: "worker" },
        ],
      };
    }
    return { toolCalls: [{ id: `delegate-wait-${tag}`, input: {}, name: "eve__task_wait" }] };
  }

  const fanoutMatch = /\[FANOUT:([a-z0-9_-]+)\]/iu.exec(message);
  if (fanoutMatch?.[1] !== undefined) {
    const batch = fanoutMatch[1];
    const firstCallId = `fanout-${batch}-1`;
    if (!hasToolResultId(request, firstCallId)) {
      return {
        toolCalls: Array.from({ length: FANOUT_BATCH_SIZE }, (_, index) => ({
          id: `fanout-${batch}-${index + 1}`,
          input: { batch, index: index + 1 },
          name: "fanout-worker",
        })),
      };
    }
    const batchCount = request.toolResults.filter(
      (entry) =>
        entry.name === "fanout-worker" &&
        typeof entry.output === "object" &&
        entry.output !== null &&
        (entry.output as { readonly batch?: unknown }).batch === batch,
    ).length;
    return `fanout-ack:${batch}:count=${batchCount}`;
  }

  return `orchestrator-ack:${request.userMessageCount}`;
}

export function respondToCompaction(request: MockModelRequest): string {
  const allText = request.messages.map((entry) => entry.text).join("\n");
  const ids = [...new Set([...allText.matchAll(/PKT-\d+/gu)].map((match) => match[0]))].sort();
  return [
    "CHECKPOINT_SUMMARY",
    `Archived ${ids.length} payload packets: ${ids.join(", ")}.`,
    "Continue processing follow-up requests concisely without repeating raw payloads.",
  ].join("\n");
}
