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
    const prepared = preparation.value;
    const materialized = await writeMaterializedAuthoredModules({
      prepared,
      runtimeAppRoot: snapshot.runtimeAppRoot,
    });

    const generation = {
      ...snapshot,
      authoredWorkflowModules: prepared.authoredWorkflowModules,
      fingerprint: materialized.fingerprint,
      sourceWatchPaths: [
        ...(snapshot.sourceWatchPaths ?? []),
        ...prepared.sourceModules.filter(
          (path) => !isPathInsideOrEqual(path, compileResult.manifest.agentRoot),
        ),
      ],
    };
    return prepared.workflowSourceFingerprint === undefined
      ? generation
      : { ...generation, workflowSourceFingerprint: prepared.workflowSourceFingerprint };
  } catch (error) {
    try {
      await rm(snapshot.snapshotRoot, { force: true, recursive: true });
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
  generation: DevelopmentGeneration,
): Promise<void> {
  await rm(generation.snapshotRoot, { force: true, recursive: true });
}

type PrunerState =
  | { readonly status: "idle"; readonly reconciliationPending: boolean }
  | {
      readonly status: "running";
      readonly queued: boolean;
      readonly reconciliationPending: boolean;
      readonly task: Promise<void>;
    }
  | {
      readonly status: "closing";
      readonly reconciliationPending: boolean;
      readonly task: Promise<void>;
    }
  | { readonly status: "closed" };

type PrunerEvent =
  | { readonly type: "request"; readonly task?: Promise<void> }
  | { readonly type: "prune-succeeded"; readonly removed: boolean }
  | { readonly type: "prune-failed" }
  | { readonly type: "reconcile-succeeded" }
  | { readonly type: "pass-completed" }
  | { readonly type: "close" };

function transitionPruner(state: PrunerState, event: PrunerEvent): PrunerState {
  switch (event.type) {
    case "request":
      switch (state.status) {
        case "idle":
          if (event.task === undefined) {
            throw new Error("Starting the development generation pruner requires a task promise.");
          }
          return {
            status: "running",
            queued: false,
            reconciliationPending: state.reconciliationPending,
            task: event.task,
          };
        case "running":
          return { ...state, queued: true };
        case "closing":
        case "closed":
          return state;
      }
    case "prune-succeeded":
      switch (state.status) {
        case "running":
        case "closing":
          return {
            ...state,
            reconciliationPending: state.reconciliationPending || event.removed,
          };
        case "idle":
        case "closed":
          throw new Error(
            `Cannot record development generation prune result in "${state.status}" state.`,
          );
      }
    case "prune-failed":
      switch (state.status) {
        case "running":
        case "closing":
          return { ...state, reconciliationPending: true };
        case "idle":
        case "closed":
          throw new Error(
            `Cannot record development generation prune failure in "${state.status}" state.`,
          );
      }
    case "reconcile-succeeded":
      switch (state.status) {
        case "running":
        case "closing":
          return { ...state, reconciliationPending: false };
        case "idle":
        case "closed":
          throw new Error(
            `Cannot record development generation reconciliation in "${state.status}" state.`,
          );
      }
    case "pass-completed":
      switch (state.status) {
        case "running":
          return state.queued
            ? { ...state, queued: false }
            : { status: "idle", reconciliationPending: state.reconciliationPending };
        case "closing":
          return { status: "closed" };
        case "idle":
        case "closed":
          throw new Error(
            `Cannot complete development generation prune pass in "${state.status}" state.`,
          );
      }
    case "close":
      switch (state.status) {
        case "idle":
          return { status: "closed" };
        case "running":
          return {
            status: "closing",
            reconciliationPending: state.reconciliationPending,
            task: state.task,
          };
        case "closing":
        case "closed":
          return state;
      }
  }
}

export function createDevelopmentGenerationPruner(input: {
  readonly appRoot: string;
  readonly onRuntimePruned?: () => Promise<void>;
}): DevelopmentGenerationPruner {
  let state: PrunerState = { status: "idle", reconciliationPending: false };

  const run = async (): Promise<void> => {
    while (true) {
      let pruned = false;
      try {
        const removed = await pruneDevelopmentRuntimeArtifactsSnapshots({ appRoot: input.appRoot });
        state = transitionPruner(state, { type: "prune-succeeded", removed });
        pruned = true;
      } catch (error) {
        state = transitionPruner(state, { type: "prune-failed" });
        console.warn(`[eve:dev] failed to prune runtime generations: ${String(error)}`);
      }
      if (
        pruned &&
        (state.status === "running" || state.status === "closing") &&
        state.reconciliationPending &&
        input.onRuntimePruned !== undefined
      ) {
        try {
          await input.onRuntimePruned();
          state = transitionPruner(state, { type: "reconcile-succeeded" });
        } catch (error) {
          console.warn(`[eve:dev] failed to reconcile expired Workflow runs: ${String(error)}`);
        }
      }
      state = transitionPruner(state, { type: "pass-completed" });
      if (state.status !== "running") return;
    }
  };

  return {
    request() {
      if (state.status === "idle") {
        const done = Promise.withResolvers<void>();
        state = transitionPruner(state, { type: "request", task: done.promise });
        void run().finally(done.resolve);
        return;
      }
      state = transitionPruner(state, { type: "request" });
    },
    async close() {
      state = transitionPruner(state, { type: "close" });
      if (state.status === "closing") {
        await state.task;
      }
    },
  };
}

export interface DevelopmentGenerationPruner {
  request(): void;
  close(): Promise<void>;
}
