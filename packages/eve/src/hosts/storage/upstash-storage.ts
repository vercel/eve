import type { SessionStorage } from "#hosts/fenced/storage.js";

const DEFAULT_KEY_PREFIX = "eve:";
const SCAN_COUNT = 200;
const MAX_SCAN_ITERATIONS = 10_000;
const DELETE_BATCH_SIZE = 100;

export const UPSTASH_CAS_LUA = `local current = redis.call('GET', KEYS[1])
local expected = ARGV[1]
local value = ARGV[2]
local ttl = tonumber(ARGV[3])
if expected == '' then
  if current ~= false then
    return nil
  end
  if ttl and ttl > 0 then
    redis.call('SET', KEYS[1], '1:' .. value, 'EX', ttl)
  else
    redis.call('SET', KEYS[1], '1:' .. value)
  end
  return '1'
end
if current == false then
  return nil
end
local sep = string.find(current, ':', 1, true)
if not sep then
  return nil
end
local ver = string.sub(current, 1, sep - 1)
if ver ~= expected then
  return nil
end
local nextVer = tostring(tonumber(ver) + 1)
if ttl and ttl > 0 then
  redis.call('SET', KEYS[1], nextVer .. ':' .. value, 'EX', ttl)
else
  redis.call('SET', KEYS[1], nextVer .. ':' .. value)
end
return nextVer`;

/** Structural interface matching `@upstash/redis` `Redis` (and compatible Redis clients). */
export interface UpstashRedisLike {
  /** Reads a stored value by key, returning `null` when absent. */
  get<T = string>(key: string): Promise<T | null>;
  /** Writes a value at `key` with optional expiration arguments. */
  set?(key: string, value: unknown, options?: never): Promise<unknown>;
  /** Deletes one or more keys and returns the number of removed keys. */
  del(...keys: string[]): Promise<number>;
  /** Incrementally iterates keys matching an optional glob pattern. */
  scan(
    cursor: number | string,
    options?: { readonly match?: string; readonly count?: number },
  ): Promise<readonly [string | number, readonly string[]]>;
  /** Evaluates an atomic Lua script against the specified keys and arguments. */
  eval<TArgs extends unknown[] = unknown[], TData = unknown>(
    script: string,
    keys: string[],
    args: TArgs,
  ): Promise<TData>;
  /** Optional pub/sub publisher used to wake remote subscribers on session writes. */
  publish?(channel: string, message: string): Promise<number>;
  /** Optional pub/sub subscriber used for cross-replica live stream wakeups. */
  subscribe?(
    channel: string,
    callback: (message: string) => void,
  ):
    | Promise<(() => Promise<void> | void) | { readonly unsubscribe: () => Promise<void> | void }>
    | (() => Promise<void> | void)
    | {
        readonly on?: (event: "message", listener: (data: unknown) => void) => unknown;
        readonly unsubscribe: () => Promise<void> | void;
      };
}

export interface UpstashStorageOptions {
  readonly keyPrefix?: string;
  readonly ttlSeconds?: number;
}

function escapeRedisGlob(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll("*", "\\*")
    .replaceAll("?", "\\?")
    .replaceAll("[", "\\[")
    .replaceAll("]", "\\]");
}

function encodeRawEntry(raw: unknown): string {
  return typeof raw === "string" ? raw : JSON.stringify(raw);
}

export function createUpstashStorage(
  redis: UpstashRedisLike,
  options: UpstashStorageOptions = {},
): SessionStorage {
  const keyPrefix = options.keyPrefix ?? DEFAULT_KEY_PREFIX;
  const ttlArg =
    options.ttlSeconds !== undefined && options.ttlSeconds > 0
      ? String(Math.floor(options.ttlSeconds))
      : "0";

  const fullKeyOf = (key: string) => `${keyPrefix}${key}`;

  const listKeys = async (prefix: string): Promise<string[]> => {
    const fullPrefix = fullKeyOf(prefix);
    const match = `${escapeRedisGlob(fullPrefix)}*`;
    const found = new Set<string>();
    let cursor: string | number = "0";
    let completed = false;

    for (let i = 0; i < MAX_SCAN_ITERATIONS; i += 1) {
      const [nextCursor, batch] = await redis.scan(cursor, { count: SCAN_COUNT, match });
      for (const rawKey of batch) {
        if (rawKey.startsWith(fullPrefix)) {
          found.add(rawKey.slice(keyPrefix.length));
        }
      }
      cursor = nextCursor;
      if (String(nextCursor) === "0") {
        completed = true;
        break;
      }
    }

    if (!completed) {
      throw new Error(
        `Upstash scan for prefix "${prefix}" exceeded ${MAX_SCAN_ITERATIONS} iterations before completing. Use a dedicated Redis database or a narrower keyspace.`,
      );
    }

    const keys = [...found];
    keys.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return keys;
  };

  return {
    async cas(key, expectedVersion, value) {
      if (expectedVersion !== null && !/^\d+$/.test(expectedVersion)) {
        return { ok: false };
      }
      const result = await redis.eval<[string, string, string], string | number | null>(
        UPSTASH_CAS_LUA,
        [fullKeyOf(key)],
        [expectedVersion ?? "", value, ttlArg],
      );
      if (result === null || result === undefined || result === (false as unknown)) {
        return { ok: false };
      }
      return { ok: true, version: String(result) };
    },

    async delete(key) {
      await redis.del(fullKeyOf(key));
    },

    async deletePrefix(prefix) {
      const keys = await listKeys(prefix);
      for (let i = 0; i < keys.length; i += DELETE_BATCH_SIZE) {
        const batch = keys.slice(i, i + DELETE_BATCH_SIZE).map(fullKeyOf);
        if (batch.length > 0) await redis.del(...batch);
      }
    },

    async get(key) {
      const raw = await redis.get<unknown>(fullKeyOf(key));
      if (raw === null || raw === undefined) return undefined;
      const encoded = encodeRawEntry(raw);
      const sep = encoded.indexOf(":");
      if (sep <= 0) {
        throw new Error(`Corrupt Upstash storage entry for key "${key}".`);
      }
      return {
        value: encoded.slice(sep + 1),
        version: encoded.slice(0, sep),
      };
    },

    list: listKeys,
  };
}
