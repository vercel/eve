import { createHash } from "node:crypto";

import type { JsonValue } from "#shared/json.js";

export const MEMOS_CAP = 4 * 1024 * 1024;

export function memoBytes(result: JsonValue): number {
  return Buffer.byteLength(JSON.stringify(result));
}

export function canonicalJson(value: JsonValue): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Readonly<Record<string, JsonValue>>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key]!)}`)
    .join(",")}}`;
}

export function digestOf(value: JsonValue): string {
  return createHash("sha256").update(canonicalJson(value)).digest("base64url").slice(0, 22);
}

export function declarationVersionFor(declaration: JsonValue | undefined): string {
  return digestOf(declaration ?? null);
}

export function overrideDeclarationVersion(
  baseVersion: string | undefined,
  override: Readonly<Record<string, JsonValue>>,
): string {
  return digestOf({ base: baseVersion ?? null, ...override });
}
