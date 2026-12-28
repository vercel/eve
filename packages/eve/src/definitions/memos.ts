import { contextScopeValue, withContextScopeValue } from "#context/container.js";
import type { DynamicKey, Memo, Occurrence } from "#dynamic/definition.js";
import { createLogger } from "#context/logging.js";
import { utf8ByteLength } from "#shared/bytes.js";
import type { JsonValue } from "#shared/json.js";
import { sha256Base64Url } from "#shared/sha256.js";
import { MEMOS_CAP, canonicalJson, memoBytes } from "./memo-version.js";

const KEY_CAP = 64 * 1024;
const RESULT_CAP = 1024 * 1024;
const log = /*#__PURE__*/ createLogger("definitions.memos");
const RUNNING_GLOBAL_KEY = Symbol.for("eve.reactions.memo-running");
const memoByteSizeCache = new WeakMap<object, number>();

function cachedMemoBytes(value: JsonValue): number {
  if (value === null || typeof value !== "object") return memoBytes(value);
  const cached = memoByteSizeCache.get(value);
  if (cached !== undefined) return cached;
  const size = memoBytes(value);
  memoByteSizeCache.set(value, size);
  return size;
}

function cloneJsonValue(value: JsonValue): JsonValue {
  return value !== null && typeof value === "object" ? structuredClone(value) : value;
}

export interface MemoRun {
  readonly memo: Memo;
  used(): Readonly<Record<string, JsonValue>>;
  close(): void;
}

export function openMemos(input: {
  readonly scope: string;
  readonly label: string;
  readonly sessionId: string;
  readonly abortSignal: AbortSignal;
  readonly kept: Readonly<Record<string, JsonValue>> | undefined;
  readonly restoring?: string;
  readonly afterDeployment?: boolean;
}): MemoRun {
  const token = {};
  const used: Record<string, JsonValue> = {};
  const seen = new Set<string>();
  let usedBytes = 0;
  let closed = false;
  const use = (digest: string, result: JsonValue, valueBytes = cachedMemoBytes(result)) => {
    usedBytes += digest.length + 5 + valueBytes;
    if (usedBytes > MEMOS_CAP)
      throw new Error(
        `"${input.label}": ctx.memo (key ${digest}) brought this evaluation's memos to ${Math.ceil(usedBytes / 1024)} KB of JSON; one definition or hook keeps at most 4 MB, and every step of the session carries it. Memo once per collection rather than once per row or user-supplied value, and keep IDs rather than whole records.`,
      );
    used[digest] = result;
  };
  const memo = (async (key: DynamicKey, fn: (occurrence: Occurrence) => unknown) => {
    if (contextScopeValue(RUNNING_GLOBAL_KEY) === token)
      throw new Error(
        `"${input.label}" called ctx.memo inside a memo. Memos don't nest: call ctx.memo from the definition, and pass what the inner one needs from outside.`,
      );
    if (closed)
      throw new Error(
        `"${input.label}" called ctx.memo after its evaluation settled. Await every ctx.memo before the function returns.`,
      );
    const keyJson = toJson(key ?? null, `"${input.label}": ctx.memo key`, true);
    const keyCanonical = canonicalJson(keyJson);
    const keySize = utf8ByteLength(keyCanonical);
    if (keySize > KEY_CAP) {
      throw new Error(
        `"${input.label}": ctx.memo received a ${Math.ceil(keySize / 1024)} KB key; a key is at most 64 KB. Key on an ID, such as a tenant or turn ID.`,
      );
    }
    const digest = sha256Base64Url(keyCanonical).slice(0, 22);
    if (seen.has(digest))
      throw new Error(
        `"${input.label}" called ctx.memo twice with the same key (${digest}) in one evaluation. Give each memo a distinct key, such as ["tables", ctx.session.id] and ["flags", ctx.turn?.id ?? null].`,
      );
    seen.add(digest);
    const kept = input.kept?.[digest];
    if (kept !== undefined) {
      use(digest, kept);
      return cloneJsonValue(kept);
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
    const resultSize = cachedMemoBytes(result);
    if (resultSize > RESULT_CAP) {
      throw new Error(
        `"${input.label}": ctx.memo (key ${digest}) returned ${Math.ceil(resultSize / 1024)} KB of JSON; a memo result is at most 1 MB. Keep IDs or summaries rather than whole records.`,
      );
    }
    use(digest, result, resultSize);
    log.debug("Ran a memo", {
      durationMs: Date.now() - started,
      file: input.label,
      key: digest,
      reason: input.afterDeployment === true ? "deployment change" : "new key",
    });
    return cloneJsonValue(result);
  }) as Memo;
  return { close: () => void (closed = true), memo, used: () => used };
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
