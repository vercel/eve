export function clearAmbientVercelEnv(env = process.env) {
  for (const key of Object.keys(env)) {
    if (key === "VERCEL" || (key.startsWith("VERCEL_") && !key.startsWith("VERCEL_GIT_"))) {
      delete env[key];
    }
  }
  return env;
}
