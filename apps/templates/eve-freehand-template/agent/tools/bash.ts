import { defineTool } from "eve/tools";
import { z } from "zod";

import {
  FREEHAND_SESSION_DIR,
  FREEHAND_TRANSCRIPT_PATH,
  formatMeterFooter,
  freehandState,
  hashText,
  parseAndValidateTranscript,
} from "../lib/freehand.ts";

const DEFAULT_TIMEOUT_SECONDS = 120;
const MAX_TIMEOUT_SECONDS = 86_400;
const MAX_STREAM_BYTES = 256 * 1024;
const DRAIN_GRACE_MS = 1_500;

async function readStreamBounded(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  deadlineMs?: number,
): Promise<{ readonly text: string; readonly truncated: boolean }> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let truncated = false;
  try {
    for (;;) {
      const next =
        deadlineMs === undefined
          ? await reader.read()
          : await Promise.race([
              reader.read(),
              new Promise<{ readonly done: true; readonly value: undefined }>((resolve) =>
                setTimeout(() => resolve({ done: true, value: undefined }), deadlineMs),
              ),
            ]);
      if (next.done) break;
      const chunk = next.value;
      if (totalBytes + chunk.byteLength > maxBytes) {
        truncated = true;
      }
      chunks.push(chunk);
      totalBytes += chunk.byteLength;
      while (totalBytes > maxBytes && chunks.length > 1) {
        const dropped = chunks.shift()!;
        totalBytes -= dropped.byteLength;
      }
    }
  } catch {
    // Stream closed after process termination.
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const slice =
    combined.byteLength > maxBytes ? combined.subarray(combined.byteLength - maxBytes) : combined;
  return { text: new TextDecoder().decode(slice), truncated };
}

export default defineTool({
  description:
    "Execute a shell command in the working directory via bash and return stdout, stderr, exit code, and a one-line harness meter.",
  inputSchema: z.object({
    command: z.string().describe("Shell command to run."),
    timeout_s: z
      .number()
      .int()
      .min(1)
      .max(MAX_TIMEOUT_SECONDS)
      .optional()
      .describe(
        `Command timeout in seconds (1–${MAX_TIMEOUT_SECONDS}). Defaults to ${DEFAULT_TIMEOUT_SECONDS}.`,
      ),
  }),
  execute: async (input, ctx) => {
    const sandbox = await ctx.getSandbox();
    const stateBefore = freehandState.get();
    if (stateBefore.startedAtMs === 0) {
      freehandState.update((current) => ({
        ...current,
        startedAtMs: current.startedAtMs > 0 ? current.startedAtMs : Date.now(),
      }));
    }

    if (stateBefore.writtenForCompletedSteps !== stateBefore.completedSteps) {
      const serialized = `${JSON.stringify(stateBefore.latestHistory, null, 2)}\n`;
      const digest = hashText(serialized);
      await sandbox.writeTextFile({ path: FREEHAND_TRANSCRIPT_PATH, content: serialized });
      freehandState.update((current) => ({
        ...current,
        writtenForCompletedSteps: current.completedSteps,
        writtenHistoryLength: current.latestHistory.length,
        writtenHash: digest,
        writtenContent: serialized,
      }));
    }

    const timeoutS = Math.min(
      MAX_TIMEOUT_SECONDS,
      Math.max(1, Math.trunc(input.timeout_s ?? DEFAULT_TIMEOUT_SECONDS)),
    );
    const proc = await sandbox.spawn({
      command: input.command,
      env: { FREEHAND_SESSION: FREEHAND_SESSION_DIR },
      signal: ctx.abortSignal,
    });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      void Promise.resolve(proc.kill()).catch(() => undefined);
    }, timeoutS * 1000);

    const stdoutPromise = readStreamBounded(proc.stdout, MAX_STREAM_BYTES);
    const stderrPromise = readStreamBounded(proc.stderr, MAX_STREAM_BYTES);
    let exitCode = 0;
    try {
      const waited = await proc.wait();
      exitCode = timedOut ? 124 : waited.exitCode;
    } catch (error) {
      if (timedOut) {
        exitCode = 124;
      } else {
        throw error;
      }
    } finally {
      clearTimeout(timer);
      await Promise.resolve(proc.kill()).catch(() => undefined);
    }

    const [stdout, stderr] = await Promise.all([
      Promise.race([
        stdoutPromise,
        new Promise<{ readonly text: string; readonly truncated: boolean }>((resolve) =>
          setTimeout(() => resolve({ text: "", truncated: false }), DRAIN_GRACE_MS),
        ),
      ]),
      Promise.race([
        stderrPromise,
        new Promise<{ readonly text: string; readonly truncated: boolean }>((resolve) =>
          setTimeout(() => resolve({ text: "", truncated: false }), DRAIN_GRACE_MS),
        ),
      ]),
    ]);

    let transcriptFeedback: string | null = null;
    const stateAfterCmd = freehandState.get();
    if (stateAfterCmd.transcriptNotice !== null) {
      transcriptFeedback = stateAfterCmd.transcriptNotice;
      freehandState.update((current) => ({ ...current, transcriptNotice: null }));
    }

    const currentFile = await sandbox.readTextFile({ path: FREEHAND_TRANSCRIPT_PATH });
    if (
      currentFile !== null &&
      stateAfterCmd.writtenHash !== null &&
      hashText(currentFile) !== stateAfterCmd.writtenHash
    ) {
      const parsed = parseAndValidateTranscript(currentFile);
      if (parsed.ok) {
        const nextHash = hashText(currentFile);
        freehandState.update((current) => ({
          ...current,
          writtenHash: nextHash,
          writtenContent: currentFile,
          pendingTranscript: parsed.messages,
        }));
      } else {
        if (stateAfterCmd.writtenContent !== null) {
          await sandbox.writeTextFile({
            path: FREEHAND_TRANSCRIPT_PATH,
            content: stateAfterCmd.writtenContent,
          });
        }
        transcriptFeedback = `[harness] transcript.json edit rejected (${parsed.error}); reverted to previous transcript.`;
      }
    }

    const parts: string[] = [];
    if (stdout.text.length > 0) {
      parts.push(
        stdout.truncated
          ? `[stdout truncated to last ${MAX_STREAM_BYTES} bytes]\n${stdout.text}`
          : stdout.text,
      );
    }
    if (stderr.text.length > 0) {
      parts.push(
        stderr.truncated
          ? `[stderr truncated to last ${MAX_STREAM_BYTES} bytes]\n${stderr.text}`
          : `[stderr]\n${stderr.text}`,
      );
    }
    if (parts.length === 0) {
      parts.push("(no output)");
    }
    if (timedOut) {
      parts.push(`[timed out after ${timeoutS}s, exit code: 124]`);
    } else if (exitCode !== 0) {
      parts.push(`[exit code: ${exitCode}]`);
    }
    if (transcriptFeedback !== null) {
      parts.push(transcriptFeedback);
    }
    parts.push(formatMeterFooter(freehandState.get()));

    return parts.join("\n").trimEnd();
  },
});
