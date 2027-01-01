import { DefinitionFailedError } from "#shared/definition-error.js";
import { isBrandedToolEntry } from "#shared/dynamic-sentinel.js";
import { isEveModelMessage } from "#shared/eve-message.js";
import { isObject } from "#shared/guards.js";
import type { HarnessRequest } from "#shared/harness-definition.js";
import {
  normalizeInstructionsInput,
  type InstructionBlock,
  type InstructionsInput,
} from "#shared/instructions.js";

function fail(label: string, message: string): never {
  throw new DefinitionFailedError(label, new Error(`Harness request layer "${label}" ${message}`));
}
function failField(label: string, field: string, msg: string): never {
  fail(label, `field "${field}" ${msg}`);
}
function mustBe(label: string, field: string, expected: string): never {
  failField(label, field, `must be ${expected}.`);
}
const MAX_TIMEOUT_MS = 2_147_483_647;

export function validateToolChoiceAndTimeout(
  toolChoice: unknown,
  timeout: unknown,
  tools: Readonly<Record<string, unknown>> | undefined,
  label: string,
): void {
  if (toolChoice !== undefined) {
    const toolRecord = tools ?? {};
    if (typeof toolChoice === "string") {
      if (toolChoice !== "auto" && toolChoice !== "none" && toolChoice !== "required") {
        mustBe(label, "toolChoice", '"auto", "none", "required", or { tool: string }');
      }
      if (
        toolChoice === "required" &&
        Object.values(toolRecord).every((entry) => entry === undefined)
      ) {
        failField(label, "toolChoice", '"required" cannot be used when request.tools is empty.');
      }
    } else if (
      !isObject(toolChoice) ||
      typeof toolChoice.tool !== "string" ||
      toolChoice.tool.length === 0
    ) {
      mustBe(label, "toolChoice", '"auto", "none", "required", or { tool: string }');
    } else if (
      !Object.hasOwn(toolRecord, toolChoice.tool) ||
      toolRecord[toolChoice.tool] === undefined
    ) {
      failField(label, "toolChoice", `tool "${toolChoice.tool}" is not present in request.tools.`);
    }
  }
  if (timeout !== undefined) {
    if (!isObject(timeout)) {
      mustBe(label, "timeout", "an object with optional firstChunkMs, chunkMs, and totalMs");
    }
    for (const field of ["firstChunkMs", "chunkMs", "totalMs"] as const) {
      const ms = timeout[field];
      if (
        ms !== undefined &&
        (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0 || ms > MAX_TIMEOUT_MS)
      ) {
        mustBe(label, `timeout.${field}`, `a positive finite number at most ${MAX_TIMEOUT_MS}`);
      }
    }
  }
}

const FILE_SOURCE_FIELDS: Readonly<Record<string, string>> = {
  base64: "data",
  blob: "ref",
  url: "url",
};

function fileSourceIssue(source: unknown): [string, string] | undefined {
  if (!isObject(source)) return ["source", "an object"];
  const kind = source.kind;
  if (typeof kind === "string" && Object.hasOwn(FILE_SOURCE_FIELDS, kind)) {
    const field = FILE_SOURCE_FIELDS[kind]!;
    return typeof source[field] === "string" ? undefined : [`source.${field}`, "a string"];
  }
  if (kind !== "provider") return ["source.kind", '"base64", "url", "blob", or "provider"'];
  if (!isObject(source.references)) return ["source.references", "an object"];
  for (const [key, ref] of Object.entries(source.references)) {
    if (typeof ref !== "string") return [`source.references.${key}`, "a string"];
  }
}

export function validateMessagePart(
  part: unknown,
  label: string,
  msgIndex: number,
  partIndex: number,
  toolRole: boolean,
  nestedIndex?: number,
): void {
  const at =
    nestedIndex === undefined
      ? `messages[${msgIndex}].content[${partIndex}]`
      : `messages[${msgIndex}].content[${partIndex}].output[${nestedIndex}]`;
  if (!isObject(part)) mustBe(label, at, "a part object");
  const t = part.type;
  if (nestedIndex === undefined && toolRole && t !== "tool-result" && t !== "provider-opaque") {
    mustBe(label, `${at}.type`, '"tool-result" or "provider-opaque" for role "tool"');
  }
  if (nestedIndex !== undefined && t !== "text" && t !== "file" && t !== "provider-opaque") {
    failField(label, `${at}.type`, `is invalid (${String(t)}).`);
  }
  if (t === "text" || t === "reasoning") {
    if (typeof part.text !== "string") mustBe(label, `${at}.text`, "a string");
  } else if (t === "file") {
    if (typeof part.mediaType !== "string") mustBe(label, `${at}.mediaType`, "a string");
    const issue = fileSourceIssue(part.source);
    if (issue) mustBe(label, `${at}.${issue[0]}`, issue[1]);
  } else if (t === "tool-call" || t === "tool-result") {
    if (typeof part.callId !== "string" || typeof part.toolName !== "string") {
      failField(label, at, 'must include string "callId" and "toolName".');
    }
    if (t === "tool-result" && part.outputKind === "content" && Array.isArray(part.output)) {
      part.output.forEach((p, k) => validateMessagePart(p, label, msgIndex, partIndex, false, k));
    }
  } else if (t === "provider-opaque") {
    if (typeof part.provider !== "string") mustBe(label, `${at}.provider`, "a string");
  } else {
    failField(label, `${at}.type`, `is invalid (${String(t)}).`);
  }
}

export function validateHarnessRequest(value: unknown, label: string): HarnessRequest {
  if (!isObject(value)) fail(label, "must return a request object.");
  if (value.model !== undefined) {
    fail(label, 'cannot set "model"; change models in the "model" or "call" stage instead.');
  }
  if (value.instructions === undefined) failField(label, "instructions", "is required.");
  let instructions: readonly InstructionBlock[];
  try {
    instructions = normalizeInstructionsInput(
      value.instructions as InstructionsInput,
      `Harness request layer "${label}" field "instructions"`,
    );
  } catch (error) {
    throw new DefinitionFailedError(label, error);
  }
  if (!Array.isArray(value.messages)) mustBe(label, "messages", "an array");
  value.messages.forEach((msg, i) => {
    if (!isEveModelMessage(msg)) {
      mustBe(label, `messages[${i}]`, "a valid message with role system, user, assistant, or tool");
    }
    const toolRole = msg.role === "tool";
    if (!toolRole && typeof msg.content === "string") return;
    if (!Array.isArray(msg.content)) {
      mustBe(
        label,
        `messages[${i}].content`,
        toolRole ? 'an array of parts for role "tool"' : "a string or an array of parts",
      );
    }
    msg.content.forEach((part, j) => validateMessagePart(part, label, i, j, toolRole));
  });
  if (!isObject(value.tools)) mustBe(label, "tools", "a tool map object");
  for (const [name, tool] of Object.entries(value.tools)) {
    if (tool === undefined) continue;
    if (!isObject(tool)) mustBe(label, `tools.${name}`, "a HarnessTool object");
    if (isBrandedToolEntry(tool) || typeof tool.execute === "function") {
      failField(label, `tools.${name}`, "cannot be an executable defineTool() entry.");
    }
    if (
      typeof tool.name !== "string" ||
      typeof tool.description !== "string" ||
      (tool.visibility !== "direct" && tool.visibility !== "deferred")
    ) {
      failField(label, `tools.${name}`, 'must have string "name", "description", and visibility.');
    }
  }
  const mot = value.maxOutputTokens;
  if (
    mot !== undefined &&
    mot !== null &&
    (typeof mot !== "number" || !Number.isFinite(mot) || mot <= 0)
  ) {
    mustBe(label, "maxOutputTokens", "a positive finite number or null");
  }
  const reasoning = value.reasoning;
  if (reasoning !== undefined && typeof reasoning !== "string" && !isObject(reasoning)) {
    mustBe(label, "reasoning", "a string or object");
  }
  const po = value.providerOptions;
  if (po !== undefined) {
    if (!isObject(po)) mustBe(label, "providerOptions", "an object");
    for (const [ns, opts] of Object.entries(po)) {
      if (opts !== undefined && !isObject(opts))
        mustBe(label, `providerOptions.${ns}`, "an object");
    }
  }
  const hdrs = value.headers;
  if (hdrs !== undefined) {
    if (!isObject(hdrs)) mustBe(label, "headers", "an object of strings");
    for (const [k, v] of Object.entries(hdrs)) {
      if (typeof v !== "string") mustBe(label, `headers.${k}`, "a string");
    }
  }
  const pc = value.promptCache;
  if (pc !== undefined) {
    if (!isObject(pc)) mustBe(label, "promptCache", "an object");
    if (pc.mode !== undefined && pc.mode !== "auto" && pc.mode !== "off") {
      mustBe(label, "promptCache.mode", '"auto" or "off"');
    }
    if (pc.ttl !== undefined && pc.ttl !== "5m" && pc.ttl !== "1h") {
      mustBe(label, "promptCache.ttl", '"5m" or "1h"');
    }
  }
  if (value.allowEmptyStop !== undefined && typeof value.allowEmptyStop !== "boolean") {
    mustBe(label, "allowEmptyStop", "a boolean");
  }
  validateToolChoiceAndTimeout(value.toolChoice, value.timeout, value.tools, label);
  const validated: unknown =
    Array.isArray(value.instructions) &&
    value.instructions.length === instructions.length &&
    value.instructions.every((entry) => typeof entry === "object")
      ? value
      : { ...value, instructions };
  return validated as HarnessRequest;
}
