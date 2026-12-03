import { captureVercel } from "#setup/primitives/run-vercel.js";
import { readDevelopmentEnvironmentValues } from "#shared/development-env-files.js";
import { isObject } from "#shared/guards.js";

interface DeployEnvironmentCheckDeps {
  captureVercel: typeof captureVercel;
  readLocalEnvironment: typeof readDevelopmentEnvironmentValues;
}

interface DeployEnvironmentCheckResult {
  checked: boolean;
  missing: readonly string[];
}

function productionEnvironmentKeys(stdout: string): Set<string> | undefined {
  const value: unknown = JSON.parse(stdout);
  if (!isObject(value) || !Array.isArray(value.envs)) return undefined;

  return new Set(
    value.envs.flatMap((environment): string[] =>
      isObject(environment) && typeof environment.key === "string" && environment.gitBranch == null
        ? [environment.key]
        : [],
    ),
  );
}

export async function checkDeployEnvironment(
  projectPath: string,
  {
    signal,
    deps = { captureVercel, readLocalEnvironment: readDevelopmentEnvironmentValues },
  }: {
    signal?: AbortSignal;
    deps?: DeployEnvironmentCheckDeps;
  } = {},
): Promise<DeployEnvironmentCheckResult> {
  const unavailable = { checked: false, missing: [] };
  signal?.throwIfAborted();
  try {
    const localKeys = [...deps.readLocalEnvironment(projectPath).keys()].filter(
      (key) => key !== "NODE_ENV" && !key.startsWith("VERCEL_"),
    );
    if (localKeys.length === 0) return { checked: true, missing: [] };

    const result = await deps.captureVercel(["env", "list", "production", "--json"], {
      cwd: projectPath,
      nonInteractive: true,
      signal,
      timeoutMs: 10_000,
    });
    signal?.throwIfAborted();
    if (!result.ok) return unavailable;

    const productionKeys = productionEnvironmentKeys(result.stdout);
    if (productionKeys === undefined) return unavailable;
    return { checked: true, missing: localKeys.filter((key) => !productionKeys.has(key)).sort() };
  } catch {
    signal?.throwIfAborted();
    return unavailable;
  }
}
