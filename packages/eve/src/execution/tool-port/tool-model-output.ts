import type { JSONValue } from "ai";

import { createLogger } from "#context/logging.js";
import { ContextKey, type ContextAccessor } from "#context/key.js";
import { SandboxKey } from "#context/keys.js";
import { isObject } from "#shared/guards.js";
import type { ToolModelOutputPart } from "#tools/definition.js";
import {
  CALL_SANDBOX,
  defaultToolModelOutput,
  WARN_ONCE,
  type CallSandboxContext,
  type ToolModelOutputContext,
  type WarnOnceContext,
} from "#tools/model-output.js";
import {
  normalizeToolJsonOutput,
  withToolOutputSerializationError,
} from "#shared/tool-output-serialization.js";

export type ToolModelOutputValue =
  | { readonly type: "json"; readonly value: JSONValue }
  | { readonly type: "text"; readonly value: string }
  | { readonly type: "error-text"; readonly value: string }
  | { readonly type: "content"; readonly value: ToolModelOutputValuePart[] };

type ToolModelOutputValuePart =
  | Extract<ToolModelOutputPart, { readonly type: "text" }>
  | {
      readonly type: "file";
      readonly data:
        | { readonly type: "data"; readonly data: string }
        | { readonly type: "url"; readonly url: URL };
      readonly mediaType: string;
      readonly filename?: string;
    };

export interface ToolModelOutputContextOptions {
  readonly sandboxOutlivesCall?: boolean;
}

export function toolModelOutputContext(
  ctx: Pick<ContextAccessor, "get" | "set">,
  toolName: string,
  callId: string,
  options: ToolModelOutputContextOptions = {},
): ToolModelOutputContext & WarnOnceContext & CallSandboxContext {
  const sandboxOutlivesCall = options.sandboxOutlivesCall ?? true;
  const getActiveSandbox = async () => (await ctx.get(SandboxKey)?.get()) ?? undefined;
  return {
    callId,
    defaultModelOutput: defaultToolModelOutput,
    getSandbox: async () => (sandboxOutlivesCall ? await getActiveSandbox() : undefined),
    toolName,
    [CALL_SANDBOX]: getActiveSandbox,
    [WARN_ONCE]: (id, message, fields) => {
      const seen = ctx.get(WarnedKey) ?? [];
      if (seen.includes(id)) return;
      ctx.set(WarnedKey, [...seen, id]);
      log.warn(message, { toolName, ...fields });
    },
  };
}

const log = /*#__PURE__*/ createLogger("harness.tool-model-output");

const WarnedKey = /*#__PURE__*/ new ContextKey<readonly string[]>("eve.toolModelOutput.warned");

const CONTENT_FILE_WARN_BYTES = 3 * 1024 * 1024;

const UNSUPPORTED_FILE_DATA_TAGS = new Set(["reference", "text"]);

export { normalizeToolJsonOutput } from "#shared/tool-output-serialization.js";

export function normalizeToolModelOutput(input: {
  readonly output: unknown;
  readonly toolCallId?: string;
  readonly toolName: string;
}): ToolModelOutputValue {
  return withToolOutputSerializationError(
    {
      boundary: "toModelOutput",
      toolCallId: input.toolCallId,
      toolName: input.toolName,
    },
    () => {
      const output = input.output;
      if (!isObject(output)) throw invalidInput("object", output);
      switch (output.type) {
        case "text":
        case "error-text":
          return {
            type: output.type,
            value: expectString(output.value, "value"),
          };
        case "json":
          if (!("value" in output)) throw invalidInput("nonoptional", undefined, "value");
          return {
            type: "json",
            value: normalizeToolJsonOutput({
              boundary: "toModelOutput",
              output: output.value,
              toolCallId: input.toolCallId,
              toolName: input.toolName,
            }) as JSONValue,
          };
        case "content": {
          if (!Array.isArray(output.value)) throw invalidInput("array", output.value, "value");
          if (output.value.length < 1) {
            throw new TypeError('Too small: expected array to have >=1 items at "value"');
          }
          const parts: ToolModelOutputValuePart[] = [];
          for (let i = 0; i < output.value.length; i += 1) {
            parts.push(normalizeContentPart(output.value[i], i, input.toolName));
          }
          return { type: "content", value: parts };
        }
        default:
          throw invalidDiscriminator(["text", "error-text", "json", "content"], "type");
      }
    },
  );
}

function normalizeContentPart(
  part: unknown,
  index: number,
  toolName: string,
): ToolModelOutputValuePart {
  const path = `value[${index}]`;
  if (!isObject(part)) throw invalidInput("object", part, path);
  if (part.type === "text") {
    return { type: "text", text: expectString(part.text, `${path}.text`) };
  }
  if (part.type === "file") {
    const data = normalizeFileData(part.data, `${path}.data`);
    const mediaType = expectNonEmptyString(part.mediaType, `${path}.mediaType`);
    const hasFilename = "filename" in part;
    const filename =
      part.filename === undefined ? undefined : expectString(part.filename, `${path}.filename`);
    if (data.type === "data") {
      warnOversizedFilePayload(data.data, mediaType, toolName);
    }
    return hasFilename
      ? { type: "file", data, mediaType, filename }
      : { type: "file", data, mediaType };
  }
  throw invalidDiscriminator(["text", "file"], `${path}.type`);
}

function normalizeFileData(
  data: unknown,
  path: string,
): Extract<ToolModelOutputValuePart, { readonly type: "file" }>["data"] {
  const taggedPayload =
    data !== null && typeof data === "object"
      ? (data as { readonly data?: unknown }).data
      : undefined;
  if (isBinaryPayload(data) || isBinaryPayload(taggedPayload)) {
    throw new TypeError(
      "Expected file content part data to be a base64 string, received raw bytes. " +
        "Base64-encode binary payloads before returning them from toModelOutput.",
    );
  }
  if (!isObject(data)) throw invalidInput("object", data, path);
  if (typeof data.type === "string" && UNSUPPORTED_FILE_DATA_TAGS.has(data.type)) {
    throw new TypeError(
      `File content part data tag "${data.type}" is not supported yet; ` +
        'use { type: "data" } with a base64 string or { type: "url" } with an https: URL.',
    );
  }
  if (data.type === "data") {
    return { type: "data", data: expectString(data.data, `${path}.data`) };
  }
  if (data.type === "url") {
    return { type: "url", url: parseFileUrl(expectString(data.url, `${path}.url`)) };
  }
  throw invalidDiscriminator(["data", "url"], `${path}.type`);
}

function parseFileUrl(value: string): URL {
  const url = URL.canParse(value) ? new URL(value) : undefined;
  if (url?.protocol !== "https:") {
    const received = url === undefined ? "a value that is not a URL" : `a ${url.protocol} URL`;
    throw new TypeError(
      `Expected file content part url to be an https: URL, received ${received}.`,
    );
  }
  return url;
}

function expectString(value: unknown, path: string): string {
  if (typeof value !== "string") throw invalidInput("string", value, path);
  return value;
}

function expectNonEmptyString(value: unknown, path: string): string {
  const text = expectString(value, path);
  if (text.length < 1) {
    throw new TypeError(`Too small: expected string to have >=1 characters at "${path}"`);
  }
  return text;
}

function invalidInput(expected: string, received: unknown, path?: string): TypeError {
  const at = path === undefined ? "" : ` at "${path}"`;
  return new TypeError(
    `Invalid input: expected ${expected}, received ${describeType(received)}${at}`,
  );
}

function invalidDiscriminator(expected: readonly string[], path: string): TypeError {
  return new TypeError(
    `Invalid discriminator value. Expected ${expected.map((value) => `'${value}'`).join(" | ")} at "${path}"`,
  );
}

function describeType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function warnOversizedFilePayload(base64: string, mediaType: string, toolName: string): void {
  const estimatedBytes = Math.floor((base64.length * 3) / 4);
  if (estimatedBytes <= CONTENT_FILE_WARN_BYTES) return;
  log.warn(
    "content-part file payload exceeds the inline size guideline — it is persisted in " +
      "history and re-sent on every subsequent model call",
    {
      estimatedBytes,
      mediaType,
      toolName,
      warnBytes: CONTENT_FILE_WARN_BYTES,
    },
  );
}

function isBinaryPayload(value: unknown): value is Uint8Array | ArrayBuffer {
  return value instanceof Uint8Array || value instanceof ArrayBuffer;
}
