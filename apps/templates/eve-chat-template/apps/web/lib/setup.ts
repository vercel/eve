import type { SetupStatus } from "./chat/types";
import { isDatabaseConfigured, isDatabaseSchemaReady } from "./db/client";

const PASSWORD_ENV_KEY = "EVE_CHAT_PASSWORD";
const AUTH_ENV_KEYS = [
  "BETTER_AUTH_SECRET",
  "NEXT_PUBLIC_VERCEL_APP_CLIENT_ID",
  "VERCEL_APP_CLIENT_SECRET",
] as const;
const CONNECTION_ENV_KEYS = ["LINEAR_CONNECTOR", "NOTION_CONNECTOR", "SENTRY_CONNECTOR"] as const;
const RATE_LIMIT_ENV_GROUPS = [
  ["UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN"],
  ["KV_REST_API_URL", "KV_REST_API_TOKEN"],
] as const;

function hasEnv(name: string) {
  return Boolean(process.env[name]?.trim());
}

function isAuthConfigured() {
  return AUTH_ENV_KEYS.every(hasEnv);
}

function isRateLimitConfigured() {
  return RATE_LIMIT_ENV_GROUPS.some((group) => group.every(hasEnv));
}

function isLocalDevelopment() {
  return process.env.NODE_ENV === "development" && process.env.VERCEL !== "1";
}

/** Build-time-safe status for the first paint; `getSetupStatus` refines it. */
export function getInitialSetupStatus(): SetupStatus {
  return createSetupStatus({ databaseSchemaReady: isDatabaseConfigured() });
}

export async function getSetupStatus(): Promise<SetupStatus> {
  const databaseConfigured = isDatabaseConfigured();
  const fullEnvironmentReady = databaseConfigured && isAuthConfigured() && isRateLimitConfigured();

  return createSetupStatus({
    databaseSchemaReady: fullEnvironmentReady ? await isDatabaseSchemaReady() : false,
  });
}

function createSetupStatus({
  databaseSchemaReady,
}: {
  readonly databaseSchemaReady: boolean;
}): SetupStatus {
  const databaseConfigured = isDatabaseConfigured();
  const databaseReady = databaseConfigured && databaseSchemaReady;
  const rateLimitReady = isRateLimitConfigured();
  const connectionsAvailable = isLocalDevelopment() || CONNECTION_ENV_KEYS.some(hasEnv);
  const credentials = {
    connectionsAvailable,
    databaseConfigured,
    databaseReady,
    databaseSchemaReady,
    rateLimitReady,
  };

  if (databaseConfigured && isAuthConfigured() && rateLimitReady) {
    return {
      ...credentials,
      appReady: databaseReady,
      authMode: "vercel",
      authReady: true,
      missing: databaseSchemaReady ? [] : ["database migrations"],
      storageMode: "database",
    };
  }

  const passwordReady = Boolean(process.env.EVE_CHAT_PASSWORD?.trim());

  if (passwordReady || isLocalDevelopment()) {
    return {
      ...credentials,
      appReady: true,
      authMode: passwordReady ? "password" : "local-dev",
      authReady: true,
      missing: [],
      storageMode: "browser",
    };
  }

  return {
    ...credentials,
    appReady: false,
    authMode: "unconfigured",
    authReady: false,
    missing: [
      PASSWORD_ENV_KEY,
      "or DATABASE_URL, Better Auth/Vercel OAuth, and Upstash configuration",
    ],
    storageMode: "browser",
  };
}
