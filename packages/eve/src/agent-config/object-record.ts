export function expectObjectRecord(value: unknown, message: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(message);
  }

  return value as Record<string, unknown>;
}

export function expectFunction<TFunction extends (...args: never[]) => unknown>(
  value: unknown,
  message: string,
): TFunction {
  if (typeof value !== "function") {
    throw new Error(message);
  }

  return value as TFunction;
}

export function expectOnlyKnownKeys(
  record: Record<string, unknown>,
  knownKeys: readonly string[],
  message: string,
): void {
  const knownKeySet = new Set(knownKeys);

  for (const key of Object.keys(record)) {
    if (!knownKeySet.has(key)) {
      throw new Error(`${message} Unknown key "${key}".`);
    }
  }
}
