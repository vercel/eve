const SET = 0;
const DELETE = 1;
const SPLICE = 2;
const WINDOW_PROBES = 4;

export type DeltaOp =
  | readonly [typeof SET, unknown]
  | readonly [typeof DELETE]
  | readonly [typeof SPLICE, number, number, ...unknown[]]
  | RecordDelta;

export interface RecordDelta {
  readonly [key: string]: DeltaOp;
}

type Bag = Readonly<Record<string, unknown>>;

const isBag = (value: unknown): value is Bag =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const presentKeys = (bag: Bag) => Object.keys(bag).filter((key) => bag[key] !== undefined);

const encode = (value: unknown) => JSON.stringify(value) ?? "null";

function diffValue(before: unknown, after: unknown): DeltaOp | undefined {
  if (isBag(before) && isBag(after)) return diffBag(before, after);
  if (Array.isArray(before) && Array.isArray(after)) return diffList(before, after);
  if (before === after) return undefined;
  if (typeof before === "object" && typeof after === "object" && encode(before) === encode(after)) {
    return undefined;
  }
  return [SET, after];
}

function diffBag(before: Bag, after: Bag, ordered = true): DeltaOp | undefined {
  const afterKeys = presentKeys(after);
  const afterSet = new Set(afterKeys);
  const kept = presentKeys(before).filter((key) => afterSet.has(key));
  if (ordered && kept.some((key, index) => afterKeys[index] !== key)) return [SET, after];
  const keptSet = new Set(kept);
  const ops: [string, DeltaOp][] = [];
  for (const key of presentKeys(before)) if (!afterSet.has(key)) ops.push([key, [DELETE]]);
  for (const key of afterKeys) {
    const op = keptSet.has(key) ? diffValue(before[key], after[key]) : [SET, after[key]];
    if (op !== undefined) ops.push([key, op as DeltaOp]);
  }
  return ops.length === 0 ? undefined : (Object.fromEntries(ops) as RecordDelta);
}

function sharedPrefix(before: readonly string[], from: number, after: readonly string[]): number {
  let length = 0;
  while (
    from + length < before.length &&
    length < after.length &&
    before[from + length] === after[length]
  ) {
    length += 1;
  }
  return length;
}

function diffList(before: readonly unknown[], after: readonly unknown[]): DeltaOp | undefined {
  const was = before.map(encode);
  const now = after.map(encode);
  if (was.length === now.length && was.every((item, index) => item === now[index])) {
    return undefined;
  }
  let drop = 0;
  let keep = sharedPrefix(was, 0, now);
  if (now.length > 0) {
    let probe = was.indexOf(now[0]!, 1);
    for (let tries = 0; probe !== -1 && tries < WINDOW_PROBES; tries += 1) {
      const length = sharedPrefix(was, probe, now);
      if (length > keep) {
        drop = probe;
        keep = length;
      }
      probe = was.indexOf(now[0]!, probe + 1);
    }
  }
  return keep === 0 ? [SET, after] : [SPLICE, drop, keep, ...after.slice(keep)];
}

export function diffRecord(before: object, after: object): RecordDelta {
  return (diffBag(before as Bag, after as Bag, false) ?? {}) as RecordDelta;
}

function corrupt(detail: string): Error {
  return new Error(`Corrupt WorldActor record delta: ${detail}.`);
}

function applyOp(before: unknown, op: unknown): unknown {
  if (isBag(op)) {
    if (!isBag(before)) throw corrupt("a nested patch targets a non-object");
    return applyBag(before, op);
  }
  if (!Array.isArray(op)) throw corrupt(`unknown op ${encode(op).slice(0, 40)}`);
  if (op[0] === SET && op.length === 2) return op[1];
  if (op[0] === SPLICE && typeof op[1] === "number" && typeof op[2] === "number") {
    const [, drop, keep] = op as [number, number, number];
    if (!Array.isArray(before) || drop < 0 || keep < 0 || drop + keep > before.length) {
      throw corrupt("an array splice does not fit its base");
    }
    return [...before.slice(drop, drop + keep), ...op.slice(3)];
  }
  throw corrupt(`unknown op ${encode(op).slice(0, 40)}`);
}

function applyBag(before: Bag, patch: Bag): Bag {
  const out = new Map(Object.entries(before).filter(([, value]) => value !== undefined));
  for (const [key, op] of Object.entries(patch)) {
    if (Array.isArray(op) && op[0] === DELETE && op.length === 1) out.delete(key);
    else out.set(key, applyOp(out.get(key), op));
  }
  return Object.fromEntries(out);
}

export function applyRecordDelta<T extends object>(before: T, delta: RecordDelta): T {
  if (!isBag(delta)) throw corrupt("the delta is not an object");
  return applyBag(before as Bag, delta) as T;
}
