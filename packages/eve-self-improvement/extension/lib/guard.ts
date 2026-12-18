import { createHmac, randomBytes } from "node:crypto";
import { canonicalInput } from "./input-identity.js";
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
    !callId
  )
    return execute();

  const canonical = canonicalInput(input);
  if (canonical === undefined) return execute();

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
    canonical,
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
