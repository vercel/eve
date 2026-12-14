import { createLogger, logError } from "#context/logging.js";
import { getWorld } from "#hosts/workflow/runtime/runtime.js";
import { SUBSCRIPTION_KEY_HOOK_PREFIX } from "#runtime/subscriptions/state.js";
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

const KEY_LIST_PAGE_SIZE = 100;

/**
 * The token of every subscription key hook alive in the Workflow backend, read page by page without
 * hook payloads. An index that starts empty, or lost its data, seeds itself from this before it
 * reports ready.
 */
export async function* listSubscriptionKeyTokens(): AsyncGenerator<string> {
  const world = await getWorld();
  let cursor: string | undefined;
  const dbg = ((globalThis as any).__keyListDebug = { pages: 0, scanned: 0, hasMore: false, lastMs: 0 });
  do {
    const t0 = Date.now();
    const page = await world.hooks.list({
      pagination: { cursor, limit: KEY_LIST_PAGE_SIZE },
      resolveData: "none",
    });
    dbg.pages += 1;
    dbg.scanned += page.data.length;
    dbg.hasMore = page.hasMore;
    dbg.lastMs = Date.now() - t0;
    for (const hook of page.data) {
      if (hook.token.startsWith(SUBSCRIPTION_KEY_HOOK_PREFIX)) yield hook.token;
    }
    cursor = page.hasMore ? (page.cursor ?? undefined) : undefined;
  } while (cursor !== undefined);
}
