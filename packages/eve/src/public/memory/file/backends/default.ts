import { currentApp } from "#context/app.js";
import { isEveDevEnvironment } from "#internal/application/dev-environment.js";
import { defaultDocumentBackend } from "#platform/document-store.js";
import type { Entities } from "#platform/entities.js";
import type { MemoryDocumentBackend } from "#public/memory/file/backend.js";
import { inMemory } from "#public/memory/file/backends/in-memory.js";

const DEVELOPMENT_BACKEND = inMemory();

export function defaultFileMemoryBackend(): MemoryDocumentBackend {
  const cachedByPlatform = new WeakMap<Entities, MemoryDocumentBackend>();
  const resolve = (): MemoryDocumentBackend => {
    const platform = currentApp().platform;
    let resolved = cachedByPlatform.get(platform);
    if (resolved === undefined) {
      resolved = selectDefaultFileMemoryBackend(platform);
      cachedByPlatform.set(platform, resolved);
    }
    return resolved;
  };
  return {
    read: (input) => resolve().read(input),
    write: (input) => resolve().write(input),
  };
}

function selectDefaultFileMemoryBackend(platform: Entities): MemoryDocumentBackend {
  const platformBackend = defaultDocumentBackend(platform);
  if (platformBackend !== undefined) return platformBackend;
  if (isEveDevEnvironment()) return DEVELOPMENT_BACKEND;
  throw new Error(
    "fileMemory() requires an explicit backend outside Vercel and eve dev. Pass fileMemory({ backend }).",
  );
}
