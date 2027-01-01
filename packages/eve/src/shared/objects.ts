import { isPlainRecord } from "#shared/guards.js";

export function definedFields<T extends object>(obj: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out as T;
}

export function mergeObjects(
  base: Readonly<Record<string, unknown>>,
  overrides: Readonly<Record<string, unknown>> | undefined,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...base, ...overrides };

  for (const [key, overrideValue] of Object.entries(overrides ?? {})) {
    const baseValue = base[key];
    if (isPlainRecord(baseValue) && isPlainRecord(overrideValue)) {
      merged[key] = mergeObjects(baseValue, overrideValue);
    }
  }

  return merged;
}
