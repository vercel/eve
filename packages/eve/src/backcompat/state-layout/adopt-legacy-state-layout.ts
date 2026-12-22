import { resolveKey } from "#context/key.js";
import { BUNDLE_CONTEXT_KEY_NAME, SESSION_AGENT_CONTEXT_KEY_NAME } from "#context/key-names.js";
import { IncompatibleStateLayoutError } from "#context/serialize.js";
import { mountedStateKeyName } from "#definitions/authoring/state.js";
import { loadHostMetadata } from "#compiler/resolve/bundled-artifacts.js";
import type { CompiledBundle } from "#execution/session/session-agent-key.js";

const AGENT_FIELDS: ReadonlySet<string> = new Set([
  BUNDLE_CONTEXT_KEY_NAME,
  SESSION_AGENT_CONTEXT_KEY_NAME,
]);

export async function adoptLegacyStateLayout(
  data: Record<string, unknown>,
  bundle: CompiledBundle,
): Promise<Record<string, unknown>> {
  const mounts =
    bundle.extensionMounts ??
    bundle.hostMetadata?.extensionMounts ??
    bundle.agentGraph?.extensionMounts ??
    (await loadHostMetadata({ compiledArtifactsSource: bundle.compiledArtifactsSource }))
      .extensionMounts;
  const adopted: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(data)) {
    if (value === undefined) continue;
    if (AGENT_FIELDS.has(name) || resolveKey(name) !== undefined) {
      adopted[name] = value;
      continue;
    }
    const owners = mounts.flatMap((mount) => {
      const prefix = `${legacyPackageStateNamespace(mount.packageName)}.`;
      if (!name.startsWith(prefix)) return [];
      const mounted = mountedStateKeyName(mount.mountId, name.slice(prefix.length));
      return resolveKey(mounted) === undefined ? [] : [mounted];
    });
    if (owners.length > 1 || (owners.length === 0 && name.startsWith("eve."))) {
      throw new IncompatibleStateLayoutError(name);
    }
    adopted[owners[0] ?? name] = value;
  }
  return adopted;
}

function legacyPackageStateNamespace(packageName: string): string {
  return (
    packageName
      .replace(/^@/, "")
      .replace(/[^a-zA-Z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "extension"
  );
}
