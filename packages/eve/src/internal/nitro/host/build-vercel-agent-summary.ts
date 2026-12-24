import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { resolveConnectionValue } from "#compiler/stack/connection-definition.js";
import { isDisabledToolSentinel } from "#tools/definition.js";
import { isDynamicSentinel } from "#dynamic/definition.js";
import { connectionEventRoute } from "#execution/subscriptions/path.js";
import type { RuntimeAgentDefinition } from "#hosts/runtime/blueprint.js";
import { flattenAgentConfigExtensions } from "#hosts/runtime/lower-agent-config.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import { configuredModelIdOf } from "#models/options.js";
import {
  normalizeChannelKindForDisplay,
  VERCEL_EVE_AGENT_SUMMARY_KIND,
  VERCEL_EVE_AGENT_SUMMARY_VERSION,
  type VercelEveAgentSummary,
} from "#internal/vercel-agent-summary.js";
import { resolveSchedulesFromConfig } from "#schedules/runtime/resolve-schedule.js";
import { isDynamicModelDefinition } from "#shared/agent-definition.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#shared/agent-node-id.js";
import { joinEveRoutePath } from "#shared/eve-route-path.js";
import type { HostBuildMetadata } from "#shared/host-metadata.js";
import { normalizePublicRoutePrefix } from "#shared/public-route-prefix.js";

export function buildVercelAgentSummary(input: {
  agentConfig: RuntimeAgentDefinition;
  generatorVersion?: string;
  hostMetadata: HostBuildMetadata;
  publicRoutePrefix?: string;
}): VercelEveAgentSummary {
  const { hostMetadata } = input;
  const config = flattenAgentConfigExtensions(input.agentConfig);
  const agentName = config.name ?? hostMetadata.agentName;
  const rootNodeMeta = hostMetadata.nodes[ROOT_COMPILED_AGENT_NODE_ID]!;
  const prefix = normalizePublicRoutePrefix(input.publicRoutePrefix) ?? "";
  const isDynamicModel = isDynamicModelDefinition(config.model);
  const modelId = configuredModelIdOf(config.model) ?? "unknown";

  const instructionPairs: readonly (readonly [string, unknown])[] =
    config.instructions === undefined
      ? []
      : Array.isArray(config.instructions)
        ? config.instructions.map((entry, idx) => [`instructions/${idx}.md`, entry] as const)
        : typeof config.instructions === "object" &&
            config.instructions !== null &&
            !("content" in config.instructions)
          ? Object.entries(config.instructions).map(
              ([key, entry]) => [`instructions/${key}.ts`, entry] as const,
            )
          : [["instructions.md", config.instructions] as const];
  const instructions: VercelEveAgentSummary["instructions"][number][] = [];
  for (const [logicalPath, entry] of instructionPairs) {
    if (isDynamicSentinel(entry)) continue;
    if (typeof entry === "string") {
      instructions.push({
        content: entry,
        logicalPath,
        role: "system",
        sourceKind: "markdown",
      });
    } else if (typeof entry === "object" && entry !== null && "content" in entry) {
      const rec = entry as { readonly content: string; readonly role?: "system" | "user" };
      instructions.push({
        content: rec.content,
        logicalPath,
        role: rec.role ?? "system",
        sourceKind: "module",
      });
    }
  }

  const schedules = resolveSchedulesFromConfig(config.schedules, agentName).map(
    ({ cron, logicalPath, name, timezone }) => ({
      cron,
      logicalPath,
      name,
      ...(timezone !== undefined && { timezone }),
    }),
  );

  const tools = Object.entries(config.tools ?? {}).flatMap(([name, entry]) => {
    if (
      isDynamicSentinel(entry) ||
      isDisabledToolSentinel(entry) ||
      typeof entry !== "object" ||
      entry === null
    )
      return [];
    const desc = (entry as { readonly description?: unknown }).description;
    return [
      { description: typeof desc === "string" ? desc : "", logicalPath: `tools/${name}.ts`, name },
    ];
  });

  const skills = Object.entries(config.skills ?? {}).flatMap(([key, entry]) => {
    if (isDynamicSentinel(entry) || typeof entry !== "object" || entry === null) return [];
    const rec = entry as { readonly description?: string; readonly name?: string };
    const name = typeof rec.name === "string" ? rec.name : key;
    return [
      {
        description: rec.description ?? "",
        logicalPath: `skills/${name}.md`,
        name,
        sourceKind: "markdown" as const,
      },
    ];
  });

  const connections = Object.entries(config.connections ?? {}).flatMap(
    ([connectionName, entry]) => {
      const resolved = resolveConnectionValue(
        {
          connectionName,
          exportName: "default",
          logicalPath: `connections/${connectionName}.ts`,
          sourceId: `inline:${agentName}:connection:${connectionName}`,
          sourceKind: "module",
        },
        entry,
        { kind: "application" },
      );
      if (resolved.kind !== "connection") return [];
      const c = resolved.definition;
      return [
        {
          description: c.description,
          logicalPath: c.logicalPath,
          name: c.connectionName,
          type: c.protocol,
          url: c.url,
          ...(c.experimental_events !== undefined && {
            experimental_events: {
              method: "POST" as const,
              urlPath: joinEveRoutePath(prefix, connectionEventRoute(c.connectionName)),
            },
          }),
          ...(c.vercelConnect !== undefined && {
            vercelConnect: { connector: c.vercelConnect.connector },
          }),
        },
      ];
    },
  );

  return {
    kind: VERCEL_EVE_AGENT_SUMMARY_KIND,
    schemaVersion: VERCEL_EVE_AGENT_SUMMARY_VERSION,
    generatorVersion: input.generatorVersion ?? resolveInstalledPackageInfo().version,
    agent: isDynamicModel
      ? { name: agentName, description: config.description, modelRouting: { kind: "dynamic" } }
      : { name: agentName, description: config.description, modelId },
    instructions,
    schedules,
    tools,
    skills,
    connections,
    channels: rootNodeMeta.channelRoutes.effective.map((ch) => ({
      ...(ch.adapterKind !== undefined && { adapterKind: ch.adapterKind }),
      logicalPath: ch.logicalPath,
      method: ch.method,
      name: ch.name,
      type: normalizeChannelKindForDisplay(ch.adapterKind),
      urlPath: ch.urlPath,
    })),
    sandbox: config.sandbox === undefined ? null : { logicalPath: "sandbox.ts" },
    subagents: hostMetadata.subagents.map(({ description, logicalPath, name }) => ({
      description,
      logicalPath,
      name,
    })),
    diagnostics: {
      errors: hostMetadata.diagnosticsSummary.errors,
      warnings: hostMetadata.diagnosticsSummary.warnings,
    },
  };
}

export async function emitVercelAgentSummary(input: {
  agentConfig: RuntimeAgentDefinition;
  generatorVersion?: string;
  hostMetadata: HostBuildMetadata;
  outputPath: string;
  publicRoutePrefix?: string;
}): Promise<string> {
  const summary = buildVercelAgentSummary(input);
  await mkdir(dirname(input.outputPath), { recursive: true });
  await writeFile(input.outputPath, `${JSON.stringify(summary, null, 2)}\n`);
  return input.outputPath;
}
