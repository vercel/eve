import { contextScopeValue, withContextScopeValue } from "#context/container.js";

export type ScopedFetchHandler = (
  input: string | URL | Request,
  init?: RequestInit,
  fallback?: typeof globalThis.fetch,
) => Promise<Response> | Response;

const TEST_FETCH_KEY = Symbol.for("eve.testing.scopedFetch");
let activeDispatcher: typeof globalThis.fetch | undefined;
let nativeFetch: typeof globalThis.fetch | undefined;

function ensureInstalled(): typeof globalThis.fetch {
  if (activeDispatcher === undefined || globalThis.fetch !== activeDispatcher) {
    const baseFetch = globalThis.fetch;
    nativeFetch = baseFetch;
    const dispatcher: typeof globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const handler = contextScopeValue<ScopedFetchHandler>(TEST_FETCH_KEY);
        return handler ? await handler(input, init, baseFetch) : await baseFetch(input, init);
      },
      baseFetch,
    );
    activeDispatcher = dispatcher;
    globalThis.fetch = dispatcher;
  }
  return nativeFetch!;
}

export function withTestFetch<T>(handler: ScopedFetchHandler, fn: () => T): T {
  ensureInstalled();
  return withContextScopeValue(TEST_FETCH_KEY, handler, fn);
}

export function uninstallTestFetch(): void {
  if (activeDispatcher !== undefined && globalThis.fetch === activeDispatcher && nativeFetch) {
    globalThis.fetch = nativeFetch;
  }
  activeDispatcher = undefined;
  nativeFetch = undefined;
}
