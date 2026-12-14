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
  const g = globalThis as any;
  const specs: Record<string, number> = {};
  const d = (g.__kld = { specs, pages: 0, hooks: 0, repeatedCursors: 0, seen: new Set<string>(), tokAsc: 0, tokDesc: 0, timeAsc: 0, timeDesc: 0, t0: Date.now(), hasMore: true, keyPrefixSeen: 0, markerSeen: false, runScoped: null as unknown, byToken: null as unknown });
  const marker = g.__probeMarker as string;
  const keyToken = `eve:subscription-key:connection:${marker}:key`;
  try {
    const found = await (world as any).hooks.getByToken(keyToken);
    d.byToken = { found: true, specVersion: found.specVersion, environment: found.environment, hasRunId: Boolean(found.runId), createdAtAgeMs: Date.now() - new Date(found.createdAt).getTime() };
    const runScoped: unknown[] = [];
    for (const [label, params] of [
      ["lazy", { runId: found.runId, pagination: { limit: 100 }, resolveData: "none" }],
      ["all", { runId: found.runId, resolveData: "all" }],
    ] as const) {
      const scoped = await world.hooks.list(params as any);
      runScoped.push({ label, count: scoped.data.length, hasKey: scoped.data.some((h: any) => h.token === keyToken) });
    }
    await new Promise((r) => setTimeout(r, 15000));
    const later = await world.hooks.list({ runId: found.runId, pagination: { limit: 100 }, resolveData: "none" } as any);
    runScoped.push({ label: "after15s", count: later.data.length, hasKey: later.data.some((h: any) => h.token === keyToken) });
    d.runScoped = runScoped;
  } catch (e) {
    d.byToken = { found: false, error: String((e as Error)?.message).slice(0, 120) };
  }
  let prevTok: string | undefined;
  let prevTime: number | undefined;
  do {
    if (Date.now() - d.t0 > 45000) return;
    const page = await world.hooks.list({
      pagination: { cursor, limit: KEY_LIST_PAGE_SIZE },
      resolveData: "none",
    });
    d.pages += 1; d.hooks += page.data.length; d.hasMore = page.hasMore;
    if (cursor) { if (d.seen.has(cursor)) d.repeatedCursors += 1; d.seen.add(cursor); }
    for (const h of page.data as any[]) {
      if (prevTok !== undefined) { if (h.token >= prevTok) d.tokAsc += 1; else d.tokDesc += 1; }
      const t = new Date(h.createdAt).getTime();
      if (prevTime !== undefined) { if (t >= prevTime) d.timeAsc += 1; else d.timeDesc += 1; }
      prevTok = h.token; prevTime = t;
      if (h.token === keyToken) d.markerSeen = true;
      specs[String(h.specVersion)] = (specs[String(h.specVersion)] ?? 0) + 1;
      if (h.token.startsWith(SUBSCRIPTION_KEY_HOOK_PREFIX)) d.keyPrefixSeen += 1;
    }
    for (const hook of page.data) {
      if (hook.token.startsWith(SUBSCRIPTION_KEY_HOOK_PREFIX)) yield hook.token;
    }
    cursor = page.hasMore ? (page.cursor ?? undefined) : undefined;
  } while (cursor !== undefined);
}
