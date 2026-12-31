import {
  loadDefaultLocalWorld,
  loadDefaultVercelWorldWithChannel,
  type OpenEventsChannelFn,
} from "#hosts/workflow/default-world-modules.js";
import type { WorldPort } from "#hosts/world/world-port.js";
import { isVercelEnvironment } from "#shared/vercel-environment.js";
import { eveGlobal } from "#shared/eve-global.js";

function normalizeDir(dir: string): string {
  const cwd = globalThis.process?.cwd?.() ?? "";
  const slashed = dir.replaceAll("\\", "/");
  const absolute =
    slashed.startsWith("/") || /^[A-Za-z]:\//.test(slashed) ? slashed : `${cwd}/${slashed}`;
  const parts: string[] = [];
  for (const part of absolute.replaceAll("\\", "/").split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return /^[A-Za-z]:$/.test(parts[0] ?? "") ? parts.join("/") : `/${parts.join("/")}`;
}

interface LocalWorldSlot {
  readonly promise: Promise<WorldPort>;
  refs: number;
}

export interface AcquiredWorld {
  readonly openEventsChannel?: OpenEventsChannelFn;
  readonly world: WorldPort;
  release(): Promise<void>;
}

export function cachedLocalWorld<T>(dataDir: string, create: () => T): T {
  const worlds = eveGlobal("eve.local-worlds", () => new Map<string, unknown>());
  const key = normalizeDir(dataDir);
  if (!worlds.has(key)) worlds.set(key, create());
  return worlds.get(key) as T;
}

export async function acquireDefaultWorld(
  options: { readonly dataDir?: string } = {},
): Promise<AcquiredWorld> {
  const env = globalThis.process?.env;
  const useVercel =
    env?.WORKFLOW_TARGET_WORLD === "vercel" ||
    (isVercelEnvironment(env) && env?.WORKFLOW_TARGET_WORLD !== "local");

  if (useVercel) {
    const cached = eveGlobal("eve.vercel-world", () => ({
      promise: undefined as
        | Promise<{ readonly openEventsChannel?: OpenEventsChannelFn; readonly world: WorldPort }>
        | undefined,
    }));
    cached.promise ??= loadDefaultVercelWorldWithChannel();
    const { openEventsChannel, world } = await cached.promise;
    return {
      ...(openEventsChannel !== undefined && { openEventsChannel }),
      async release() {},
      world,
    };
  }

  const dataDir = options.dataDir ?? env?.WORKFLOW_LOCAL_DATA_DIR ?? ".eve/world-data";
  const slots = eveGlobal("eve.local-world-slots", () => new Map<string, LocalWorldSlot>());
  const worlds = eveGlobal("eve.local-worlds", () => new Map<string, unknown>());
  const key = normalizeDir(dataDir);
  let slot = slots.get(key);
  if (slot === undefined) {
    const created: LocalWorldSlot = {
      promise: loadDefaultLocalWorld(dataDir).then((world) =>
        cachedLocalWorld(dataDir, () => world),
      ),
      refs: 0,
    };
    created.promise.catch(() => {
      if (slots.get(key) === created) slots.delete(key);
    });
    slots.set(key, created);
    slot = created;
  }
  slot.refs += 1;
  let world: WorldPort;
  try {
    world = await slot.promise;
  } catch (error) {
    slot.refs = Math.max(0, slot.refs - 1);
    if (slot.refs === 0 && slots.get(key) === slot) {
      slots.delete(key);
      worlds.delete(key);
    }
    throw error;
  }

  let released = false;
  return {
    async release() {
      if (released) return;
      released = true;
      slot.refs = Math.max(0, slot.refs - 1);
      if (slot.refs === 0 && slots.get(key) === slot) {
        slots.delete(key);
        worlds.delete(key);
        await world.close?.();
      }
    },
    world,
  };
}
