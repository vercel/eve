import {
  defineDynamic as defineDynamicDefinition,
  type DefineDynamic,
} from "#dynamic/definition.js";

import type { DynamicToolEntry } from "#tools/definition.js";

export type { DynamicToolEntry };
/** A map of dynamic tools, named by key. */
export type DynamicToolSet = Readonly<Record<string, DynamicToolEntry>>;

/** What a dynamic tool resolver returns: one tool, a map of them, or `null`. */
export type DynamicToolResult = DynamicToolEntry | DynamicToolSet | null;

/** `defineDynamic()` for `agent/tools/`: returns one tool, a map of them, or `null`. */
export const defineDynamic = defineDynamicDefinition as DefineDynamic<DynamicToolResult>;

export { isBrandedToolEntry, TOOL_BRAND } from "#shared/dynamic-sentinel.js";
