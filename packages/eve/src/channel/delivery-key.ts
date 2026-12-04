import { createHash } from "node:crypto";

export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) =>
    entry !== null && typeof entry === "object" && !Array.isArray(entry)
      ? Object.fromEntries(Object.entries(entry).sort(([left], [right]) => (left < right ? -1 : 1)))
      : entry,
  );
}

export function createDeliveryKeyGenerator(
  prefix: string,
  deliveryScope: readonly string[],
): (targetScope: string) => string {
  const counts = new Map<string, number>();
  return (targetScope: string): string => {
    const callIndex = counts.get(targetScope) ?? 0;
    counts.set(targetScope, callIndex + 1);
    const hash = createHash("sha256")
      .update(canonicalJson([...deliveryScope, targetScope, callIndex]))
      .digest("hex");
    return `${prefix}:${hash}`;
  };
}
