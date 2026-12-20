import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import type { HostBuildMetadata } from "#shared/host-metadata.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import {
  normalizeChannelKindForDisplay,
  VERCEL_EVE_AGENT_SUMMARY_KIND,
  VERCEL_EVE_AGENT_SUMMARY_VERSION,
  type VercelEveAgentSummary,
} from "#internal/vercel-agent-summary.js";
import type { ResolvedAgentGraphBundle } from "#compiler/resolve/graph.js";
import { connectionEventRoute } from "#execution/subscriptions/path.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#shared/agent-node-id.js";
import { joinEveRoutePath } from "#shared/eve-route-path.js";
import { normalizePublicRoutePrefix } from "#shared/public-route-prefix.js";

export function buildVercelAgentSummary(input: {
  generatorVersion?: string;
  graph: ResolvedAgentGraphBundle;
  hostMetadata: HostBuildMetadata;
  publicRoutePrefix?: string;
}): VercelEveAgentSummary {
  const { graph, hostMetadata } = input;
  const rootAgent = graph.root.agent;
  const config = rootAgent.config!;
  const rootNodeMeta = hostMetadata.nodes[ROOT_COMPILED_AGENT_NODE_ID]!;
  const prefix = normalizePublicRoutePrefix(input.publicRoutePrefix) ?? "";

  return {
    kind: VERCEL_EVE_AGENT_SUMMARY_KIND,
    schemaVersion: VERCEL_EVE_AGENT_SUMMARY_VERSION,
    generatorVersion: input.generatorVersion ?? resolveInstalledPackageInfo().version,
    agent:
      config.dynamicModel === undefined
        ? { name: config.name, description: config.description, modelId: config.model.id }
        : { name: config.name, description: config.description, modelRouting: { kind: "dynamic" } },
    instructions: rootAgent.instructions.map(({ content, logicalPath, role, sourceKind }) => ({
      content,
      logicalPath,
      role,
      sourceKind,
    })),
    schedules: (rootAgent.schedules ?? []).map(({ cron, logicalPath, name, timezone }) => ({
      cron,
      logicalPath,
      name,
      ...(timezone !== undefined && { timezone }),
    })),
    tools: rootAgent.tools.map(({ description, logicalPath, name }) => ({
      description,
      logicalPath,
      name,
    })),
    skills: rootAgent.skills.map(({ description, logicalPath, name, sourceKind }) => ({
      description,
      logicalPath,
      name,
      sourceKind,
    })),
    connections: rootAgent.connections.map((c) => ({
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
    })),
    channels: rootNodeMeta.channelRoutes.effective.map((ch) => ({
      ...(ch.adapterKind !== undefined && { adapterKind: ch.adapterKind }),
      logicalPath: ch.logicalPath,
      method: ch.method,
      name: ch.name,
      type: normalizeChannelKindForDisplay(ch.adapterKind),
      urlPath: ch.urlPath,
    })),
    sandbox: rootAgent.sandbox === null ? null : { logicalPath: rootAgent.sandbox.logicalPath },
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
  generatorVersion?: string;
  graph: ResolvedAgentGraphBundle;
  hostMetadata: HostBuildMetadata;
  outputPath: string;
  publicRoutePrefix?: string;
}): Promise<string> {
  const summary = buildVercelAgentSummary(input);
  await mkdir(dirname(input.outputPath), { recursive: true });
  await writeFile(input.outputPath, `${JSON.stringify(summary, null, 2)}\n`);
  return input.outputPath;
}
