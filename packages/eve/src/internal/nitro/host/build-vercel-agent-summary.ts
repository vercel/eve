import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import type { CompiledAgentManifest } from "#compiler/manifest.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import {
  type VercelEveAgentSummary,
  VERCEL_EVE_AGENT_SUMMARY_KIND,
  VERCEL_EVE_AGENT_SUMMARY_VERSION,
  normalizeChannelKindForDisplay,
} from "#internal/vercel-agent-summary.js";

export function buildVercelAgentSummary(input: {
  manifest: CompiledAgentManifest;
  generatorVersion?: string;
}): VercelEveAgentSummary {
  const { manifest } = input;

  return {
    kind: VERCEL_EVE_AGENT_SUMMARY_KIND,
    schemaVersion: VERCEL_EVE_AGENT_SUMMARY_VERSION,
    generatorVersion: input.generatorVersion ?? resolveInstalledPackageInfo().version,
    agent:
      manifest.config.dynamicModel === undefined
        ? {
            name: manifest.config.name,
            description: manifest.config.description,
            modelId: manifest.config.model.id,
          }
        : {
            name: manifest.config.name,
            description: manifest.config.description,
            modelRouting: { kind: "dynamic" },
          },
    instructions: manifest.instructions.map(({ content, logicalPath, role, sourceKind }) => ({
      content,
      logicalPath,
      role,
      sourceKind,
    })),
    schedules: manifest.schedules.map(({ name, cron, timezone, logicalPath }) => ({
      name,
      cron,
      ...(timezone !== undefined && { timezone }),
      logicalPath,
    })),
    tools: manifest.tools.map(({ name, description, logicalPath }) => ({
      name,
      description,
      logicalPath,
    })),
    skills: manifest.skills.map(({ name, description, logicalPath, sourceKind }) => ({
      name,
      description,
      logicalPath,
      sourceKind,
    })),
    connections: manifest.connections.map((connection) => ({
      name: connection.connectionName,
      description: connection.description,
      url: connection.url,
      logicalPath: connection.logicalPath,
      type: connection.protocol,
      ...(connection.vercelConnect !== undefined && {
        vercelConnect: { connector: connection.vercelConnect.connector },
      }),
    })),
    channels: manifest.channelRoutes.effective.map((channel) => ({
      name: channel.name,
      method: channel.method,
      urlPath: channel.urlPath,
      type: normalizeChannelKindForDisplay(channel.adapterKind),
      logicalPath: channel.logicalPath,
      ...(channel.adapterKind !== undefined && { adapterKind: channel.adapterKind }),
    })),
    sandbox:
      manifest.sandbox === null
        ? null
        : {
            logicalPath: manifest.sandbox.logicalPath,
          },
    subagents: manifest.subagents.map(({ name, description, logicalPath }) => ({
      name,
      description,
      logicalPath,
    })),
    diagnostics: {
      errors: manifest.diagnosticsSummary.errors,
      warnings: manifest.diagnosticsSummary.warnings,
    },
  };
}

export async function emitVercelAgentSummary(input: {
  manifest: CompiledAgentManifest;
  generatorVersion?: string;
  outputPath: string;
}): Promise<string> {
  const summary = buildVercelAgentSummary({
    generatorVersion: input.generatorVersion,
    manifest: input.manifest,
  });
  await mkdir(dirname(input.outputPath), { recursive: true });
  await writeFile(input.outputPath, `${JSON.stringify(summary, null, 2)}\n`);

  return input.outputPath;
}
