import { contextScopeValue, withContextScopeValue } from "#context/container.js";

export type ScopedFetchHandler = (
  input: string | URL | Request,
  init?: RequestInit,
  fallback?: typeof globalThis.fetch,
) => Promise<Response> | Response;

const TEST_FETCH_KEY = Symbol.for("eve.testing.scopedFetch");
let installed = false;
let nativeFetch: typeof globalThis.fetch | undefined;

function ensureInstalled(): typeof globalThis.fetch {
  if (!installed) {
    nativeFetch = globalThis.fetch;
    const baseFetch = nativeFetch;
    const dispatcher: typeof globalThis.fetch = Object.assign(
      (input: string | URL | Request, init?: RequestInit) => {
        const handler = contextScopeValue<ScopedFetchHandler>(TEST_FETCH_KEY);
        return handler ? Promise.resolve(handler(input, init, baseFetch)) : baseFetch(input, init);
      },
      baseFetch,
    );
    globalThis.fetch = dispatcher;
    installed = true;
  }
  return nativeFetch!;
}

export function withTestFetch<T>(handler: ScopedFetchHandler, fn: () => T): T {
  ensureInstalled();
  return withContextScopeValue(TEST_FETCH_KEY, handler, fn);
}

export function uninstallTestFetch(): void {
  if (installed && nativeFetch !== undefined) {
    globalThis.fetch = nativeFetch;
    installed = false;
    nativeFetch = undefined;
  }
}
