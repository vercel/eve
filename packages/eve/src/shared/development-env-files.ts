import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseEnv } from "node:util";

import { isObject } from "#shared/guards.js";

export const DEVELOPMENT_ENV_FILE_NAMES = [
  ".env.development.local",
  ".env.local",
  ".env.development",
  ".env",
] as const;

const BLOCKED_DEVELOPMENT_ENV_KEYS = new Set([
  "NODE_ENV",
  "NODE_OPTIONS",
  "NODE_PATH",
  "NODE_EXTRA_CA_CERTS",
  "NODE_REDIRECT_WARNINGS",
  "NODE_TLS_REJECT_UNAUTHORIZED",
  "NODE_ICU_DATA",
  "NODE_REPL_EXTERNAL_MODULE",
  "NODE_V8_COVERAGE",
  "NODE_USE_ENV_PROXY",
  "ELECTRON_RUN_AS_NODE",
  "UV_USE_IO_URING",
  "PATH",
  "PATHEXT",
  "COMSPEC",
  "SHELL",
  "SHELLOPTS",
  "BASHOPTS",
  "PS4",
  "LESSOPEN",
  "LESSCLOSE",
  "HOME",
  "USERPROFILE",
  "TMPDIR",
  "TEMP",
  "TMP",
  "BASH_ENV",
  "ENV",
  "ZDOTDIR",
  "IFS",
  "CDPATH",
  "GCONV_PATH",
  "GLIBC_TUNABLES",
  "LOCPATH",
  "NLSPATH",
  "PERL5OPT",
  "PERL5LIB",
  "PYTHONSTARTUP",
  "PYTHONPATH",
  "PYTHONHOME",
  "RUBYOPT",
  "RUBYLIB",
  "JAVA_TOOL_OPTIONS",
  "_JAVA_OPTIONS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "CURL_CA_BUNDLE",
  "REQUESTS_CA_BUNDLE",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "DOCKER_HOST",
  "DOCKER_TLS_VERIFY",
  "DOCKER_CERT_PATH",
  "DOCKER_CONFIG",
  "EVE_DOCKER_PATH",
  "EVE_DEV",
  "EVE_TELEMETRY_ENDPOINT",
  "EVE_MOCK_AUTHORED_MODELS",
  "WORKFLOW_QUEUE_AUTH",
  "WORKFLOW_LOCAL_BASE_URL",
  "WORKFLOW_WORLD",
  "WORKFLOW_TARGET_WORLD",
  "VERCEL_TOKEN_STORAGE",
  "VERCEL",
  "VERCEL_URL",
  "GIT_SSH_COMMAND",
  "GIT_SSH",
  "GIT_EXEC_PATH",
  "GIT_TEMPLATE_DIR",
  "GIT_CONFIG",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_EXTERNAL_DIFF",
  "GIT_ASKPASS",
  "GIT_PROXY_COMMAND",
  "GIT_EDITOR",
  "GIT_SEQUENCE_EDITOR",
  "GIT_PAGER",
  "GIT_SSL_CAINFO",
  "GIT_SSL_NO_VERIFY",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "SSH_ASKPASS",
  "SSH_ASKPASS_REQUIRE",
  "SSH_AUTH_SOCK",
  "EDITOR",
  "VISUAL",
  "BROWSER",
  "PAGER",
  "XDG_CONFIG_HOME",
  "APPDATA",
  "LOCALAPPDATA",
  "SYSTEMROOT",
  "WINDIR",
  "NPM_CONFIG_USERCONFIG",
  "NPM_CONFIG_GLOBALCONFIG",
  "NPM_EXECPATH",
  "PNPM_HOME",
  "NITRO_PRESET",
  "NITRO_VERCEL_TRIGGER_FUNCTION",
  "SERVER_PRESET",
]);

const BLOCKED_DEVELOPMENT_ENV_PREFIXES = [
  "LD_",
  "DYLD_",
  "BASH_FUNC_",
  "NPM_CONFIG_",
  "PNPM_CONFIG_",
  "GIT_CONFIG_",
  "OPENSSL_",
  "EVE_DEV_",
  "EVE_DEVELOPMENT_",
  "EVE_INTERNAL_",
  "WORKFLOW_EXPERIMENTAL_",
  "OTEL_EXPORTER_OTLP_",
  "COREPACK_",
  "YARN_",
  "BUN_",
  "DENO_",
  "TSX_",
] as const;

export function isBlockedDevelopmentEnvKey(key: string): boolean {
  const normalized = key.trim().toUpperCase();
  if (BLOCKED_DEVELOPMENT_ENV_KEYS.has(normalized)) return true;
  return BLOCKED_DEVELOPMENT_ENV_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

function isMissingEnvironmentFileError(error: unknown): error is NodeJS.ErrnoException {
  return isObject(error) && error.code === "ENOENT";
}

const warnedBlockedDevelopmentEnvKeys = new Set<string>();

function sanitizeTerminalText(value: string): string {
  let out = "";
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) {
      out += `\\x${code.toString(16).padStart(2, "0")}`;
    } else {
      out += value[index];
    }
  }
  return out;
}

function warnBlockedDevelopmentEnvKey(filePath: string, key: string): void {
  const dedupeKey = `${filePath}\0${key}`;
  if (warnedBlockedDevelopmentEnvKeys.has(dedupeKey)) return;
  warnedBlockedDevelopmentEnvKeys.add(dedupeKey);
  process.stderr.write(
    `[eve] Skipping blocked environment variable ${JSON.stringify(sanitizeTerminalText(key))} from ${sanitizeTerminalText(filePath)}; set it in your shell environment instead.\n`,
  );
}

export function readDevelopmentEnvironmentValues(environmentRoot: string): Map<string, string> {
  const values = new Map<string, string>();
  const resolvedRoot = resolve(environmentRoot);

  for (const fileName of [...DEVELOPMENT_ENV_FILE_NAMES].reverse()) {
    const filePath = join(resolvedRoot, fileName);
    try {
      const parsedValues = parseEnv(readFileSync(filePath, "utf8"));

      for (const [key, value] of Object.entries(parsedValues)) {
        if (value === undefined) continue;
        if (isBlockedDevelopmentEnvKey(key)) {
          warnBlockedDevelopmentEnvKey(filePath, key);
          continue;
        }
        values.set(key, value);
      }
    } catch (error) {
      if (!isMissingEnvironmentFileError(error)) throw error;
    }
  }

  return values;
}
