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

function failRequest(label: string, message: string): never {
  throw new DefinitionFailedError(label, new Error(`Harness request layer "${label}" ${message}`));
}

function failField(label: string, field: string, msg: string): never {
  failRequest(label, `field "${field}" ${msg}`);
}

const FILE_SOURCE_FIELDS: Readonly<Record<string, string>> = {
  base64: "data",
  blob: "ref",
  url: "url",
};

function fileSourceIssue(source: unknown): [field: string, expected: string] | undefined {
  if (!isObject(source)) return ["source", "an object"];
  if (typeof source.kind === "string" && Object.hasOwn(FILE_SOURCE_FIELDS, source.kind)) {
    const field = FILE_SOURCE_FIELDS[source.kind]!;
    return typeof source[field] === "string" ? undefined : [`source.${field}`, "a string"];
  }
  if (source.kind !== "provider") return ["source.kind", '"base64", "url", "blob", or "provider"'];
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
  if (!isObject(part)) failField(label, at, "must be a part object.");
  if (
    nestedIndex === undefined &&
    toolRole &&
    part.type !== "tool-result" &&
    part.type !== "provider-opaque"
  ) {
    failField(label, `${at}.type`, 'must be "tool-result" or "provider-opaque" for role "tool".');
  }
  if (
    nestedIndex !== undefined &&
    part.type !== "text" &&
    part.type !== "file" &&
    part.type !== "provider-opaque"
  ) {
    failField(label, `${at}.type`, `is invalid (${String(part.type)}).`);
  }
  switch (part.type) {
    case "text":
    case "reasoning":
      if (typeof part.text !== "string") failField(label, `${at}.text`, "must be a string.");
      return;
    case "file": {
      if (typeof part.mediaType !== "string") {
        failField(label, `${at}.mediaType`, "must be a string.");
      }
      const issue = fileSourceIssue(part.source);
      if (issue !== undefined) failField(label, `${at}.${issue[0]}`, `must be ${issue[1]}.`);
      return;
    }
    case "tool-call":
    case "tool-result":
      if (typeof part.callId !== "string" || typeof part.toolName !== "string") {
        failField(label, at, 'must include string "callId" and "toolName".');
      }
      if (
        part.type === "tool-result" &&
        part.outputKind === "content" &&
        Array.isArray(part.output)
      ) {
        for (let k = 0; k < part.output.length; k += 1) {
          validateMessagePart(part.output[k], label, msgIndex, partIndex, false, k);
        }
      }
      return;
    case "provider-opaque":
      if (typeof part.provider !== "string") {
        failField(label, `${at}.provider`, "must be a string.");
      }
      return;
    default:
      failField(label, `${at}.type`, `is invalid (${String(part.type)}).`);
  }
}

export function validateHarnessRequest(value: unknown, label: string): HarnessRequest {
  if (!isObject(value)) failRequest(label, "must return a request object.");
  if ("model" in value && value.model !== undefined) {
    failRequest(label, 'cannot set "model"; change models in the "model" or "call" stage instead.');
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
  if (!Array.isArray(value.messages)) failField(label, "messages", "must be an array.");
  for (let i = 0; i < value.messages.length; i += 1) {
    const msg = value.messages[i];
    if (!isEveModelMessage(msg)) {
      failField(
        label,
        `messages[${i}]`,
        "must be a valid message with role system, user, assistant, or tool.",
      );
    }
    if (msg.role !== "tool" && typeof msg.content === "string") continue;
    if (!Array.isArray(msg.content)) {
      failField(
        label,
        `messages[${i}].content`,
        msg.role === "tool"
          ? 'must be an array of parts for role "tool".'
          : "must be a string or an array of parts.",
      );
    }
    const toolRole = msg.role === "tool";
    for (let j = 0; j < msg.content.length; j += 1) {
      validateMessagePart(msg.content[j], label, i, j, toolRole);
    }
  }
  if (!isObject(value.tools)) failField(label, "tools", "must be a tool map object.");
  for (const [name, tool] of Object.entries(value.tools)) {
    if (tool === undefined) continue;
    if (!isObject(tool)) failField(label, `tools.${name}`, "must be a HarnessTool object.");
    if (isBrandedToolEntry(tool) || typeof tool.execute === "function") {
      failField(label, `tools.${name}`, "cannot be an executable defineTool() entry.");
    }
    if (
      typeof tool.name !== "string" ||
      typeof tool.description !== "string" ||
      typeof tool.deferred !== "boolean"
    ) {
      failField(
        label,
        `tools.${name}`,
        'must have string "name", string "description", and boolean "deferred".',
      );
    }
  }
  if (
    value.maxOutputTokens !== undefined &&
    value.maxOutputTokens !== null &&
    (typeof value.maxOutputTokens !== "number" ||
      !Number.isFinite(value.maxOutputTokens) ||
      value.maxOutputTokens <= 0)
  ) {
    failField(label, "maxOutputTokens", "must be a positive finite number or null.");
  }
  if (
    value.reasoning !== undefined &&
    typeof value.reasoning !== "string" &&
    !isObject(value.reasoning)
  ) {
    failField(label, "reasoning", "must be a string or object.");
  }
  if (value.providerOptions !== undefined) {
    if (!isObject(value.providerOptions)) failField(label, "providerOptions", "must be an object.");
    for (const [ns, opts] of Object.entries(value.providerOptions)) {
      if (opts !== undefined && !isObject(opts)) {
        failField(label, `providerOptions.${ns}`, "must be an object.");
      }
    }
  }
  const validated: unknown =
    Array.isArray(value.instructions) &&
    value.instructions.length === instructions.length &&
    value.instructions.every((entry) => typeof entry === "object")
      ? value
      : { ...value, instructions };
  return validated as HarnessRequest;
}
