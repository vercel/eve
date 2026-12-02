import { type AlsContext, ContextContainer, contextStorage } from "#context/container.js";
import { ContextKey } from "#context/key.js";

const InProcessCompileKey = new ContextKey<boolean>("eve.in-process-compile");

export function isInProcessCompile(): boolean {
  return contextStorage.getStore()?.get(InProcessCompileKey) === true;
}

export function runWithInProcessCompile<T>(fn: () => T): T {
  const current = contextStorage.getStore();
  if (current === undefined) {
    const container = new ContextContainer();
    container.setVirtualContext(InProcessCompileKey, true);
    return contextStorage.run(container, fn);
  }
  const scoped: AlsContext = {
    get localDevRequest() {
      return current.localDevRequest;
    },
    delete: (key) => current.delete(key),
    ensure: (key, initial) => current.ensure(key, initial),
    entries: () => current.entries(),
    get: <V>(key: ContextKey<V>): V | undefined =>
      key.name === InProcessCompileKey.name ? (true as V) : current.get(key),
    has: (key) => key.name === InProcessCompileKey.name || current.has(key),
    require: <V>(key: ContextKey<V>): V =>
      key.name === InProcessCompileKey.name ? (true as V) : current.require(key),
    set: (key, value) => current.set(key, value),
    setVirtualContext: (key, value) => current.setVirtualContext(key, value),
  };
  return contextStorage.run(scoped, fn);
}
