import { basename } from "node:path";

import type { JobResult, RecordedModels } from "./result.ts";

export interface ContenderModels extends RecordedModels {
  /** The root agent's name: the source directory, else the job's harness. */
  readonly agent: string;
}

const agentName = (result: JobResult) => {
  const path = result.provenance?.source?.path;
  return path ? basename(path) : result.harness;
};

/** The models a job's trials actually ran on, merged across trials; undefined when none were recorded. */
export function contenderModels(result: JobResult): ContenderModels | undefined {
  const recorded = result.trials.flatMap((trial) => (trial.models ? [trial.models] : []));
  if (recorded.length === 0) return undefined;
  const delegates = new Map<string, Set<string>>();
  for (const models of recorded)
    for (const [name, ids] of Object.entries(models.delegates))
      delegates.set(name, new Set([...(delegates.get(name) ?? []), ...ids]));
  return {
    agent: agentName(result),
    root: [...new Set(recorded.flatMap((models) => models.root))].sort(),
    delegates: Object.fromEntries([...delegates].map(([name, ids]) => [name, [...ids].sort()])),
  };
}

/**
 * Model controls for contenders that run their authored models: every contender on the `none`
 * model label must record its parent models (a contender that names its model is controlled by
 * that name, and most harnesses record nothing), one agent must run the same models wherever it
 * appears (directly or as a delegate), and contenders that delegate must share parent models. A
 * contender that answers directly may use another parent model by design; it is shown, not gated.
 * A root agent run with its own `agent-env` is a distinct configuration and is checked under its
 * contender name.
 */
export function modelIssues(
  results: readonly JobResult[],
): { readonly job: string; readonly message: string }[] {
  const recorded = results.map((result) => ({ result, models: contenderModels(result) }));
  if (!recorded.some(({ models }) => models)) return [];
  const issues: { job: string; message: string }[] = [];
  const byAgent = new Map<string, { readonly job: string; readonly ids: string }>();
  let parent: { readonly job: string; readonly ids: string } | undefined;
  for (const { result, models } of recorded) {
    if (!models || models.root.length === 0) {
      if (result.model === "none")
        issues.push({ job: result.job, message: "no recorded parent model." });
      continue;
    }
    const root =
      result.provenance?.harnessSettings?.agentEnv !== undefined
        ? (result.contender ?? models.agent)
        : models.agent;
    for (const [agent, list] of [
      [root, models.root],
      ...Object.entries(models.delegates),
    ] as const) {
      if (list.length === 0) continue;
      const ids = list.join(", ");
      const seen = byAgent.get(agent);
      if (!seen) byAgent.set(agent, { job: result.job, ids });
      else if (seen.ids !== ids)
        issues.push({
          job: result.job,
          message: `${agent} ran ${ids} but ${seen.ids} in ${seen.job}.`,
        });
    }
    if (Object.keys(models.delegates).length > 0) {
      const ids = models.root.join(", ");
      if (!parent) parent = { job: result.job, ids };
      else if (parent.ids !== ids)
        issues.push({
          job: result.job,
          message: `parent model ${ids} differs from ${parent.ids} in ${parent.job}.`,
        });
    }
  }
  return issues;
}

/** One-line description of what ran, e.g. `v2: openai/gpt-5.6-sol-fast; d0: anthropic/claude-opus-4.8`. */
export function describeModels(models: ContenderModels | undefined): string {
  if (!models) return "not recorded";
  return [
    `${models.agent}: ${models.root.join(", ") || "none"}`,
    ...Object.entries(models.delegates).map(
      ([name, ids]) => `${name}: ${ids.join(", ") || "no model run"}`,
    ),
  ].join("; ");
}

/** Installed eve per agent service, read from declared harness settings. */
export function describeEve(result: JobResult): string {
  const settings = result.provenance?.harnessSettings ?? {};
  const parts = [
    `${contenderModels(result)?.agent ?? agentName(result)}: ${String(settings.eve ?? "not recorded")}`,
  ];
  if (typeof settings.delegateEve === "string") {
    try {
      for (const [name, eve] of Object.entries(
        JSON.parse(settings.delegateEve) as Record<string, unknown>,
      ))
        parts.push(`${name}: ${String(eve ?? "not recorded")}`);
    } catch {
      parts.push(`delegates: ${settings.delegateEve}`);
    }
  }
  return parts.join("; ");
}
