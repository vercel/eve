import { createHmac, randomBytes } from "node:crypto";
import { isProxy } from "node:util/types";
import { defineState } from "eve/context";
import type { ToolContext } from "eve/tools";
import { blockedInput, isInputFailure } from "./failure.js";

const MAX_FAILURES = 32;
const rejected = defineState<{
  key: string;
  turn?: string;
  entries: { fingerprint: string; call: string }[];
}>("self-improvement.guard-tool-input.v1", () => ({
  key: randomBytes(32).toString("hex"),
  entries: [],
}));

function plainJson(input: unknown): boolean {
  let remaining = 65_536;
  const seen = new WeakSet<object>();
  function visit(value: unknown, depth: number): boolean {
    if (depth > 32 || --remaining < 0) return false;
    if (value === null || typeof value === "boolean") return true;
    if (typeof value === "string") {
      remaining -= value.length;
      return remaining >= 0;
    }
    if (typeof value === "number") return Number.isFinite(value) && !Object.is(value, -0);
    if (typeof value !== "object" || isProxy(value) || seen.has(value)) return false;
    seen.add(value);
    const array = Array.isArray(value);
    if (Object.getPrototypeOf(value) !== (array ? Array.prototype : Object.prototype)) return false;
    const keys = Reflect.ownKeys(value);
    if (array && (keys.pop() !== "length" || keys.length !== value.length)) return false;
    if (keys.length > remaining) return false;
    for (const key of keys) {
      if (typeof key !== "string" || key.length > remaining) return false;
      remaining -= key.length;
      const property = Object.getOwnPropertyDescriptor(value, key);
      if (!property?.enumerable || !("value" in property) || !visit(property.value, depth + 1))
        return false;
    }
    return true;
  }
  return visit(input, 0);
}

/**
 * After authorization, guard an ordinary tool against fresh calls repeating a deterministic
 * pre-execution `toolFailure("invalid_input")` in the same turn. Not a lock or a retry policy.
 */
export async function guardToolInput<T>(
  ctx: Pick<ToolContext, "session" | "callId" | "toolName">,
  input: unknown,
  execute: () => Promise<T>,
): Promise<T> {
  const { session, callId, toolName } = ctx;
  const caller = session.auth.current;
  if (
    !caller?.principalId ||
    !caller.authenticator ||
    !caller.principalType ||
    caller.principalType === "anonymous" ||
    session.auth.steeredBy?.length ||
    !session.id ||
    !session.turn.id ||
    !toolName ||
    !callId ||
    !plainJson(input)
  )
    return execute();

  const { key, entries } = rejected.get();
  const digest = (...parts: unknown[]) =>
    createHmac("sha256", key).update(JSON.stringify(parts)).digest("base64url");
  const turn = digest("turn", session.id, session.turn.id);
  const call = digest("call", turn, callId);
  const fingerprint = digest(
    "input",
    turn,
    toolName,
    caller.authenticator,
    caller.issuer,
    caller.principalType,
    caller.principalId,
    input,
  );
  const matches = entries.filter((entry) => entry.fingerprint === fingerprint);
  if (matches.some((entry) => entry.call === call)) return execute();
  if (matches.length) throw blockedInput();

  try {
    return await execute();
  } catch (error) {
    if (isInputFailure(error)) {
      rejected.update((state) => ({
        key,
        turn,
        entries: [...(state.turn === turn ? state.entries : []), { fingerprint, call }].slice(
          -MAX_FAILURES,
        ),
      }));
    }
    throw error;
  }
}
