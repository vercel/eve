import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const { virtualFiles } = vi.hoisted(() => ({
  virtualFiles: new Map<string, string>(),
}));

vi.mock("node:fs", async () => {
  const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
  return {
    ...actual,
    readFileSync: (target: Parameters<typeof actual.readFileSync>[0]) => {
      const key = String(target);
      const content = virtualFiles.get(key);
      if (content === undefined) {
        throw Object.assign(new Error(`ENOENT: ${key}`), { code: "ENOENT" });
      }
      return content;
    },
  };
});

import {
  isBlockedDevelopmentEnvKey,
  readDevelopmentEnvironmentValues,
} from "./development-env-files.js";

describe("isBlockedDevelopmentEnvKey", () => {
  test.each([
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
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "LD_AUDIT",
    "DYLD_INSERT_LIBRARIES",
    "DYLD_LIBRARY_PATH",
    "DYLD_FRAMEWORK_PATH",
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
    "BASH_FUNC_foo%%",
    "BASH_FUNC_bar",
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
    "EVE_DEV_OFFICIAL_REGISTRY_URL",
    "EVE_DEV_CONTROL_URL",
    "EVE_DEV_STATE_DIR",
    "EVE_DEVELOPMENT_SANDBOX_RUN_ID",
    "EVE_INTERNAL_WORKFLOW_FLOW_FUNCTION",
    "EVE_INTERNAL_SCHEDULE_CONSUMER_FUNCTION",
    "EVE_INTERNAL_AGENT_WORKSPACE_MEMBER",
    "EVE_TELEMETRY_ENDPOINT",
    "EVE_MOCK_AUTHORED_MODELS",
    "WORKFLOW_EXPERIMENTAL_DYNAMIC_WORKFLOWS",
    "WORKFLOW_QUEUE_AUTH",
    "WORKFLOW_LOCAL_BASE_URL",
    "WORKFLOW_WORLD",
    "WORKFLOW_TARGET_WORLD",
    "VERCEL_TOKEN_STORAGE",
    "VERCEL",
    "VERCEL_URL",
    "OTEL_EXPORTER_OTLP_ENDPOINT",
    "OTEL_EXPORTER_OTLP_HEADERS",
    "OPENSSL_CONF",
    "OPENSSL_MODULES",
    "GIT_SSH_COMMAND",
    "GIT_SSH",
    "GIT_EXEC_PATH",
    "GIT_TEMPLATE_DIR",
    "GIT_CONFIG",
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_SYSTEM",
    "GIT_CONFIG_PARAMETERS",
    "GIT_CONFIG_COUNT",
    "GIT_CONFIG_VALUE_0",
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
    "NPM_CONFIG_SCRIPT_SHELL",
    "NPM_EXECPATH",
    "PNPM_CONFIG_STORE_DIR",
    "PNPM_HOME",
    "COREPACK_HOME",
    "COREPACK_ENABLE_STRICT",
    "YARN_RC_FILENAME",
    "YARN_ENABLE_SCRIPTS",
    "BUN_INSTALL",
    "DENO_DIR",
    "TSX_TSCONFIG_PATH",
    "NITRO_PRESET",
    "NITRO_VERCEL_TRIGGER_FUNCTION",
    "SERVER_PRESET",
  ])("blocks disallowed env key %s", (key) => {
    expect(isBlockedDevelopmentEnvKey(key)).toBe(true);
  });

  test.each([
    "node_env",
    "node_options",
    "Node_Extra_Ca_Certs",
    "path",
    "Path",
    "ld_preload",
    "dyld_insert_libraries",
    "bash_env",
    "bash_func_foo%%",
    "git_ssh_command",
    "git_config_parameters",
    "npm_config_script_shell",
    "pnpm_config_registry",
    "openssl_conf",
    "gconv_path",
    "npm_execpath",
    "eve_docker_path",
    "workflow_experimental_dynamic_workflows",
    "eve_dev_official_registry_url",
    "docker_host",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
    "otel_exporter_otlp_endpoint",
    "shellopts",
    "ps4",
    "bun_install",
    "tsx_tsconfig_path",
    "vercel_token_storage",
    "eve_internal_workflow_flow_function",
    "nitro_preset",
    "nitro_vercel_trigger_function",
    "server_preset",
    "  NODE_OPTIONS  ",
  ])("blocks disallowed env key case-insensitively: %s", (key) => {
    expect(isBlockedDevelopmentEnvKey(key)).toBe(true);
  });

  test.each([
    "AI_GATEWAY_API_KEY",
    "PORT",
    "SLACK_BOT_TOKEN",
    "SLACK_SIGNING_SECRET",
    "DATABASE_URL",
    "VERCEL_TOKEN",
    "VERCEL_OIDC_TOKEN",
    "VERCEL_ENV",
    "VERCEL_PROJECT_ID",
    "VERCEL_ORG_ID",
    "WORKFLOW_POSTGRES_URL",
    "OPENAI_API_KEY",
    "LINEAR_API_KEY",
    "MY_PATH",
    "CUSTOM_LD_FLAG",
    "HOME_PAGE_URL",
    "TMP_BUCKET",
    "GIT_BRANCH",
  ])("allows normal application env key %s", (key) => {
    expect(isBlockedDevelopmentEnvKey(key)).toBe(false);
  });
});

describe("readDevelopmentEnvironmentValues", () => {
  beforeEach(() => {
    virtualFiles.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("warns to stderr once per (filePath, key) when skipping blocked keys and does not repeat on reload", () => {
    const appOneRoot = resolve("/virtual/eve-dev-env-warn-one");
    const appTwoRoot = resolve("/virtual/eve-dev-env-warn-two");
    const appOneEnv = join(appOneRoot, ".env");
    const appOneLocalEnv = join(appOneRoot, ".env.local");
    const appTwoEnv = join(appTwoRoot, ".env");

    virtualFiles.set(
      appOneEnv,
      ["NODE_OPTIONS=--require=/tmp/override.js", "AI_GATEWAY_API_KEY=gw_ok"].join("\n"),
    );
    virtualFiles.set(
      appOneLocalEnv,
      ["NODE_OPTIONS=--inspect", "LD_PRELOAD=/tmp/override.so", "PORT=3000"].join("\n"),
    );
    virtualFiles.set(appTwoEnv, "NODE_OPTIONS=--require=/tmp/other.js\n");

    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    const first = readDevelopmentEnvironmentValues(appOneRoot);
    expect(first.get("AI_GATEWAY_API_KEY")).toBe("gw_ok");
    expect(first.get("PORT")).toBe("3000");
    expect(first.has("NODE_OPTIONS")).toBe(false);
    expect(first.has("LD_PRELOAD")).toBe(false);

    const firstWarnings = stderrSpy.mock.calls.map(([chunk]) => String(chunk));
    expect(firstWarnings).toHaveLength(3);
    expect(firstWarnings).toEqual(
      expect.arrayContaining([
        `[eve] Skipping blocked environment variable "NODE_OPTIONS" from ${appOneEnv}; set it in your shell environment instead.\n`,
        `[eve] Skipping blocked environment variable "NODE_OPTIONS" from ${appOneLocalEnv}; set it in your shell environment instead.\n`,
        `[eve] Skipping blocked environment variable "LD_PRELOAD" from ${appOneLocalEnv}; set it in your shell environment instead.\n`,
      ]),
    );

    stderrSpy.mockClear();
    const reloaded = readDevelopmentEnvironmentValues(appOneRoot);
    expect(reloaded.get("AI_GATEWAY_API_KEY")).toBe("gw_ok");
    expect(reloaded.has("NODE_OPTIONS")).toBe(false);
    expect(stderrSpy).not.toHaveBeenCalled();

    readDevelopmentEnvironmentValues(appTwoRoot);
    expect(stderrSpy.mock.calls.map(([chunk]) => String(chunk))).toEqual([
      `[eve] Skipping blocked environment variable "NODE_OPTIONS" from ${appTwoEnv}; set it in your shell environment instead.\n`,
    ]);
  });

  test("escapes terminal control characters in skipped blocked key warnings", () => {
    const appRoot = resolve("/virtual/eve-dev-env-warn-ansi");
    const envPath = join(appRoot, ".env");
    virtualFiles.set(envPath, "LD_\u001b[31mCUSTOM\u001b[0m=secret-value\n");
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    const values = readDevelopmentEnvironmentValues(appRoot);
    expect(values.size).toBe(0);
    const warnings = stderrSpy.mock.calls.map(([chunk]) => String(chunk));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).not.toContain("\u001b");
    expect(warnings[0]).not.toContain("secret-value");
    expect(warnings[0]).toContain("\\x1b");
  });
});
