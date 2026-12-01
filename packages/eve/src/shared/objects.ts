import { isPlainRecord } from "#shared/guards.js";

export function compact<T>(value: { readonly [K in keyof T]: T[K] | undefined }): T {
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined),
  ) as T;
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
