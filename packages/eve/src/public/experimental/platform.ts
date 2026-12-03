import {
  createMemorySessionStorage,
  historyChunkStoreFromStorage,
  type SessionStorage,
} from "#execution/actors/session-storage.js";
import { storeActors, type StoreActorsOptions } from "#execution/actors/store-actors.js";
import {
  createStoreDurableHost,
  type StoreDurableHostOptions,
} from "#execution/actors/store-durable.js";
import type { Actors } from "#execution/actors/types.js";
import type { DurableHost } from "#execution/hosts.js";
import {
  defineDurableTool as defineDurableToolInternal,
  isDurableToolDefinition as isDurableToolDefinitionInternal,
  type DefinedDurableTool,
  type DurableToolContext,
  type DurableToolDefinition,
} from "#execution/portable-tools/durable-tool.js";
import type { HistoryChunkStore } from "#execution/session/record.js";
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
import { vercelPlatform } from "#platform/selection.js";

/** Durable execution host backed by a `SessionStorage` key-value store. */
export interface StorePlatformHost {
  /** Key-value store backing session records, history chunks, and actors. */
  readonly storage: SessionStorage;
  /** Fenced single-writer actors substrate over `storage`. */
  readonly actors: Actors;
  /** Content-addressed history chunk store over `storage`. */
  readonly chunks: HistoryChunkStore;
  /** Builds a `DurableHost` backed by this store's fenced actors. */
  createDurableHost(options: Omit<StoreDurableHostOptions, "actors">): DurableHost;
}

/** Declares a custom hosting platform for `agent/platform.ts`. */
export const definePlatform: typeof definePlatformInternal = definePlatformInternal;

/** Declares an experimental portable durable tool that runs without `"use workflow"` transforms. */
export const defineDurableTool: typeof defineDurableToolInternal = defineDurableToolInternal;

/** Returns `true` when `value` was created by `defineDurableTool()`. */
export const isDurableToolDefinition: typeof isDurableToolDefinitionInternal =
  isDurableToolDefinitionInternal;

/** Builds a durable host over any key-value `SessionStorage` implementation. */
export function store(storage: SessionStorage, options?: StoreActorsOptions): StorePlatformHost {
  const actors = storeActors(storage, options);
  return {
    storage,
    actors,
    chunks: historyChunkStoreFromStorage(storage),
    createDurableHost(hostOptions) {
      return createStoreDurableHost({ ...hostOptions, actors });
    },
  };
}

/** Builds an in-memory durable host for local development and tests. */
export function memory(options?: StoreActorsOptions): StorePlatformHost {
  return store(createMemorySessionStorage({ cas: true, subscribe: true }), options);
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
  SessionStorage,
  Storage,
  StoreActorsOptions,
  Telemetry,
  Triggers,
};
