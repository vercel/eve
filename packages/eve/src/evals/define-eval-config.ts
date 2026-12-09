import type { EveEvalConfig, EveEvalConfigInput } from "#evals/types.js";

/**
 * Defines the run-wide configuration shared by every eval, authored as the
 * default export of `evals.config.ts` at the root of the `evals/` directory.
 *
 * Exactly one `evals.config.ts` is required. It supplies the optional default
 * `judge` model for `t.judge(...)` assertions (so individual evals need not
 * repeat it), run-level `reporters`, `maxConcurrency`, `timeoutMs`, and `repeat`
 * defaults, optional run-wide `setup` and `teardown`, and credentials or a
 * credential resolver in `targetAuth`. CLI flags
 * (`--max-concurrency`, `--timeout`, `--repeat`) and per-eval values take
 * precedence over the config defaults.
 *
 * Throws on invalid input: a non-positive or non-integer `maxConcurrency` or `repeat`,
 * a negative or non-finite `timeoutMs`, non-array `reporters`, a
 * non-function `setup`, `teardown`, or `gate`, a `target` other than `"agent"` or
 * `"none"`, a non-positive or non-finite `maxSpendUsd`, a `targetAuth` set with
 * `target: "none"`, or a `targetAuth` that is neither a
 * resolver nor credentials with exactly one usable auth scheme.
 */
export function defineEvalConfig<TContext = undefined>(
  input: EveEvalConfigInput<TContext>,
): EveEvalConfig<TContext> {
  validateEvalConfigInput(input);

  return {
    ...input,
    _tag: "EveEvalConfig",
  };
}

function validateEvalConfigInput(input: EveEvalConfigInput): void {
  if (input.setup !== undefined && typeof input.setup !== "function") {
    throw new Error("Eval config `setup` must be a function.");
  }

  if (input.teardown !== undefined && typeof input.teardown !== "function") {
    throw new Error("Eval config `teardown` must be a function.");
  }

  if (
    input.maxConcurrency !== undefined &&
    (!Number.isInteger(input.maxConcurrency) || input.maxConcurrency < 1)
  ) {
    throw new Error("Eval config `maxConcurrency` must be a positive integer.");
  }

  if (input.timeoutMs !== undefined && (input.timeoutMs < 0 || !Number.isFinite(input.timeoutMs))) {
    throw new Error("Eval config `timeoutMs` must be a non-negative finite number.");
  }

  if (input.repeat !== undefined && (!Number.isInteger(input.repeat) || input.repeat < 1)) {
    throw new Error("Eval config `repeat` must be a positive integer.");
  }

  if (input.reporters !== undefined && !Array.isArray(input.reporters)) {
    throw new Error("Eval config `reporters` must be an array of reporters.");
  }

  if (input.target !== undefined && input.target !== "agent" && input.target !== "none") {
    throw new Error('Eval config `target` must be "agent" or "none".');
  }

  if (
    input.maxSpendUsd !== undefined &&
    (typeof input.maxSpendUsd !== "number" ||
      !Number.isFinite(input.maxSpendUsd) ||
      input.maxSpendUsd <= 0)
  ) {
    throw new Error("Eval config `maxSpendUsd` must be a positive finite number.");
  }

  if (input.gate !== undefined && typeof input.gate !== "function") {
    throw new Error("Eval config `gate` must be a function.");
  }

  const { targetAuth } = input;
  if (input.target === "none" && targetAuth !== undefined) {
    throw new Error(
      'Eval config `targetAuth` cannot be set with `target: "none"`, because no target is called.',
    );
  }

  if (targetAuth !== undefined && typeof targetAuth !== "function") {
    validateEvalTargetAuth(targetAuth, "Eval config `targetAuth`");
  }
}

export function validateEvalTargetAuth(auth: unknown, source: string): void {
  if (!isTargetAuth(auth)) {
    throw new Error(
      `${source} must set exactly one of \`bearer\`, \`basic: { username, password }\`, or \`vercelOidc: { token }\`, each token a string or a function returning one, as in \`{ bearer: () => getToken() }\`.`,
    );
  }
}

function isTargetAuth(auth: unknown): boolean {
  if (typeof auth !== "object" || auth === null) return false;
  const { bearer, basic, vercelOidc } = auth as {
    readonly bearer?: unknown;
    readonly basic?: { readonly username?: unknown; readonly password?: unknown } | null;
    readonly vercelOidc?: { readonly token?: unknown } | null;
  };
  if (["bearer", "basic", "vercelOidc"].filter((scheme) => scheme in auth).length !== 1) {
    return false;
  }
  if (basic !== undefined && typeof basic?.username !== "string") return false;
  const token = bearer ?? basic?.password ?? vercelOidc?.token;
  return typeof token === "string" || typeof token === "function";
}
