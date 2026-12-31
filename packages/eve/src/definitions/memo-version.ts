import { utf8ByteLength } from "#shared/bytes.js";
import type { JsonValue } from "#shared/json.js";
import { sha256Base64Url } from "#shared/sha256.js";

export const MEMOS_CAP = 4 * 1024 * 1024;

export function memoBytes(result: JsonValue): number {
  return utf8ByteLength(JSON.stringify(result));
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
  return sha256Base64Url(canonicalJson(value)).slice(0, 22);
}

export function digestCanonicalList(items: readonly string[]): string {
  return sha256Base64Url(`[${items.join(",")}]`).slice(0, 22);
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
