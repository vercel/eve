import { isObject } from "#shared/guards.js";
import {
  defaultToolModelOutput,
  HAS_TOOL,
  WARN_ONCE,
  type HasToolContext,
  type ToolModelOutput,
  type ToolModelOutputContext,
  type WarnOnceContext,
} from "#tools/model-output.js";
import { MAX_SAVED_BYTES, sandboxFileStore } from "#tools/sandbox-file-store.js";

const RESULTS_DIRECTORY = "/tmp/.eve/tool-results";
const SHAPE_LIMIT = 400;
const TEXT_PREVIEW_LINES = 20;
const TEXT_PREVIEW_LINE_LIMIT = 200;
const NESTED_KEYS_LIMIT = 120;
const FILE_STEM_PART_LIMIT = 64;

const DEFAULT_MAX_BYTES = 20_000;
const store = sandboxFileStore({ directory: RESULTS_DIRECTORY, label: "tool results" });

/** Options for {@link offloadContent}. */
export interface OffloadContentOptions<TOutput> {
  /**
   * Largest result, in UTF-8 bytes, that goes to the model as it is. A larger
   * result is written to a sandbox file and the model gets a short note with
   * the file's path. Defaults to 20,000 bytes, about 5,000 tokens.
   */
  readonly maxBytes?: number;
  /**
   * What the model gets when a result is over `maxBytes` and cannot be saved,
   * because it is over 10 MB, there is no sandbox that keeps files after the
   * call, or opening the sandbox, writing the file or measuring the saved
   * results fails. eve logs one warning per session either way.
   *
   * - `"inline"` sends the projected result, so nothing is lost and the context may
   *   grow. This is the default.
   * - `"summary"` sends only its size, shape and first lines, so the context
   *   stays small and the rest of the result is gone.
   */
  readonly fallback?: "inline" | "summary";
  /**
   * Projects the output before its size is checked. Defaults to
   * `ctx.defaultModelOutput`, which is what the model sees without a
   * `toModelOutput`.
   */
  readonly toModelOutput?: (
    output: TOutput,
    ctx: ToolModelOutputContext,
  ) => ToolModelOutput | Promise<ToolModelOutput>;
}

/**
 * Builds a `toModelOutput` that keeps a large tool result out of the model's
 * context. A result over `maxBytes` is written to a file under
 * `/tmp/.eve/tool-results/` in the session's sandbox, and the model gets the
 * file's path and a one-line description of its shape, so it can read parts
 * of it with `jq`, `head` or `read_file`.
 *
 * The file holds the projected output, the same text or JSON the model would
 * have seen, so a `toModelOutput` that redacts a field also keeps it out of
 * the file. A result over 10 MB is never saved. The sandbox keeps at most
 * 100 saved results and 100 MB of them: when a new result takes it over, the
 * oldest saved results are removed, so the model runs that tool again to get
 * one back. When a result cannot be saved, `fallback` decides what the model
 * gets. Error results and results with
 * file parts are never written.
 *
 * ```ts
 * defineMcpClientConnection({
 *   url,
 *   toolCall: { toModelOutput: offloadContent() },
 * });
 * ```
 */
export function offloadContent<TOutput = unknown>(
  options: OffloadContentOptions<TOutput> = {},
): (output: TOutput, ctx?: ToolModelOutputContext) => Promise<ToolModelOutput> {
  const { maxBytes = DEFAULT_MAX_BYTES, fallback = "inline" } = options;
  if (!Number.isInteger(maxBytes) || maxBytes < 1) {
    throw new TypeError("offloadContent: maxBytes must be a positive integer.");
  }
  return async (output, ctx = DIRECT_CALL_CONTEXT) => {
    const projected =
      options.toModelOutput === undefined
        ? ctx.defaultModelOutput(output)
        : await options.toModelOutput(output, ctx);
    const file = serialize(projected);
    if (file === undefined || file.bytes <= maxBytes) {
      return projected;
    }
    const path = `${RESULTS_DIRECTORY}/${fileStem(ctx)}.${file.extension}`;
    const hasTool = (ctx as Partial<HasToolContext>)[HAS_TOOL];
    const budget = Math.floor(maxBytes / 4);
    const note = (saved: SavedContent | undefined): string =>
      offloadNote({
        bytes: saved?.bytes ?? file.bytes,
        extension: file.extension,
        hasTool,
        path: saved === undefined ? undefined : path,
        shape: (saved?.shape ?? file.shape)(budget),
        toolName: ctx.toolName,
      });
    const notSaved = (): ToolModelOutput =>
      fallback === "inline" ? projected : { type: "text", value: note(undefined) };
    const warn = (ctx as Partial<WarnOnceContext>)[WARN_ONCE];
    const given = fallback === "inline" ? "the whole result" : "only a description of it";
    if (file.bytes > MAX_SAVED_BYTES) {
      warn?.(
        "offloadContent.too-large",
        `offloadContent did not save a tool result because it is over ${MAX_SAVED_BYTES.toLocaleString("en-US")} bytes, so the model gets ${given}.`,
        { bytes: file.bytes, toolName: ctx.toolName },
      );
      return notSaved();
    }
    let saved: SavedContent;
    try {
      const sandbox = await ctx.getSandbox();
      if (sandbox === undefined) {
        warn?.(
          "offloadContent.no-sandbox",
          `offloadContent did not save a tool result because there is no sandbox that keeps files after the call (the agent has none, or the tool was invoked without a tool-session key), so the model gets ${given}.`,
          { toolName: ctx.toolName },
        );
        return notSaved();
      }
      saved = file.formatForSave();
      await store.save(sandbox, { path, text: saved.text });
    } catch (error) {
      warn?.(
        "offloadContent.save-failed",
        `offloadContent could not save a tool result, so the model gets ${given}.`,
        { error: error instanceof Error ? error.message : String(error), toolName: ctx.toolName },
      );
      return notSaved();
    }
    return { type: "text", value: note(saved) };
  };
}

const DIRECT_CALL_CONTEXT: ToolModelOutputContext = {
  callId: "direct",
  defaultModelOutput: defaultToolModelOutput,
  getSandbox: async () => undefined,
  toolName: "tool",
};

const encoder = new TextEncoder();

interface SavedContent {
  readonly bytes: number;
  readonly shape: (budget: number) => string;
  readonly text: string;
}

interface SerializedResult {
  readonly bytes: number;
  readonly extension: "json" | "txt";
  readonly formatForSave: () => SavedContent;
  readonly shape: (budget: number) => string;
}

function serialize(projected: ToolModelOutput): SerializedResult | undefined {
  switch (projected.type) {
    case "error-text":
      return undefined;
    case "text":
      return textPartsResult([projected.value]);
    case "json": {
      const compact = JSON.stringify(projected.value) ?? "null";
      const bytes = encoder.encode(compact).byteLength;
      const shape = (budget: number) => jsonShape(projected.value, budget);
      return {
        bytes,
        extension: "json",
        formatForSave: () => {
          const pretty = JSON.stringify(projected.value, null, 2) ?? "null";
          const prettyBytes = encoder.encode(pretty).byteLength;
          return prettyBytes <= MAX_SAVED_BYTES
            ? { bytes: prettyBytes, shape, text: pretty }
            : { bytes, shape, text: compact };
        },
        shape,
      };
    }
    case "content": {
      if (projected.value.some((part) => part.type === "file")) return undefined;
      return textPartsResult(
        projected.value.map((part) => (part.type === "text" ? part.text : "")),
      );
    }
  }
}

function textPartsResult(parts: readonly string[]): SerializedResult {
  const raw = parts.join("\n");
  const bytes = encoder.encode(raw).byteLength;
  const shape = (budget: number) => textPreview(raw, budget);
  return {
    bytes,
    extension: "txt",
    formatForSave: () => {
      let changed = false;
      const formattedParts = parts.map((part) => {
        const pretty = prettyPrintSingleLineJson(part);
        if (pretty === undefined || pretty === part) return part;
        changed = true;
        return pretty;
      });
      if (!changed) return { bytes, shape, text: raw };
      const formatted = formattedParts.join("\n");
      const formattedBytes = encoder.encode(formatted).byteLength;
      if (formattedBytes > MAX_SAVED_BYTES) return { bytes, shape, text: raw };
      return {
        bytes: formattedBytes,
        shape: (budget) => textPreview(formatted, budget),
        text: formatted,
      };
    },
    shape,
  };
}

function prettyPrintSingleLineJson(text: string): string | undefined {
  const trimmed = text.trim();
  if (trimmed.includes("\n") || (!trimmed.startsWith("{") && !trimmed.startsWith("["))) {
    return undefined;
  }
  try {
    JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  return formatValidJson(trimmed, MAX_SAVED_BYTES);
}

function formatValidJson(json: string, maxLength: number): string | undefined {
  const chunks: string[] = [];
  const indents: string[] = [""];
  let depth = 0;
  let length = 0;

  const indent = (level: number): string => {
    while (indents.length <= level) {
      indents.push(`${indents[indents.length - 1]}  `);
    }
    return indents[level] as string;
  };

  const append = (chunk: string): boolean => {
    length += chunk.length;
    if (length > maxLength) return false;
    chunks.push(chunk);
    return true;
  };

  for (let i = 0; i < json.length; i += 1) {
    const ch = json[i] as string;
    if (isJsonWhitespace(ch)) continue;

    if (ch === '"') {
      const start = i;
      i += 1;
      while (i < json.length) {
        const inner = json[i];
        if (inner === "\\") {
          i += 2;
          continue;
        }
        if (inner === '"') break;
        i += 1;
      }
      if (!append(json.slice(start, i + 1))) return undefined;
      continue;
    }

    if (ch === "{" || ch === "[") {
      const closer = ch === "{" ? "}" : "]";
      let next = i + 1;
      while (next < json.length && isJsonWhitespace(json[next] as string)) {
        next += 1;
      }
      if (next < json.length && json[next] === closer) {
        if (!append(ch === "{" ? "{}" : "[]")) return undefined;
        i = next;
        continue;
      }
      depth += 1;
      if (length + 2 + depth * 2 > maxLength) return undefined;
      if (!append(`${ch}\n${indent(depth)}`)) return undefined;
      continue;
    }

    if (ch === "}" || ch === "]") {
      depth -= 1;
      if (length + 2 + depth * 2 > maxLength) return undefined;
      if (!append(`\n${indent(depth)}${ch}`)) return undefined;
      continue;
    }

    if (ch === ",") {
      if (length + 2 + depth * 2 > maxLength) return undefined;
      if (!append(`,\n${indent(depth)}`)) return undefined;
      continue;
    }

    if (ch === ":") {
      if (!append(": ")) return undefined;
      continue;
    }

    const start = i;
    let end = i + 1;
    while (end < json.length && !isJsonTokenEnd(json[end] as string)) {
      end += 1;
    }
    if (!append(json.slice(start, end))) return undefined;
    i = end - 1;
  }

  return chunks.join("");
}

function isJsonWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
}

function isJsonTokenEnd(ch: string): boolean {
  return (
    isJsonWhitespace(ch) ||
    ch === "," ||
    ch === ":" ||
    ch === "[" ||
    ch === "]" ||
    ch === "{" ||
    ch === "}" ||
    ch === '"'
  );
}

function fileStem(ctx: ToolModelOutputContext): string {
  return `${boundedName(ctx.toolName)}-${boundedName(ctx.callId)}`;
}

function boundedName(value: string): string {
  const safe = value.replace(/[^A-Za-z0-9._-]/g, "_");
  if (safe.length <= FILE_STEM_PART_LIMIT) return safe;
  return `${safe.slice(0, FILE_STEM_PART_LIMIT - 9)}-${hash(value)}`;
}

function hash(value: string): string {
  let result = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    result = Math.imul(result ^ value.charCodeAt(index), 0x01000193);
  }
  return (result >>> 0).toString(16).padStart(8, "0");
}

function offloadNote(input: {
  readonly bytes: number;
  readonly extension: "json" | "txt";
  readonly hasTool: ((name: string) => boolean) | undefined;
  readonly path: string | undefined;
  readonly shape: string;
  readonly toolName: string;
}): string {
  const { bytes, extension, hasTool, path, shape, toolName } = input;
  const size = `${bytes.toLocaleString("en-US")} bytes`;
  if (path === undefined) {
    return [
      `Output of ${toolName} (${size}) exceeded the inline limit and could not be saved to the sandbox. Only a summary is shown below.`,
      shape,
    ].join("\n");
  }
  return [
    `Output of ${toolName} (${size}) was saved to ${path}.`,
    shape,
    inspectionHint(extension, hasTool),
  ].join("\n");
}

function inspectionHint(
  extension: "json" | "txt",
  hasTool: ((name: string) => boolean) | undefined,
): string {
  const hasBash = hasTool === undefined ? true : hasTool("bash");
  const hasReadFile = hasTool === undefined ? true : hasTool("read_file");
  const bash =
    extension === "json" ? "bash (for example jq)" : "bash (for example head, sed, or grep)";
  if (hasBash && hasReadFile) {
    const tools = extension === "json" ? `${bash} or read_file` : `read_file or ${bash}`;
    return `Inspect it with ${tools} instead of loading the entire file.`;
  }
  if (hasReadFile) {
    return "Inspect it with read_file instead of loading the entire file.";
  }
  if (hasBash) {
    return `Inspect it with ${bash} instead of loading the entire file.`;
  }
  return "Read parts of the file instead of loading the entire file.";
}

function textPreview(text: string, budget: number): string {
  const shown: string[] = [];
  let used = 0;
  let total = 0;
  let capped = false;
  let start = 0;
  for (;;) {
    const newline = text.indexOf("\n", start);
    if (newline === -1 && start === text.length && start > 0) break;
    total += 1;
    const end = newline === -1 ? text.length : newline;
    if (!capped && shown.length < TEXT_PREVIEW_LINES) {
      const room = Math.max(budget - used, 0);
      if (room === 0 && shown.length > 0) {
        capped = true;
      } else {
        const lineEnd = end > start && text.charCodeAt(end - 1) === 13 ? end - 1 : end;
        const length = lineEnd - start;
        const limit = Math.min(TEXT_PREVIEW_LINE_LIMIT, room);
        shown.push(
          length > limit ? `${text.slice(start, start + limit)}...` : text.slice(start, lineEnd),
        );
        used += Math.min(length, limit) + 1;
      }
    }
    if (newline === -1) break;
    start = newline + 1;
  }
  const count = `${total.toLocaleString("en-US")} ${total === 1 ? "line" : "lines"}`;
  const lead =
    shown.length === total
      ? "Preview:"
      : `First ${shown.length} ${shown.length === 1 ? "line" : "lines"}:`;
  return `Text (${count}). ${lead}\n${shown.join("\n")}`;
}

function jsonShape(value: unknown, budget: number): string {
  if (Array.isArray(value)) return `JSON ${arrayShape(value, budget)}.`;
  if (isObject(value)) {
    const keys = Object.keys(value);
    const describe = (index: number): string => {
      const key = keys[index] as string;
      const entry = value[key];
      return Array.isArray(entry) ? `${key} (${arrayShape(entry, budget)})` : key;
    };
    return `JSON object with keys: ${entryList(keys.length, describe, Math.min(SHAPE_LIMIT, budget))}.`;
  }
  return `JSON ${describeScalar(value)}.`;
}

function arrayShape(items: readonly unknown[], budget: number): string {
  const count = items.length.toLocaleString("en-US");
  const first = items[0];
  if (isObject(first)) {
    const keys = Object.keys(first);
    return `array of ${count} ${items.length === 1 ? "object" : "objects"} with keys: ${entryList(keys.length, (index) => keys[index] as string, Math.min(NESTED_KEYS_LIMIT, budget))}`;
  }
  const noun = items.length === 1 ? "item" : "items";
  return first === undefined
    ? `array of ${count} ${noun}`
    : `array of ${count} ${noun}, the first is ${describeScalar(first)}`;
}

function describeScalar(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  return `a ${typeof value}`;
}

function entryList(total: number, entryAt: (index: number) => string, limit: number): string {
  if (total === 0) return "none";
  const listed: string[] = [];
  let length = 0;
  for (let index = 0; index < total; index += 1) {
    const entry = entryAt(index);
    const room = limit - length;
    if (listed.length === 0) {
      listed.push(entry.length > room ? `${entry.slice(0, Math.max(room, 0))}...` : entry);
      length += Math.min(entry.length, room) + 2;
      continue;
    }
    if (entry.length + 2 > room) break;
    listed.push(entry);
    length += entry.length + 2;
  }
  return listed.length === total ? listed.join(", ") : `${listed.join(", ")}, ... (${total} total)`;
}
