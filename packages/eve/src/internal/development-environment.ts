import { join, resolve } from "node:path";

import { findEveProjectRoot } from "#internal/eve-project-root.js";
import {
  DEVELOPMENT_ENV_FILE_NAMES,
  isBlockedDevelopmentEnvKey,
  readDevelopmentEnvironmentValues,
} from "#shared/development-env-files.js";
import { MODEL_CONNECTION_ENV } from "#shared/model-helper.js";
import { readProviderSettingsSync } from "#shared/provider-settings.js";

interface DevelopmentEnvironmentLoader {
  readonly environmentRoot: string;
  reload(): void;
}

const developmentEnvironmentLoaders = new Map<string, DevelopmentEnvironmentLoader>();

export function getDevelopmentEnvironmentFilePaths(appRoot: string): string[] {
  return DEVELOPMENT_ENV_FILE_NAMES.map((fileName) =>
    join(getDevelopmentEnvironmentLoader(appRoot).environmentRoot, fileName),
  );
}

export async function loadDevelopmentEnvironmentFiles(appRoot: string): Promise<void> {
  const resolvedAppRoot = resolve(appRoot);
  const environmentRoot = await findEveProjectRoot(resolvedAppRoot);
  getDevelopmentEnvironmentLoader(resolvedAppRoot, environmentRoot).reload();
}

export function readDevelopmentEnvironmentHostValues(
  appRoot: string,
): Readonly<Record<string, string | null>> {
  const values: Record<string, string | null> = {};
  const fileValues = readDevelopmentEnvironmentValues(
    getDevelopmentEnvironmentLoader(appRoot).environmentRoot,
  );
  const hostKeys = new Set(fileValues.keys());

  for (const key of [...hostKeys].sort((left, right) => left.localeCompare(right))) {
    values[key] = process.env[key] ?? null;
  }

  return values;
}

function getDevelopmentEnvironmentLoader(
  appRoot: string,
  environmentRoot?: string,
): DevelopmentEnvironmentLoader {
  const resolvedAppRoot = resolve(appRoot);
  const existingLoader = developmentEnvironmentLoaders.get(resolvedAppRoot);
  if (existingLoader !== undefined && environmentRoot === undefined) return existingLoader;

  const resolvedEnvironmentRoot = resolve(environmentRoot ?? resolvedAppRoot);
  if (existingLoader?.environmentRoot === resolvedEnvironmentRoot) return existingLoader;

  const loader = createDevelopmentEnvironmentLoader(resolvedEnvironmentRoot);
  developmentEnvironmentLoaders.set(resolvedAppRoot, loader);
  return loader;
}

function createDevelopmentEnvironmentLoader(environmentRoot: string): DevelopmentEnvironmentLoader {
  const protectedKeys = new Set(Object.keys(process.env));
  const managedValues = new Map<string, string>();

  return {
    environmentRoot,
    reload() {
      const nextValues = readDevelopmentEnvironmentValues(environmentRoot);
      const settings = readProviderSettingsSync(environmentRoot);
      if (settings) process.env[MODEL_CONNECTION_ENV] = settings.selected;
      else delete process.env[MODEL_CONNECTION_ENV];
      const keySource = settings?.keySource;
      if (keySource) process.env.EVE_MODEL_KEY_SOURCE = keySource;
      else delete process.env.EVE_MODEL_KEY_SOURCE;
      if (settings?.teamId && settings.teamName) {
        process.env.EVE_MODEL_TEAM = settings.teamId;
        process.env.EVE_MODEL_TEAM_NAME = settings.teamName;
      } else {
        delete process.env.EVE_MODEL_TEAM;
        delete process.env.EVE_MODEL_TEAM_NAME;
      }

      applyDevelopmentEnvironmentValues({
        managedValues,
        nextValues,
        protectedKeys,
      });
    },
  };
}

function applyDevelopmentEnvironmentValues(input: {
  readonly managedValues: Map<string, string>;
  readonly nextValues: ReadonlyMap<string, string>;
  readonly protectedKeys: ReadonlySet<string>;
}): void {
  for (const [key, previousValue] of input.managedValues) {
    if (input.nextValues.has(key) || input.protectedKeys.has(key)) {
      continue;
    }

    if (process.env[key] === previousValue) {
      delete process.env[key];
    }

    input.managedValues.delete(key);
  }

  for (const [key, value] of input.nextValues) {
    if (input.protectedKeys.has(key) || isBlockedDevelopmentEnvKey(key)) {
      continue;
    }

    process.env[key] = value;
    input.managedValues.set(key, value);
  }
}
