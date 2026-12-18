import { isProxy } from "node:util/types";

export function canonicalInput(input: unknown): string | undefined {
  let remaining = 65_536;
  const seen = new WeakSet<object>();
  function visit(value: unknown, depth: number): string | undefined {
    if (depth > 32 || --remaining < 0) return;
    if (value === null || typeof value === "boolean") return JSON.stringify(value);
    if (typeof value === "string") {
      remaining -= value.length;
      return remaining >= 0 ? JSON.stringify(value) : undefined;
    }
    if (typeof value === "number")
      return Number.isFinite(value) && !Object.is(value, -0) ? String(value) : undefined;
    if (typeof value !== "object" || isProxy(value) || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      if (Object.getPrototypeOf(value) !== Array.prototype) return;
      const keys = Reflect.ownKeys(value);
      if (keys.pop() !== "length" || keys.length !== value.length) return;
      const items: string[] = [];
      for (let index = 0; index < value.length; index++) {
        const property = Object.getOwnPropertyDescriptor(value, String(index));
        if (!property?.enumerable || !("value" in property)) return;
        const item = visit(property.value, depth + 1);
        if (item === undefined) return;
        items.push(item);
      }
      return `[${items.join(",")}]`;
    }
    if (Object.getPrototypeOf(value) !== Object.prototype) return;
    const keys = Reflect.ownKeys(value);
    if (keys.length > remaining) return;
    const names: string[] = [];
    for (const key of keys) {
      if (typeof key !== "string" || key.length > remaining) return;
      remaining -= key.length;
      names.push(key);
    }
    names.sort();
    const entries: string[] = [];
    for (const key of names) {
      const property = Object.getOwnPropertyDescriptor(value, key);
      if (!property?.enumerable || !("value" in property)) return;
      const entry = visit(property.value, depth + 1);
      if (entry === undefined) return;
      entries.push(`${JSON.stringify(key)}:${entry}`);
    }
    return `{${entries.join(",")}}`;
  }
  return visit(input, 0);
}
