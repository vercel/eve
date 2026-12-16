type ProcessEnvLike = Readonly<Record<string, string | undefined>>;

function defaultEnv(): ProcessEnvLike {
  return globalThis.process?.env ?? {};
}

function hasEnvValue(value: string | undefined): boolean {
  return value !== undefined && value.trim().length > 0;
}

export function isVercelCiEnvironment(env: ProcessEnvLike = defaultEnv()): boolean {
  if (
    hasEnvValue(env.VERCEL_DEPLOYMENT_ID) ||
    env.NOW_BUILDER?.trim() === "1" ||
    env.__VERCEL_BUILD_RUNNING?.trim() === "1"
  ) {
    return false;
  }
  const vercelCi = env.VERCEL_CI?.trim();
  if (vercelCi === "1" || vercelCi === "true") return true;
  return (
    env.VERCEL?.trim() === "1" &&
    env.CI === "true" &&
    !hasEnvValue(env.GITHUB_ACTIONS) &&
    !hasEnvValue(env.GITLAB_CI)
  );
}

export function isVercelEnvironment(env: ProcessEnvLike = defaultEnv()): boolean {
  return env.VERCEL?.trim() === "1" && !isVercelCiEnvironment(env);
}

export function isVercelBuildEnvironment(env: ProcessEnvLike = defaultEnv()): boolean {
  return isVercelEnvironment(env);
}

export function isVercelRuntimeEnvironment(env: ProcessEnvLike = defaultEnv()): boolean {
  return isVercelEnvironment(env);
}
