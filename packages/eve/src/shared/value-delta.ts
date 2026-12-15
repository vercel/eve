export type PlainObject = Readonly<Record<string, unknown>>;

export function snapshotValue<T>(value: T): T {
  if (Array.isArray(value)) return value.map((entry: unknown) => snapshotValue(entry)) as T;
  if (!isPlainObject(value)) return value;
  return objectLike(
    value,
    Object.keys(value).map((key) => [key, snapshotValue(value[key])]),
  ) as T;
}

const deeplyFrozen = new WeakSet<object>();
const deeplyFrozenData = new WeakSet<object>();

const CACHED_FROZEN_DEPTH = 1;
const CACHED_FROZEN_NODES = 32;
const NOT_FROZEN = -1;
const DYNAMIC_ENTRY = Symbol();

export function isDeeplyFrozen(value: unknown): boolean {
  return frozenNodeCount(value, 0, deeplyFrozen, true) !== NOT_FROZEN;
}

export function isDeeplyFrozenData(value: unknown): boolean {
  return frozenNodeCount(value, 0, deeplyFrozenData, false) !== NOT_FROZEN;
}

export function markDeeplyFrozen(value: object): boolean {
  if (deeplyFrozen.has(value)) return false;
  deeplyFrozen.add(value);
  return true;
}

function staticProperty(value: object, key: string | number): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (descriptor === undefined) return key in value ? DYNAMIC_ENTRY : undefined;
  return "value" in descriptor ? descriptor.value : DYNAMIC_ENTRY;
}

function frozenNodeCount(
  value: unknown,
  depth: number,
  cache: WeakSet<object>,
  opaqueObjectsFrozen: boolean,
): number {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return 0;
  if (!Array.isArray(value) && !isPlainObject(value)) return opaqueObjectsFrozen ? 0 : NOT_FROZEN;
  if (cache.has(value)) return 1;
  if (!Object.isFrozen(value)) return NOT_FROZEN;
  if (!opaqueObjectsFrozen && "toJSON" in value) return NOT_FROZEN;
  let nodes = 1;
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++) {
      const entry = opaqueObjectsFrozen ? value[index] : staticProperty(value, index);
      if (entry === DYNAMIC_ENTRY) return NOT_FROZEN;
      const counted = frozenNodeCount(entry, depth + 1, cache, opaqueObjectsFrozen);
      if (counted === NOT_FROZEN) return NOT_FROZEN;
      nodes += counted;
    }
  } else {
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue;
      const entry = opaqueObjectsFrozen ? (value as PlainObject)[key] : staticProperty(value, key);
      if (entry === DYNAMIC_ENTRY) return NOT_FROZEN;
      const counted = frozenNodeCount(entry, depth + 1, cache, opaqueObjectsFrozen);
      if (counted === NOT_FROZEN) return NOT_FROZEN;
      nodes += counted;
    }
  }
  if (depth <= CACHED_FROZEN_DEPTH || nodes >= CACHED_FROZEN_NODES) cache.add(value);
  return nodes;
}

export function isPlainObject(value: unknown): value is PlainObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}

export function isDictionary(value: PlainObject): boolean {
  return Object.getPrototypeOf(value) === null;
}

export function objectLike(
  like: PlainObject,
  entries: readonly (readonly [string, unknown])[],
): PlainObject {
  const object = Object.fromEntries(entries);
  return isDictionary(like) ? Object.assign(Object.create(null) as PlainObject, object) : object;
}
