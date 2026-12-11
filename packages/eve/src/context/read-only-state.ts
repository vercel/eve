import { contextScopeValue, withContextScopeValue } from "#context/container.js";

const READ_ONLY_STATE = Symbol.for("eve.readOnlyState");

export function runInReadOnlyState<T>(fn: () => T): T {
  return withContextScopeValue(READ_ONLY_STATE, true, fn);
}

export function isInReadOnlyState(): boolean {
  return contextScopeValue(READ_ONLY_STATE) === true;
}
