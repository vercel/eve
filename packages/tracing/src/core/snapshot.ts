import {
  fitBinarySearch,
  semanticMessageText,
  telemetryByteLength,
} from "../adapters/serialization.js";
import { preservingCapturePolicy, withoutDeclinedContent } from "./content-policy.js";
import { capturedScopeData } from "./span-kinds.js";
import type { ContentSerializer, ScopeRecord, TraceErrorHandler, TraceSnapshot } from "./types.js";

const SERIALIZED_BYTES = 256 * 1024;
const SNAPSHOT_BYTES = 512 * 1024;
const UNFINISHED_CHILDREN = 10000;
const TURN_CONTENT_ATTRIBUTES = ["gen_ai.input.messages", "gen_ai.output.messages"] as const;

const nodeBytes = (record: ScopeRecord): number =>
  telemetryByteLength(JSON.stringify({ ...record, children: undefined }));

export const traceSnapshot = (value: unknown): TraceSnapshot =>
  JSON.parse(JSON.stringify(value)) as TraceSnapshot;

function fitTurnContent(input: string, budgetBytes: number): string | undefined {
  if (budgetBytes <= 0) return undefined;
  if (telemetryByteLength(input) <= budgetBytes) return input;
  let messages: unknown;
  try {
    messages = JSON.parse(input);
  } catch {
    return undefined;
  }
  if (!Array.isArray(messages) || messages.length === 0) return undefined;
  const last = messages.at(-1);
  if (typeof last !== "object" || last === null) return undefined;
  const msg = last as Record<string, unknown>;
  if (typeof msg.role !== "string") return undefined;
  const text = semanticMessageText(msg.parts, Number.MAX_SAFE_INTEGER);
  const base =
    typeof msg.kind === "string" ? { kind: msg.kind, role: msg.role } : { role: msg.role };
  const build = (len: number): string | undefined => {
    const s = JSON.stringify([
      { ...base, parts: [{ content: `${text.slice(0, len)}… [truncated]`, type: "text" }] },
    ]);
    return telemetryByteLength(s) <= budgetBytes ? s : undefined;
  };
  return fitBinarySearch(text.length, build) ?? build(0);
}

function withFittedTurnContent(
  attributes: Record<string, unknown>,
  original: Readonly<Record<string, unknown>>,
  record: ScopeRecord,
): Record<string, unknown> {
  let fitted = attributes;
  for (const key of TURN_CONTENT_ATTRIBUTES) {
    const value = original[key];
    if (typeof value !== "string") continue;
    const withoutKey = { ...fitted };
    delete withoutKey[key];
    const bare = { ...record, attributes: withoutKey } as ScopeRecord;
    let budget = Math.min(
      SERIALIZED_BYTES - telemetryByteLength(JSON.stringify(bare.data)),
      SNAPSHOT_BYTES - nodeBytes(bare),
    );
    while (budget > 0) {
      const truncated = fitTurnContent(value, budget);
      if (truncated === undefined) break;
      const candidate = { ...fitted, [key]: truncated };
      if (nodeBytes({ ...record, attributes: candidate } as ScopeRecord) <= SNAPSHOT_BYTES) {
        fitted = candidate;
        break;
      }
      budget = Math.floor(budget / 2);
    }
  }
  return fitted;
}

export function boundedSerializer(
  serializer: ContentSerializer,
  onError?: TraceErrorHandler,
): ContentSerializer {
  function bounded(fn: () => string | undefined): string | undefined {
    try {
      const value = fn();
      return value === undefined || telemetryByteLength(value) > SERIALIZED_BYTES
        ? undefined
        : value;
    } catch (error) {
      try {
        onError?.(error, { phase: "serialize" });
      } catch {}
      return undefined;
    }
  }
  return {
    json: (v) => bounded(() => serializer.json(v)),
    text: (v) => bounded(() => serializer.text(v)),
    inputMessages: (v) => {
      let omitted = 0;
      const json = bounded(() => {
        const content = serializer.inputMessages(v);
        omitted = content?.omitted ?? 0;
        return content?.json;
      });
      return json === undefined ? undefined : { json, omitted };
    },
    instructions: (v) => bounded(() => serializer.instructions(v)),
    toolDefinitions: (v) => bounded(() => serializer.toolDefinitions(v)),
    outputMessages: (v, r) => bounded(() => serializer.outputMessages(v, r)),
    toolResults: (v) => bounded(() => serializer.toolResults(v)),
  };
}

const REQUIRED_FIELDS: Record<string, readonly string[]> = {
  activation: [],
  step: [],
  model: ["provider", "modelId"],
  tool: ["callId", "name"],
  approval: ["requestId"],
  memory: ["operation", "phase", "slot", "storeId"],
};

const isHex = (v: unknown, len: number): boolean =>
  typeof v === "string" && v.length === len && /^[a-f0-9]+$/u.test(v);

export function validSnapshot(
  value: unknown,
  maxBytes: number = SNAPSHOT_BYTES,
  depth = 0,
): value is ScopeRecord {
  try {
    if (depth > 16 || typeof value !== "object" || value === null) return false;
    const r = value as ScopeRecord;
    if (
      r.version !== 1 ||
      (r.finished !== undefined && typeof r.finished !== "boolean") ||
      (r.childSequence !== undefined &&
        (!Number.isSafeInteger(r.childSequence) || r.childSequence < 0)) ||
      typeof r.key !== "string" ||
      typeof r.startTimeMs !== "number" ||
      !Number.isFinite(r.startTimeMs) ||
      (r.reference.traceFlags !== 0 && r.reference.traceFlags !== 1) ||
      !isHex(r.reference.traceId, 32) ||
      !isHex(r.reference.spanId, 16) ||
      (r.reference.tracestate !== undefined &&
        (typeof r.reference.tracestate !== "string" || r.reference.tracestate.length > 512)) ||
      (r.parent !== undefined && (!isHex(r.parent.traceId, 32) || !isHex(r.parent.spanId, 16))) ||
      ![r.identity.conversationId, r.identity.runId, r.identity.turnId].every(
        (v) => typeof v === "string",
      ) ||
      ![r.capture.emit, r.capture.recordInputs, r.capture.recordOutputs].every(
        (v) => typeof v === "boolean",
      )
    )
      return false;

    const required = REQUIRED_FIELDS[r.data.type];
    const opts = r.data.options as Record<string, unknown>;
    if (
      required === undefined ||
      typeof opts !== "object" ||
      opts === null ||
      !required.every((k) => typeof opts[k] === "string") ||
      (r.data.type === "approval" &&
        !["kind", "connectionName", "callId", "toolName"].every(
          (k) => opts[k] === undefined || typeof opts[k] === "string",
        )) ||
      (r.data.type === "activation" && !Number.isSafeInteger(opts.sequence)) ||
      (r.data.type === "step" && !Number.isSafeInteger(opts.index)) ||
      (r.data.type === "memory" &&
        opts.operation !== "search_memory" &&
        opts.operation !== "upsert_memory")
    )
      return false;

    if (
      r.children !== undefined &&
      (!Array.isArray(r.children) ||
        r.children.length > UNFINISHED_CHILDREN ||
        !r.children.every((c) => validSnapshot(c, maxBytes, depth + 1)))
    )
      return false;

    return nodeBytes(r) <= maxBytes;
  } catch {
    return false;
  }
}

export function snapshotRecord(record: ScopeRecord, serializer: ContentSerializer): ScopeRecord {
  const { terminal, capture } = record;
  record = {
    ...record,
    children: record.children?.map((c) =>
      snapshotRecord(
        {
          ...c,
          capture: {
            emit: c.capture.emit && capture.emit,
            recordInputs: c.capture.recordInputs && capture.recordInputs,
            recordOutputs: c.capture.recordOutputs && capture.recordOutputs,
          },
        },
        serializer,
      ),
    ),
    terminal:
      terminal === undefined || record.finished
        ? undefined
        : {
            ...terminal,
            errorCode:
              terminal.errorCode ??
              (terminal.error instanceof Error ? terminal.error.name : undefined),
            error: capture.recordOutputs
              ? terminal.error instanceof Error
                ? { name: terminal.error.name, message: serializer.text(terminal.error.message) }
                : terminal.error
              : undefined,
            output: capture.recordOutputs ? terminal.output : undefined,
            response: capture.recordOutputs ? terminal.response : undefined,
            records: capture.recordInputs ? terminal.records : undefined,
            model: terminal.model && {
              ...terminal.model,
              content: capture.recordOutputs ? terminal.model.content : undefined,
            },
          },
    attributes: (withoutDeclinedContent(record.attributes ?? {}, capture) ??
      record.attributes) as ScopeRecord["attributes"],
  };

  const data = capturedScopeData(record.data, capture);
  let json: string | undefined;
  try {
    json = serializer.json(data);
  } catch {}
  if (json !== undefined && telemetryByteLength(json) <= SERIALIZED_BYTES) {
    try {
      const snapshot = JSON.parse(
        JSON.stringify({ ...record, version: 1, data: JSON.parse(json) }),
      ) as ScopeRecord;
      if (nodeBytes(snapshot) <= SNAPSHOT_BYTES) return snapshot;
    } catch {}
  }

  const declined = { emit: capture.emit, recordInputs: false, recordOutputs: false };
  let structural = capturedScopeData(data, declined);
  if (structural.type === "step" || structural.type === "model")
    structural = {
      ...structural,
      options: { ...structural.options, runtimeContext: undefined },
    } as typeof structural;
  const original = record.attributes ?? {};
  const attributes = withFittedTurnContent(
    preservingCapturePolicy(withoutDeclinedContent(original, declined) ?? {}, original),
    original,
    { ...record, version: 1, data: structural },
  );
  return JSON.parse(
    JSON.stringify({
      ...record,
      version: 1,
      data: structural,
      terminal: record.terminal && {
        outcome: record.terminal.outcome,
        failed: record.terminal.failed,
        errorCode: record.terminal.errorCode,
        usage: record.terminal.usage,
      },
      attributes,
    }),
  ) as ScopeRecord;
}
