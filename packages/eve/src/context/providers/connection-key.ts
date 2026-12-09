import { ContextKey } from "#context/key.js";
import type { ConnectionRegistry } from "#connections/runtime/registry-types.js";

export const ConnectionRegistryKey = new ContextKey<ConnectionRegistry>("eve.connectionRegistry");
