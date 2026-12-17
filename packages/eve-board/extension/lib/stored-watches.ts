import { BOARD_TAIL_LIMIT, BOARD_TEXT_LIMIT, type BoardClient } from "./client.ts";
import type { BoardStoredWatch, BoardTenant, BoardWatchStore } from "./tenancy.ts";
import {
  assertWatchId,
  heldRegistration,
  MAX_WATCHES,
  tooManyWatches,
  writeRegistration,
  type BoardWatch,
  type BoardWatchAction,
} from "./watches.ts";

export interface StoredWatchScope {
  readonly client: BoardClient;
  readonly owner: string;
  readonly profile?: string;
  readonly routeBase?: string;
  readonly store: BoardWatchStore;
  readonly tenant: BoardTenant;
}

async function exclusively<T>(scope: StoredWatchScope, run: () => Promise<T>): Promise<T> {
  return await scope.store.withLock(scope.tenant, run);
}

function ownedBy(scope: StoredWatchScope, watch: BoardStoredWatch | undefined, verb: string) {
  if (watch !== undefined && watch.owner !== scope.owner) {
    throw new Error(`Board watch ${watch.id} belongs to another caller, so you can't ${verb} it.`);
  }
}

async function register(scope: StoredWatchScope, id: string, tail: string | undefined) {
  await writeRegistration({
    client: scope.client,
    routeBase: scope.routeBase,
    change(watch) {
      if (tail === undefined) {
        const had = watch[id] !== undefined;
        delete watch[id];
        return had;
      }
      if (watch[id] === undefined && Object.keys(watch).length >= MAX_WATCHES) {
        throw tooManyWatches();
      }
      if (watch[id]?.tail === tail) return false;
      watch[id] = { tail };
      return true;
    },
  });
}

export async function saveStoredWatch(
  scope: StoredWatchScope,
  input: {
    readonly id: string;
    readonly tail: string;
    readonly instructions: string;
    readonly action: BoardWatchAction;
    readonly mustExist: boolean;
  },
): Promise<BoardWatch> {
  const { id, tail, instructions, action } = input;
  assertWatchId(id);
  if (instructions.length > BOARD_TEXT_LIMIT) {
    throw new Error(
      `These watch instructions are too long to store: shorten them by ${instructions.length - BOARD_TEXT_LIMIT} characters.`,
    );
  }
  if (tail.length > BOARD_TAIL_LIMIT) {
    throw new Error(
      `This watch's filters are too long for the board: shorten them by ${tail.length - BOARD_TAIL_LIMIT} characters.`,
    );
  }
  return await exclusively(scope, async () => {
    const { store, tenant } = scope;
    const existing = await store.get(tenant, id);
    ownedBy(scope, existing, "change");
    if (existing === undefined && input.mustExist) {
      throw new Error(
        `Board watch ${id} doesn't exist on this board. Omit \`id\` to create a new watch, or call \`watches\` to list existing ones.`,
      );
    }
    await store.put(tenant, {
      action,
      id,
      instructions,
      owner: scope.owner,
      ...(scope.profile !== undefined && { profile: scope.profile }),
      tail,
    });
    try {
      await register(scope, id, tail);
    } catch (error) {
      await (existing === undefined ? store.delete(tenant, id) : store.put(tenant, existing)).catch(
        () => undefined,
      );
      throw error;
    }
    return { action, id, instructions, tail };
  });
}

export async function listStoredWatches(
  scope: StoredWatchScope,
  details: boolean,
): Promise<BoardWatch[]> {
  const [rows, held] = await Promise.all([
    scope.store.list(scope.tenant),
    heldRegistration(scope.client),
  ]);
  return rows
    .filter((row) => row.owner === scope.owner)
    .map((row): BoardWatch => {
      const base = details
        ? { action: row.action, id: row.id, instructions: row.instructions, tail: row.tail }
        : { id: row.id, tail: row.tail };
      return held?.watch[row.id] === undefined
        ? {
            ...base,
            problem: `Board watch ${row.id} isn't registered on the board, so it never fires. Remove it with unwatch and create it again.`,
          }
        : base;
    });
}

export async function removeStoredWatch(
  scope: StoredWatchScope,
  id: string,
): Promise<{ readonly id: string; readonly removed: boolean }> {
  assertWatchId(id);
  return await exclusively(scope, async () => {
    const { store, tenant } = scope;
    const existing = await store.get(tenant, id);
    ownedBy(scope, existing, "remove");
    await register(scope, id, undefined);
    if (existing !== undefined) await store.delete(tenant, id);
    return { id, removed: existing !== undefined };
  });
}
