// @linux-only: in-process TUI log filtering, rebuild status, and transport error rendering over MockScreen is OS-independent
import { describe, expect, it } from "vitest";

import {
  AUTHORED_ARTIFACTS_UPDATED_LOG_LINE,
  formatChangeDetectedLogLine,
} from "#internal/nitro/host/dev-watcher-log.js";
import type { SessionHandle } from "#shared/session.js";

import { EveTUIRunner } from "./runner.js";
import { TerminalRenderer } from "./terminal-renderer.js";
import { MockScreen, MockUserInput } from "./test/mock-terminal.js";
import { createStubSessionHandle } from "./test/stub-session.js";

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let index = 0;
  while (true) {
    const next = haystack.indexOf(needle, index);
    if (next === -1) return count;
    count += 1;
    index = next + needle.length;
  }
}

async function snapshotForLogMode(
  mode: "all" | "error" | "none",
  marks: { readonly stdout: string; readonly stderr: string; readonly sandbox: string },
): Promise<string> {
  const session = createStubSessionHandle();
  const screen = new MockScreen({ columns: 100, rows: 40 });
  const input = new MockUserInput();
  const renderer = new TerminalRenderer({
    captureForeignOutput: true,
    input,
    logs: mode,
    output: screen,
    unicode: true,
  });
  const runner = new EveTUIRunner({ renderer, session });
  const runPromise = runner.run().catch((error: unknown) => {
    if (error instanceof Error && error.message === "Interrupted") return;
    throw error;
  });

  try {
    await screen.waitForIdlePrompt(5_000);

    process.stdout.write(`${marks.stdout}\n`);
    process.stderr.write(`${marks.stderr}\n`);
    process.stdout.write(`eve: sandbox ${marks.sandbox}\n`);
    const snapshot = screen.snapshot();

    input.type("/exit");
    input.enter();
    await runPromise;

    return snapshot;
  } finally {
    input.ctrlC();
    input.ctrlC();
    await runPromise.catch(() => {});
    session.close();
  }
}

describe("EveTUIRunner logs, rebuild status, and transport errors", () => {
  it("filters foreign stdout, stderr, and sandbox output across all, error, and none log modes", async () => {
    const marks = {
      sandbox: "SANDBOX_LOG_MARK_6a2",
      stderr: "STDERR_LOG_MARK_9c1",
      stdout: "STDOUT_LOG_MARK_7b3",
    };

    const all = await snapshotForLogMode("all", marks);
    expect(all).toContain(marks.stdout);
    expect(all).toContain(marks.stderr);
    expect(all).toContain(marks.sandbox);

    const errors = await snapshotForLogMode("error", marks);
    expect(errors).not.toContain(marks.stdout);
    expect(errors).not.toContain(marks.stderr);
    expect(errors).not.toContain(marks.sandbox);

    const none = await snapshotForLogMode("none", marks);
    expect(none).not.toContain(marks.stdout);
    expect(none).not.toContain(marks.stderr);
    expect(none).not.toContain(marks.sandbox);
  });

  it("retroactively hides and restores buffered logs via /loglevel", async () => {
    const visibleStdout = "LOGLEVEL_STDOUT_MARK_4f2";
    const visibleStderr = "LOGLEVEL_STDERR_MARK_8d5";
    const hiddenStdout = "LOGLEVEL_HIDDEN_MARK_1a9";

    const session = createStubSessionHandle();
    const screen = new MockScreen({ columns: 100, rows: 40 });
    const input = new MockUserInput();
    const renderer = new TerminalRenderer({
      captureForeignOutput: true,
      input,
      logs: "all",
      output: screen,
      unicode: true,
    });
    const runner = new EveTUIRunner({ renderer, session });
    const runPromise = runner.run().catch((error: unknown) => {
      if (error instanceof Error && error.message === "Interrupted") return;
      throw error;
    });

    try {
      await screen.waitForIdlePrompt(5_000);

      process.stdout.write(`${visibleStdout}\n`);
      process.stderr.write(`${visibleStderr}\n`);
      const visible = screen.snapshot();
      expect(visible).toContain(visibleStdout);
      expect(visible).toContain(visibleStderr);

      input.type("/loglevel none");
      input.enter();
      await screen.waitForText("Logs hidden", 5_000);

      const hidden = screen.snapshot();
      expect(hidden).not.toContain(visibleStdout);
      expect(hidden).not.toContain(visibleStderr);

      process.stdout.write(`${hiddenStdout}\n`);
      expect(screen.snapshot()).not.toContain(hiddenStdout);

      input.type("/loglevel all");
      input.enter();
      await screen.waitForText("Showing all logs", 5_000);

      const restored = screen.snapshot();
      expect(restored).toContain(visibleStdout);
      expect(restored).toContain(hiddenStdout);
      expect(restored).toContain(visibleStderr);

      input.type("/exit");
      input.enter();
      await runPromise;
    } finally {
      input.ctrlC();
      input.ctrlC();
      await runPromise.catch(() => {});
      session.close();
    }
  });

  it("renders condensed in-place rebuild status with shortened paths", async () => {
    const appRoot = "/tmp/rebuild-status-app";
    const session = createStubSessionHandle();
    const screen = new MockScreen({ columns: 100, rows: 40 });
    const input = new MockUserInput();
    const renderer = new TerminalRenderer({
      captureForeignOutput: true,
      input,
      logs: "all",
      output: screen,
      unicode: true,
    });
    const runner = new EveTUIRunner({ renderer, session });
    const runPromise = runner.run().catch((error: unknown) => {
      if (error instanceof Error && error.message === "Interrupted") return;
      throw error;
    });

    try {
      await screen.waitForIdlePrompt(5_000);

      process.stdout.write(
        `${formatChangeDetectedLogLine(appRoot, [
          { event: "change", path: `${appRoot}/agent/agent.ts` },
        ])}\n`,
      );
      process.stdout.write(`${AUTHORED_ARTIFACTS_UPDATED_LOG_LINE}\n`);
      process.stdout.write(
        `${formatChangeDetectedLogLine(appRoot, [
          { event: "change", path: "/elsewhere/src/cli/dev/tui/setup-panel.ts" },
        ])}\n`,
      );
      process.stdout.write(`${AUTHORED_ARTIFACTS_UPDATED_LOG_LINE}\n`);

      const snapshot = screen.snapshot();
      expect(snapshot).toContain("tui/setup-panel.ts changed · rebuilt");
      expect(snapshot).not.toContain("agent/agent.ts");
      expect(snapshot).not.toContain("change detected");
      expect(snapshot).not.toContain("/elsewhere/src");

      input.type("/exit");
      input.enter();
      await runPromise;
    } finally {
      input.ctrlC();
      input.ctrlC();
      await runPromise.catch(() => {});
      session.close();
    }
  });

  it("renders console.warn in the server-log lane without duplicating the submitted prompt on error", async () => {
    const warning = "SIMULATED_SERVER_WARNING_4f2a";
    const prompt = "what can you do for me?";
    const releaseError = Promise.withResolvers<void>();
    const baseSession = createStubSessionHandle();
    const failingSession: SessionHandle = {
      ...baseSession,
      send: async () => {
        await releaseError.promise;
        throw new TypeError("fetch failed");
      },
    };

    const screen = new MockScreen({ columns: 100, rows: 40 });
    const input = new MockUserInput();
    const renderer = new TerminalRenderer({
      captureForeignOutput: true,
      input,
      logs: "all",
      output: screen,
      unicode: true,
    });
    const runner = new EveTUIRunner({ renderer, session: failingSession });
    const runPromise = runner.run().catch((error: unknown) => {
      if (error instanceof Error && error.message === "Interrupted") return;
      throw error;
    });

    try {
      await screen.waitForIdlePrompt(5_000);

      input.type(prompt);
      input.enter();
      console.warn(warning);

      await screen.waitForText("○ warn", 5_000);
      await screen.waitForText(warning, 5_000);

      const snapshot = screen.snapshot();
      expect(
        snapshot
          .split("\n")
          .some((line) => line.includes(warning) && line.trimStart().startsWith("│")),
      ).toBe(true);

      releaseError.resolve();
      await screen.waitForText("Error", 5_000);
      expect(countOccurrences(screen.snapshot(), prompt)).toBe(1);

      await screen.waitForIdlePrompt(5_000);
      input.type("/exit");
      input.enter();
      await runPromise;
    } finally {
      releaseError.resolve();
      input.ctrlC();
      input.ctrlC();
      await runPromise.catch(() => {});
      baseSession.close();
    }
  });

  it("renders an Error region and returns to the idle prompt after a transport failure", async () => {
    const screen = new MockScreen({ columns: 100, rows: 40 });
    const input = new MockUserInput();
    const renderer = new TerminalRenderer({
      input,
      output: screen,
      unicode: true,
    });
    const runner = new EveTUIRunner({
      createSession: async () => {
        throw new TypeError("fetch failed");
      },
      name: "TUI transport error",
      renderer,
    });
    const runPromise = runner.run().catch((error: unknown) => {
      if (error instanceof Error && error.message === "Interrupted") return;
      throw error;
    });

    try {
      await screen.waitForIdlePrompt(5_000);

      input.type("Trigger a transport failure.");
      input.enter();

      await screen.waitForText("Error", 5_000);
      await screen.waitForIdlePrompt(5_000);

      input.ctrlC();
      input.ctrlC();
      await runPromise;
    } finally {
      input.ctrlC();
      input.ctrlC();
      await runPromise.catch(() => {});
    }
  });
});
