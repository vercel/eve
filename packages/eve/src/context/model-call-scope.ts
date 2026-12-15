import { contextScopeValue, withContextScopeValue } from "#context/container.js";

const MODEL_CALL = Symbol.for("eve.modelCall");

export function withModelCall<T>(fn: () => T): T {
  return withContextScopeValue(MODEL_CALL, true, fn);
}

export function isInModelCallScope(): boolean {
  return contextScopeValue(MODEL_CALL) === true;
}
