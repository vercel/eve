import { createLogger, logError } from "#internal/logging.js";
import { eveGlobal } from "#shared/eve-global.js";

const log = createLogger("runtime.subscriptions");

/**
 * A shared record of which subscription key hooks are alive, so an event for a key nobody holds is
 * dropped without a hook lookup against the Workflow backend. Every method must be safe to call
 * from any container: `add` has to be visible to `filterActive` everywhere before it resolves.
 */
export interface SubscriptionKeyIndex {
  /** Whether `filterActive` can answer for every live key. While `false`, events use the hook lookup. */
  isReady(): Promise<boolean>;
  add(token: string): Promise<void>;
  remove(token: string): Promise<void>;
  /** The subset of `tokens` that are in the index. */
  filterActive(tokens: readonly string[]): Promise<readonly string[]>;
}

const installed = (): { index?: SubscriptionKeyIndex } =>
  eveGlobal("eve.subscription-key-index", () => ({}));

/**
 * Installs the index for this process, or removes it with `undefined`. Call it before the first
 * request, from a module that every route and step bundle loads, such as an instrumentation file.
 */
export function setSubscriptionKeyIndex(index: SubscriptionKeyIndex | undefined): void {
  installed().index = index;
}

export function getSubscriptionKeyIndex(): SubscriptionKeyIndex | undefined {
  return installed().index;
}

export async function indexedActiveKeys(
  candidates: readonly string[],
): Promise<readonly string[] | undefined> {
  const index = getSubscriptionKeyIndex();
  if (index === undefined) return undefined;
  try {
    if (!(await index.isReady())) return undefined;
    return await index.filterActive(candidates);
  } catch (error) {
    logError(log, "The subscription key index failed; looking each key up in Workflow", error);
    return undefined;
  }
}
