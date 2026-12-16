import { contextScopeValue, withContextScopeValue } from "#context/container.js";

const IN_PROCESS_COMPILE_KEY = Symbol.for("eve.in-process-compile");

export function isInProcessCompile(): boolean {
  return contextScopeValue<boolean>(IN_PROCESS_COMPILE_KEY) === true;
}

export function runWithInProcessCompile<T>(fn: () => T): T {
  return withContextScopeValue(IN_PROCESS_COMPILE_KEY, true, fn);
}
