import { createLogger } from "#context/logging.js";
import { resolveLocalWorkflowWorldDataDirectory } from "#hosts/workflow/world-dir.js";
import { classifyRecord } from "#protocol/session-events/envelope.js";

const RUNS_PAGE_LIMIT = 100;
const STREAM_PAGE_LIMIT = 1_000;
const STREAM_IDLE_TIMEOUT_MS = 1_000;

const log = createLogger("cli.logs");

export interface DevSessionEventLine {
  readonly at: string;
  readonly source: "event";
  readonly runId: string;
  readonly type: string;
  readonly data?: unknown;
}

export interface DevSessionEventWindow {
  readonly from: Date;
  readonly to: Date;
}

export async function readDevSessionEvents(
  appRoot: string,
  window: DevSessionEventWindow,
): Promise<DevSessionEventLine[]> {
  const { createWorld } = await import("#hosts/workflow/world-local.js");
  const runtime = await import("#hosts/workflow/sdk-runtime.js");
  const world = createWorld({
    dataDir: resolveLocalWorkflowWorldDataDirectory(appRoot),
    queueAuthKey: "read",
  });
  runtime.setWorld(world);

  const lines: DevSessionEventLine[] = [];
  try {
    for (const run of await listRunsOverlappingWindow(world, window)) {
      const text = await drainRunStream(runtime, world, run.runId);
      const runLines = parseSessionEventLines(text, run, window);
      if (runLines === undefined) {
        log.warn(
          `Skipped run ${run.runId} in the local workflow store: it was recorded by eve < 27, ` +
            "whose session events this version cannot read. Inspect this run with the eve " +
            "version that recorded it.",
          { runId: run.runId },
        );
        continue;
      }
      lines.push(...runLines);
    }
  } finally {
    await world.close?.();
  }
  return lines.sort((a, b) => a.at.localeCompare(b.at));
}

interface RunSummary {
  readonly runId: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

type LocalWorld = ReturnType<(typeof import("#hosts/workflow/world-local.js"))["createWorld"]>;
type WorkflowRuntime = typeof import("#hosts/workflow/sdk-runtime.js");

async function listRunsOverlappingWindow(
  world: LocalWorld,
  window: DevSessionEventWindow,
): Promise<RunSummary[]> {
  const overlapping: RunSummary[] = [];
  let cursor: string | undefined;
  do {
    const page = await world.runs.list({
      resolveData: "none",
      pagination:
        cursor === undefined ? { limit: RUNS_PAGE_LIMIT } : { cursor, limit: RUNS_PAGE_LIMIT },
    });
    for (const run of page.data) {
      if (run.createdAt <= window.to && run.updatedAt >= window.from) {
        overlapping.push({ runId: run.runId, createdAt: run.createdAt, updatedAt: run.updatedAt });
      }
    }
    cursor = page.hasMore && page.cursor !== null ? page.cursor : undefined;
  } while (cursor !== undefined);
  return overlapping;
}

async function drainRunStream(
  runtime: WorkflowRuntime,
  world: LocalWorld,
  runId: string,
): Promise<string> {
  try {
    const streams = await runtime.listStreams(world, runId);
    if (streams.some((name) => name === "user" || name.endsWith("_user"))) {
      return await drainWorkflowUserStream(runtime, runId);
    }
    const worldActorStream = streams.find((name) => name.endsWith("_eve"));
    if (worldActorStream !== undefined) {
      return await drainWorldActorStream(world, runId, worldActorStream);
    }
    return "";
  } catch {
    return "";
  }
}

async function drainWorkflowUserStream(runtime: WorkflowRuntime, runId: string): Promise<string> {
  let text = "";
  const decoder = new TextDecoder();
  const reader = runtime
    .getRun(runId)
    .getReadable<string | Uint8Array>({ startIndex: 0 })
    .getReader();
  for (;;) {
    const winner = await Promise.race([
      reader.read(),
      new Promise<"idle">((resolve) => {
        setTimeout(() => resolve("idle"), STREAM_IDLE_TIMEOUT_MS);
      }),
    ]);
    if (winner === "idle") {
      await reader.cancel();
      break;
    }
    if (winner.done) break;
    text +=
      typeof winner.value === "string"
        ? winner.value
        : decoder.decode(winner.value, { stream: true });
  }
  return text;
}

export function unwrapWorldActorFrame(chunk: Uint8Array): Uint8Array {
  if (chunk.byteLength >= 4) {
    const len = new DataView(chunk.buffer, chunk.byteOffset, 4).getUint32(0, false);
    if (len === chunk.byteLength - 4) return chunk.subarray(4);
  }
  return chunk;
}

async function drainWorldActorStream(
  world: LocalWorld,
  runId: string,
  streamName: string,
): Promise<string> {
  const decoder = new TextDecoder();
  const lines: string[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await world.streams.getChunks(runId, streamName, {
      ...(cursor !== undefined && { cursor }),
      limit: STREAM_PAGE_LIMIT,
    });
    for (const chunk of page.data) {
      const decoded = decoder.decode(unwrapWorldActorFrame(chunk.data)).trimEnd();
      if (decoded.length > 0) lines.push(decoded);
    }
    if (!page.hasMore || page.cursor === null) break;
    cursor = page.cursor;
  }
  return lines.join("\n");
}

type WorldActorStreamFrame =
  | { readonly kind: "line"; readonly seq: number; readonly epoch: number; readonly json: string }
  | { readonly kind: "progress"; readonly epoch: number; readonly json: string }
  | { readonly kind: "skip"; readonly seq: number; readonly epoch: number }
  | { readonly kind: "mark"; readonly epoch: number };

const WORLD_ACTOR_PREFIXED_LINE = /^L (\d+) (\d+) ([\s\S]+)$/;
const WORLD_ACTOR_LINE = /^(\d+) (\d+) ([\s\S]+)$/;
const WORLD_ACTOR_PROGRESS = /^P (\d+) ([\s\S]+)$/;
const WORLD_ACTOR_MARK = /^M (\d+) /;
const WORLD_ACTOR_SKIP = /^S (\d+) (\d+)$/;

function parseWorldActorStreamLine(raw: string): WorldActorStreamFrame | undefined {
  const line = raw.trimEnd();
  if (line.length === 0 || line.startsWith("{")) return undefined;
  const prefixedLine = WORLD_ACTOR_PREFIXED_LINE.exec(line);
  if (prefixedLine !== null) {
    return {
      epoch: Number(prefixedLine[2]),
      json: prefixedLine[3]!,
      kind: "line",
      seq: Number(prefixedLine[1]),
    };
  }
  const plainLine = WORLD_ACTOR_LINE.exec(line);
  if (plainLine !== null) {
    return {
      epoch: Number(plainLine[2]),
      json: plainLine[3]!,
      kind: "line",
      seq: Number(plainLine[1]),
    };
  }
  const progress = WORLD_ACTOR_PROGRESS.exec(line);
  if (progress !== null) {
    return {
      epoch: Number(progress[1]),
      json: progress[2]!,
      kind: "progress",
    };
  }
  const mark = WORLD_ACTOR_MARK.exec(line);
  if (mark !== null) {
    return { epoch: Number(mark[1]), kind: "mark" };
  }
  const skip = WORLD_ACTOR_SKIP.exec(line);
  if (skip !== null) {
    return {
      epoch: Number(skip[2]),
      kind: "skip",
      seq: Number(skip[1]),
    };
  }
  return undefined;
}

export function parseSessionEventLines(
  text: string,
  run: Pick<RunSummary, "runId" | "createdAt">,
  window: DevSessionEventWindow,
): DevSessionEventLine[] | undefined {
  const lines: DevSessionEventLine[] = [];
  let lastAt = run.createdAt.toISOString();
  let maxEpoch = -1;
  let nextSeq = 0;
  for (const raw of text.split("\n")) {
    const frame = parseWorldActorStreamLine(raw);
    let jsonRaw = raw;
    if (frame !== undefined) {
      if (frame.epoch < maxEpoch) continue;
      maxEpoch = frame.epoch;
      if (frame.kind === "mark") continue;
      if (frame.kind === "skip") {
        if (frame.seq >= nextSeq) nextSeq = frame.seq + 1;
        continue;
      }
      if (frame.kind === "line") {
        if (frame.seq < nextSeq) continue;
        nextSeq = frame.seq + 1;
      }
      jsonRaw = frame.json;
    }
    const parsed = parseJsonLine(jsonRaw);
    if (isPreV27Line(parsed)) return undefined;
    const classified = classifyRecord(parsed);
    let records: readonly unknown[];
    if (classified.kind === "commit") {
      lastAt = classified.line.at;
      records = classified.line.facts;
    } else if (classified.kind === "progress") {
      records = [classified.line.progress];
    } else if (classified.kind === "transport" && classified.record.$eve === "progress") {
      records = [classified.record.progress];
    } else {
      continue;
    }
    for (const value of records) {
      const record = readRecord(value);
      if (record === undefined) continue;
      if (lastAt < window.from.toISOString() || lastAt > window.to.toISOString()) continue;
      const line: { -readonly [Key in keyof DevSessionEventLine]: DevSessionEventLine[Key] } = {
        at: lastAt,
        source: "event",
        runId: run.runId,
        type: record.type,
      };
      if (record.data !== undefined) line.data = record.data;
      lines.push(line);
    }
  }
  return lines;
}

function parseJsonLine(raw: string): unknown {
  if (raw.trim().length === 0) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function isPreV27Line(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false;
  const { meta, type } = value as { meta?: unknown; type?: unknown };
  return typeof type === "string" && meta !== null && typeof meta === "object";
}

function readRecord(value: unknown): { type: string; data?: unknown } | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const { type, data } = value as { type?: unknown; data?: unknown };
  return typeof type === "string" ? { data, type } : undefined;
}
