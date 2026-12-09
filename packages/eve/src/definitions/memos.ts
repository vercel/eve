import { contextScopeValue, withContextScopeValue } from "#context/container.js";
import {
  isNamespace,
  namespaceName,
  type DynamicKey,
  type Memo,
  type Occurrence,
} from "#dynamic/definition.js";
import { createLogger } from "#internal/logging.js";
import type { JsonValue } from "#shared/json.js";
import { MEMOS_CAP, canonicalJson, digestOf, memoBytes } from "./memo-version.js";

const KEY_CAP = 64 * 1024;
const RESULT_CAP = 1024 * 1024;
const log = createLogger("definitions.memos");
const RUNNING_GLOBAL_KEY = Symbol.for("eve.reactions.memo-running");

export const SHARED_MEMO_PREFIX = "memo:";
export const sharedMemoScope = (name: string): string => `${SHARED_MEMO_PREFIX}${name}`;
export const sharedMemoRef = (scope: string, digest: string): string => `${scope}:${digest}`;
export function parseSharedMemoRef(
  ref: string,
): { readonly scope: string; readonly digest: string } | undefined {
  const split = ref.lastIndexOf(":");
  if (split <= SHARED_MEMO_PREFIX.length || split === ref.length - 1) return undefined;
  const scope = ref.slice(0, split);
  if (!scope.startsWith(SHARED_MEMO_PREFIX)) return undefined;
  return { digest: ref.slice(split + 1), scope };
}

export interface SharedMemoStore {
  read(scope: string, digest: string): JsonValue | undefined;
  write(scope: string, digest: string, value: JsonValue): void;
  afterDeployment?(scope: string): boolean;
  readonly inFlight?: Map<string, Promise<JsonValue>>;
}

export interface MemoRun {
  readonly memo: Memo;
  used(): Readonly<Record<string, JsonValue>>;
  sharedUsed(): Readonly<Record<string, Readonly<Record<string, JsonValue>>>>;
  close(): void;
}

export function openMemos(input: {
  readonly scope: string;
  readonly label: string;
  readonly sessionId: string;
  readonly abortSignal: AbortSignal;
  readonly kept: Readonly<Record<string, JsonValue>> | undefined;
  readonly shared?: SharedMemoStore;
  readonly restoring?: string;
  readonly afterDeployment?: boolean;
}): MemoRun {
  const token = {};
  const used: Record<string, JsonValue> = {};
  const sharedUsed: Record<string, Record<string, JsonValue>> = {};
  const localInFlight = new Map<string, Promise<JsonValue>>();
  const seen = new Set<string>();
  let usedBytes = 0;
  let closed = false;
  const use = (digest: string, result: JsonValue) => {
    usedBytes += memoBytes({ [digest]: result });
    if (usedBytes > MEMOS_CAP)
      throw new Error(
        `"${input.label}": ctx.memo (key ${digest}) brought this evaluation's memos to ${Math.ceil(usedBytes / 1024)} KB of JSON; one definition or hook keeps at most 4 MB, and every step of the session carries it. Memo once per collection rather than once per row or user-supplied value, and keep IDs rather than whole records.`,
      );
    used[digest] = result;
  };
  const useShared = (scope: string, digest: string, result: JsonValue) => {
    const entries = (sharedUsed[scope] ??= {});
    entries[digest] = result;
  };
  const assertOpen = () => {
    if (contextScopeValue(RUNNING_GLOBAL_KEY) === token)
      throw new Error(
        `"${input.label}" called ctx.memo inside a memo. Memos don't nest: call ctx.memo from the definition, and pass what the inner one needs from outside.`,
      );
    if (closed)
      throw new Error(
        `"${input.label}" called ctx.memo after its evaluation settled. Await every ctx.memo before the function returns.`,
      );
  };
  const digestKey = (key: DynamicKey, subject: string): string => {
    const keyJson = toJson(key ?? null, subject, true);
    const keySize = new TextEncoder().encode(canonicalJson(keyJson)).byteLength;
    if (keySize > KEY_CAP) {
      throw new Error(
        `"${input.label}": ctx.memo received a ${Math.ceil(keySize / 1024)} KB key; a key is at most 64 KB. Key on an ID, such as a tenant or turn ID.`,
      );
    }
    return digestOf(keyJson);
  };
  const extractNamespace = (
    key: DynamicKey,
  ): { readonly name: string; readonly rest: DynamicKey } | undefined => {
    if (isNamespace(key)) return { name: namespaceName(key), rest: null };
    if (Array.isArray(key) && key.length > 0 && isNamespace(key[0])) {
      return { name: namespaceName(key[0]), rest: key.slice(1) };
    }
    return undefined;
  };
  const runShared = async (
    name: string,
    key: DynamicKey,
    fn: (occurrence: Occurrence) => unknown,
  ) => {
    const scope = sharedMemoScope(name);
    const digest = digestKey(key, `"${input.label}": ctx.memo("${name}") key`);
    const ref = sharedMemoRef(scope, digest);
    const already = sharedUsed[scope]?.[digest];
    if (already !== undefined) return structuredClone(already);
    const kept = input.shared?.read(scope, digest);
    if (kept !== undefined) {
      useShared(scope, digest, kept);
      return structuredClone(kept);
    }
    if (input.restoring !== undefined)
      throw new Error(
        `"${input.label}": ${input.restoring} (shared memo "${name}", key ${digest}).`,
      );
    const inFlight = input.shared?.inFlight ?? localInFlight;
    const existing = inFlight.get(ref);
    if (existing !== undefined) {
      const value = await existing;
      useShared(scope, digest, value);
      return structuredClone(value);
    }
    const pending = (async (): Promise<JsonValue> => {
      const started = Date.now();
      const result = toJson(
        (await withContextScopeValue(RUNNING_GLOBAL_KEY, token, () =>
          fn({
            abortSignal: input.abortSignal,
            idempotencyKey: `${input.sessionId}:${scope}:memo:${digest}`,
          }),
        )) ?? null,
        `"${input.label}": ctx.memo("${name}", key ${digest}) returned`,
      );
      const resultSize = memoBytes(result);
      if (resultSize > RESULT_CAP) {
        throw new Error(
          `"${input.label}": ctx.memo("${name}", key ${digest}) returned ${Math.ceil(resultSize / 1024)} KB of JSON; a memo result is at most 1 MB. Keep IDs or summaries rather than whole records.`,
        );
      }
      const afterDeployment = input.shared?.afterDeployment?.(scope) === true;
      input.shared?.write(scope, digest, result);
      log.debug("Ran a shared memo", {
        durationMs: Date.now() - started,
        file: input.label,
        key: digest,
        namespace: name,
        reason: afterDeployment ? "deployment change" : "new key",
      });
      return result;
    })();
    inFlight.set(ref, pending);
    try {
      const value = await pending;
      useShared(scope, digest, value);
      return structuredClone(value);
    } finally {
      if (inFlight.get(ref) === pending) inFlight.delete(ref);
    }
  };
  const memo = (async (key: DynamicKey, fn: (occurrence: Occurrence) => unknown) => {
    assertOpen();
    const ns = extractNamespace(key);
    if (ns !== undefined) return runShared(ns.name, ns.rest, fn);
    const digest = digestKey(key, `"${input.label}": ctx.memo key`);
    if (seen.has(digest))
      throw new Error(
        `"${input.label}" called ctx.memo twice with the same key (${digest}) in one evaluation. Give each memo a distinct key, such as ["tables", ctx.session.id] and ["flags", ctx.turn?.id ?? null].`,
      );
    seen.add(digest);
    const kept = input.kept?.[digest];
    if (kept !== undefined) {
      use(digest, kept);
      return structuredClone(kept);
    }
    if (input.restoring !== undefined)
      throw new Error(`"${input.label}": ${input.restoring} (memo key ${digest}).`);
    const started = Date.now();
    const result = toJson(
      (await withContextScopeValue(RUNNING_GLOBAL_KEY, token, () =>
        fn({
          abortSignal: input.abortSignal,
          idempotencyKey: `${input.sessionId}:${input.scope}:memo:${digest}`,
        }),
      )) ?? null,
      `"${input.label}": ctx.memo (key ${digest}) returned`,
    );
    const resultSize = memoBytes(result);
    if (resultSize > RESULT_CAP) {
      throw new Error(
        `"${input.label}": ctx.memo (key ${digest}) returned ${Math.ceil(resultSize / 1024)} KB of JSON; a memo result is at most 1 MB. Keep IDs or summaries rather than whole records.`,
      );
    }
    use(digest, result);
    log.debug("Ran a memo", {
      durationMs: Date.now() - started,
      file: input.label,
      key: digest,
      reason: input.afterDeployment === true ? "deployment change" : "new key",
    });
    return structuredClone(result);
  }) as Memo;
  return {
    close: () => void (closed = true),
    memo,
    sharedUsed: () => sharedUsed,
    used: () => used,
  };
}

function toJson(value: unknown, subject: string, isKey = false): JsonValue {
  const fail = (type: string, path: string) =>
    new Error(
      `${subject} ${type} at ${path}. Memo keys and results must be JSON: return plain data, and build tools, clients, or dates from it outside the memo.`,
    );
  const visit = (current: unknown, path: string): JsonValue => {
    if (current === null || typeof current === "string" || typeof current === "boolean")
      return current;
    if (typeof current === "number") {
      if (Number.isFinite(current)) return current;
      throw fail(String(current), path);
    }
    if (typeof current !== "object") throw fail(typeof current, path);
    if (isNamespace(current)) {
      throw new Error(
        `${subject} received a Namespace at ${path}. Pass a defineNamespace() handle as the root key (ctx.memo(ns, fn)) or as the first element of a tuple key (ctx.memo([ns, ...], fn)).`,
      );
    }
    if (Array.isArray(current))
      return current.map((entry, i) => {
        if (entry === undefined) throw fail("undefined", `${path}[${i}]`);
        return visit(entry, `${path}[${i}]`);
      });
    const proto = Object.getPrototypeOf(current) as unknown;
    if (proto !== Object.prototype && proto !== null)
      throw fail((current as object).constructor?.name ?? "object", path);
    const record: Record<string, JsonValue> = {};
    for (const [k, entry] of Object.entries(current)) {
      const at = /^[A-Za-z_$][\w$]*$/.test(k) ? `${path}.${k}` : `${path}[${JSON.stringify(k)}]`;
      if (entry === undefined) {
        if (!isKey) continue;
        throw new Error(
          `${subject} has undefined at ${at}, which would share a memo with a key that leaves it out. Pass null for a missing value, such as \`tenantId ?? null\`.`,
        );
      }
      record[k] = visit(entry, at);
    }
    return record;
  };
  return visit(value, "$");
}
