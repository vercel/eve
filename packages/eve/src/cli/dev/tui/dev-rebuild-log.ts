import { format } from "node:util";

import type { LogLevel, LogRecord } from "#context/logging.js";
import {
  parseDevRebuildLogLine,
  type DevRebuildLogUpdate,
} from "#internal/nitro/host/dev-watcher-log.js";
import { stripAnsi } from "#shared/terminal-text.js";

import { setConsoleRecordSubscriber, type ConsoleRecord } from "../console-records.js";
import type { DevDiagnostics } from "../diagnostics.js";
import type { Block } from "./blocks.js";
import { formatDevRebuildStatus, summarizeChangedFiles } from "./dev-rebuild-status.js";
import { formatStoredDiagnostic, presentDiagnostic } from "./diagnostic-presentation.js";
import { isLogVisible } from "./log-display-mode.js";
import type { DevBuildStatus } from "./status-line.js";
import type { LogDisplayMode } from "./types.js";

const devBuildProgressDelayMs = 250;
const devBuildLoadedStatusMs = 4_000;

export interface DevRebuildLogCapturePort {
  readonly captureForeignOutput: boolean;
  readonly diagnostics?: DevDiagnostics;
  readonly getLogMode: () => LogDisplayMode;
  readonly getBlockById: (id: string) => Block | undefined;
  readonly pushBlock: (block: Block) => void;
  readonly paint: () => void;
}

export class DevRebuildLogCapture {
  readonly #port: DevRebuildLogCapturePort;
  #restoreLogCapture?: () => void;
  #stdoutLogBuffer = "";
  #stderrLogBuffer = "";
  #delayedDevBuildError?: string;
  #devRebuild?: { id: string; summary: string };
  #devBuildStatus?: DevBuildStatus;
  #devBuildStatusVisible = false;
  #devBuildStatusTimer?: ReturnType<typeof setTimeout>;
  #devRebuildSequence = 0;

  constructor(port: DevRebuildLogCapturePort) {
    this.#port = port;
  }

  get visibleStatus(): DevBuildStatus | undefined {
    return this.#devBuildStatusVisible ? this.#devBuildStatus : undefined;
  }

  install(): void {
    if (this.#restoreLogCapture !== undefined || !this.#port.captureForeignOutput) return;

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
    this.#port.diagnostics?.subscribeLogRecords((record) => this.#displayLogRecord(record));
    this.#restoreLogCapture = () => {
      this.#port.diagnostics?.unsubscribeLogRecords();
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
      this.#port.diagnostics?.append({ source: "stdout", detail: this.#stdoutLogBuffer });
      if (this.#shouldRenderLog()) process.stdout.write(`${this.#stdoutLogBuffer}\n`);
      this.#stdoutLogBuffer = "";
    }
    if (this.#stderrLogBuffer.length > 0) {
      this.#port.diagnostics?.append({ source: "stderr", detail: this.#stderrLogBuffer });
      if (this.#shouldRenderLog()) process.stderr.write(`${this.#stderrLogBuffer}\n`);
      this.#stderrLogBuffer = "";
    }
  }

  clearStatus(): void {
    if (this.#devBuildStatusTimer !== undefined) clearTimeout(this.#devBuildStatusTimer);
    this.#devBuildStatus = undefined;
    this.#devBuildStatusVisible = false;
    this.#devBuildStatusTimer = undefined;
  }

  settle(incomingBlockId?: string): void {
    const active = this.#devRebuild;
    if (active === undefined) return;
    if (incomingBlockId !== undefined && incomingBlockId === active.id) return;
    this.#devRebuild = undefined;
    const block = this.#port.getBlockById(active.id);
    if (block !== undefined) block.live = false;
  }

  resetActiveRebuild(): void {
    this.#devRebuild = undefined;
  }

  flushDelayedErrors(): void {
    const body = this.#delayedDevBuildError;
    if (body === undefined) return;
    this.#delayedDevBuildError = undefined;
    this.#port.pushBlock({ kind: "log", title: "stderr", logLevel: "error", body, live: false });
    this.#port.paint();
  }

  #displayLogRecord(record: LogRecord): void {
    const fieldsText = record.fields === undefined ? "" : ` ${JSON.stringify(record.fields)}`;
    this.#handleCapturedStderr(
      `[eve:${record.namespace}] ${record.message}${fieldsText}`,
      record.level,
    );
    this.#port.paint();
  }

  #displayConsoleRecord(record: ConsoleRecord): void {
    const source = record.level === "error" || record.level === "warn" ? "stderr" : "stdout";
    this.#port.diagnostics?.append({ source, level: record.level, detail: record.text });
    if (source === "stderr") this.#handleCapturedStderr(stripAnsi(record.text), record.level);
    else this.#handleCapturedStdout(stripAnsi(record.text), record.level);
    this.#port.paint();
  }

  #handleForeignOutput(source: "stdout" | "stderr", text: string): void {
    const combined = (source === "stdout" ? this.#stdoutLogBuffer : this.#stderrLogBuffer) + text;
    if (source === "stdout" && parseDevRebuildLogLine(combined.trimEnd()) !== undefined) {
      this.#stdoutLogBuffer = "";
      this.#port.diagnostics?.append({ source, detail: combined.trimEnd() });
      this.#handleCapturedStdout(combined.trimEnd());
      this.#port.paint();
      return;
    }
    const lastNewline = combined.lastIndexOf("\n");
    const remainder = lastNewline === -1 ? combined : combined.slice(lastNewline + 1);

    if (source === "stdout") {
      this.#stdoutLogBuffer = remainder;
    } else {
      this.#stderrLogBuffer = remainder;
    }

    if (lastNewline === -1) return;

    const content = stripAnsi(combined.slice(0, lastNewline)).replace(/\s+$/u, "");
    if (content.trim().length === 0) return;

    this.#port.diagnostics?.append({ source, detail: content });
    if (source === "stdout") this.#handleCapturedStdout(content);
    else this.#handleCapturedStderr(content);
    this.#port.paint();
  }

  #handleCapturedStdout(content: string, logLevel?: LogLevel): void {
    let pending: string[] = [];
    const flushPending = () => {
      if (pending.length === 0) return;
      const body = pending.join("\n");
      pending = [];
      if (body.trim().length === 0) return;
      this.#port.pushBlock({ kind: "log", title: "stdout", logLevel, body, live: false });
    };

    for (const line of content.split("\n")) {
      const sandboxMessage = parseSandboxLogLine(line.trimEnd());
      if (sandboxMessage !== undefined) {
        flushPending();
        this.#port.pushBlock({ kind: "sandbox", logLevel, body: sandboxMessage, live: false });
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
    const failedIndex = lines.findIndex((line) => {
      return parseDevRebuildLogLine(line.trimEnd())?.kind === "failed";
    });
    if (failedIndex === -1) {
      if (this.#port.diagnostics === undefined) {
        this.#port.pushBlock({
          kind: "log",
          title: "stderr",
          logLevel,
          body: content,
          live: false,
        });
        return;
      }
      const presentation = presentDiagnostic(content, this.#port.diagnostics.displayPath);
      if (presentation.kind === "inline") {
        this.#port.pushBlock({
          kind: "log",
          title: "stderr",
          logLevel,
          body: presentation.text,
          live: false,
        });
        return;
      }
      this.#port.pushBlock({
        kind: "log",
        title: "stderr",
        body: formatStoredDiagnostic(presentation),
        logVisibility: "summary",
        logLevel,
        live: false,
      });
      this.#port.pushBlock({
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
      this.#port.pushBlock({ kind: "log", title: "stderr", logLevel, body: previous, live: false });
    }
    const failedBody = lines.slice(failedIndex).join("\n");
    this.#handleDevRebuildFailure(failedBody);
  }

  #handleDevRebuildFailure(body: string): void {
    this.clearStatus();
    if (this.#port.getLogMode() === "all") {
      if (body.trim().length === 0) return;
      this.#port.pushBlock({ kind: "log", title: "stderr", logLevel: "error", body, live: false });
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
      this.#port.pushBlock({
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
    this.#port.pushBlock({ kind: "log", title: "stdout", body: line, live: false });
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
          this.clearStatus();
        }
        this.#port.paint();
      },
      status.phase === "building" ? devBuildProgressDelayMs : devBuildLoadedStatusMs,
    );
  }

  #activeDevRebuildCycle(): { state: { id: string; summary: string }; block: Block } | undefined {
    const state = this.#devRebuild;
    if (state === undefined) return undefined;
    const block = this.#port.getBlockById(state.id);
    if (block === undefined || block.live !== true) return undefined;
    return { state, block };
  }

  #shouldRenderLog(level?: LogLevel): boolean {
    return isLogVisible(this.#port.getLogMode(), level);
  }
}

function chunkToString(chunk: string | Uint8Array, encoding?: BufferEncoding): string {
  return typeof chunk === "string" ? chunk : Buffer.from(chunk).toString(encoding);
}

function parseSandboxLogLine(line: string): string | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith("eve: ")) {
    return undefined;
  }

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
