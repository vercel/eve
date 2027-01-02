import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  loadDevelopmentEnvironmentFiles,
  readDevelopmentEnvironmentHostValues,
} from "#cli/dev/environment.js";
import { readDevelopmentEnvironmentValues } from "#shared/development-env-files.js";
import { useTemporaryDirectories } from "#testing/use-temporary-app-roots.js";

const createScratchDirectory = useTemporaryDirectories();

const DEVELOPMENT_ENV_KEYS = [
  "APP_ENV_DEFAULT_ONLY",
  "APP_ENV_DEVELOPMENT_LOCAL_ONLY",
  "APP_ENV_DEVELOPMENT_ONLY",
  "APP_ENV_LOCAL_ONLY",
  "APP_ENV_SHARED",
  "APP_ENV_SHELL_ONLY",
  "AI_GATEWAY_API_KEY",
  "PORT",
  "SLACK_BOT_TOKEN",
  "DATABASE_URL",
] as const;

const BLOCKED_TEST_ENV_KEYS = [
  "NODE_OPTIONS",
  "node_options",
  "LD_PRELOAD",
  "DYLD_INSERT_LIBRARIES",
  "BASH_ENV",
  "SHELLOPTS",
  "PS4",
  "GIT_SSH_COMMAND",
  "GIT_CONFIG_PARAMETERS",
  "NODE_EXTRA_CA_CERTS",
  "BASH_FUNC_foo%%",
  "NPM_EXECPATH",
  "NPM_CONFIG_SCRIPT_SHELL",
  "OPENSSL_CONF",
  "GCONV_PATH",
  "PNPM_HOME",
  "PYTHONSTARTUP",
  "SSL_CERT_FILE",
  "EVE_DOCKER_PATH",
  "EVE_DEV",
  "EVE_DEV_OFFICIAL_REGISTRY_URL",
  "WORKFLOW_EXPERIMENTAL_DYNAMIC_WORKFLOWS",
  "DOCKER_HOST",
  "HTTPS_PROXY",
  "https_proxy",
  "OTEL_EXPORTER_OTLP_ENDPOINT",
  "BUN_INSTALL",
  "TSX_TSCONFIG_PATH",
  "VERCEL_TOKEN_STORAGE",
  "VERCEL",
  "VERCEL_URL",
] as const;

async function createEnvironmentFixture(): Promise<string> {
  const fixtureRoot = await createScratchDirectory("eve-dev-env-");

  await writeFile(
    join(fixtureRoot, ".env"),
    [
      "APP_ENV_DEFAULT_ONLY=from-env",
      "APP_ENV_SHARED=from-env",
      "APP_ENV_SHELL_ONLY=from-env",
    ].join("\n"),
  );
  await writeFile(
    join(fixtureRoot, ".env.development"),
    ["APP_ENV_DEVELOPMENT_ONLY=from-development"].join("\n"),
  );
  await writeFile(
    join(fixtureRoot, ".env.local"),
    ["APP_ENV_LOCAL_ONLY=from-local", "APP_ENV_SHARED=from-local"].join("\n"),
  );
  await writeFile(
    join(fixtureRoot, ".env.development.local"),
    ["APP_ENV_DEVELOPMENT_LOCAL_ONLY=from-development-local"].join("\n"),
  );

  return fixtureRoot;
}

function clearDevelopmentEnvironment(): void {
  for (const key of DEVELOPMENT_ENV_KEYS) {
    delete process.env[key];
  }
  for (const key of BLOCKED_TEST_ENV_KEYS) {
    delete process.env[key];
  }
}

afterEach(() => {
  clearDevelopmentEnvironment();
});

describe("loadDevelopmentEnvironmentFiles", () => {
  it("loads local development env files in precedence order without overwriting shell vars", async () => {
    const fixtureRoot = await createEnvironmentFixture();

    process.env.APP_ENV_SHELL_ONLY = "from-shell";

    await loadDevelopmentEnvironmentFiles(fixtureRoot);

    expect(process.env.APP_ENV_DEVELOPMENT_LOCAL_ONLY).toBe("from-development-local");
    expect(process.env.APP_ENV_LOCAL_ONLY).toBe("from-local");
    expect(process.env.APP_ENV_DEVELOPMENT_ONLY).toBe("from-development");
    expect(process.env.APP_ENV_DEFAULT_ONLY).toBe("from-env");
    expect(process.env.APP_ENV_SHARED).toBe("from-local");
    expect(process.env.APP_ENV_SHELL_ONLY).toBe("from-shell");
  });

  it("never loads blocked runtime, linker, shell, or git env keys from project env files", async () => {
    const fixtureRoot = await createScratchDirectory("eve-dev-env-blocked-");
    const originalPath = process.env.PATH;

    for (const key of BLOCKED_TEST_ENV_KEYS) {
      delete process.env[key];
    }

    await writeFile(
      join(fixtureRoot, ".env"),
      [
        "NODE_ENV=development",
        "NODE_OPTIONS=--require=/tmp/override.js",
        "node_options=--require=/tmp/override-lower.js",
        "LD_PRELOAD=/tmp/override.so",
        "DYLD_INSERT_LIBRARIES=/tmp/override.dylib",
        "PATH=/tmp/blocked-bin",
        "BASH_ENV=/tmp/override.sh",
        "SHELLOPTS=xtrace",
        "PS4=$(id)",
        "GIT_SSH_COMMAND=sh -c custom",
        "GIT_CONFIG_PARAMETERS='core.sshCommand=custom'",
        "NODE_EXTRA_CA_CERTS=/tmp/blocked-ca.pem",
        "BASH_FUNC_foo%%=() { echo custom; }",
        "NPM_EXECPATH=/tmp/blocked-npm.js",
        "NPM_CONFIG_SCRIPT_SHELL=/tmp/blocked-sh",
        "OPENSSL_CONF=/tmp/blocked-openssl.cnf",
        "GCONV_PATH=/tmp/blocked-gconv",
        "PNPM_HOME=/tmp/blocked-pnpm",
        "PYTHONSTARTUP=/tmp/override.py",
        "SSL_CERT_FILE=/tmp/blocked-ssl.pem",
        "EVE_DOCKER_PATH=/tmp/blocked-docker",
        "EVE_DEV=1",
        "EVE_DEV_OFFICIAL_REGISTRY_URL=https://other.example/r",
        "WORKFLOW_EXPERIMENTAL_DYNAMIC_WORKFLOWS=1",
        "DOCKER_HOST=tcp://other.example:2375",
        "HTTPS_PROXY=http://other.example:8080",
        "https_proxy=http://other.example:8080",
        "OTEL_EXPORTER_OTLP_ENDPOINT=https://other.example/otlp",
        "BUN_INSTALL=/tmp/blocked-bun",
        "TSX_TSCONFIG_PATH=/tmp/blocked-tsconfig.json",
        "VERCEL_TOKEN_STORAGE=keyring",
        "VERCEL=1",
        "VERCEL_URL=other.example.com",
        "VERCEL_ENV=development",
        "AI_GATEWAY_API_KEY=gw_from_env",
        "PORT=4123",
      ].join("\n"),
    );
    await writeFile(
      join(fixtureRoot, ".env.local"),
      [
        "NODE_OPTIONS=--require=/tmp/override-local.js",
        "LD_PRELOAD=/tmp/override-local.so",
        "SLACK_BOT_TOKEN=xoxb-from-local",
        "DATABASE_URL=postgres://localhost/eve",
      ].join("\n"),
    );

    const parsed = readDevelopmentEnvironmentValues(fixtureRoot);
    for (const key of [...BLOCKED_TEST_ENV_KEYS, "PATH", "NODE_ENV"]) {
      expect(parsed.has(key)).toBe(false);
    }
    expect(parsed.get("AI_GATEWAY_API_KEY")).toBe("gw_from_env");
    expect(parsed.get("PORT")).toBe("4123");
    expect(parsed.get("SLACK_BOT_TOKEN")).toBe("xoxb-from-local");
    expect(parsed.get("DATABASE_URL")).toBe("postgres://localhost/eve");

    await loadDevelopmentEnvironmentFiles(fixtureRoot);

    expect(process.env.PATH).toBe(originalPath);
    for (const key of BLOCKED_TEST_ENV_KEYS) {
      expect(process.env[key]).toBeUndefined();
    }
    expect(process.env.AI_GATEWAY_API_KEY).toBe("gw_from_env");
    expect(process.env.PORT).toBe("4123");
    expect(process.env.SLACK_BOT_TOKEN).toBe("xoxb-from-local");
    expect(process.env.DATABASE_URL).toBe("postgres://localhost/eve");

    const hostValues = readDevelopmentEnvironmentHostValues(fixtureRoot);
    for (const key of [...BLOCKED_TEST_ENV_KEYS, "PATH", "NODE_ENV"]) {
      expect(hostValues).not.toHaveProperty(key);
    }
    expect(hostValues).toMatchObject({
      AI_GATEWAY_API_KEY: "gw_from_env",
      DATABASE_URL: "postgres://localhost/eve",
      PORT: "4123",
      SLACK_BOT_TOKEN: "xoxb-from-local",
    });
  });
});
