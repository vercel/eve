import { isPasswordConfigured, verifyPasswordSessionSubject } from "./password-auth";

export type AuthMode = "password" | "local-dev" | "unconfigured";

export function getAuthMode(): AuthMode {
  if (isPasswordConfigured()) {
    return "password";
  }

  const vercelEnv = process.env.VERCEL_ENV;
  if (process.env.NODE_ENV === "development" && (!vercelEnv || vercelEnv === "development")) {
    return "local-dev";
  }

  return "unconfigured";
}

export function isAuthorized(sessionToken: string | undefined): boolean {
  const mode = getAuthMode();
  return (
    mode === "local-dev" ||
    (mode === "password" && verifyPasswordSessionSubject(sessionToken) !== undefined)
  );
}
