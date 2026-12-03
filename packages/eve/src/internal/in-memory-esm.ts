import { randomUUID } from "node:crypto";
import * as nodeModule from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { eveGlobal } from "#shared/eve-global.js";

interface InMemoryEsmState {
  readonly entries: Map<string, string>;
  registered: boolean;
}

function getState(): InMemoryEsmState {
  return eveGlobal<InMemoryEsmState>("eve.in-memory-esm", () => ({
    entries: new Map(),
    registered: false,
  }));
}

function ensureHooksRegistered(state: InMemoryEsmState): boolean {
  if (state.registered) return true;
  const registerHooks = Reflect.get(nodeModule, "registerHooks");
  if (typeof registerHooks !== "function") return false;
  (
    registerHooks as (hooks: {
      resolve: (
        specifier: string,
        context: { parentURL?: string },
        nextResolve: (specifier: string, context: { parentURL?: string }) => unknown,
      ) => unknown;
      load: (
        url: string,
        context: unknown,
        nextLoad: (url: string, context: unknown) => unknown,
      ) => unknown;
    }) => void
  )({
    resolve(specifier, context, nextResolve) {
      if (state.entries.has(specifier)) {
        return { format: "module", shortCircuit: true, url: specifier };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      const code = state.entries.get(url);
      if (code !== undefined) {
        return { format: "module", shortCircuit: true, source: code };
      }
      return nextLoad(url, context);
    },
  });
  state.registered = true;
  return true;
}

export function supportsInMemoryEsm(): boolean {
  if (process.env.VITEST !== undefined) return false;
  return ensureHooksRegistered(getState());
}

export async function importInMemoryEsm(input: {
  readonly code: string;
  readonly parentPath: string;
}): Promise<Record<string, unknown>> {
  const state = getState();
  if (!ensureHooksRegistered(state)) {
    throw new Error("In-memory ESM loading requires Node's module.registerHooks().");
  }
  const url = pathToFileURL(join(dirname(input.parentPath), `.__eve_mem_${randomUUID()}.mjs`)).href;
  state.entries.set(url, input.code);
  try {
    return (await import(url)) as Record<string, unknown>;
  } finally {
    state.entries.delete(url);
  }
}
