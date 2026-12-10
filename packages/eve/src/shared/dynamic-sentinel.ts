export const DYNAMIC_SENTINEL: unique symbol = Symbol.for("eve.dynamic");

export function hasDynamicSentinel(value: unknown): boolean {
  return typeof value === "object" && value !== null && DYNAMIC_SENTINEL in value;
}
