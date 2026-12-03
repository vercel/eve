import { randomUUID } from "node:crypto";

import type { SandboxProcess, SandboxSession } from "eve/sandbox";

import * as media from "./media.ts";

export const DEFAULT_COMMAND_OUTPUT_BYTES = 256 * 1024;
const MAX_READ_PREAMBLE_BYTES = 64 * 1024;
const MAX_READ_STDERR_BYTES = 64 * 1024;

export type BoundedReadSandbox = Pick<SandboxSession, "readFile"> &
  Partial<Pick<SandboxSession, "spawn">>;

export type BoundedCommandSandbox =
  | (Pick<SandboxSession, "run"> & Partial<Pick<SandboxSession, "spawn">>)
  | (Pick<SandboxSession, "spawn"> & Partial<Pick<SandboxSession, "run">>);

export interface RunBoundedSandboxCommandOptions {
  readonly command: string;
  readonly signal: AbortSignal;
  readonly maxBytes?: number;
  readonly marker?: string;
}

export interface BoundedSandboxCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export function shellQuote(value: string): string {
  if (value.includes("\0")) throw new Error("Path contains an invalid NUL byte.");
  return `'${value.replaceAll("'", "'\\''")}'`;
}

const abortErrorFor = (signal: AbortSignal): Error =>
  signal.reason instanceof Error ? signal.reason : new DOMException("Aborted.", "AbortError");

const stripMarker = (stdout: string, marker: string | undefined): string => {
  if (!marker) return stdout;
  const idx = stdout.indexOf(marker);
  return idx >= 0 ? stdout.slice(idx + marker.length) : stdout;
};

async function drainProcessStreams(
  proc: SandboxProcess,
  signal: AbortSignal,
  handlers: {
    readonly onStdout: (chunk: Uint8Array, fail: (err: Error) => void) => void;
    readonly onStderr: (chunk: Uint8Array, fail: (err: Error) => void) => void;
  },
): Promise<void> {
  const stdoutReader = proc.stdout.getReader();
  const stderrReader = proc.stderr.getReader();
  let failure: Error | undefined;
  let stopPromise: Promise<unknown> | undefined;

  const fail = (err: Error) => {
    if (!failure) failure = err;
    if (!stopPromise) {
      stopPromise = Promise.allSettled([
        Promise.resolve().then(() => proc.kill()),
        stdoutReader.cancel(err),
        stderrReader.cancel(err),
      ]);
    }
  };

  const onAbort = () => fail(abortErrorFor(signal));
  signal.addEventListener("abort", onAbort, { once: true });

  const consume = async (
    reader: ReadableStreamDefaultReader<Uint8Array>,
    onChunk: (chunk: Uint8Array, fail: (err: Error) => void) => void,
  ) => {
    while (!failure) {
      const next = await reader.read();
      if (next.done || failure) break;
      if (next.value.byteLength > 0) onChunk(next.value, fail);
    }
  };

  try {
    if (signal.aborted) {
      fail(abortErrorFor(signal));
    } else {
      await Promise.all([
        consume(stdoutReader, handlers.onStdout).catch((err) => {
          if (!failure) fail(err instanceof Error ? err : new Error(String(err)));
        }),
        consume(stderrReader, handlers.onStderr).catch((err) => {
          if (!failure) fail(err instanceof Error ? err : new Error(String(err)));
        }),
      ]);
    }
    if (stopPromise) await stopPromise;
  } finally {
    signal.removeEventListener("abort", onAbort);
    stdoutReader.releaseLock();
    stderrReader.releaseLock();
  }

  if (failure) throw failure;
  if (signal.aborted) throw abortErrorFor(signal);
}

export async function runBoundedSandboxCommand(
  sandbox: BoundedCommandSandbox,
  options: RunBoundedSandboxCommandOptions,
): Promise<BoundedSandboxCommandResult> {
  const { command, signal, marker } = options;
  const maxBytes = options.maxBytes ?? DEFAULT_COMMAND_OUTPUT_BYTES;
  signal.throwIfAborted();
  if (!Number.isFinite(maxBytes) || maxBytes < 0) {
    throw new RangeError(`Invalid maxBytes: ${maxBytes}.`);
  }
  const limit = Math.floor(maxBytes);

  if (typeof sandbox.spawn === "function") {
    const proc = await sandbox.spawn({ command, signal });
    const stdoutChunks: Uint8Array[] = [];
    const stderrChunks: Uint8Array[] = [];
    let totalBytes = 0;

    const accept = (target: Uint8Array[], chunk: Uint8Array, fail: (err: Error) => void) => {
      totalBytes += chunk.byteLength;
      if (totalBytes > limit) {
        fail(new media.StreamLimitExceededError(limit));
        return;
      }
      target.push(chunk);
    };

    await drainProcessStreams(proc, signal, {
      onStdout: (chunk, fail) => accept(stdoutChunks, chunk, fail),
      onStderr: (chunk, fail) => accept(stderrChunks, chunk, fail),
    });

    const { exitCode } = await proc.wait();
    signal.throwIfAborted();
    return {
      exitCode,
      stdout: stripMarker(Buffer.concat(stdoutChunks).toString("utf8"), marker),
      stderr: Buffer.concat(stderrChunks).toString("utf8"),
    };
  }

  if (!sandbox.run) throw new TypeError("Sandbox must provide spawn() or run().");
  const res = await sandbox.run({ command, signal });
  if (Buffer.byteLength(res.stdout) + Buffer.byteLength(res.stderr) > limit) {
    throw new media.StreamLimitExceededError(limit);
  }
  return {
    exitCode: res.exitCode,
    stdout: stripMarker(res.stdout, marker),
    stderr: res.stderr,
  };
}

async function readViaReadFile(
  sandbox: Pick<SandboxSession, "readFile">,
  path: string,
  maxBytes: number,
  signal: AbortSignal,
  limitErrorMessage?: string,
): Promise<Uint8Array | null> {
  const stream = await sandbox.readFile({ path, signal });
  if (!stream) return null;
  try {
    return await media.readBoundedStream(stream, maxBytes, { signal });
  } catch (error) {
    if (error instanceof media.StreamLimitExceededError && limitErrorMessage) {
      throw new Error(limitErrorMessage);
    }
    throw error;
  }
}

export async function readSandboxBounded(
  sandbox: BoundedReadSandbox,
  path: string,
  maxBytes: number,
  signal: AbortSignal,
  limitErrorMessage?: string,
): Promise<Uint8Array | null> {
  signal.throwIfAborted();
  if (!Number.isFinite(maxBytes) || maxBytes < 0) {
    throw new RangeError(`Invalid maxBytes: ${maxBytes}.`);
  }
  const limit = Math.min(Math.floor(maxBytes), Number.MAX_SAFE_INTEGER - 1);

  if (typeof sandbox.spawn !== "function") {
    return readViaReadFile(sandbox, path, limit, signal, limitErrorMessage);
  }

  const nonce = `__EVE_READ_${randomUUID().replaceAll("-", "")}__`;
  const nonceBytes = Buffer.from(nonce, "ascii");
  const maxB64Chars = Math.ceil(limit / 3) * 4;
  const maxEncodedBytes = maxB64Chars + Math.ceil(maxB64Chars / 60) + 64;
  const command = `p=${shellQuote(path)}; if [ ! -e "$p" ]; then exit 43; fi; if [ ! -f "$p" ]; then exit 44; fi; command -v head >/dev/null 2>&1 && command -v base64 >/dev/null 2>&1 || exit 127; printf '%s' ${shellQuote(nonce)}; head -c ${limit + 1} -- "$p" | base64`;
  const proc = await sandbox.spawn({ command, signal });

  let foundNonce = false;
  let pending: Buffer = Buffer.alloc(0);
  const payloadChunks: Uint8Array[] = [];
  let payloadStreamBytes = 0;
  let payloadB64Chars = 0;
  let payloadOverflow = false;
  const stderrChunks: Uint8Array[] = [];
  let stderrBytes = 0;

  const appendPayload = (slice: Uint8Array, fail: (err: Error) => void) => {
    payloadStreamBytes += slice.byteLength;
    for (let i = 0; i < slice.byteLength; i += 1) {
      const c = slice[i];
      if (c !== 0x0a && c !== 0x0d && c !== 0x20 && c !== 0x09) payloadB64Chars += 1;
    }
    if (payloadStreamBytes > maxEncodedBytes || payloadB64Chars > maxB64Chars) {
      payloadOverflow = true;
      fail(new media.StreamLimitExceededError(limit));
      return;
    }
    payloadChunks.push(slice);
  };

  try {
    await drainProcessStreams(proc, signal, {
      onStdout: (chunk, fail) => {
        if (foundNonce) {
          appendPayload(chunk, fail);
          return;
        }
        pending = pending.byteLength ? Buffer.concat([pending, chunk]) : Buffer.from(chunk);
        const idx = pending.indexOf(nonceBytes);
        if (idx !== -1) {
          if (idx > MAX_READ_PREAMBLE_BYTES) {
            fail(new media.StreamLimitExceededError(MAX_READ_PREAMBLE_BYTES));
            return;
          }
          foundNonce = true;
          const after = pending.subarray(idx + nonceBytes.byteLength);
          pending = Buffer.alloc(0);
          if (after.byteLength > 0) appendPayload(after, fail);
          return;
        }
        if (pending.byteLength >= MAX_READ_PREAMBLE_BYTES + nonceBytes.byteLength) {
          fail(new media.StreamLimitExceededError(MAX_READ_PREAMBLE_BYTES));
        }
      },
      onStderr: (chunk, fail) => {
        stderrBytes += chunk.byteLength;
        if (stderrBytes > MAX_READ_STDERR_BYTES) {
          fail(new media.StreamLimitExceededError(MAX_READ_STDERR_BYTES));
          return;
        }
        stderrChunks.push(chunk);
      },
    });
  } catch (error) {
    if (payloadOverflow && error instanceof media.StreamLimitExceededError && limitErrorMessage) {
      throw new Error(limitErrorMessage);
    }
    throw error;
  }

  const { exitCode } = await proc.wait();
  signal.throwIfAborted();
  if (exitCode === 43) return null;
  if (exitCode === 44) throw new Error(`Path "${path}" is not a regular file.`);
  if (exitCode === 127) {
    return readViaReadFile(sandbox, path, limit, signal, limitErrorMessage);
  }
  if (exitCode !== 0) {
    const stderrText = Buffer.concat(stderrChunks).toString("utf8").trim();
    throw new Error(
      `Failed to read sandbox file "${path}" (exit ${exitCode})${stderrText ? `: ${stderrText}` : ""}.`,
    );
  }
  if (!foundNonce) {
    throw new Error(`Failed to read sandbox file "${path}": missing stream marker.`);
  }
  const b64 = Buffer.concat(payloadChunks, payloadStreamBytes)
    .toString("ascii")
    .replace(/\s+/g, "");
  const out = Buffer.from(b64, "base64");
  if (out.byteLength > limit) {
    throw limitErrorMessage
      ? new Error(limitErrorMessage)
      : new media.StreamLimitExceededError(limit);
  }
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}
