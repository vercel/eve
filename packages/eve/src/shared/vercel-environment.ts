type ProcessEnvLike = Readonly<Record<string, string | undefined>>;

function defaultEnv(): ProcessEnvLike {
  return globalThis.process?.env ?? {};
}

export function isVercelCiEnvironment(env: ProcessEnvLike = defaultEnv()): boolean {
  const value = env.VERCEL_CI?.trim();
  return value === "1" || value === "true";
}

export function isVercelEnvironment(env: ProcessEnvLike = defaultEnv()): boolean {
  return env.VERCEL?.trim() === "1";
}

export function isVercelBuildEnvironment(env: ProcessEnvLike = defaultEnv()): boolean {
  return isVercelEnvironment(env);
}

export function isVercelRuntimeEnvironment(env: ProcessEnvLike = defaultEnv()): boolean {
  return isVercelEnvironment(env);
}
