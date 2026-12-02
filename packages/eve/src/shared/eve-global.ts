export function eveGlobal<T>(key: `eve.${string}`, init: () => T): T {
  return ((globalThis as Record<symbol, T | undefined>)[Symbol.for(key)] ??= init());
}
