const EVE_GLOBALS_KEY = "__eve_globals__" as const;

type EveGlobalHost = typeof globalThis & {
  [EVE_GLOBALS_KEY]?: Map<string, unknown>;
};

export function eveGlobalRegistry(): Map<string, unknown> {
  const host = globalThis as EveGlobalHost;
  return (host[EVE_GLOBALS_KEY] ??= new Map());
}

export function eveGlobal<T>(key: `eve.${string}`, init: () => T): T {
  const map = eveGlobalRegistry();
  if (map.has(key)) return map.get(key) as T;
  const value = init();
  map.set(key, value);
  return value;
}
