export const CALL_DEADLINE_MS = 300_000;

export const TOO_LARGE = Symbol("too_large");

const TERMINATION_TIMEOUT_MS = 2_000;

const ABORT_SETTLE_GRACE_MS = TERMINATION_TIMEOUT_MS * 2 + 1_000;

const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

/** A process eve started, as much of `SandboxProcess` as this package uses. */
export interface SandboxProcess {
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  wait(): PromiseLike<{ readonly exitCode: number }>;
  kill(): PromiseLike<void>;
}

/**
 * The sandbox capability these tools need. The process handle is required: a
 * command that cannot be killed and watched is not one that can be reported as
 * stopped. Every eve sandbox session provides `spawn`.
 */
export interface CommandSandbox {
  spawn(options: {
    readonly command: string;
    readonly signal?: AbortSignal;
  }): PromiseLike<SandboxProcess>;
}

/** Exit code and captured output of a finished sandbox command. */
export interface SandboxCommandResult {
  readonly exitCode?: number;
  readonly stderr?: string;
  readonly stdout?: string;
}

type TerminationOutcome = "stopped" | "killed" | "unknown";

interface ByteBudget {
  remaining: number;
}

class TimeoutError extends Error {}

function within<T>(work: PromiseLike<T>, ms: number): Promise<T> {
  return Promise.race([
    work,
    new Promise<never>((_resolve, reject) => {
      const timer = setTimeout(() => reject(new TimeoutError(`timed out after ${ms}ms`)), ms);
      (timer as { unref?: () => void }).unref?.();
    }),
  ]);
}

export async function readCapped(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  budget: ByteBudget,
  signal?: AbortSignal,
): Promise<Uint8Array | typeof TOO_LARGE> {
  const chunks: Uint8Array[] = [];
  const cancel = (): void => void reader.cancel(signal?.reason).catch(() => undefined);
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) return Buffer.concat(chunks);
      if (value.byteLength > budget.remaining) {
        cancel();
        return TOO_LARGE;
      }
      budget.remaining -= value.byteLength;
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}

async function readText(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  budget: ByteBudget,
): Promise<string> {
  const bytes = await readCapped(reader, budget);
  if (bytes === TOO_LARGE) {
    throw new Error("The desktop command exceeded its 8 MiB combined stdout/stderr limit.");
  }
  return new TextDecoder().decode(bytes);
}

function collectCommandOutput(process: SandboxProcess): {
  result: Promise<SandboxCommandResult>;
  close(): void;
} {
  const stdout = process.stdout.getReader();
  const stderr = process.stderr.getReader();
  const budget: ByteBudget = { remaining: MAX_OUTPUT_BYTES };
  const result = Promise.all([
    readText(stdout, budget),
    readText(stderr, budget),
    process.wait(),
  ]).then(([out, err, exited]) => ({ stdout: out, stderr: err, exitCode: exited.exitCode }));
  let closed = false;
  return {
    result,
    close() {
      if (closed) return;
      closed = true;
      for (const reader of [stdout, stderr]) {
        void reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }
    },
  };
}

export async function untilSettled<T>(
  work: PromiseLike<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (signal === undefined) return await work;
  const settled = Promise.resolve(work);
  void settled.catch(() => undefined);
  const aborting = onAbort(signal, async () => {
    try {
      await within(settled, ABORT_SETTLE_GRACE_MS);
    } catch (error) {
      if (error instanceof Error && !(error instanceof TimeoutError)) throw error;
    }
    throw abortReason(signal);
  });
  try {
    return await Promise.race([settled, aborting.promise]);
  } finally {
    aborting.dispose();
  }
}

function onAbort(
  signal: AbortSignal | undefined,
  fail: () => Promise<never>,
): { promise: Promise<never>; dispose(): void } {
  let handler = (): void => {};
  const promise = new Promise<never>((_resolve, reject) => {
    handler = () => void fail().then(undefined, reject);
    signal?.addEventListener("abort", handler, { once: true });
    if (signal?.aborted === true) handler();
  });
  return { promise, dispose: () => signal?.removeEventListener("abort", handler) };
}

export async function runCommand(
  sandbox: CommandSandbox,
  command: string,
  signal?: AbortSignal,
): Promise<SandboxCommandResult> {
  signal?.throwIfAborted();
  const spawning = Promise.resolve(sandbox.spawn({ command, signal }));
  let process: SandboxProcess;
  try {
    process = await untilSettled(spawning, signal);
  } catch (error) {
    if (signal?.aborted !== true) throw error;
    void spawning.then(stopProcess, () => undefined);
    throw stoppedError(abortReason(signal), "unknown");
  }
  const output = collectCommandOutput(process);
  let terminating: Promise<TerminationOutcome> | undefined;
  const stop = (): Promise<TerminationOutcome> => (terminating ??= stopProcess(process));
  const aborting = onAbort(signal, async () => {
    output.close();
    throw stoppedError(abortReason(signal), await stop());
  });
  try {
    const result = await Promise.race([output.result, aborting.promise]);
    if (signal?.aborted !== true) return result;
  } catch (error) {
    if (signal?.aborted !== true) throw stoppedError(boundedReason(error), await stop());
  } finally {
    output.close();
    aborting.dispose();
  }
  throw await aborting.promise;
}

async function stopProcess(process: SandboxProcess): Promise<TerminationOutcome> {
  try {
    await within(
      Promise.resolve().then(() => process.kill()),
      TERMINATION_TIMEOUT_MS,
    );
  } catch {
    return "unknown";
  }
  try {
    await within(process.wait(), TERMINATION_TIMEOUT_MS);
    return "stopped";
  } catch {
    return "killed";
  }
}

function abortReason(signal: AbortSignal | undefined): Error {
  const reason: unknown = signal?.reason;
  if (reason instanceof DOMException && reason.name === "TimeoutError") {
    return new Error(`The desktop tool call ran out of its ${CALL_DEADLINE_MS / 1000}s budget.`);
  }
  if (reason instanceof Error) return reason;
  return new Error("The tool call was cancelled.");
}

function boundedReason(error: unknown): Error {
  return new Error(
    error instanceof Error
      ? error.message.slice(0, 2000)
      : "The desktop command output could not be read.",
  );
}

function stoppedError(reason: Error, termination: TerminationOutcome): Error {
  const outcome = {
    stopped: " Its command exited; anything it completed may already have landed.",
    killed:
      " Its command was killed, but its exit could not be observed, so treat the action as possibly delivered.",
    unknown: " Its command could not be stopped, so treat the action as possibly delivered.",
  }[termination];
  return new Error(`${reason.message}${outcome} Read the live state before acting again.`);
}
