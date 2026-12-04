import {
  createMemorySessionStorage,
  historyChunkStoreFromStorage,
  type SessionStorage,
} from "#execution/actors/session-storage.js";
import { storeActors, type StoreActorsOptions } from "#execution/actors/store-actors.js";
import type { Sessions } from "#platform/entities.js";
import {
  defineDurableTool as defineDurableToolInternal,
  isDurableToolDefinition as isDurableToolDefinitionInternal,
  type DefinedDurableTool,
  type DurableToolContext,
  type DurableToolDefinition,
} from "#execution/portable-tools/durable-tool.js";
import {
  definePlatform as definePlatformInternal,
  type PlatformDeclaration,
} from "#platform/declaration.js";
import type {
  Build,
  Compute,
  Deployment,
  Identity,
  ModelCredentials,
  Network,
  Storage,
  Telemetry,
  Triggers,
} from "#platform/entities.js";
import { vercelPlatform, vercelWorldSessions } from "#platform/selection.js";
import { worldSessions } from "#execution/actors/world-sessions.js";

/** Options for `store()`: fencing, polling, and how the platform wakes sessions. */
export interface StoreOptions extends StoreActorsOptions {
  /** Asks the platform to wake an actor now or at `at`; omit it to wake actors in this process. */
  readonly wake?: Sessions["wake"];
}

/** Declares a custom hosting platform for `agent/platform.ts`. */
export const definePlatform: typeof definePlatformInternal = definePlatformInternal;

/** Declares an experimental portable durable tool that runs without `"use workflow"` transforms. */
export const defineDurableTool: typeof defineDurableToolInternal = defineDurableToolInternal;

/** Returns `true` when `value` was created by `defineDurableTool()`. */
export const isDurableToolDefinition: typeof isDurableToolDefinitionInternal =
  isDurableToolDefinitionInternal;

/** Runs sessions on any key-value `SessionStorage` implementation, for `definePlatform({ sessions })`. */
export function store(storage: SessionStorage, options: StoreOptions = {}): Sessions {
  return {
    actors: storeActors(storage, options),
    chunks: historyChunkStoreFromStorage(storage),
    ...(options.wake !== undefined && { wake: options.wake }),
  };
}

/** Runs sessions in this process's memory, for local development and tests. */
export function memory(options?: StoreOptions): Sessions {
  return store(createMemorySessionStorage({ cas: true, subscribe: true }), options);
}

/** Options for `localWorld()`. */
export interface LocalWorldOptions {
  /** Directory holding the local world's database; defaults to `.eve/sessions`. */
  readonly dataDir?: string;
}

/** Runs sessions on the local Workflow world in a directory on disk, for TUIs and embedded apps. */
export function localWorld(options: LocalWorldOptions = {}): Sessions {
  return worldSessions(
    async () => {
      const { createWorld } = await import("#compiled/@workflow/world-local/index.js");
      return createWorld({ dataDir: options.dataDir ?? ".eve/sessions" });
    },
    { deploymentId: "local" },
  );
}

/** Runs sessions on the deployment's Vercel Workflow world without Workflow replay. */
export function vercelWorld(): Sessions {
  return vercelWorldSessions();
}

/** Built-in Vercel platform declaration. */
export const vercel: PlatformDeclaration = vercelPlatform;

export type {
  Build,
  Compute,
  DefinedDurableTool,
  Deployment,
  DurableToolContext,
  DurableToolDefinition,
  Identity,
  ModelCredentials,
  Network,
  PlatformDeclaration,
  Sessions,
  SessionStorage,
  Storage,
  StoreActorsOptions,
  Telemetry,
  Triggers,
};
