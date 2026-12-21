import type { JSONValue } from "ai";

import { createLogger } from "#context/logging.js";
import { ContextKey, type ContextAccessor } from "#context/key.js";
import { SandboxKey } from "#context/keys.js";
import { isObject } from "#shared/guards.js";
import type { ToolModelOutputPart } from "#tools/definition.js";
import {
  CALL_SANDBOX,
  defaultToolModelOutput,
  HAS_TOOL,
  WARN_ONCE,
  type CallSandboxContext,
  type HasToolContext,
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
  readonly hasTool?: (name: string) => boolean;
  readonly sandboxOutlivesCall?: boolean;
}

export function toolModelOutputContext(
  ctx: Pick<ContextAccessor, "get" | "set">,
  toolName: string,
  callId: string,
  options: ToolModelOutputContextOptions = {},
): ToolModelOutputContext & WarnOnceContext & CallSandboxContext & HasToolContext {
  const sandboxOutlivesCall = options.sandboxOutlivesCall ?? true;
  const getActiveSandbox = async () => (await ctx.get(SandboxKey)?.get()) ?? undefined;
  return {
    callId,
    defaultModelOutput: defaultToolModelOutput,
    getSandbox: async () => (sandboxOutlivesCall ? await getActiveSandbox() : undefined),
    toolName,
    [CALL_SANDBOX]: getActiveSandbox,
    ...(options.hasTool !== undefined && { [HAS_TOOL]: options.hasTool }),
    [WARN_ONCE]: (id, message, fields) => {
      const seen = ctx.get(WarnedKey) ?? [];
      if (seen.includes(id)) return;
      ctx.set(WarnedKey, [...seen, id]);
      log.warn(message, { toolName, ...fields });
    },
  };
}

const log = /*#__PURE__*/ createLogger("harness.tool-model-output");

const WarnedKey = new ContextKey<readonly string[]>("eve.toolModelOutput.warned");

const CONTENT_FILE_WARN_BYTES = 3 * 1024 * 1024;

const UNSUPPORTED_FILE_DATA_TAGS = /*#__PURE__*/ new Set(["reference", "text"]);

export { normalizeToolJsonOutput } from "#shared/tool-output-serialization.js";

export function normalizeToolModelOutput(input: {
  readonly allowSandboxUrls?: boolean;
  readonly output: unknown;
  readonly toolCallId?: string;
  readonly toolName: string;
}): ToolModelOutputValue {
  return withToolOutputSerializationError(
    { boundary: "toModelOutput", toolCallId: input.toolCallId, toolName: input.toolName },
    () => {
      const { allowSandboxUrls, output } = input;
      if (!isObject(output)) throw invalidInput("object", output);
      if (output.type === "text" || output.type === "error-text") {
        return { type: output.type, value: expectString(output.value, "value") };
      }
      if (output.type === "json") {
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
      }
      if (output.type === "content") {
        if (!Array.isArray(output.value)) throw invalidInput("array", output.value, "value");
        if (output.value.length < 1) {
          throw new TypeError('Too small: expected array to have >=1 items at "value"');
        }
        const parts: ToolModelOutputValuePart[] = [];
        for (let i = 0; i < output.value.length; i += 1) {
          parts.push(normalizeContentPart(output.value[i], i, input.toolName, allowSandboxUrls));
        }
        return { type: "content", value: parts };
      }
      throw invalidDiscriminator(["text", "error-text", "json", "content"], "type");
    },
  );
}

function normalizeContentPart(
  part: unknown,
  index: number,
  toolName: string,
  allowSandboxUrls?: boolean,
): ToolModelOutputValuePart {
  const path = `value[${index}]`;
  if (!isObject(part)) throw invalidInput("object", part, path);
  if (part.type === "text") return { type: "text", text: expectString(part.text, `${path}.text`) };
  if (part.type === "file") {
    const data = normalizeFileData(part.data, `${path}.data`, allowSandboxUrls);
    const mediaType = expectString(part.mediaType, `${path}.mediaType`);
    if (mediaType.length < 1) {
      throw new TypeError(
        `Too small: expected string to have >=1 characters at "${path}.mediaType"`,
      );
    }
    const filename =
      part.filename === undefined ? undefined : expectString(part.filename, `${path}.filename`);
    if (data.type === "data") {
      const estimatedBytes = Math.floor((data.data.length * 3) / 4);
      if (estimatedBytes > CONTENT_FILE_WARN_BYTES) {
        log.warn(
          "content-part file payload exceeds the inline size guideline — it is persisted in history and re-sent on every subsequent model call",
          { estimatedBytes, mediaType, toolName, warnBytes: CONTENT_FILE_WARN_BYTES },
        );
      }
    }
    return "filename" in part
      ? { type: "file", data, mediaType, filename }
      : { type: "file", data, mediaType };
  }
  throw invalidDiscriminator(["text", "file"], `${path}.type`);
}

function normalizeFileData(
  data: unknown,
  path: string,
  allowSandboxUrls?: boolean,
): Extract<ToolModelOutputValuePart, { readonly type: "file" }>["data"] {
  const isBin = (v: unknown) => v instanceof Uint8Array || v instanceof ArrayBuffer;
  const tagged =
    data !== null && typeof data === "object"
      ? (data as { readonly data?: unknown }).data
      : undefined;
  if (isBin(data) || isBin(tagged)) {
    throw new TypeError(
      "Expected file content part data to be a base64 string, received raw bytes. Base64-encode binary payloads before returning them from toModelOutput.",
    );
  }
  if (!isObject(data)) throw invalidInput("object", data, path);
  if (typeof data.type === "string" && UNSUPPORTED_FILE_DATA_TAGS.has(data.type)) {
    throw new TypeError(
      `File content part data tag "${data.type}" is not supported yet; use { type: "data" } with a base64 string or { type: "url" } with an https: URL.`,
    );
  }
  if (data.type === "data") return { type: "data", data: expectString(data.data, `${path}.data`) };
  if (data.type === "url") {
    const raw = expectString(data.url, `${path}.url`);
    const url = URL.canParse(raw) ? new URL(raw) : undefined;
    if (url?.protocol !== "https:" && !(allowSandboxUrls && url?.protocol === "eve-sandbox:")) {
      throw new TypeError(
        `Expected file content part url to be an https: URL, received ${url === undefined ? "a value that is not a URL" : `a ${url.protocol} URL`}.`,
      );
    }
    return { type: "url", url };
  }
  throw invalidDiscriminator(["data", "url"], `${path}.type`);
}

function expectString(value: unknown, path: string): string {
  if (typeof value !== "string") throw invalidInput("string", value, path);
  return value;
}

function invalidInput(expected: string, received: unknown, path?: string): TypeError {
  const actual = received === null ? "null" : Array.isArray(received) ? "array" : typeof received;
  return new TypeError(
    `Invalid input: expected ${expected}, received ${actual}${path === undefined ? "" : ` at "${path}"`}`,
  );
}

function invalidDiscriminator(expected: readonly string[], path: string): TypeError {
  return new TypeError(
    `Invalid discriminator value. Expected ${expected.map((v) => `'${v}'`).join(" | ")} at "${path}"`,
  );
}
