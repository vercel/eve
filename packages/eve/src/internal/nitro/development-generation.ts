import { rm } from "node:fs/promises";

import type { AuthoredWorkflowModules } from "#internal/workflow-bundle/builder-support.js";
import type { CompileAgentResult } from "#compiler/compile-agent.js";
import { prepareAuthoredRuntimeModules } from "#internal/authored-runtime-modules.js";
import { writeMaterializedAuthoredModules } from "#internal/materialized-authored-modules.js";
import {
  activateDevelopmentRuntimeArtifactsSnapshot,
  pruneDevelopmentRuntimeArtifactsSnapshots,
  stageDevelopmentRuntimeArtifactsSnapshot,
  type DevelopmentRuntimeArtifactsSnapshot,
} from "#internal/nitro/dev-runtime-artifacts.js";
import { isPathInsideOrEqual } from "#shared/path-inside.js";

export interface DevelopmentGeneration extends DevelopmentRuntimeArtifactsSnapshot {
  readonly authoredWorkflowModules?: AuthoredWorkflowModules;
  readonly fingerprint: string;
  readonly workflowSourceFingerprint?: string;
}

export interface DevelopmentGenerationPruner {
  request(): void;
  close(): Promise<void>;
}

export async function stageDevelopmentGeneration(
  compileResult: CompileAgentResult,
): Promise<DevelopmentGeneration> {
  const [preparation, staging] = await Promise.allSettled([
    prepareAuthoredRuntimeModules({
      appRoot: compileResult.project.appRoot,
      manifest: compileResult.manifest,
      moduleMapPath: compileResult.paths.moduleMapPath,
    }),
    stageDevelopmentRuntimeArtifactsSnapshot(compileResult),
  ]);

  if (staging.status === "rejected") {
    if (preparation.status === "rejected") {
      throw new AggregateError(
        [preparation.reason, staging.reason],
        "Failed to stage development generation.",
      );
    }
    throw staging.reason;
  }

  const snapshot = staging.value;

  try {
    if (preparation.status === "rejected") throw preparation.reason;

    return await materializeDevelopmentGeneration({
      compileResult,
      prepared: preparation.value,
      snapshot,
    });
  } catch (error) {
    try {
      await discardDevelopmentGeneration(snapshot);
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        `Failed to materialize and discard development generation "${snapshot.snapshotRoot}".`,
      );
    }
    throw error;
  }
}

export async function activateDevelopmentGeneration(input: {
  readonly appRoot: string;
  readonly generation: DevelopmentGeneration;
}): Promise<void> {
  await activateDevelopmentRuntimeArtifactsSnapshot({
    appRoot: input.appRoot,
    snapshot: input.generation,
  });
}

export async function discardDevelopmentGeneration(
  generation: DevelopmentRuntimeArtifactsSnapshot,
): Promise<void> {
  await rm(generation.snapshotRoot, { force: true, recursive: true });
}

export function createDevelopmentGenerationPruner(input: {
  readonly appRoot: string;
  readonly onRuntimePruned?: () => Promise<void>;
}): DevelopmentGenerationPruner {
  let closed = false;
  let queued = false;
  let reconciliationPending = false;
  let running: Promise<void> | undefined;

  const runPass = async (): Promise<void> => {
    while (!closed) {
      let passSucceeded = false;

      try {
        const removed = await pruneDevelopmentRuntimeArtifactsSnapshots({ appRoot: input.appRoot });
        passSucceeded = true;
        reconciliationPending = reconciliationPending || removed;
      } catch (error) {
        reconciliationPending = true;
        console.warn(`[eve:dev] failed to prune runtime generations: ${String(error)}`);
      }

      if (
        passSucceeded &&
        reconciliationPending &&
        input.onRuntimePruned !== undefined &&
        !closed
      ) {
        try {
          await input.onRuntimePruned();
          reconciliationPending = false;
        } catch (error) {
          console.warn(`[eve:dev] failed to reconcile expired Workflow runs: ${String(error)}`);
        }
      }

      if (!queued || closed) {
        return;
      }

      queued = false;
    }
  };

  return {
    request() {
      if (closed) return;
      if (running !== undefined) {
        queued = true;
        return;
      }
      running = runPass().finally(() => {
        running = undefined;
      });
    },
    async close() {
      closed = true;
      await running;
    },
  };
}

async function materializeDevelopmentGeneration(input: {
  readonly compileResult: CompileAgentResult;
  readonly prepared: Awaited<ReturnType<typeof prepareAuthoredRuntimeModules>>;
  readonly snapshot: DevelopmentRuntimeArtifactsSnapshot;
}): Promise<DevelopmentGeneration> {
  const { prepared, snapshot } = input;
  const materialized = await writeMaterializedAuthoredModules({
    prepared,
    runtimeAppRoot: snapshot.runtimeAppRoot,
  });
  const sourceWatchPaths = [
    ...(snapshot.sourceWatchPaths ?? []),
    ...prepared.sourceModules.filter(
      (path) => !isPathInsideOrEqual(path, input.compileResult.manifest.agentRoot),
    ),
  ];

  return {
    ...snapshot,
    authoredWorkflowModules: prepared.authoredWorkflowModules,
    fingerprint: materialized.fingerprint,
    sourceWatchPaths,
    ...(prepared.workflowSourceFingerprint === undefined
      ? {}
      : { workflowSourceFingerprint: prepared.workflowSourceFingerprint }),
  };
}
