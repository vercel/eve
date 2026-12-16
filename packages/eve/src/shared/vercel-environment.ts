export function isVercelEnvironment(
  env: Readonly<Record<string, string | undefined>> = globalThis.process?.env ?? {},
): boolean {
  return env.VERCEL?.trim() === "1";
}
