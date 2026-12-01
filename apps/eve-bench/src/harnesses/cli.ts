import { readFileSync } from "node:fs";
import { copyFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

import type {
  Harness,
  HarnessBundle,
  HarnessPrepareContext,
  HarnessRunContext,
  HarnessSettings,
} from "../core/harness.ts";
import { compact } from "../core/object.ts";
import { buildBundle, hashInputs, type Arch, type HashInput } from "./bundle.ts";
import { agentBudgetEnv } from "./runtime.ts";

/** A harness that runs a pinned CLI through the `run.sh` of its bundle. */
export interface ScriptHarnessSpec {
  readonly name: string;
  /** run.sh reads `<prefix>_INSTRUCTION_PATH`, `_LOGS_DIR`, `_MODEL`, and `_TASK_WORKDIR`. */
  readonly envPrefix: string;
  readonly supportsMcpServers?: false;
  /** Runs the bundle's `setup.sh` as the harness setup step. */
  readonly setup?: true;
  model(model: string): string;
  /** Extra env; an undefined value leaves the variable unset. */
  env?(ctx: HarnessRunContext): Record<string, string | undefined>;
  prepare(ctx: HarnessPrepareContext): Promise<HarnessBundle>;
}

export function scriptHarness(spec: ScriptHarnessSpec): Harness {
  const prefix = spec.envPrefix;
  const setupCommand = (ctx: HarnessRunContext) => `sh ${ctx.installDir}/setup.sh`;
  return compact<Harness>({
    name: spec.name,
    supportsMcpServers: spec.supportsMcpServers,
    prepare: spec.prepare,
    setupCommand: spec.setup ? setupCommand : undefined,
    command: (ctx) => `sh ${ctx.installDir}/run.sh`,
    env: (ctx) =>
      compact({
        [`${prefix}_INSTRUCTION_PATH`]: ctx.instructionPath,
        [`${prefix}_LOGS_DIR`]: ctx.logsDir,
        [`${prefix}_MODEL`]: spec.model(ctx.model),
        [`${prefix}_TASK_WORKDIR`]: ctx.taskWorkdir,
        ...spec.env?.(ctx),
        ...agentBudgetEnv(ctx),
      }) as Record<string, string>,
  });
}

export interface ScriptBundleSpec {
  /** Prefixes the bundle directory. */
  readonly name: string;
  /** What identifies the build besides `files` (versions, pins, options), hashed before the files in their order. */
  readonly identity: readonly HashInput[];
  /** Generated bundle files by name; `.sh` files are executable. */
  readonly files: Readonly<Record<string, string>>;
  /** Host files copied into the bundle under their own names. */
  readonly copies?: readonly string[];
  readonly provenance: Record<string, unknown>;
  readonly settings: HarnessSettings;
  arch(key: string): Promise<Record<Arch, string>>;
}

/**
 * Writes a script harness bundle, cached under a key over its identity and every generated file, so
 * any change to what ships builds a new bundle. Its provenance.json records that key.
 */
export async function prepareScriptBundle(
  ctx: HarnessPrepareContext,
  spec: ScriptBundleSpec,
): Promise<HarnessBundle> {
  const files = Object.entries(spec.files);
  const key = (await hashInputs(...spec.identity, ...Object.values(spec.files))).slice(0, 16);
  const provenance = { key, ...spec.provenance };
  const arch = await spec.arch(key);
  const dir = await buildBundle(ctx.cacheDir, `${spec.name}-${key}`, async (building) => {
    for (const [name, content] of files)
      await writeFile(join(building, name), content, name.endsWith(".sh") ? { mode: 0o755 } : {});
    for (const path of spec.copies ?? []) await copyFile(path, join(building, basename(path)));
    await writeFile(join(building, "provenance.json"), `${JSON.stringify(provenance, null, 2)}\n`);
  });
  return { dir, arch, provenance, settings: spec.settings };
}

/** Fails unless `version` is the one whose artifact checksums are pinned. */
export function assertPinned(harness: string, version: string, pinned: string): void {
  if (version !== pinned) {
    throw new Error(
      `unsupported ${harness} version ${version}; artifact checksums are pinned for ${pinned}`,
    );
  }
}

/** An AI Gateway `provider/model` id, which the harness's gateway provider sends unchanged. */
export function gatewayModel(
  harness: string,
  model: string,
  pattern = /^[^/\s]+\/[^\s]+$/u,
): string {
  if (!pattern.test(model))
    throw new Error(`${harness} model must use provider/model format: ${model}`);
  return model;
}

/** A fully static script shipped verbatim from `src/harnesses/scripts`. */
export function script(name: string): string {
  return readFileSync(new URL(`./scripts/${name}`, import.meta.url), "utf8");
}
