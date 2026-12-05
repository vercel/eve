import type { PlatformDeclaration } from "#platform/declaration.js";
import { createEntities, type Entities } from "#platform/entities.js";
import { defaultProcessPlatform } from "#runtime-env/default-platform.js";

interface ProcessPlatform {
  readonly declaration: PlatformDeclaration<unknown>;
  entities?: Entities;
  pending?: Promise<Entities>;
}

const PROCESS_PLATFORM = Symbol.for("eve.process-platform");

const holder = globalThis as { [PROCESS_PLATFORM]?: ProcessPlatform };

export function selectProcessPlatform(
  declaration: PlatformDeclaration<unknown>,
  entities?: Entities,
): void {
  if (holder[PROCESS_PLATFORM]?.declaration !== declaration || entities !== undefined) {
    holder[PROCESS_PLATFORM] = { declaration, ...(entities !== undefined && { entities }) };
  }
}

function selected(): ProcessPlatform {
  if (holder[PROCESS_PLATFORM] === undefined) {
    const fallback = defaultProcessPlatform();
    if (fallback === undefined) {
      throw new Error(
        "This process has no app and no platform module. Call selectProcessPlatform() before reading the platform.",
      );
    }
    holder[PROCESS_PLATFORM] = { declaration: fallback };
  }
  return holder[PROCESS_PLATFORM];
}

export async function processPlatform(): Promise<Entities> {
  const platform = selected();
  if (platform.entities !== undefined) return platform.entities;
  platform.pending ??= Promise.resolve(platform.declaration.context?.()).then((context) => {
    platform.entities ??= createEntities(platform.declaration, context);
    return platform.entities;
  });
  return await platform.pending;
}

export function processPlatformNow(): Entities {
  const platform = selected();
  if (platform.entities !== undefined) return platform.entities;
  const context = platform.declaration.context?.();
  if (context instanceof Promise) {
    platform.pending ??= context.then((resolved) => {
      platform.entities ??= createEntities(platform.declaration, resolved);
      return platform.entities;
    });
    throw new Error(
      "This process has no app, and its platform's context() is still resolving. Read the platform after it resolves, or start the app.",
    );
  }
  platform.entities = createEntities(platform.declaration, context);
  return platform.entities;
}
