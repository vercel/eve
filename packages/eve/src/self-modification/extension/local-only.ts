import { defineDynamic } from "#dynamic/definition.js";

import { resolveSelfModificationConfig } from "../config.js";
import { isLocalSelfModificationEnabled } from "../mode.js";
import selfModification from "./extension.js";

export function defineLocalOnlyDynamic<T>(definition: T | (() => T)) {
  return defineDynamic(() => {
    if (!isLocalSelfModificationEnabled(resolveSelfModificationConfig(selfModification.config))) {
      return null;
    }
    return typeof definition === "function" ? (definition as () => T)() : definition;
  });
}
