import { resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runEvalCommand } from "#evals/cli/eval.js";
import type { EveEval } from "#evals/types.js";

vi.mock("#internal/application/paths.js", () => ({
  resolveApplicationRoot: vi.fn(() => "/app"),
}));
vi.mock("#internal/project-context.js", () => ({
  resolveEveProjectContext: vi.fn(async () => ({ kind: "standalone" })),
}));
vi.mock("#cli/dev/environment.js", () => ({
  loadDevelopmentEnvironmentFiles: vi.fn(),
}));
vi.mock("#evals/runner/discover.js", () => ({
  discoverAndImportEvals: vi.fn(async () => []),
  discoverEvalConfig: vi.fn(async () => ({})),
  findMisplacedEvalDirs: vi.fn(async () => []),
}));

vi.mock("#cli/dev/in-process-dev.js", () => ({
  createInProcessDevelopmentServer: vi.fn(() => ({
    close: vi.fn(async () => {}),
    start: vi.fn(async () => ({ url: "http://127.0.0.1:4000" })),
  })),
}));
vi.mock("#evals/cli/eval-client.js", () => ({ createEvalClient: vi.fn(async () => ({})) }));
vi.mock("#evals/target.js", () => ({
  createNoTargetHandle: vi.fn(() => ({ kind: "none", url: "" })),
  resolveEvalTargetHandle: vi.fn(async () => ({})),
}));
vi.mock("#evals/runner/run-evals.js", () => ({
  runEvals: vi.fn(async () => ({ failed: 0, scored: 0 })),
}));
vi.mock("#evals/cli/eval-state-directory.js", () => ({
  createEvalStateDirectory: vi.fn(async () => "/app/.eve/eval-servers/run_1"),
  removeEvalStateDirectory: vi.fn(async () => {}),
}));
vi.mock("#execution/sandbox/active-connections.js", () => ({
  shutdownActiveSandboxConnections: vi.fn(async () => {}),
}));

const { discoverAndImportEvals, discoverEvalConfig } = vi.mocked(
  await import("#evals/runner/discover.js"),
  { partial: true },
);
const { resolveEveProjectContext } = vi.mocked(await import("#internal/project-context.js"));
const { runEvals } = vi.mocked(await import("#evals/runner/run-evals.js"));
const { createInProcessDevelopmentServer } = vi.mocked(await import("#cli/dev/in-process-dev.js"));
const { createEvalClient } = vi.mocked(await import("#evals/cli/eval-client.js"));
const { removeEvalStateDirectory } = vi.mocked(await import("#evals/cli/eval-state-directory.js"));

function createEval(id: string, tags?: readonly string[]): EveEval {
  return { _tag: "EveEval", id, tags, test: async () => {} };
}

function createLogger() {
  return { error: vi.fn(), log: vi.fn() };
}

describe("runEvalCommand list mode", () => {
  beforeEach(() => {
    process.exitCode = undefined;
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.clearAllMocks();
  });

  it("lists an empty JSON array when exclusion removes every eval", async () => {
    discoverAndImportEvals.mockResolvedValueOnce([createEval("cancel", ["real-model"])]);
    const logger = createLogger();

    await runEvalCommand([], { excludeTag: ["real-model"], json: true, list: true }, logger);

    expect(process.exitCode).toBeUndefined();
    expect(logger.error).not.toHaveBeenCalled();
    expect(logger.log).toHaveBeenCalledTimes(1);
    expect(JSON.parse(logger.log.mock.calls[0]![0] as string)).toEqual([]);
  });

  it("lists only the evals that survive exclusion", async () => {
    discoverAndImportEvals.mockResolvedValueOnce([
      createEval("judged", ["real-model"]),
      createEval("mock-capable"),
    ]);
    const logger = createLogger();

    await runEvalCommand([], { excludeTag: ["real-model"], json: true, list: true }, logger);

    expect(process.exitCode).toBeUndefined();
    const listing = JSON.parse(logger.log.mock.calls[0]![0] as string) as { id: string }[];
    expect(listing.map((entry) => entry.id)).toEqual(["mock-capable"]);
  });

  it("still succeeds with the exclusion notice on a non-list run", async () => {
    discoverAndImportEvals.mockResolvedValueOnce([createEval("cancel", ["real-model"])]);
    const logger = createLogger();

    await runEvalCommand([], { excludeTag: ["real-model"] }, logger);

    expect(process.exitCode).toBeUndefined();
    expect(logger.log).toHaveBeenCalledWith(
      "All 1 matching evals are excluded by tags (real-model); nothing to run.",
    );
  });

  it("keeps exit 2 when an include tag matches nothing, even in list mode", async () => {
    discoverAndImportEvals.mockResolvedValueOnce([createEval("mock-capable")]);
    const logger = createLogger();

    await runEvalCommand([], { json: true, list: true, tag: ["nonexistent"] }, logger);

    expect(process.exitCode).toBe(2);
    expect(logger.error).toHaveBeenCalledWith("No evals matched the provided tags (nonexistent).");
  });
});

describe("runEvalCommand local server state", () => {
  const env = { ...process.env };

  beforeEach(() => {
    process.exitCode = undefined;
    vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    discoverAndImportEvals.mockResolvedValueOnce([createEval("weather")]);
  });

  afterEach(() => {
    process.env = { ...env };
    process.exitCode = undefined;
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it("removes the eval server's state when the run ends", async () => {
    await runEvalCommand([], {}, createLogger(), "/app");

    expect(removeEvalStateDirectory).toHaveBeenCalledWith("/app/.eve/eval-servers/run_1");
  });

  it("keeps the eval server's state with --keep-state and says where", async () => {
    const logger = createLogger();

    await runEvalCommand([], { keepState: true }, logger, "/app");

    expect(removeEvalStateDirectory).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      "Kept the eval server's state in .eve/eval-servers/run_1.",
    );
    expect(process.exitCode).toBeUndefined();
  });

  it("warns that --keep-state does nothing against a remote server", async () => {
    const logger = createLogger();

    await runEvalCommand([], { keepState: true, url: "https://agent.example" }, logger, "/app");

    expect(logger.error).toHaveBeenCalledWith(
      "--keep-state has no effect with --url: the remote server keeps its own state.",
    );
    expect(removeEvalStateDirectory).not.toHaveBeenCalled();
  });
});

describe("runEvalCommand exit codes", () => {
  beforeEach(() => {
    process.exitCode = undefined;
    vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    discoverAndImportEvals.mockResolvedValueOnce([createEval("weather")]);
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  function resolveSummary(summary: Record<string, unknown>) {
    runEvals.mockResolvedValueOnce({ failed: 0, scored: 0, ...summary } as never);
  }

  it("exits 0 when the gate passes despite failed evals", async () => {
    resolveSummary({ failed: 2, gate: { passed: true } });
    await runEvalCommand([], {}, createLogger(), "/app");
    expect(process.exitCode).toBeUndefined();
  });

  it("exits 1 when the gate fails even though no eval failed", async () => {
    resolveSummary({ gate: { passed: false, reason: "below 90%" } });
    await runEvalCommand([], {}, createLogger(), "/app");
    expect(process.exitCode).toBe(1);
  });

  it("exits 3 when the spend cap stopped the run, whatever the gate says", async () => {
    resolveSummary({
      gate: { passed: true },
      spend: { capExceeded: true, skippedDueToCap: 1, totalUsd: 2, unpricedEvals: 0 },
    });
    await runEvalCommand([], {}, createLogger(), "/app");
    expect(process.exitCode).toBe(3);
  });

  it("keeps exit code 3 when teardown fails after the cap stopped the run", async () => {
    discoverEvalConfig.mockResolvedValueOnce({
      teardown: async () => {
        throw new Error("teardown failed");
      },
    } as never);
    resolveSummary({
      spend: { capExceeded: true, skippedDueToCap: 1, totalUsd: 2, unpricedEvals: 0 },
    });
    const logger = createLogger();

    await runEvalCommand([], {}, logger, "/app");

    expect(logger.error).toHaveBeenCalledWith("Eval cleanup failed: teardown failed");
    expect(process.exitCode).toBe(3);
  });

  it("exits 1 when teardown fails after an otherwise passing run", async () => {
    discoverEvalConfig.mockResolvedValueOnce({
      teardown: async () => {
        throw new Error("teardown failed");
      },
    } as never);

    await runEvalCommand([], {}, createLogger(), "/app");

    expect(process.exitCode).toBe(1);
  });

  it("exits 1 without a gate when an eval failed", async () => {
    resolveSummary({ failed: 1 });
    await runEvalCommand([], {}, createLogger(), "/app");
    expect(process.exitCode).toBe(1);
  });

  it("exits 2 for an invalid --max-spend", async () => {
    const logger = createLogger();
    await runEvalCommand([], { maxSpend: "-1" }, logger, "/app");
    expect(process.exitCode).toBe(2);
    expect(logger.error).toHaveBeenCalledWith('--max-spend must be a positive number; got "-1".');
    expect(runEvals).not.toHaveBeenCalled();
  });

  it("passes --max-spend to the run", async () => {
    await runEvalCommand([], { maxSpend: "1.5" }, createLogger(), "/app");
    expect(runEvals).toHaveBeenCalledWith(expect.objectContaining({ maxSpendUsd: 1.5 }));
  });
});

describe("runEvalCommand with target none", () => {
  beforeEach(() => {
    process.exitCode = undefined;
    vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    discoverAndImportEvals.mockResolvedValueOnce([createEval("weather")]);
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
    vi.clearAllMocks();
    discoverEvalConfig.mockReset();
    discoverEvalConfig.mockResolvedValue({} as never);
  });

  it("starts no server and creates no client", async () => {
    discoverEvalConfig.mockResolvedValueOnce({ target: "none" } as never);

    await runEvalCommand([], {}, createLogger(), "/app");

    expect(createInProcessDevelopmentServer).not.toHaveBeenCalled();
    expect(createEvalClient).not.toHaveBeenCalled();
    expect(runEvals).toHaveBeenCalledWith(
      expect.objectContaining({ client: undefined, target: { kind: "none", url: "" } }),
    );
  });

  it("exits 2 when --url is passed", async () => {
    discoverEvalConfig.mockResolvedValueOnce({ target: "none" } as never);
    const logger = createLogger();

    await runEvalCommand([], { url: "https://agent.example" }, logger, "/app");

    expect(process.exitCode).toBe(2);
    expect(logger.error).toHaveBeenCalledWith(
      '--url cannot be used when evals.config.ts sets target: "none".',
    );
    expect(runEvals).not.toHaveBeenCalled();
  });

  it("exits 2 when targetAuth is configured", async () => {
    discoverEvalConfig.mockResolvedValueOnce({
      target: "none",
      targetAuth: async () => undefined,
    } as never);
    const logger = createLogger();

    await runEvalCommand([], {}, logger, "/app");

    expect(process.exitCode).toBe(2);
    expect(runEvals).not.toHaveBeenCalled();
  });

  it("warns that --keep-state does nothing", async () => {
    discoverEvalConfig.mockResolvedValueOnce({ target: "none" } as never);
    const logger = createLogger();

    await runEvalCommand([], { keepState: true }, logger, "/app");

    expect(logger.error).toHaveBeenCalledWith(
      '--keep-state has no effect when evals.config.ts sets target: "none".',
    );
  });

  it("needs no agent project when the config sets target none", async () => {
    discoverEvalConfig.mockResolvedValueOnce({ target: "none" } as never);

    await runEvalCommand([], {}, createLogger(), "/app");

    expect(resolveEveProjectContext).not.toHaveBeenCalled();
    expect(runEvals).toHaveBeenCalled();
  });

  it("fails before starting a server when an agent run has no agent project", async () => {
    resolveEveProjectContext.mockRejectedValueOnce(new Error("No eve project contains /app."));

    await expect(runEvalCommand([], {}, createLogger(), "/app")).rejects.toThrow(
      "No eve project contains /app.",
    );

    expect(createInProcessDevelopmentServer).not.toHaveBeenCalled();
    expect(runEvals).not.toHaveBeenCalled();
  });
});

describe("runEvalCommand --evals-dir", () => {
  beforeEach(() => {
    vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it("discovers evals and config in the given directory", async () => {
    discoverAndImportEvals.mockResolvedValueOnce([createEval("weather")]);

    await runEvalCommand([], { evalsDir: "suites/x" }, createLogger(), "/app");

    const evalsDir = resolve("suites/x");
    expect(discoverAndImportEvals).toHaveBeenCalledWith("/app", undefined, evalsDir);
    expect(discoverEvalConfig).toHaveBeenCalledWith("/app", evalsDir);
  });
});
