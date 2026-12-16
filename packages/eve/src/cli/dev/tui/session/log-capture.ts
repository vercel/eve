import { format } from "node:util";

import type { LogLevel, LogRecord } from "#context/logging.js";
import {
  parseDevRebuildLogLine,
  type DevRebuildLogUpdate,
} from "#internal/nitro/host/dev-watcher-log.js";
import { stripAnsi } from "#shared/terminal-text.js";

import { setConsoleRecordSubscriber, type ConsoleRecord } from "../../console-records.js";
import type { DevDiagnostics } from "../../diagnostics.js";
import type { Block } from "../transcript/block-types.js";
import { formatDevRebuildStatus, summarizeChangedFiles } from "./dev-rebuild-status.js";
import { formatStoredDiagnostic, presentDiagnostic } from "./diagnostic-presentation.js";
import { isLogVisible, nextLogDisplayMode } from "../log-display-mode.js";
import type { DevBuildStatus } from "./status-line.js";
import type { LogDisplayMode } from "../types.js";

const LOG_LEVEL_HINT_MS = 5_000;
const DEV_BUILD_PROGRESS_DELAY_MS = 250;
const DEV_BUILD_LOADED_STATUS_MS = 4_000;

export interface LogCaptureOptions {
  readonly captureForeignOutput: boolean;
  readonly initialLogs: LogDisplayMode;
  readonly diagnostics?: DevDiagnostics;
  readonly pushBlock: (block: Block) => void;
  readonly getBlock: (id: string) => Block | undefined;
  readonly onPaint: () => void;
  readonly onModeChanged: () => void;
}

export class LogCapture {
  readonly #captureForeignOutput: boolean;
  readonly #diagnostics?: DevDiagnostics;
  readonly #pushBlock: (block: Block) => void;
  readonly #getBlock: (id: string) => Block | undefined;
  readonly #onPaint: () => void;
  readonly #onModeChanged: () => void;

  #logs: LogDisplayMode;
  #logLevelHintTimer?: ReturnType<typeof setTimeout>;
  #logLevelHintActive = false;
  #restoreLogCapture?: () => void;
  #stdoutLogBuffer = "";
  #stderrLogBuffer = "";
  #delayedDevBuildError?: string;
  #devRebuild?: { id: string; summary: string };
  #devBuildStatus?: DevBuildStatus;
  #devBuildStatusVisible = false;
  #devBuildStatusTimer?: ReturnType<typeof setTimeout>;
  #devRebuildSequence = 0;

  constructor(options: LogCaptureOptions) {
    this.#captureForeignOutput = options.captureForeignOutput;
    this.#logs = options.initialLogs;
    this.#diagnostics = options.diagnostics;
    this.#pushBlock = options.pushBlock;
    this.#getBlock = options.getBlock;
    this.#onPaint = options.onPaint;
    this.#onModeChanged = options.onModeChanged;
  }

  get mode(): LogDisplayMode {
    return this.#logs;
  }

  get logLevelHintActive(): boolean {
    return this.#logLevelHintActive;
  }

  get visibleDevBuildStatus(): DevBuildStatus | undefined {
    return this.#devBuildStatusVisible ? this.#devBuildStatus : undefined;
  }

  get activeRebuildId(): string | undefined {
    return this.#devRebuild?.id;
  }

  setMode(mode: LogDisplayMode): void {
    if (mode === this.#logs) return;
    this.#logs = mode;
    if (mode === "all") this.flushDelayedDevBuildErrors();
    this.#onModeChanged();
  }

  cycleMode(): void {
    this.#logLevelHintActive = true;
    if (this.#logLevelHintTimer !== undefined) clearTimeout(this.#logLevelHintTimer);
    this.#logLevelHintTimer = setTimeout(() => {
      this.#logLevelHintActive = false;
      this.#logLevelHintTimer = undefined;
      this.#onPaint();
    }, LOG_LEVEL_HINT_MS);
    this.setMode(nextLogDisplayMode(this.#logs));
    this.#onPaint();
  }

  flushDelayedDevBuildErrors(): void {
    const body = this.#delayedDevBuildError;
    if (body === undefined) return;
    this.#delayedDevBuildError = undefined;
    this.#pushBlock({ kind: "log", title: "stderr", logLevel: "error", body, live: false });
    this.#onPaint();
  }

  settleDevRebuild(): void {
    const active = this.#devRebuild;
    if (active === undefined) return;
    this.#devRebuild = undefined;
    const block = this.#getBlock(active.id);
    if (block !== undefined) block.live = false;
  }

  resetRebuild(): void {
    this.#devRebuild = undefined;
  }

  clearTimers(): void {
    if (this.#logLevelHintTimer !== undefined) {
      clearTimeout(this.#logLevelHintTimer);
      this.#logLevelHintTimer = undefined;
    }
    this.#logLevelHintActive = false;
    this.#clearDevBuildStatus();
  }

  isHiddenLog(block: Block): boolean {
    if (block.kind === "sandbox") return !isLogVisible(this.#logs, block.logLevel);
    if (block.kind !== "log") return false;
    if (block.logVisibility === "summary" && this.#logs === "all") return true;
    if (block.logVisibility === "all-only") return this.#logs !== "all";
    return !isLogVisible(this.#logs, block.logLevel);
  }

  install(): void {
    if (this.#restoreLogCapture !== undefined || !this.#captureForeignOutput) return;

    this.#stdoutLogBuffer = "";
    this.#stderrLogBuffer = "";

    const capture = (target: NodeJS.WriteStream, source: "stdout" | "stderr"): (() => void) => {
      const original = target.write.bind(target);
      target.write = ((
        chunk: string | Uint8Array,
        encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
        callback?: (error?: Error | null) => void,
      ): boolean => {
        const encoding = typeof encodingOrCallback === "string" ? encodingOrCallback : undefined;
        const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
        this.#handleForeignOutput(source, chunkToString(chunk, encoding));
        done?.();
        return true;
      }) as typeof target.write;
      return () => {
        target.write = original;
      };
    };

    const consoleMethods = ["error", "warn", "log", "info", "debug"] as const;
    const originals = consoleMethods.map((method) => [method, console[method]] as const);
    for (const method of consoleMethods) {
      console[method] = (...args: unknown[]) =>
        this.#displayConsoleRecord({
          level: method === "log" ? "info" : method,
          text: format(...args),
        });
    }
    setConsoleRecordSubscriber((record) => this.#displayConsoleRecord(record));
    const restoreStdout = capture(process.stdout, "stdout");
    const restoreStderr = capture(process.stderr, "stderr");
    this.#diagnostics?.subscribeLogRecords((record) => this.#displayLogRecord(record));
    this.#restoreLogCapture = () => {
      this.#diagnostics?.unsubscribeLogRecords();
      setConsoleRecordSubscriber(undefined);
      for (const [method, original] of originals) console[method] = original;
      restoreStdout();
      restoreStderr();
    };
  }

  remove(): void {
    const restore = this.#restoreLogCapture;
    if (restore === undefined) return;
    this.#restoreLogCapture = undefined;
    restore();

    if (this.#stdoutLogBuffer.length > 0) {
      this.#diagnostics?.append({ source: "stdout", detail: this.#stdoutLogBuffer });
      if (isLogVisible(this.#logs)) process.stdout.write(`${this.#stdoutLogBuffer}\n`);
      this.#stdoutLogBuffer = "";
    }
    if (this.#stderrLogBuffer.length > 0) {
      this.#diagnostics?.append({ source: "stderr", detail: this.#stderrLogBuffer });
      if (isLogVisible(this.#logs)) process.stderr.write(`${this.#stderrLogBuffer}\n`);
      this.#stderrLogBuffer = "";
    }
  }

  #displayLogRecord(record: LogRecord): void {
    const fieldsText = record.fields === undefined ? "" : ` ${JSON.stringify(record.fields)}`;
    this.#handleCapturedStderr(
      `[eve:${record.namespace}] ${record.message}${fieldsText}`,
      record.level,
    );
    this.#onPaint();
  }

  #displayConsoleRecord(record: ConsoleRecord): void {
    const source = record.level === "error" || record.level === "warn" ? "stderr" : "stdout";
    this.#diagnostics?.append({ source, level: record.level, detail: record.text });
    if (source === "stderr") this.#handleCapturedStderr(stripAnsi(record.text), record.level);
    else this.#handleCapturedStdout(stripAnsi(record.text), record.level);
    this.#onPaint();
  }

  #handleForeignOutput(source: "stdout" | "stderr", text: string): void {
    const combined = (source === "stdout" ? this.#stdoutLogBuffer : this.#stderrLogBuffer) + text;
    if (source === "stdout" && parseDevRebuildLogLine(combined.trimEnd()) !== undefined) {
      this.#stdoutLogBuffer = "";
      this.#diagnostics?.append({ source, detail: combined.trimEnd() });
      this.#handleCapturedStdout(combined.trimEnd());
      this.#onPaint();
      return;
    }
    const lastNewline = combined.lastIndexOf("\n");
    const remainder = lastNewline === -1 ? combined : combined.slice(lastNewline + 1);

    if (source === "stdout") this.#stdoutLogBuffer = remainder;
    else this.#stderrLogBuffer = remainder;
    if (lastNewline === -1) return;

    const content = stripAnsi(combined.slice(0, lastNewline)).replace(/\s+$/u, "");
    if (content.trim().length === 0) return;

    this.#diagnostics?.append({ source, detail: content });
    if (source === "stdout") this.#handleCapturedStdout(content);
    else this.#handleCapturedStderr(content);
    this.#onPaint();
  }

  #handleCapturedStdout(content: string, logLevel?: LogLevel): void {
    let pending: string[] = [];
    const flushPending = () => {
      if (pending.length === 0) return;
      const body = pending.join("\n");
      pending = [];
      if (body.trim().length === 0) return;
      this.#pushBlock({ kind: "log", title: "stdout", logLevel, body, live: false });
    };

    for (const line of content.split("\n")) {
      const sandboxMessage = parseSandboxLogLine(line.trimEnd());
      if (sandboxMessage !== undefined) {
        flushPending();
        this.#pushBlock({ kind: "sandbox", logLevel, body: sandboxMessage, live: false });
        continue;
      }

      const update = parseDevRebuildLogLine(line.trimEnd());
      if (update === undefined) {
        pending.push(line);
        continue;
      }
      flushPending();
      this.#applyDevRebuildUpdate(update, line.trimEnd());
    }
    flushPending();
  }

  #handleCapturedStderr(content: string, logLevel?: LogLevel): void {
    const lines = content.split("\n");
    const failedIndex = lines.findIndex(
      (line) => parseDevRebuildLogLine(line.trimEnd())?.kind === "failed",
    );
    if (failedIndex === -1) {
      if (this.#diagnostics === undefined) {
        this.#pushBlock({ kind: "log", title: "stderr", logLevel, body: content, live: false });
        return;
      }
      const presentation = presentDiagnostic(content, this.#diagnostics.displayPath);
      if (presentation.kind === "inline") {
        this.#pushBlock({
          kind: "log",
          title: "stderr",
          logLevel,
          body: presentation.text,
          live: false,
        });
        return;
      }
      this.#pushBlock({
        kind: "log",
        title: "stderr",
        body: formatStoredDiagnostic(presentation),
        logVisibility: "summary",
        logLevel,
        live: false,
      });
      this.#pushBlock({
        kind: "log",
        title: "stderr",
        body: content,
        logVisibility: "all-only",
        logLevel,
        live: false,
      });
      return;
    }

    const previous = lines.slice(0, failedIndex).join("\n");
    if (previous.trim().length > 0) {
      this.#pushBlock({ kind: "log", title: "stderr", logLevel, body: previous, live: false });
    }
    this.#handleDevRebuildFailure(lines.slice(failedIndex).join("\n"));
  }

  #handleDevRebuildFailure(body: string): void {
    this.#clearDevBuildStatus();
    if (this.#logs === "all") {
      if (body.trim().length === 0) return;
      this.#pushBlock({ kind: "log", title: "stderr", logLevel: "error", body, live: false });
      return;
    }
    this.#delayedDevBuildError = body;
  }

  #applyDevRebuildUpdate(update: DevRebuildLogUpdate, line: string): void {
    const cycle = this.#activeDevRebuildCycle();
    if (update.kind === "failed") {
      this.#handleDevRebuildFailure(line);
      return;
    }

    if (update.kind === "rebuilding") {
      const summary = summarizeChangedFiles(update.events, update.more);
      this.#setDevBuildStatus({ phase: "building", summary });
      if (cycle !== undefined) {
        cycle.state.summary = summary;
        cycle.block.body = formatDevRebuildStatus(summary, "rebuilding");
        return;
      }
      const id = `dev-rebuild:${this.#devRebuildSequence}`;
      this.#devRebuildSequence += 1;
      this.#devRebuild = { id, summary };
      this.#pushBlock({
        kind: "log",
        id,
        title: "stdout",
        body: formatDevRebuildStatus(summary, "rebuilding"),
        live: true,
      });
      return;
    }

    const summary = cycle?.state.summary ?? this.#devBuildStatus?.summary;
    if (summary !== undefined) this.#setDevBuildStatus({ phase: "complete", summary });
    if (cycle !== undefined) {
      cycle.block.body = formatDevRebuildStatus(cycle.state.summary, update.kind);
      if (update.kind === "rebuilt") this.#delayedDevBuildError = undefined;
      return;
    }
    if (update.kind === "rebuilt") this.#delayedDevBuildError = undefined;
    this.#pushBlock({ kind: "log", title: "stdout", body: line, live: false });
  }

  #setDevBuildStatus(status: DevBuildStatus): void {
    if (this.#devBuildStatusTimer !== undefined) clearTimeout(this.#devBuildStatusTimer);
    this.#devBuildStatus = status;
    this.#devBuildStatusVisible = status.phase === "complete";
    this.#devBuildStatusTimer = setTimeout(
      () => {
        if (status.phase === "building") {
          this.#devBuildStatusVisible = true;
          this.#devBuildStatusTimer = undefined;
        } else {
          this.#clearDevBuildStatus();
        }
        this.#onPaint();
      },
      status.phase === "building" ? DEV_BUILD_PROGRESS_DELAY_MS : DEV_BUILD_LOADED_STATUS_MS,
    );
  }

  #clearDevBuildStatus(): void {
    if (this.#devBuildStatusTimer !== undefined) clearTimeout(this.#devBuildStatusTimer);
    this.#devBuildStatus = undefined;
    this.#devBuildStatusVisible = false;
    this.#devBuildStatusTimer = undefined;
  }

  #activeDevRebuildCycle(): { state: { id: string; summary: string }; block: Block } | undefined {
    const state = this.#devRebuild;
    if (state === undefined) return undefined;
    const block = this.#getBlock(state.id);
    if (block === undefined || block.live !== true) return undefined;
    return { state, block };
  }
}

function chunkToString(chunk: string | Uint8Array, encoding?: BufferEncoding): string {
  return typeof chunk === "string" ? chunk : Buffer.from(chunk).toString(encoding);
}

function parseSandboxLogLine(line: string): string | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith("eve: ")) return undefined;
  const message = trimmed.slice("eve: ".length);
  return /\bsandbox\b/i.test(message) && !isLowValueSandboxLogLine(message) ? message : undefined;
}

function isLowValueSandboxLogLine(message: string): boolean {
  return (
    /^initializing (?:\d+ )?sandbox templates?\b/i.test(message) ||
    /^initialized \d+ sandbox\b/i.test(message) ||
    /^reused cached sandbox template\b/i.test(message) ||
    /^sandbox template "[^"]+" \([^)]+\): (checking|reusing)\b/i.test(message)
  );
}
