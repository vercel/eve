import { beforeEach, describe, expect, it, vi } from "vitest";

import type { DevelopmentGeneration } from "#internal/nitro/development-generation.js";
import type { CompileAgentResult } from "#compiler/compile-agent.js";

const mocks = vi.hoisted(() => ({
  prune: vi.fn(async (): Promise<boolean> => false),
  prepare: vi.fn(),
  stage: vi.fn(),
  materialize: vi.fn(),
  rm: vi.fn(async () => undefined),
}));

vi.mock("node:fs/promises", () => ({ rm: mocks.rm }));
vi.mock("#internal/nitro/dev-runtime-generation-metadata.js", () => ({
  finalizeDevelopmentGenerationMetadata: vi.fn(async () => undefined),
}));
vi.mock("#internal/authored-runtime-modules.js", () => ({
  prepareAuthoredRuntimeModules: mocks.prepare,
}));
vi.mock("#internal/materialized-authored-modules.js", () => ({
  writeMaterializedAuthoredModules: mocks.materialize,
}));

vi.mock("#internal/nitro/dev-runtime-artifacts.js", () => ({
  activateDevelopmentRuntimeArtifactsSnapshot: vi.fn(async () => undefined),
  pruneDevelopmentRuntimeArtifactsSnapshots: mocks.prune,
  stageDevelopmentRuntimeArtifactsSnapshot: mocks.stage,
}));

const { createDevelopmentGenerationPruner, stageDevelopmentGeneration } =
  await import("#internal/nitro/development-generation.js");

function createGeneration(id: string): DevelopmentGeneration {
  return {
    fingerprint: id,
    runtimeAppRoot: `/tmp/${id}/source/app`,
    snapshotRoot: `/tmp/${id}`,
    snapshotSourceRoot: `/tmp/${id}/source`,
    sourceRoot: "/tmp/app",
  };
}

describe("development generation staging", () => {
  const compileResult = {
    manifest: { agentRoot: "/tmp/app/agent" },
    paths: { moduleMapPath: "/tmp/app/modules.mjs" },
    project: { appRoot: "/tmp/app" },
  } as CompileAgentResult;
  beforeEach(() => {
    mocks.prepare.mockReset();
    mocks.stage.mockReset();
    mocks.materialize.mockReset();
    mocks.rm.mockClear();
  });

  it("overlaps preparation with staging and materializes only after both finish", async () => {
    const preparation = Promise.withResolvers<object>();
    const staging = Promise.withResolvers<DevelopmentGeneration>();
    mocks.prepare.mockReturnValue(preparation.promise);
    mocks.stage.mockReturnValue(staging.promise);
    mocks.materialize.mockResolvedValue({ fingerprint: "ready" });
    const result = stageDevelopmentGeneration(compileResult);
    expect(mocks.prepare).toHaveBeenCalledWith({
      appRoot: "/tmp/app",
      manifest: compileResult.manifest,
      moduleMapPath: "/tmp/app/modules.mjs",
    });
    expect(mocks.stage).toHaveBeenCalledOnce();
    preparation.resolve({
      authoredWorkflowModules: {},
      sourceModules: ["/tmp/app/agent/tools/plan.ts", "/tmp/lib/run.ts"],
    });
    await Promise.resolve();
    expect(mocks.materialize).not.toHaveBeenCalled();
    staging.resolve({
      ...createGeneration("parallel"),
      sourceWatchPaths: ["/tmp/app/package.json"],
    });
    expect(await result).toMatchObject({
      fingerprint: "ready",
      sourceWatchPaths: ["/tmp/app/package.json", "/tmp/lib/run.ts"],
    });
    expect(mocks.rm).not.toHaveBeenCalled();
  });

  it("waits for staging before cleaning up a rejected preparation", async () => {
    const staging = Promise.withResolvers<DevelopmentGeneration>();
    const error = new Error("bundle failed");
    mocks.prepare.mockRejectedValue(error);
    mocks.stage.mockReturnValue(staging.promise);
    const result = stageDevelopmentGeneration(compileResult);
    const observed = result.catch((failure) => failure);
    await Promise.resolve();
    expect(mocks.rm).not.toHaveBeenCalled();
    staging.resolve(createGeneration("discard"));
    expect(await observed).toBe(error);
    expect(mocks.materialize).not.toHaveBeenCalled();
    expect(mocks.rm).toHaveBeenCalledWith("/tmp/discard", { force: true, recursive: true });
  });

  it("retains both failures when parallel operations reject", async () => {
    const errors = [new Error("prepare"), new Error("stage")];
    mocks.prepare.mockRejectedValue(errors[0]);
    mocks.stage.mockRejectedValue(errors[1]);
    const error = await stageDevelopmentGeneration(compileResult).catch((failure) => failure);
    expect(error).toBeInstanceOf(AggregateError);
    expect(error.errors).toEqual(errors);
    expect(mocks.rm).not.toHaveBeenCalled();
  });
});

describe("development generation pruner", () => {
  beforeEach(() => {
    mocks.prune.mockReset();
    mocks.prune.mockResolvedValue(false);
  });

  it("skips reconciliation after a no-op prune", async () => {
    const onRuntimePruned = vi.fn(async () => undefined);
    createDevelopmentGenerationPruner({
      appRoot: "/tmp/app-no-op-prune",
      onRuntimePruned,
    }).request();

    await vi.waitFor(() => expect(mocks.prune).toHaveBeenCalledOnce());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mocks.prune).toHaveBeenCalledWith({ appRoot: "/tmp/app-no-op-prune" });
    expect(onRuntimePruned).not.toHaveBeenCalled();
  });

  it("coalesces requests made during a prune into one more pass", async () => {
    const pruning = Promise.withResolvers<boolean>();
    mocks.prune.mockReturnValueOnce(pruning.promise);
    const pruner = createDevelopmentGenerationPruner({ appRoot: "/tmp/app-coalesce" });

    pruner.request();
    pruner.request();
    pruner.request();
    pruning.resolve(false);

    await vi.waitFor(() => expect(mocks.prune).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mocks.prune).toHaveBeenCalledTimes(2);
  });

  it("close waits for the running pass and starts no other", async () => {
    const pruning = Promise.withResolvers<boolean>();
    mocks.prune.mockReturnValueOnce(pruning.promise);
    const pruner = createDevelopmentGenerationPruner({ appRoot: "/tmp/app-close" });
    pruner.request();
    pruner.request();
    let closed = false;

    const closing = pruner.close().then(() => {
      closed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(closed).toBe(false);
    pruning.resolve(false);
    await closing;
    pruner.request();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(mocks.prune).toHaveBeenCalledOnce();
  });

  it("retries failed reconciliation on a later request even when pruning is a no-op", async () => {
    const reconciliation = Promise.withResolvers<void>();
    mocks.prune.mockResolvedValueOnce(true);
    const onRuntimePruned = vi
      .fn()
      .mockReturnValueOnce(reconciliation.promise)
      .mockResolvedValue(undefined);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const pruner = createDevelopmentGenerationPruner({
      appRoot: "/tmp/app-reconcile",
      onRuntimePruned,
    });
    try {
      pruner.request();
      await vi.waitFor(() => expect(onRuntimePruned).toHaveBeenCalledOnce());
      reconciliation.reject(new Error("storage unavailable"));
      await vi.waitFor(() => expect(warning).toHaveBeenCalledOnce());
      pruner.request();
      await vi.waitFor(() => expect(onRuntimePruned).toHaveBeenCalledTimes(2));
      expect(mocks.prune).toHaveBeenCalledTimes(2);
      expect(warning).toHaveBeenCalledExactlyOnceWith(
        "[eve:dev] failed to reconcile expired Workflow runs: Error: storage unavailable",
      );
    } finally {
      reconciliation.resolve();
      warning.mockRestore();
    }
  });

  it("does not reconcile failed pruning and retries a pending prune request", async () => {
    const pruning = Promise.withResolvers<boolean>();
    mocks.prune.mockReturnValueOnce(pruning.promise).mockResolvedValueOnce(false);
    const onRuntimePruned = vi.fn(async () => undefined);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const pruner = createDevelopmentGenerationPruner({
      appRoot: "/tmp/app-prune-failure",
      onRuntimePruned,
    });
    try {
      pruner.request();
      pruner.request();
      pruning.reject(new Error("filesystem unavailable"));
      await vi.waitFor(() => expect(onRuntimePruned).toHaveBeenCalledOnce());
      expect(mocks.prune).toHaveBeenCalledTimes(2);
      expect(warning).toHaveBeenCalledExactlyOnceWith(
        "[eve:dev] failed to prune runtime generations: Error: filesystem unavailable",
      );
    } finally {
      warning.mockRestore();
    }
  });

  it("ignores requests after closing while idle and shares concurrent close waits", async () => {
    const idlePruner = createDevelopmentGenerationPruner({ appRoot: "/tmp/app-idle-close" });
    await idlePruner.close();
    idlePruner.request();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mocks.prune).not.toHaveBeenCalled();

    const pruning = Promise.withResolvers<boolean>();
    mocks.prune.mockReturnValueOnce(pruning.promise);
    const runningPruner = createDevelopmentGenerationPruner({
      appRoot: "/tmp/app-concurrent-close",
    });
    runningPruner.request();

    let resolved = 0;
    const firstClose = runningPruner.close().then(() => {
      resolved += 1;
    });
    const secondClose = runningPruner.close().then(() => {
      resolved += 1;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(resolved).toBe(0);

    pruning.resolve(false);
    await Promise.all([firstClose, secondClose]);
    expect(resolved).toBe(2);
    expect(mocks.prune).toHaveBeenCalledOnce();
  });
});
